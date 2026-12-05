// Line stats behind the opt-in: off by default (no diffstat request in the initial run), and once enabled over the API
// a follow-up sync reads one diffstat per commit, sums its entries into the commit's line counts and skips merges.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BB_MERGE_SHA, BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bbSha, bitbucketWorld, type BbWorldServer } from './fixtures/index.js';
import { createE2eHarness, type E2eConnectionView, type E2eHarness } from './harness.js';

describe('Bitbucket line stats opt-in', () => {
  const world = bbMainWorld();
  let server: BbWorldServer;
  let h: E2eHarness;
  let cookie: string;
  let connection: E2eConnectionView;
  let diffstatsBefore: number;
  let pendingBefore: unknown;
  let linesBefore: unknown;

  beforeAll(async () => {
    server = bitbucketWorld(world);
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
    diffstatsBefore = server.calls.filter((c) => c.path.includes('/diffstat/')).length;
    pendingBefore = ((await (await h.get(`/api/connections/${connection.id}/opt-ins`, cookie)).json()) as { optIns: Array<{ pendingItems: number }> }).optIns[0]?.pendingItems;
    const dash = (await (await h.get('/api/dashboard?year=2026', cookie)).json()) as { kpis: Array<{ id: string; state: unknown }> };
    linesBefore = dash.kpis.find((k) => k.id === 'lines_changed')?.state;
    const put = await h.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    if (put.status !== 200) throw new Error(`opt-in failed: ${put.status}`);
    await h.engine.settled();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('reads no diffstat while the opt-in is off, and counts the attributed non-merge commits as pending', () => {
    expect(diffstatsBefore).toBe(0);
    expect(pendingBefore).toBe(3);
  });

  it('shows the lines tile as not collected, with a call to action, while the opt-in is off', () => {
    expect(linesBefore).toMatchObject({ kind: 'not_collected', cta: { label: expect.any(String), href: expect.any(String) } });
  });

  it('runs commit.stats jobs once enabled and they all succeed', () => {
    const sync = h.engine.view({ connectionId: connection.id });
    const stats = sync.jobs.filter((j) => j.type === 'commit.stats');
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.every((j) => j.state === 'succeeded')).toBe(true);
    expect(h.unmatched).toEqual([]);
  });

  it('requests one diffstat per non-merge commit of the viewer and none for the merge', () => {
    const paths = server.calls.filter((c) => c.path.includes('/diffstat/')).map((c) => c.path.split('/').at(-1));
    expect([...new Set(paths)].sort()).toEqual([0x101, 0x102, 0x103].map(bbSha));
    expect(paths).not.toContain(BB_MERGE_SHA);
  });

  it('stores the summed diffstat lines on each commit', () => {
    const rows = h.handle.sqlite
      .prepare('SELECT sha, lines_status AS status, additions AS a, deletions AS d FROM commit_observation ORDER BY sha')
      .all() as Array<{ sha: string; status: string; a: number | null; d: number | null }>;
    const bySha = new Map(rows.map((r) => [r.sha, r]));
    expect(bySha.get(bbSha(0x101))).toMatchObject({ status: 'available', a: 10, d: 0 });
    expect(bySha.get(bbSha(0x102))).toMatchObject({ status: 'available', a: 5, d: 3 });
    expect(bySha.get(bbSha(0x103))).toMatchObject({ status: 'available', a: 4, d: 0 });
    expect(bySha.get(BB_MERGE_SHA)?.status).not.toBe('available');
  });
});
