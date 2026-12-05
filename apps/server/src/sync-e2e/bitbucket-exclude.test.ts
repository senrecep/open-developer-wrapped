// Branch exclude through the server against Bitbucket's `include`/`exclude` commit walk, on the P2-A2 worlds of
// packages/sync/src/handlers/commits-exclude.test.ts (boundary K = 2, two commits a walk page). main: 1 ← 2 ← 3 ← 4
// (old) ← 5 ← 6 (new). Case A: branch `old` at 2. Case B: `fork` = 2 ← 8 ← 9 ← 10.
//
// Bitbucket commits carry no committer date (their one date is of unknown kind), so the walk boundary keys off that
// provider date. main's walk stops at its boundary (3), so in both cases the excluded stream ends with a pending SHA
// and the branch is re-walked with `include=<branch>` only (§12.4 step 3, rev4): every commit closed, no missing
// parent, checkpoints idle, and an interrupted branch walk completing on the next sync.
import { HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbExcludeWorld, bbSha, bitbucketWorld, type BbWorld, type BbWorldServer } from './fixtures/index.js';
import { createE2eHarness, type E2eConnectionView, type E2eHarness } from './harness.js';

let h: E2eHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The graph walks (no `fields`-free detail reads) of one branch: include/exclude/page, in request order. */
function walks(server: BbWorldServer, branch: string): Array<{ include: string[]; exclude: string[]; page?: string }> {
  return server.calls
    .filter((c) => c.path.endsWith('/commits') && c.query.some(([k, v]) => k === 'include' && v === branch))
    .map((c) => {
      const page = c.query.find(([k]) => k === 'page')?.[1];
      return { include: c.query.filter(([k]) => k === 'include').map(([, v]) => v), exclude: c.query.filter(([k]) => k === 'exclude').map(([, v]) => v), ...(page !== undefined ? { page } : {}) };
    });
}

function checkpoint(x: E2eHarness, stream: string) {
  return x.handle.sqlite.prepare('SELECT walk_mode, status, cursor FROM sync_checkpoint WHERE stream = ? AND repository_id IS NOT NULL').get(stream) as
    | { walk_mode: string | null; status: string; cursor: string | null }
    | undefined;
}

/** Observed SHAs dated inside the range (from 2025). */
const inRange = (x: E2eHarness) =>
  new Set((x.handle.sqlite.prepare("SELECT DISTINCT sha FROM commit_observation WHERE provider_date >= '2025-01-01'").all() as Array<{ sha: string }>).map((r) => r.sha));
const closed = (x: E2eHarness) => new Set((x.handle.sqlite.prepare('SELECT sha FROM repo_seen_sha WHERE closed = 1').all() as Array<{ sha: string }>).map((r) => r.sha));
const missingParents = (x: E2eHarness) => (x.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'missing_parent' AND resolved_at IS NULL").get() as { n: number }).n;

async function start(world: BbWorld, server: BbWorldServer): Promise<{ h: E2eHarness; cookie: string; connection: E2eConnectionView }> {
  const x = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler], boundaryK: 2 });
  h = x;
  const cookie = await x.signIn();
  const connection = await x.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
  await x.engine.settled();
  return { h: x, cookie, connection };
}

async function syncAgain(x: E2eHarness, cookie: string, id: string): Promise<void> {
  const res = await x.post(`/api/connections/${id}/sync`, {}, cookie);
  expect([200, 202]).toContain(res.status);
  await x.engine.settled();
}

describe('Bitbucket commit walk with branch exclude', () => {
  it('case A: a branch whose tip lies in main history closes everything with no missing parent', async () => {
    const world = bbExcludeWorld('A');
    const server = bitbucketWorld(world);
    const { h: x, cookie, connection } = await start(world, server);
    expect(x.unmatched).toEqual([]);
    for (const w of walks(server, 'old')) expect(w.include).toEqual(['old']);
    expect(walks(server, 'old').filter((w) => w.page === undefined)[0]?.exclude ?? ['main']).toEqual(['main']);
    expect(closed(x)).toEqual(new Set([1, 2, 3, 4, 5, 6].map(bbSha)));
    expect(inRange(x)).toEqual(new Set([5, 6].map(bbSha)));
    expect(missingParents(x)).toBe(0);
    expect(checkpoint(x, 'commits@main')).toMatchObject({ walk_mode: 'default', status: 'idle', cursor: null });
    expect(checkpoint(x, 'commits@old')).toMatchObject({ walk_mode: 'include_only', status: 'idle', cursor: null });
    // main's walk stops at its boundary: 2 and 1 are read only by the include-only re-walk of `old`.
    expect(walks(server, 'main').every((w) => w.exclude.length === 0)).toBe(true);
    expect(walks(server, 'old').some((w) => w.exclude.length === 0)).toBe(true);
    const before = walks(server, 'old').length;
    await syncAgain(x, cookie, connection.id);
    expect(walks(server, 'old').length).toBe(before);
    expect(x.engine.view({ connectionId: connection.id }).jobs.filter((j) => j.state !== 'succeeded')).toEqual([]);
  });

  it('case B: a fork walks with exclude=main first; an interrupted fork walk completes on the next sync', async () => {
    const world = bbExcludeWorld('B');
    const server = bitbucketWorld(world);
    let failOnce = true;
    server.intercept = (path, url) => {
      if (!failOnce || !path.endsWith('/commits') || url.searchParams.getAll('include')[0] !== 'fork' || !url.searchParams.has('page')) return undefined;
      failOnce = false;
      return HttpResponse.json({ type: 'error', error: { message: 'Forbidden' } }, { status: 403 });
    };
    const { h: x, cookie, connection } = await start(world, server);
    expect(x.unmatched).toEqual([]);
    expect(failOnce).toBe(false);
    expect(walks(server, 'fork')[0]).toEqual({ include: ['fork'], exclude: ['main'] });
    await syncAgain(x, cookie, connection.id);
    expect(checkpoint(x, 'commits@fork')).toMatchObject({ walk_mode: 'include_only', status: 'idle', cursor: null });
    expect(walks(server, 'fork').some((w) => w.exclude.length === 0)).toBe(true);
    expect(missingParents(x)).toBe(0);
    expect(closed(x)).toEqual(new Set([1, 2, 3, 4, 5, 6, 8, 9, 10].map(bbSha)));
    expect(inRange(x)).toEqual(new Set([5, 6, 8, 9, 10].map(bbSha)));
  });
});
