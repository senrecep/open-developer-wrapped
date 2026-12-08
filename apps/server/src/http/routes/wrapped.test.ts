// /api/wrapped and /api/reports/monthly over the real app (contract K3): admin-only, JSON-validated, built from the
// database only, frozen snapshots that report staleness without being rewritten.
import { insertReportSnapshot, openDatabase, reportSnapshot, user } from '@odw/db';
import { buildWrapped, wrappedDigest } from '@odw/reports';
import { afterEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';

const SCREEN_IDS = ['welcome', 'total_activity', 'busiest_month', 'busiest_day', 'longest_streak', 'top_repos', 'languages', 'pull_requests', 'providers', 'archetype', 'summary'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

async function setup(o: { seed?: boolean; harness?: Parameters<typeof createP2Harness>[0] } = {}) {
  const h = createP2Harness(o.harness);
  harnesses.push(h);
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  if (o.seed ?? true) seedDataset(h.handle);
  return { h, cookie: await h.signIn() };
}

interface SlotJson {
  id: string;
  index: number;
  state: 'shown' | 'skipped';
  skipReason?: string;
}
interface ViewJson {
  schemaVersion: number;
  kind: string;
  status: string;
  period: { start: string; end: string; label: string; kind: string };
  screens: SlotJson[];
}
interface ReadJson {
  meta: { id: string; kind: string; createdAt: string; config: Record<string, unknown> };
  view: ViewJson;
  stale: { stale: boolean; reason: string | null };
}
interface ListJson {
  reports: Array<{ id: string; kind: string; periodLabel: string; periodStart: string; periodEnd: string; createdAt: string }>;
  availableYears: number[];
  defaultYear: number | null;
}

async function create(h: P2Harness, cookie: string, body: unknown = { year: 2025 }): Promise<string> {
  const res = await h.post('/api/wrapped', body, cookie);
  expect(res.status).toBe(201);
  const json = (await res.json()) as { id: string };
  expect(Object.keys(json)).toEqual(['id']);
  return json.id;
}

async function read(h: P2Harness, cookie: string, id: string): Promise<ReadJson> {
  const res = await h.get(`/api/wrapped/${id}`, cookie);
  expect(res.status).toBe(200);
  return (await res.json()) as ReadJson;
}

interface StoredRow {
  developerId: string;
  kind: string;
  periodStart: string;
  periodEnd: string;
  reportJson: string;
  configJson: string;
  schemaVersion: number;
  digest: string;
  createdAt: string;
}

function storedRow(h: P2Harness, id: string): StoredRow | undefined {
  return h.handle.sqlite
    .prepare(
      `select developer_id as developerId, kind, period_start as periodStart, period_end as periodEnd, report_json as reportJson,
         config_json as configJson, schema_version as schemaVersion, digest, created_at as createdAt from report_snapshot where id = ?`,
    )
    .get(id) as StoredRow | undefined;
}

describe('access', () => {
  const ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/wrapped'],
    ['POST', '/api/wrapped', { year: 2025 }],
    ['GET', '/api/wrapped/00000000-0000-4000-8000-000000000000'],
    ['DELETE', '/api/wrapped/00000000-0000-4000-8000-000000000000'],
    ['GET', '/api/reports/monthly/2026-11'],
  ];

  it.each(ROUTES)('%s %s answers 401 without a session', async (method, path, body) => {
    const { h } = await setup();
    const res = await h.send(method, path, body);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it.each(ROUTES)('%s %s answers 403 for a non-admin', async (method, path, body) => {
    const { h, cookie } = await setup();
    h.handle.db.update(user).set({ role: 'member' }).run();
    const res = await h.send(method, path, body, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });

  it('refuses a non-JSON write with 415 and stores nothing', async () => {
    const { h, cookie } = await setup();
    const res = await h.send('POST', '/api/wrapped', undefined, cookie, { 'content-type': 'text/plain' });
    expect(res.status).toBe(415);
    expect(h.handle.db.select().from(reportSnapshot).all()).toEqual([]);
  });
});

describe('POST /api/wrapped', () => {
  it.each<[string, unknown]>([
    ['a string year', { year: '2025' }],
    ['a fractional year', { year: 2025.5 }],
    ['a year with a range', { year: 2025, from: '2025-01-01', to: '2025-01-31' }],
    ['a range without an end', { from: '2025-01-01' }],
    ['a reversed range', { from: '2025-02-01', to: '2025-01-01' }],
    ['an unknown key', { year: 2025, colour: 'blue' }],
    ['an unknown scope', { scope: 'everything' }],
    ['an empty connection filter', { connections: [] }],
    ['a comma inside a connection id', { connections: ['conn-a,conn-b'] }],
    ['an array body', [2025]],
    ['a scalar body', 2025],
  ])('answers 400 invalid_body for %s and stores nothing', async (_name, body) => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/wrapped', body, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_body' });
    expect(h.handle.db.select().from(reportSnapshot).all()).toEqual([]);
  });

  it('answers 400 invalid_json for malformed JSON', async () => {
    const { h, cookie } = await setup();
    const res = await h.request('/api/wrapped', { method: 'POST', body: '{"year":', headers: { 'content-type': 'application/json', cookie, origin: h.origin } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_json' });
  });

  it('stores the frozen view, the normalized config, schema version 1 and a digest', async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie, { year: 2025, basis: 'committer' });
    expect(id).toMatch(UUID_RE);
    const row = storedRow(h, id);
    expect(row).toMatchObject({ kind: 'wrapped', schemaVersion: 2, createdAt: '2026-12-05T12:00:00.000Z' });
    expect(row?.digest).not.toBe('');
    expect(JSON.parse(row?.configJson ?? '')).toEqual({ year: 2025, basis: 'committer', activity: 'all' });
    const view = JSON.parse(row?.reportJson ?? '') as ViewJson;
    expect(row?.periodStart).toBe(view.period.start);
    expect(row?.periodEnd).toBe(view.period.end);
    expect(view).toMatchObject({ schemaVersion: 2, kind: 'wrapped', status: 'ready', period: { kind: 'year', start: '2025-01-01' } });
    expect(view.screens.map((s) => s.id)).toEqual(SCREEN_IDS);
    expect(h.engine.calls).toEqual({ requestSync: [], cancelConnection: [], cancelRun: [], reattribute: [] });
  });

  it('builds through the injected builder and digest with a provider-free context', async () => {
    const contexts: Array<{ displayName: string; scopeLabel: string; kind: string }> = [];
    const { h, cookie } = await setup({
      harness: {
        buildWrapped: (input, params, ctx) => {
          contexts.push(ctx);
          return buildWrapped(input, params, ctx);
        },
        wrappedDigest: () => 'digest-from-test',
      },
    });
    const id = await create(h, cookie, { year: 2025 });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.kind).toBe('wrapped');
    expect(contexts[0]?.scopeLabel).not.toMatch(/github|gitlab|bitbucket/i);
    expect(storedRow(h, id)?.digest).toBe('digest-from-test');
    // The stale check recomputes with the same injected pair, so an unchanged dataset is not stale.
    expect((await read(h, cookie, id)).stale).toEqual({ stale: false, reason: null });
    expect(contexts).toHaveLength(2);
  });

  it('defaults to the current year and normalizes a custom range to from/to', async () => {
    const { h, cookie } = await setup();
    const year = await read(h, cookie, await create(h, cookie, {}));
    expect(year.meta.config).toEqual({ year: 2026, basis: 'author', activity: 'all' });
    expect(year.view.period).toMatchObject({ kind: 'year', start: '2026-01-01' });
    const range = await read(h, cookie, await create(h, cookie, { from: '2025-03-01', to: '2025-05-31', scope: 'default_branch', connections: [DATASET.connectionId], activity: 'commits' }));
    expect(range.meta.config).toEqual({ from: '2025-03-01', to: '2025-05-31', scope: 'default_branch', connections: [DATASET.connectionId], basis: 'author', activity: 'commits' });
    expect(range.view.period).toMatchObject({ start: '2025-03-01', end: '2025-05-31' });
  });

  it("creates the developer profile when there is none and says 'no_data' without a connection", async () => {
    const { h, cookie } = await setup({ seed: false });
    const got = await read(h, cookie, await create(h, cookie, { year: 2026 }));
    expect(got.view.status).toBe('no_data');
    expect(got.view.screens).toEqual([]);
  });
});

describe('GET /api/wrapped', () => {
  it('lists the stored reports newest first with available and default years', async () => {
    const { h, cookie } = await setup();
    const first = await create(h, cookie, { year: 2025 });
    h.clock.advance(60_000);
    const second = await create(h, cookie, { year: 2026 });
    h.clock.advance(60_000);
    const third = await create(h, cookie, { from: '2025-04-01', to: '2025-04-30' });
    const res = await h.get('/api/wrapped', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const list = (await res.json()) as ListJson;
    expect(list.reports.map((r) => r.id)).toEqual([third, second, first]);
    expect(list.availableYears).toEqual([2025, 2026]);
    expect(list.defaultYear).toBe(2026);
    for (const item of list.reports) {
      const got = await read(h, cookie, item.id);
      expect(item).toEqual({ id: item.id, kind: 'wrapped', periodLabel: got.view.period.label, periodStart: got.view.period.start, periodEnd: got.view.period.end, createdAt: got.meta.createdAt });
    }
  });

  it('is empty without a developer profile and never creates one', async () => {
    const { h, cookie } = await setup({ seed: false });
    const list = (await (await h.get('/api/wrapped', cookie)).json()) as ListJson;
    expect(list).toEqual({ reports: [], availableYears: [], defaultYear: null });
    expect(h.handle.sqlite.prepare('select count(*) as n from developer').get()).toEqual({ n: 0 });
  });

  it('leaves out monthly snapshots', async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie);
    const row = storedRow(h, id);
    if (row === undefined) throw new Error('missing row');
    insertReportSnapshot(h.handle.db, { developerId: row.developerId, kind: 'monthly', periodStart: '2025-04-01', periodEnd: '2025-04-30', reportJson: '{}' });
    const list = (await (await h.get('/api/wrapped', cookie)).json()) as ListJson;
    expect(list.reports.map((r) => r.id)).toEqual([id]);
  });
});

describe('GET and DELETE /api/wrapped/:id', () => {
  it('create → get → delete → 404', async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie);
    const got = await read(h, cookie, id);
    expect(got.meta).toEqual({ id, kind: 'wrapped', createdAt: '2026-12-05T12:00:00.000Z', config: { year: 2025, basis: 'author', activity: 'all' } });
    expect(got.stale).toEqual({ stale: false, reason: null });
    const del = await h.del(`/api/wrapped/${id}`, cookie);
    expect(del.status).toBe(204);
    expect(await del.text()).toBe('');
    const gone = await h.get(`/api/wrapped/${id}`, cookie);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: 'not_found' });
    expect((await h.del(`/api/wrapped/${id}`, cookie)).status).toBe(404);
  });

  it('answers 200 walCheckpoint pending (not 204) when another reader blocks the WAL checkpoint, and warns without ids', async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie);
    // What a streaming export does: a second connection with an open read transaction that has read a page.
    const reader = openDatabase(h.handle.sqlite.name, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM report_snapshot').get();
    try {
      const del = await h.del(`/api/wrapped/${id}`, cookie);
      expect(del.status).toBe(200);
      expect(await del.json()).toEqual({ walCheckpoint: 'pending' });
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    expect((await h.get(`/api/wrapped/${id}`, cookie)).status).toBe(404);
    const warning = h.logs.find((l) => l.includes('db.wal_checkpoint_pending'));
    expect(warning).toBeDefined();
    expect(warning).toContain('"reason":"wrapped_delete"');
    expect(warning).toContain('"busy":1');
    expect(warning).not.toContain(id);
  });

  it.each(['00000000-0000-4000-8000-000000000000', 'not-a-uuid'])('answers 404 not_found for the unknown id %s', async (id) => {
    const { h, cookie } = await setup();
    await create(h, cookie);
    for (const res of [await h.get(`/api/wrapped/${id}`, cookie), await h.del(`/api/wrapped/${id}`, cookie)]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
  });

  it("answers 404 for another developer's report and leaves it in place", async () => {
    const { h, cookie } = await setup();
    await create(h, cookie);
    h.handle.sqlite.exec(`insert into developer (id, display_name, created_at) values ('dev-other', 'Other', '2099-01-01T00:00:00.000Z')`);
    const theirs = insertReportSnapshot(h.handle.db, { developerId: 'dev-other', kind: 'wrapped', periodStart: '2025-01-01', periodEnd: '2025-12-31', reportJson: '{"schemaVersion":1}' });
    expect((await h.get(`/api/wrapped/${theirs.id}`, cookie)).status).toBe(404);
    expect((await h.del(`/api/wrapped/${theirs.id}`, cookie)).status).toBe(404);
    expect(storedRow(h, theirs.id)).toBeDefined();
    const list = (await (await h.get('/api/wrapped', cookie)).json()) as ListJson;
    expect(list.reports.map((r) => r.id)).not.toContain(theirs.id);
  });

  it("reports 'data_changed' after new data while the stored view stays byte-identical", async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie, { year: 2025 });
    const before = storedRow(h, id);
    const fresh = await read(h, cookie, id);
    expect(fresh.stale).toEqual({ stale: false, reason: null });

    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(13), at: '2025-06-15T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    const res = await h.get(`/api/wrapped/${id}`, cookie);
    const text = await res.text();
    const after = JSON.parse(text) as ReadJson;
    expect(after.stale).toEqual({ stale: true, reason: 'data_changed' });
    expect(storedRow(h, id)).toEqual(before);
    expect(JSON.stringify(after.view)).toBe(before?.reportJson);
    expect(after.view).toEqual(fresh.view);
  });

  it("reports 'schema_changed' for a snapshot written with another schema version", async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie);
    h.handle.sqlite.prepare('update report_snapshot set schema_version = 1 where id = ?').run(id);
    expect((await read(h, cookie, id)).stale).toEqual({ stale: true, reason: 'schema_changed' });
  });

  it('never puts a session token in a response', async () => {
    const { h, cookie } = await setup();
    const id = await create(h, cookie);
    await h.get('/api/wrapped', cookie);
    await h.get(`/api/wrapped/${id}`, cookie);
    const token = decodeURIComponent(/=([^;]+)/.exec(cookie)?.[1] ?? '').split('.')[0] ?? '';
    expect(token.length).toBeGreaterThan(8);
    for (const body of h.bodies) expect(body).not.toContain(token);
  });
});
