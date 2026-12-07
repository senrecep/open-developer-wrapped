// GET /api/public/:slug (report §11.5) through the real application, without a session: the body is the share view
// model of the stored options and the public card URLs, and every slug that is not live answers the same 404.
import type { ShareResponse } from '@odw/reports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PUBLIC_SHARE_TTL_MS } from '../../read-model/public.js';
import { PUBLIC_API_LIMIT_PER_MIN } from '../public-rate-limit.js';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';
import type { PublicPageResponse } from './public.js';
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

const OPTIONS = { revealPrivateOrdinals: [1], hidePublicNames: false, revealPrivateOrgs: false, roundCounts: true, activity: 'auto', initials: false, hideProviders: false } as const;

async function publish(options: object = OPTIONS): Promise<PublicationView> {
  const res = await h.send('PUT', `/api/publications/${reportId}`, { options }, cookie);
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { publication: PublicationView }).publication;
}

/** A 404 as a visitor sees it: status, body and the headers that could tell cases apart. */
async function visitor404(slug: string) {
  const res = await h.get(`/api/public/${slug}`);
  return {
    status: res.status,
    body: await res.text(),
    contentType: res.headers.get('content-type'),
    cacheControl: res.headers.get('cache-control'),
    setCookie: res.headers.get('set-cookie'),
  };
}

describe('GET /api/public/:slug', () => {
  it('200 without a cookie: the share of the stored options, deep-equal to the owner preview, and absolute card URLs', async () => {
    const pub = await publish();
    const res = await h.get(`/api/public/${pub.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = (await res.json()) as PublicPageResponse;
    expect(Object.keys(body).sort()).toEqual(['cards', 'publishedAt', 'share', 'slug', 'themes']);
    const preview = (await (await h.get(`/api/share/${reportId}?reveal=1&round=1`, cookie)).json()) as ShareResponse;
    expect(body.share).toEqual(preview.share);
    expect(body).toMatchObject({ slug: pub.slug, publishedAt: pub.publishedAt, themes: ['paper', 'night', 'survey'] });
    expect(body.cards).toEqual(
      (['landscape', 'square', 'story'] as const).map((size) => ({
        size,
        svg: `${h.origin}/embed/${pub.slug}/card.svg?size=${size}`,
        png: `${h.origin}/embed/${pub.slug}/card.png?size=${size}`,
      })),
    );
    // No composer details (private repository names) on the public surface.
    expect(JSON.stringify(body)).not.toContain('composer');
    expect(JSON.stringify(body)).not.toContain(DATASET.connectionId);
  });

  it('every slug that is not live is the identical 404', async () => {
    const live = await publish();
    const expected = await visitor404('A'.repeat(22));
    expect(expected).toEqual({ status: 404, body: '{"error":"not_found"}', contentType: 'application/json', cacheControl: 'no-store', setCookie: null });

    const cases: string[] = ['abc', 'A'.repeat(23), `${'A'.repeat(21)}%2F`, '..%2F..%2Fapi%2Fme', `${live.slug.slice(0, 21)}!`];
    for (const slug of cases) expect(await visitor404(slug)).toEqual(expected);

    // Revoked.
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    expect(await visitor404(live.slug)).toEqual(expected);

    // Stale: data inside the report window changed after publishing.
    const second = await publish();
    expect((await h.get(`/api/public/${second.slug}`)).status).toBe(200);
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(600), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    // The recomputed share is reused for PUBLIC_SHARE_TTL_MS; after that the stale snapshot is the same 404.
    h.clock.advance(PUBLIC_SHARE_TTL_MS);
    expect(await visitor404(second.slug)).toEqual(expected);
  });

  it('a stored options row that no longer parses is the same 404', async () => {
    const pub = await publish();
    h.handle.sqlite.prepare("update publication set options_json = '{\"revealPrivateOrdinals\":[1,1]}'").run();
    expect((await visitor404(pub.slug)).status).toBe(404);
  });

  it('deleting the snapshot removes the page', async () => {
    const pub = await publish();
    expect((await h.del(`/api/wrapped/${reportId}`, cookie)).status).toBeLessThan(300);
    expect((await visitor404(pub.slug)).status).toBe(404);
    expect(h.handle.sqlite.prepare('select count(*) as n from publication').get()).toEqual({ n: 0 });
  });

  it(`429 with Retry-After past ${PUBLIC_API_LIMIT_PER_MIN} requests a minute from one client`, async () => {
    for (let i = 0; i < PUBLIC_API_LIMIT_PER_MIN; i++) expect((await h.get(`/api/public/${'B'.repeat(22)}`)).status).toBe(404);
    const res = await h.get(`/api/public/${'B'.repeat(22)}`);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('never logs the slug', async () => {
    const pub = await publish();
    await h.get(`/api/public/${pub.slug}`);
    await h.get(`/api/public/${'C'.repeat(22)}`);
    const logs = h.logs.join('\n');
    expect(logs).not.toContain(pub.slug);
    expect(logs).not.toContain('C'.repeat(22));
  });
});
