// GET /share/:reportId (P6, §11.5) over a real database: status codes, strict options, the stale-snapshot refusal and
// `Cache-Control: no-store` on every answer. Most cases mount the route on its own; the last block goes through the
// real API, which mounts it behind requireSession + requireAdmin.
import { user } from '@odw/db';
import type { ShareResponse } from '@odw/reports';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';
import type { ApiEnv } from '../env.js';
import { PNG_SOFTWARE, PNG_SOURCE, readPngText } from '../../render/png-text.js';
import { RenderPoolError } from '../../render/render-pool.js';
import { periodSlug, shareRoutes } from './share.js';

let h: P2Harness;
let app: Hono<ApiEnv>;
let cookie: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  cookie = await h.signIn();
  app = new Hono<ApiEnv>().route('/share', shareRoutes({ db: h.handle.db, now: () => h.clock.now() }));
});
afterEach(() => h.close());

async function createReport(body: unknown = { year: 2026 }): Promise<string> {
  const res = await h.post('/api/wrapped', body, cookie);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const res = await app.request(path);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
  return { status: res.status, body: await res.json() };
}

describe('GET /share/:reportId', () => {
  it('200 with the share view model and the composer details', async () => {
    const id = await createReport();
    const { status, body } = await get(`/share/${id}`);
    expect(status).toBe(200);
    const share = body as ShareResponse;
    expect(Object.keys(share).sort()).toEqual(['composer', 'share']);
    expect(share.share).toMatchObject({ schemaVersion: 1, reportKind: 'wrapped', period: { kind: 'year', start: { year: 2026, month: 1, day: 1 } } });
    expect(share.composer.reportId).toBe(id);
    expect(share.composer.privateRepos.map((r) => r.fullName)).toEqual(['octocat/app']);
  });

  it('applies valid options', async () => {
    const id = await createReport();
    const { status, body } = await get(`/share/${id}?reveal=1&round=1&initials=1&activity=hide&hidePublic=1&revealOrgs=1&hideProviders=1`);
    expect(status).toBe(200);
    const { share } = body as ShareResponse;
    expect(share.topRepos[0]?.name).toEqual({ kind: 'private_revealed', name: 'octocat/app' });
    expect(share.identity.kind).toBe('initials');
    expect(share.redaction).toMatchObject({ countsRounded: true, activityHidden: true, activityHiddenReason: 'option', privateNamesRevealed: 1 });
  });

  it('404 not_found for an unknown report', async () => {
    expect(await get('/share/00000000-0000-4000-8000-000000000000')).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it.each([
    ['an unknown option', '?colour=red'],
    ['an empty reveal', '?reveal='],
    ['a reveal ordinal of 0', '?reveal=0'],
    ['a reveal ordinal above 50', '?reveal=51'],
    ['a non-numeric reveal', '?reveal=one'],
    ['a duplicated ordinal', '?reveal=1,1'],
    ['a leading zero', '?reveal=01'],
    ['a flag that is not 0 or 1', '?round=true'],
    ['an unknown activity mode', '?activity=always'],
    ['a repeated key', '?round=1&round=0'],
  ])('400 invalid_options for %s', async (_name, query) => {
    const id = await createReport();
    expect(await get(`/share/${id}${query}`)).toEqual({ status: 400, body: { error: 'invalid_options' } });
  });

  it('400 invalid_options comes before the report lookup', async () => {
    expect(await get('/share/unknown?colour=red')).toEqual({ status: 400, body: { error: 'invalid_options' } });
  });

  it('409 snapshot_stale once data inside the report window changed', async () => {
    const id = await createReport();
    expect((await get(`/share/${id}`)).status).toBe(200);
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(600), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(await get(`/share/${id}`)).toEqual({ status: 409, body: { error: 'snapshot_stale' } });
  });

  it('409 snapshot_unreadable for a snapshot that cannot be recomputed', async () => {
    const id = await createReport();
    h.handle.sqlite.prepare("update report_snapshot set config_json = 'nope' where id = ?").run(id);
    expect(await get(`/share/${id}`)).toEqual({ status: 409, body: { error: 'snapshot_unreadable' } });
  });
});

describe('GET /api/share/:reportId through the API', () => {
  it('200 for the admin, with no-store', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}`, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(((await res.json()) as ShareResponse).composer.reportId).toBe(id);
  });

  it('401 without a session', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('403 for a non-admin', async () => {
    const id = await createReport();
    h.handle.db.update(user).set({ role: 'user' }).run();
    const res = await h.get(`/api/share/${id}`, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });
});

/** Width and height from the IHDR chunk of a PNG. */
function ihdr(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(png.toString('latin1', 12, 16)).toBe('IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe('GET /share/:reportId/card.png', () => {
  it.each([
    ['story', 'paper', 1080, 1920],
    ['square', 'night', 1080, 1080],
    ['landscape', 'survey', 1200, 630],
  ] as const)('200 %s / %s: a %dx%d PNG attachment with provenance chunks', async (size, theme, width, height) => {
    const id = await createReport();
    const res = await app.request(`/share/${id}/card.png?size=${size}&theme=${theme}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="odw-wrapped-2026-${size}.png"`);
    const png = Buffer.from(await res.arrayBuffer());
    expect(ihdr(png)).toEqual({ width, height });
    expect(readPngText(png)).toEqual([
      ['Software', PNG_SOFTWARE],
      ['Source', PNG_SOURCE],
      ['Creation Time', '2026-12-05T12:00:00.000Z'],
      ['Period', '2026'],
    ]);
  });

  it('builds the card from the allow-list view model with the options applied, never a private name', async () => {
    const id = await createReport();
    const seen: string[] = [];
    const capture = new Hono<ApiEnv>().route(
      '/share',
      shareRoutes({
        db: h.handle.db,
        now: () => h.clock.now(),
        renderPng: (svg, opts) => {
          seen.push(svg);
          expect(opts.width).toBe(1080);
          return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        },
      }),
    );
    const hidden = await capture.request(`/share/${id}/card.png?size=story&theme=paper`);
    expect(hidden.status).toBe(200);
    const revealed = await capture.request(`/share/${id}/card.png?size=story&theme=paper&reveal=1&initials=1`);
    expect(revealed.status).toBe(200);
    const [plain, shown] = seen;
    // The app repository is the only private one of the dataset: a placeholder by default, its name only when revealed.
    expect(plain).not.toMatch(/>app</);
    expect(plain).toContain('>Private repo #1<');
    expect(shown).toContain('>app<');
    expect(shown).not.toContain('Private repo #1');
    expect(plain).toContain('generated 2026-12-05');
    for (const svg of [plain!, shown!]) {
      for (const banned of ['style', 'href', '<image', 'foreignObject', 'url(', '<script']) expect(svg).not.toContain(banned);
      expect(svg).not.toMatch(/@|token|secret/i);
    }
  });

  it.each([
    ['no size', '?theme=paper'],
    ['no theme', '?size=story'],
    ['an unknown size', '?size=poster&theme=paper'],
    ['an inherited key as size', '?size=constructor&theme=paper'],
    ['an unknown theme', '?size=story&theme=dark'],
    ['a repeated size', '?size=story&size=square&theme=paper'],
    ['a repeated option', '?size=story&theme=paper&round=1&round=0'],
    ['an unknown option', '?size=story&theme=paper&colour=red'],
    ['a malformed option', '?size=story&theme=paper&reveal=0'],
  ])('400 invalid_options for %s', async (_name, query) => {
    const id = await createReport();
    const res = await app.request(`/share/${id}/card.png${query}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'invalid_options' });
  });

  it('404 not_found for an unknown report', async () => {
    const res = await app.request('/share/00000000-0000-4000-8000-000000000000/card.png?size=story&theme=paper');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('409 snapshot_stale once data inside the report window changed', async () => {
    const id = await createReport();
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(601), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    const res = await app.request(`/share/${id}/card.png?size=story&theme=paper`);
    expect(res.status).toBe(409);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'snapshot_stale' });
  });

  it('with the worker pool (ODW_RENDER_WORKERS > 0): an async render is served; a pool refusal is 503 busy', async () => {
    const id = await createReport();
    let next: () => Promise<Buffer> = async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const pooled = new Hono<ApiEnv>().route('/share', shareRoutes({ db: h.handle.db, now: () => h.clock.now(), renderPng: () => next() }));
    const ok = await pooled.request(`/share/${id}/card.png?size=story&theme=paper`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    for (const kind of ['busy', 'timeout', 'crashed', 'closed'] as const) {
      next = () => Promise.reject(new RenderPoolError(kind));
      const res = await pooled.request(`/share/${id}/card.png?size=story&theme=paper`);
      expect(res.status, kind).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'busy' });
    }
    next = () => Promise.reject(new RenderPoolError('failed'));
    pooled.onError((_err, c) => c.json({ error: 'internal' }, 500));
    expect((await pooled.request(`/share/${id}/card.png?size=story&theme=paper`)).status).toBe(500);
  });

  it('periodSlug and cardPngFilename keep only digits, hyphens and underscores', () => {
    const d = (year: number, month: number, day: number) => ({ year, month, day });
    expect(periodSlug({ kind: 'year', start: d(2025, 1, 1), end: d(2025, 12, 31) })).toBe('2025');
    expect(periodSlug({ kind: 'month', start: d(2025, 3, 1), end: d(2025, 3, 31) })).toBe('2025-03');
    expect(periodSlug({ kind: 'custom', start: d(2025, 1, 1), end: d(2025, 6, 30) })).toBe('2025-01-01_2025-06-30');
  });
});

describe('GET /api/share/:reportId/card.png through the API', () => {
  it('200 image/png for the admin', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}/card.png?size=square&theme=paper`, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('401 without a session', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}/card.png?size=square&theme=paper`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('403 for a non-admin', async () => {
    const id = await createReport();
    h.handle.db.update(user).set({ role: 'user' }).run();
    const res = await h.get(`/api/share/${id}/card.png?size=square&theme=paper`, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });
});
