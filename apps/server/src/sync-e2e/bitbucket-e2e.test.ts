// End to end through the server for the second provider package: list it next to the first, connect an API token
// with its account username over the HTTP API, let the real sync engine run the initial sync against a programmatic
// Bitbucket world, then read commits, pull requests, reviews and the dashboard back. Also proves the run stayed
// read-only, sent the token only as HTTP Basic credentials and never logged it, and that the line-stats opt-in is
// listed with its cost and can be switched over the API.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BB_API,
  BB_LOGIN,
  BB_MAIN_REPO,
  BB_OTHER,
  BB_USERNAME,
  METHOD_IDS,
  PROVIDER_IDS,
  bbMainWorld,
  bbSha,
  bitbucketWorld,
  type BbWorldServer,
} from './fixtures/index.js';
import { createE2eHarness, type CapturedRequest, type E2eConnectionView, type E2eHarness } from './harness.js';

interface ProviderView {
  id: string;
  authMethods: Array<{ id: string; kind: string; available: boolean; tokenLabel?: string; extraFields?: string[]; expiry?: string }>;
}

describe('initial Bitbucket sync through the server', () => {
  const world = bbMainWorld();
  let server: BbWorldServer;
  let h: E2eHarness;
  let cookie: string;
  let connection: E2eConnectionView;
  let requests: CapturedRequest[];

  beforeAll(async () => {
    server = bitbucketWorld(world);
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.github }, { providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: ` ${BB_USERNAME} ` });
    await h.engine.settled();
    requests = await h.requests();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('lists both default providers; without client settings only the API token method is available', async () => {
    const { providers } = (await (await h.get('/api/providers', cookie)).json()) as { providers: ProviderView[] };
    expect(providers.map((p) => p.id).sort()).toEqual([PROVIDER_IDS.bitbucket, PROVIDER_IDS.github]);
    const methods = providers.find((p) => p.id === PROVIDER_IDS.bitbucket)?.authMethods ?? [];
    const token = methods.find((m) => m.id === METHOD_IDS.bitbucketApiToken);
    expect(token).toMatchObject({ kind: 'token', available: true, tokenLabel: 'API token', extraFields: ['username'], expiry: 'mandatory' });
    expect(methods.find((m) => m.id === METHOD_IDS.bitbucketOauth)).toMatchObject({ kind: 'oauth', available: false });
  });

  it('rejects a token connect without the username the method lists', async () => {
    const res = await h.post('/api/connections/token', { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token }, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'missing_field' });
  });

  it('connects the token as the viewer and finishes the initial run ok', async () => {
    expect(connection).toMatchObject({ provider: PROVIDER_IDS.bitbucket, login: BB_LOGIN, authMethodId: METHOD_IDS.bitbucketApiToken });
    expect(h.unmatched).toEqual([]);
    const sync = h.engine.view({ connectionId: connection.id });
    const failed = sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state, error: j.lastErrorCode }));
    const issues = sync.issues.map((i) => ({ stream: i.stream, code: i.code }));
    expect(failed, JSON.stringify({ failed, issues })).toEqual([]);
    expect(issues).toEqual([]);
    const { connections } = (await (await h.get('/api/connections', cookie)).json()) as { connections: E2eConnectionView[] };
    const view = connections.find((c) => c.id === connection.id);
    expect(view?.activeRun).toBeNull();
    expect(view?.lastRun?.outcome).toBe('ok');
    expect(view?.capabilities).not.toBeNull();
  });

  it("stores the viewer's commits of every branch once (someone else's are not kept), dated by a provider date of unknown kind", () => {
    const rows = h.handle.sqlite.prepare('SELECT DISTINCT sha, provider_date_kind AS kind FROM commit_observation ORDER BY sha').all() as Array<{ sha: string; kind: string }>;
    expect(rows.map((r) => r.sha)).toEqual([0x101, 0x102, 0x103, 0x104].map(bbSha));
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(['unknown']));
    const kinds = h.handle.sqlite.prepare('SELECT DISTINCT activity_at_kind AS kind FROM canonical_commit').all();
    expect(kinds).toEqual([{ kind: 'unknown' }]);
    const merge = h.handle.sqlite.prepare('SELECT is_merge AS m FROM canonical_commit WHERE sha = ?').get(bbSha(0x104)) as { m: number };
    expect(merge.m).toBe(1);
  });

  it('stores both pull requests with merge info, reviews and comments', () => {
    const prs = h.handle.sqlite.prepare('SELECT number, state, author_login AS author, merged_at IS NOT NULL AS merged FROM pull_request ORDER BY number').all();
    expect(prs).toEqual([
      { number: 1, state: 'merged', author: BB_LOGIN, merged: 1 },
      { number: 2, state: 'open', author: BB_OTHER.nickname, merged: 0 },
    ]);
    const reviews = h.handle.sqlite
      .prepare('SELECT p.number, r.reviewer_login AS reviewer FROM review r JOIN pull_request p ON p.canonical_pull_request_id = r.canonical_pull_request_id ORDER BY p.number')
      .all();
    expect(reviews).toEqual([
      { number: 1, reviewer: BB_OTHER.nickname },
      { number: 2, reviewer: BB_LOGIN },
    ]);
    const comments = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM review_comment').get() as { n: number };
    expect(comments.n).toBeGreaterThan(0);
  });

  it('serves a dashboard for the year with commits counted and the date-kind caveat shown', async () => {
    const res = await h.get('/api/dashboard?year=2026', cookie);
    expect(res.status).toBe(200);
    const view = (await res.json()) as { kpis: Array<{ id: string; state: { kind: string; value?: number } }>; dateKindCaveat: { count: number } | null };
    const commits = view.kpis.find((k) => k.id === 'commits');
    expect(commits?.state.kind).toBe('value');
    expect(commits?.state.value).toBeGreaterThan(0);
    expect(view.dateKindCaveat?.count).toBeGreaterThan(0);
  });

  it('lists pull requests in all four states', () => {
    const listings = server.calls.filter((c) => c.path.endsWith('/pullrequests'));
    expect(listings.length).toBeGreaterThan(0);
    for (const l of listings) expect(l.query.filter(([k]) => k === 'state').map(([, v]) => v).sort()).toEqual(['DECLINED', 'MERGED', 'OPEN', 'SUPERSEDED']);
  });

  it('only reads: every request is a GET on the Bitbucket API', () => {
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r.method).toBe('GET');
      expect(new URL(r.url).origin).toBe(BB_API);
    }
    expect(server.calls.every((c) => c.status === 200)).toBe(true);
  });

  it('sends the token only as HTTP Basic credentials with the username: never in a URL, a body or a log line', () => {
    const basic = `Basic ${Buffer.from(`${BB_USERNAME}:${world.token}`).toString('base64')}`;
    expect(requests.every((r) => r.authorization === basic)).toBe(true);
    for (const r of requests) {
      expect(r.url.includes(world.token)).toBe(false);
      expect(r.bodyText ?? '').toBe('');
    }
    expect(h.logs.length).toBeGreaterThan(0);
    expect(h.logs.filter((line) => line.includes(world.token) || line.includes(basic.slice(6)))).toEqual([]);
  });

  it('a re-run keeps the same review keys and counts', async () => {
    const reviews = () => h.handle.sqlite.prepare('SELECT id, canonical_pull_request_id AS pr, reviewer_login AS reviewer FROM review ORDER BY id').all();
    const counts = () => h.handle.sqlite.prepare('SELECT (SELECT COUNT(*) FROM review) AS reviews, (SELECT COUNT(*) FROM review_comment) AS comments, (SELECT COUNT(*) FROM pull_request) AS prs').get();
    const [before, countsBefore] = [reviews(), counts()];
    const res = await h.post(`/api/connections/${connection.id}/sync`, {}, cookie);
    expect(res.status).toBe(202);
    await h.engine.settled();
    expect(reviews()).toEqual(before);
    expect(counts()).toEqual(countsBefore);
  });

  it('lists the line-stats opt-in with its cost, and enabling it requests a sync that collects line stats', async () => {
    const res = await h.get(`/api/connections/${connection.id}/opt-ins`, cookie);
    expect(res.status).toBe(200);
    const { optIns } = (await res.json()) as { optIns: Array<{ capability: string; enabled: boolean; requestsPerItem: number; requestsPerHour: number; pendingItems: number; estimatedHours: number }> };
    expect(optIns).toHaveLength(1);
    const [stats] = optIns;
    expect(stats).toMatchObject({ capability: 'commitStats', enabled: false, requestsPerItem: 1, requestsPerHour: 800 });
    // The viewer's three non-merge commits wait for line stats: ceil(3 * 1 / 800 * 10) / 10 hours.
    expect(stats).toMatchObject({ pendingItems: 3, estimatedHours: 0.1 });
    const put = await h.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    expect(put.status).toBe(200);
    await h.engine.settled();
    const after = (await (await h.get(`/api/connections/${connection.id}/opt-ins`, cookie)).json()) as { optIns: Array<{ enabled: boolean; pendingItems: number }> };
    expect(after.optIns[0]).toMatchObject({ enabled: true, pendingItems: 0 });
    expect(server.calls.some((c) => c.path.includes('/diffstat/'))).toBe(true);
  });
});
