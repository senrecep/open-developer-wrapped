// /embed/:slug/card.{svg,png} (report §11.5): headers, ETag and 304, query validation, the uniform 404 (also after a
// revoke and with a matching If-None-Match), the rate limit, the PNG cache and the render gate.
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildWrapped } from '@odw/reports';
import { PUBLIC_SHARE_TTL_MS, PublicShareCache } from '../../read-model/public.js';
import { readPngText } from '../../render/png-text.js';
import { RenderPoolError } from '../../render/render-pool.js';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';
import { createPublicGuards, PUBLIC_EMBED_LIMIT_PER_MIN, RenderGate } from '../public-rate-limit.js';
import { EMBED_CACHE_CONTROL, embedRoutes, ifNoneMatchHits } from './embed.js';
import type { PublicationView } from './publications.js';

let h: P2Harness;
let cookie: string;
let reportId: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  cookie = await h.signIn();
  const res = await h.post('/api/wrapped', { year: 2026 }, cookie);
  expect(res.status).toBe(201);
  reportId = ((await res.json()) as { id: string }).id;
});
afterEach(() => h.close());

const OPTIONS = { revealPrivateOrdinals: [], hidePublicNames: false, revealPrivateOrgs: false, roundCounts: false, activity: 'auto', initials: false, hideProviders: false } as const;

async function publish(options: object = OPTIONS): Promise<string> {
  const res = await h.send('PUT', `/api/publications/${reportId}`, { options }, cookie);
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { publication: PublicationView }).publication.slug;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe('embed card', () => {
  it('SVG: content type, public cache, nosniff, ETag, cross-origin resource policy and the image CSP', async () => {
    const slug = await publish();
    const res = await h.get(`/embed/${slug}/card.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe(EMBED_CACHE_CONTROL);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
    expect(res.headers.get('set-cookie')).toBeNull();
    const svg = await res.text();
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('width="1200"');
    expect(svg).not.toContain('<script');
  });

  it('PNG: a real raster with ASCII provenance, deterministic across requests, and each size has its own ETag', async () => {
    const slug = await publish();
    const a = await h.get(`/embed/${slug}/card.png?size=square&theme=night`);
    expect(a.status).toBe(200);
    expect(a.headers.get('content-type')).toBe('image/png');
    const bytes = Buffer.from(await a.arrayBuffer());
    expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
    expect(bytes.readUInt32BE(16)).toBe(1080);
    expect(Object.fromEntries(readPngText(bytes))).toMatchObject({ 'Creation Time': expect.stringMatching(/^2026-12-05T12:00:00/), Period: '2026' });
    const b = await h.get(`/embed/${slug}/card.png?size=square&theme=night`);
    expect(Buffer.from(await b.arrayBuffer()).equals(bytes)).toBe(true);
    expect(b.headers.get('etag')).toBe(a.headers.get('etag'));
    const other = await h.get(`/embed/${slug}/card.png?size=landscape&theme=night`);
    expect(other.headers.get('etag')).not.toBe(a.headers.get('etag'));
    const svg = await h.get(`/embed/${slug}/card.svg?size=square&theme=night`);
    expect(svg.headers.get('etag')).not.toBe(a.headers.get('etag'));
  });

  it('304 on a matching If-None-Match; a new ETag after the options change', async () => {
    const slug = await publish();
    const first = await h.get(`/embed/${slug}/card.svg`);
    const etag = first.headers.get('etag') ?? '';
    const again = await h.get(`/embed/${slug}/card.svg`, undefined, { 'if-none-match': etag });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect(again.headers.get('cache-control')).toBe(EMBED_CACHE_CONTROL);
    expect(await again.text()).toBe('');
    expect((await h.get(`/embed/${slug}/card.svg`, undefined, { 'if-none-match': `W/${etag}, "other"` })).status).toBe(304);

    await publish({ ...OPTIONS, roundCounts: true });
    const changed = await h.get(`/embed/${slug}/card.svg`, undefined, { 'if-none-match': etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
  });

  it('404 no-store after a revoke, even with a matching If-None-Match, on SVG, PNG, JSON and the page', async () => {
    const slug = await publish();
    const svgTag = (await h.get(`/embed/${slug}/card.svg`)).headers.get('etag') ?? '';
    const pngTag = (await h.get(`/embed/${slug}/card.png`)).headers.get('etag') ?? '';
    expect((await h.get(`/p/${slug}`)).status).toBe(200);
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    for (const [path, tag] of [
      [`/embed/${slug}/card.svg`, svgTag],
      [`/embed/${slug}/card.png`, pngTag],
      [`/embed/${slug}/card.png?size=story&theme=survey`, ''],
    ] as const) {
      const res = await h.get(path, undefined, tag === '' ? {} : { 'if-none-match': tag });
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect((await h.get(`/api/public/${slug}`)).status).toBe(404);
    const page = await h.get(`/p/${slug}`);
    expect(page.status).toBe(404);
    expect(page.headers.get('cache-control')).toBe('no-store');
  });

  it('404 for a stale publication and for malformed or unknown slugs', async () => {
    const slug = await publish();
    for (const s of ['short', 'A'.repeat(22), `${'A'.repeat(21)}*`]) expect((await h.get(`/embed/${s}/card.svg`)).status).toBe(404);
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(600), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect((await h.get(`/embed/${slug}/card.svg`)).status).toBe(404);
    expect((await h.get(`/embed/${slug}/other.svg`)).status).toBe(404);
  });

  it.each([['?size=huge'], ['?theme=neon'], ['?size=square&size=story'], ['?colour=red'], ['?size=']])('400 no-store for %s', async (q) => {
    const slug = await publish();
    const res = await h.get(`/embed/${slug}/card.svg${q}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it(`429 with Retry-After past ${PUBLIC_EMBED_LIMIT_PER_MIN} requests a minute`, async () => {
    for (let i = 0; i < PUBLIC_EMBED_LIMIT_PER_MIN; i++) expect((await h.get(`/embed/${'D'.repeat(22)}/card.svg`)).status).toBe(404);
    const res = await h.get(`/embed/${'D'.repeat(22)}/card.svg`);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('never logs the slug', async () => {
    const slug = await publish();
    await h.get(`/embed/${slug}/card.svg`);
    await h.get(`/p/${slug}`);
    expect(h.logs.join('\n')).not.toContain(slug);
  });
});

describe('PNG cache and render gate (route mounted alone)', () => {
  function mount(gate?: RenderGate) {
    const guards = createPublicGuards();
    if (gate !== undefined) guards.gate = gate;
    let renders = 0;
    const app = new Hono().route(
      '/embed',
      embedRoutes({
        db: h.handle.db,
        now: () => h.clock.now(),
        guards,
        trustedProxies: [],
        renderPng: () => {
          renders += 1;
          return Buffer.from(PNG_SIGNATURE);
        },
      }),
    );
    return { app, guards, renders: () => renders };
  }

  it('renders a PNG once per ETag and serves the cached bytes after', async () => {
    const slug = await publish();
    const m = mount();
    for (let i = 0; i < 3; i++) expect((await m.app.request(`/embed/${slug}/card.png`)).status).toBe(200);
    expect(m.renders()).toBe(1);
    await m.app.request(`/embed/${slug}/card.png?theme=night`);
    expect(m.renders()).toBe(2);
    expect(m.guards.pngCache.size).toBe(2);
  });

  it('503 no-store when the render gate is full; cached bytes still go out', async () => {
    const slug = await publish();
    const gate = new RenderGate(1, 0);
    const m = mount(gate);
    expect((await m.app.request(`/embed/${slug}/card.png`)).status).toBe(200);
    let release!: () => void;
    const held = gate.run(() => new Promise<void>((r) => (release = r)));
    const busy = await m.app.request(`/embed/${slug}/card.png?size=story`);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('cache-control')).toBe('no-store');
    expect(busy.headers.get('retry-after')).toBe('1');
    expect((await m.app.request(`/embed/${slug}/card.png`)).status).toBe(200);
    release();
    await held;
    expect((await m.app.request(`/embed/${slug}/card.png?size=story`)).status).toBe(200);
  });

  it('with the worker pool (ODW_RENDER_WORKERS > 0): an async render is served; a pool refusal is 503 busy, a render failure is not', async () => {
    const slug = await publish();
    let next: () => Promise<Buffer> = async () => Buffer.from(PNG_SIGNATURE);
    const app = new Hono().route(
      '/embed',
      embedRoutes({ db: h.handle.db, now: () => h.clock.now(), guards: createPublicGuards(), trustedProxies: [], renderPng: () => next() }),
    );
    const ok = await app.request(`/embed/${slug}/card.png`);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).subarray(0, 4)).toEqual(Buffer.from(PNG_SIGNATURE).subarray(0, 4));
    for (const kind of ['busy', 'timeout', 'crashed', 'closed'] as const) {
      next = () => Promise.reject(new RenderPoolError(kind));
      const res = await app.request(`/embed/${slug}/card.png?size=story&theme=${kind === 'busy' ? 'night' : 'paper'}`);
      expect(res.status, kind).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'busy' });
    }
    next = () => Promise.reject(new RenderPoolError('failed'));
    app.onError((_err, c) => c.json({ error: 'internal' }, 500));
    expect((await app.request(`/embed/${slug}/card.png?size=square&theme=paper`)).status).toBe(500);
  });
});

describe('public share memo (route mounted alone)', () => {
  function mount() {
    const guards = createPublicGuards();
    let builds = 0;
    const app = new Hono().route(
      '/embed',
      embedRoutes({
        db: h.handle.db,
        now: () => h.clock.now(),
        guards,
        trustedProxies: [],
        build: (...args: Parameters<typeof buildWrapped>) => {
          builds += 1;
          return buildWrapped(...args);
        },
      }),
    );
    return { app, guards, builds: () => builds };
  }

  it('recomputes the Wrapped once per publication state within the TTL, not once per request', async () => {
    const slug = await publish();
    const m = mount();
    for (const q of ['', '?theme=night', '?size=square', '?size=story&theme=survey', '']) {
      expect((await m.app.request(`/embed/${slug}/card.svg${q}`)).status).toBe(200);
    }
    expect(m.builds()).toBe(1);
    h.clock.advance(PUBLIC_SHARE_TTL_MS);
    expect((await m.app.request(`/embed/${slug}/card.svg`)).status).toBe(200);
    expect(m.builds()).toBe(2);
  });

  it('an options change misses the memo and a revoke is a 404 at once', async () => {
    const slug = await publish();
    const m = mount();
    expect((await m.app.request(`/embed/${slug}/card.svg`)).status).toBe(200);
    h.clock.advance(1);
    expect(await publish({ ...OPTIONS, roundCounts: true })).toBe(slug);
    expect((await m.app.request(`/embed/${slug}/card.svg`)).status).toBe(200);
    expect(m.builds()).toBe(2);
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    expect((await m.app.request(`/embed/${slug}/card.svg`)).status).toBe(404);
    expect(m.builds()).toBe(2);
  });

  it('stays bounded and expires by the request clock', () => {
    const cache = new PublicShareCache(1_000, 2);
    const read = { status: 'not_found' } as const;
    cache.set('a', read, 0);
    cache.set('b', read, 0);
    cache.set('c', read, 0);
    expect(cache.size).toBe(2);
    expect(cache.get('a', 0)).toBeUndefined();
    expect(cache.get('b', 999)).toBe(read);
    expect(cache.get('b', 1_000)).toBeUndefined();
    expect(cache.get('c', -1)).toBeUndefined();
  });
});

describe('ifNoneMatchHits', () => {
  it('matches strong, weak, listed and wildcard forms only', () => {
    expect(ifNoneMatchHits('"abc"', '"abc"')).toBe(true);
    expect(ifNoneMatchHits('W/"abc"', '"abc"')).toBe(true);
    expect(ifNoneMatchHits('"x", "abc"', '"abc"')).toBe(true);
    expect(ifNoneMatchHits('*', '"abc"')).toBe(true);
    expect(ifNoneMatchHits('"abcd"', '"abc"')).toBe(false);
    expect(ifNoneMatchHits(undefined, '"abc"')).toBe(false);
  });
});
