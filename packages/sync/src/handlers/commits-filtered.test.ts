// repo.commits filtered mode (§12.4, OQ-GH5 fallback): the switch at the yearly threshold, routine and targeted
// filtered walks, the weekly re-walk's reachability, and the exit when the repository stops being eligible. The fake's
// account filter matches the account's own commits and its verified emails; it says nothing about how a real provider
// resolves authors. Synthetic data only.
import { ProviderFailure, type CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';
import { authorFilterHash } from './commits-filtered.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const DAY = 86_400_000;
const ME = 'ext-k1';
const OTHER = 'ext-other';
const HASH = authorFilterHash(ME);
/** rangeStart (2025-01-01, the fake clock starts 2026-06-01, UTC developer) minus 30 days. */
const LOWER_BOUND = '2024-12-02T00:00:00.000Z';
const FILTERED = { semantics: { branchExclude: true, authorFilteredWalk: true } };

/** A commit dated `iso` (author and committer). */
function dated(n: number, parents: number[], authorId: string, iso: string, email?: string): CommitDTO {
  const c = commit(n, parents, authorId);
  return {
    ...c,
    author: { ...c.author, ...(email !== undefined ? { email } : {}) },
    authorDate: { status: 'available', value: iso },
    committerDate: { status: 'available', value: iso },
    providerDate: iso,
  } as CommitDTO;
}

/** A linear history 1 ← … ← n alternating authors: odd commits are the developer's, even ones another account's. */
function history(n: number): CommitDTO[] {
  return Array.from({ length: n }, (_, i) => commit(i + 1, i === 0 ? [] : [i], (i + 1) % 2 === 1 ? ME : OTHER));
}

interface Graph {
  branches: Array<{ name: string; tipSha: CommitDTO['sha'] }>;
  commits: CommitDTO[];
}

function setup(graph: Graph, capabilities: unknown = FILTERED, threshold = 3): Harness {
  const x = createHarness(
    { repos: [repo(1)], capabilities, commitQueries: [], graphs: new Map([['r1', graph]]) },
    { commitWalk: { filteredThresholdPerYear: threshold } },
  );
  x.addConnection('k1');
  return x;
}

async function run(x: Harness): Promise<void> {
  x.engine.start();
  x.engine.requestSync('k1', 'manual');
  await x.engine.settled();
}

const graphOf = (x: Harness): Graph => x.script.graphs?.get('r1') as Graph;
const queries = (x: Harness) => x.script.commitQueries ?? [];
const filteredQueries = (x: Harness) => queries(x).filter((q) => q.authorFilter !== undefined);

const sql = <T>(x: Harness, q: string, ...args: unknown[]): T[] => x.handle.sqlite.prepare(q).all(...args) as T[];

const commitsCheckpoint = (x: Harness) =>
  sql<{ author_filter_hash: string | null; last_reconciled_at: string | null }>(
    x,
    "SELECT author_filter_hash, last_reconciled_at FROM sync_checkpoint WHERE stream = 'commits' AND repository_id IS NOT NULL",
  )[0];

const branchCheckpoint = (x: Harness, name: string) =>
  sql<{ author_filter_hash: string | null; query_hash: string; last_tip_sha: string | null; incomplete_runs: number }>(
    x,
    'SELECT author_filter_hash, query_hash, last_tip_sha, incomplete_runs FROM sync_checkpoint WHERE stream = ?',
    `commits@${name}`,
  )[0];

const filteredIssue = (x: Harness) =>
  sql<{ stream: string; repository_id: string | null; resolved_at: string | null }>(
    x,
    "SELECT stream, repository_id, resolved_at FROM sync_issue WHERE code = 'filtered_mode'",
  );

const openIssues = (x: Harness, code: string) =>
  sql<{ n: number }>(x, 'SELECT COUNT(*) AS n FROM sync_issue WHERE code = ? AND resolved_at IS NULL', code)[0]?.n;

const observed = (x: Harness): string[] =>
  sql<{ sha: string }>(x, 'SELECT sha FROM commit_observation ORDER BY sha').map((r) => r.sha);

const attributed = (x: Harness): number => sql<{ n: number }>(x, 'SELECT COUNT(*) AS n FROM commit_attribution')[0]?.n ?? 0;

const flags = (x: Harness, n: number) =>
  sql<{ reachable: number; on_default_branch: number }>(
    x,
    'SELECT reachable, on_default_branch FROM repo_seen_sha WHERE sha = ?',
    sha(n),
  )[0];

/** repo.commits jobs enqueued outside a run (by reattribute). */
const detachedWalks = (x: Harness): number =>
  sql<{ n: number }>(x, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'repo.commits' AND run_id IS NULL")[0]?.n ?? 0;

function confirmEmail(x: Harness, email: string, source: 'manual' | 'provider_email_api', connectionId: string | null): void {
  x.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at, connection_id)
       VALUES (?, 'dev-1', 'email', ?, 'confirmed', ?, '2026-01-01T00:00:00.000Z', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(`alias-${email}`, email, source, connectionId);
}

describe('repo.commits filtered mode', () => {
  it('switches at the threshold: filtered walk from rangeStart - 30 d, hash, filtered_mode, direct observations', async () => {
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) });
    await run(h);
    // Two graph pages (4 stored rows > 3) and then one filtered walk of main; no unfiltered observation pass.
    expect(queries(h)).toEqual([
      { ref: 'main', fields: 'graph' },
      { ref: 'main', fields: 'full', since: LOWER_BOUND, authorFilter: { externalUserId: ME } },
    ]);
    expect(commitsCheckpoint(h)).toMatchObject({ author_filter_hash: HASH });
    expect(commitsCheckpoint(h)?.last_reconciled_at).not.toBeNull();
    expect(branchCheckpoint(h, 'main')).toMatchObject({
      author_filter_hash: HASH,
      query_hash: `filtered:${sha(10)}:${LOWER_BOUND}`,
      last_tip_sha: sha(10),
      incomplete_runs: 0,
    });
    expect(filteredIssue(h)).toHaveLength(1);
    expect(filteredIssue(h)[0]).toMatchObject({ stream: 'commits', resolved_at: null });
    expect(filteredIssue(h)[0]?.repository_id).not.toBeNull();
    // The developer's five commits are observed and attributed; nothing else is.
    expect(observed(h)).toEqual([1, 3, 5, 7, 9].map(sha));
    expect(attributed(h)).toBe(5);
    // The first filtered run is a re-walk: in-window rows the filtered walk did not return lose their flags.
    expect(flags(h, 9)).toEqual({ reachable: 1, on_default_branch: 1 });
    expect(flags(h, 10)).toEqual({ reachable: 0, on_default_branch: 0 });
    expect(openIssues(h, 'walk_not_converging')).toBe(0);
    const outcome = sql<{ outcome: string }>(h, 'SELECT outcome FROM sync_run ORDER BY started_at DESC LIMIT 1')[0];
    expect(outcome?.outcome).toBe('ok');
  });

  it('a routine run walks from the branch high watermark - 30 d and skips unchanged tips', async () => {
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) });
    await run(h);
    const before = filteredQueries(h).length;
    h.clock.advance(DAY);
    await run(h);
    // Unchanged tip, re-walk not due: no request.
    expect(filteredQueries(h)).toHaveLength(before);

    const g = graphOf(h);
    g.commits.push(dated(11, [10], ME, '2026-06-02T00:00:00.000Z'));
    g.branches = [{ name: 'main', tipSha: sha(11) }];
    h.clock.advance(DAY);
    await run(h);
    // The branch completed on 2026-06-01: since = 2026-05-02.
    expect(filteredQueries(h).slice(before)).toEqual([
      { ref: 'main', fields: 'full', since: '2026-05-02T00:00:00.000Z', authorFilter: { externalUserId: ME } },
    ]);
    expect(observed(h)).toContain(sha(11));
    expect(flags(h, 11)).toEqual({ reachable: 1, on_default_branch: 1 });
    expect(branchCheckpoint(h, 'main')?.last_tip_sha).toBe(sha(11));
    expect(filteredIssue(h).filter((i) => i.resolved_at === null)).toHaveLength(1);
  });

  it('only the weekly re-walk clears reachability of rows no branch returns any more', async () => {
    const commits = [...history(10), commit(12, [9], ME)];
    h = setup({
      branches: [
        { name: 'main', tipSha: sha(10) },
        { name: 'feat', tipSha: sha(12) },
      ],
      commits,
    });
    await run(h);
    expect(filteredQueries(h).map((q) => q.ref)).toEqual(['main', 'feat']);
    expect(flags(h, 12)).toEqual({ reachable: 1, on_default_branch: 0 });
    expect(flags(h, 9)).toEqual({ reachable: 1, on_default_branch: 1 });

    // feat is deleted. A routine run never clears flags.
    graphOf(h).branches = [{ name: 'main', tipSha: sha(10) }];
    h.clock.advance(DAY);
    await run(h);
    expect(branchCheckpoint(h, 'feat')).toBeUndefined();
    expect(flags(h, 12)).toEqual({ reachable: 1, on_default_branch: 0 });
    const reconciled = commitsCheckpoint(h)?.last_reconciled_at;

    // Seven days after the last re-walk: every branch from rangeStart - 30 d, unchanged tips included.
    h.clock.advance(7 * DAY);
    const before = filteredQueries(h).length;
    await run(h);
    expect(filteredQueries(h).slice(before)).toEqual([
      { ref: 'main', fields: 'full', since: LOWER_BOUND, authorFilter: { externalUserId: ME } },
    ]);
    expect(flags(h, 12)).toEqual({ reachable: 0, on_default_branch: 0 });
    expect(flags(h, 9)).toEqual({ reachable: 1, on_default_branch: 1 });
    expect(commitsCheckpoint(h)?.last_reconciled_at).not.toBe(reconciled);
  });

  it('a stale filter hash gets a targeted re-walk, from reattribute and from the run itself', async () => {
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) });
    await run(h);
    const before = filteredQueries(h).length;
    h.handle.sqlite.prepare("UPDATE sync_checkpoint SET author_filter_hash = 'stale' WHERE repository_id IS NOT NULL").run();
    h.clock.advance(DAY);
    h.engine.reattribute();
    expect(commitsCheckpoint(h)?.author_filter_hash).toBe(HASH);
    expect(detachedWalks(h)).toBe(1);
    await h.engine.settled();
    // The branch was walked under the old hash: from rangeStart - 30 d although its tip is unchanged.
    expect(filteredQueries(h).slice(before)).toEqual([
      { ref: 'main', fields: 'full', since: LOWER_BOUND, authorFilter: { externalUserId: ME } },
    ]);
    expect(branchCheckpoint(h, 'main')?.author_filter_hash).toBe(HASH);

    // The same through a run (no reattribute in between).
    h.handle.sqlite.prepare("UPDATE sync_checkpoint SET author_filter_hash = 'stale' WHERE repository_id IS NOT NULL").run();
    h.clock.advance(DAY);
    await run(h);
    expect(filteredQueries(h).slice(before + 1)).toEqual([
      { ref: 'main', fields: 'full', since: LOWER_BOUND, authorFilter: { externalUserId: ME } },
    ]);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBe(HASH);
    // A consistent hash: reattribute enqueues nothing.
    h.engine.reattribute();
    expect(detachedWalks(h)).toBe(1);

    // An excluded repository records the new hash but is not walked.
    h.handle.sqlite.prepare('UPDATE repository SET excluded_by_user = 1').run();
    h.handle.sqlite.prepare("UPDATE sync_checkpoint SET author_filter_hash = 'stale' WHERE repository_id IS NOT NULL").run();
    h.engine.reattribute();
    expect(commitsCheckpoint(h)?.author_filter_hash).toBe(HASH);
    expect(detachedWalks(h)).toBe(1);
  });

  it('the weekly re-walk waits for a complete branch listing', async () => {
    const commits = [...history(10), commit(12, [9], ME)];
    h = setup({
      branches: [
        { name: 'main', tipSha: sha(10) },
        { name: 'feat', tipSha: sha(12) },
      ],
      commits,
    });
    await run(h);
    const reconciled = commitsCheckpoint(h)?.last_reconciled_at;
    // feat is gone, but the listing is partial (only its first page, main, arrives).
    graphOf(h).branches = [
      { name: 'main', tipSha: sha(11) },
      { name: 'other', tipSha: sha(10) },
    ];
    graphOf(h).commits.push(dated(11, [10], ME, '2026-06-05T00:00:00.000Z'));
    h.script.partialBranches = new Set(['r1']);
    h.clock.advance(8 * DAY);
    const before = filteredQueries(h).length;
    await run(h);
    // A routine walk of the changed main only; nothing is cleared, the re-walk stays due.
    expect(filteredQueries(h).slice(before)).toEqual([
      { ref: 'main', fields: 'full', since: '2026-05-02T00:00:00.000Z', authorFilter: { externalUserId: ME } },
    ]);
    expect(flags(h, 12)).toEqual({ reachable: 1, on_default_branch: 0 });
    expect(commitsCheckpoint(h)?.last_reconciled_at).toBe(reconciled);
    const outcome = sql<{ outcome: string }>(h, 'SELECT outcome FROM sync_run ORDER BY started_at DESC LIMIT 1')[0];
    expect(outcome?.outcome).toBe('partial');

    // The listing completes: the due re-walk runs and clears what no branch returns.
    h.script.partialBranches = new Set();
    graphOf(h).branches = [{ name: 'main', tipSha: sha(11) }];
    h.clock.advance(DAY);
    await run(h);
    expect(filteredQueries(h).slice(before + 1)).toEqual([
      { ref: 'main', fields: 'full', since: LOWER_BOUND, authorFilter: { externalUserId: ME } },
    ]);
    expect(flags(h, 12)).toEqual({ reachable: 0, on_default_branch: 0 });
    expect(flags(h, 11)).toEqual({ reachable: 1, on_default_branch: 1 });
    expect(commitsCheckpoint(h)?.last_reconciled_at).not.toBe(reconciled);
  });

  it('a routine walk resumes its cursor; a stale cursor restarts the branch walk', async () => {
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) });
    await run(h);
    // A new tip with three recent commits of the developer: two pages under the routine since.
    const g = graphOf(h);
    g.commits.push(
      dated(11, [10], ME, '2026-06-02T00:00:00.000Z'),
      dated(12, [11], ME, '2026-06-02T01:00:00.000Z'),
      dated(13, [12], ME, '2026-06-02T02:00:00.000Z'),
    );
    g.branches = [{ name: 'main', tipSha: sha(13) }];
    // The second page fails for good once: the job fails with the first page's cursor checkpointed.
    let failOnce = true;
    h.script.beforeCommitsPage = (q) => {
      if (q.fields !== 'full' || q.page !== 1 || !failOnce) return;
      failOnce = false;
      throw new ProviderFailure({ kind: 'Forbidden', cause: 'org_policy' });
    };
    h.clock.advance(DAY);
    const before = filteredQueries(h).length;
    await run(h);
    expect(sql(h, "SELECT cursor FROM sync_checkpoint WHERE stream = 'commits@main'")).toEqual([{ cursor: '2' }]);
    await run(h);
    const since = '2026-05-02T00:00:00.000Z';
    expect(filteredQueries(h).slice(before)).toEqual([
      { ref: 'main', fields: 'full', since, authorFilter: { externalUserId: ME } },
      { ref: 'main', fields: 'full', since, authorFilter: { externalUserId: ME }, cursor: '2' },
    ]);
    expect(observed(h)).toEqual(expect.arrayContaining([11, 12, 13].map(sha)));
    expect(branchCheckpoint(h, 'main')?.last_tip_sha).toBe(sha(13));

    // A stale cursor: the branch walk starts over from its first page.
    g.commits.push(dated(14, [13], ME, '2026-06-04T00:00:00.000Z'), dated(15, [14], ME, '2026-06-04T01:00:00.000Z'));
    g.branches = [{ name: 'main', tipSha: sha(15) }];
    h.handle.sqlite.prepare("UPDATE sync_checkpoint SET cursor = '2', query_hash = ? WHERE stream = 'commits@main'").run(
      `filtered:${sha(15)}:2026-05-03T00:00:00.000Z`,
    );
    h.script.staleCursors = true;
    h.clock.advance(DAY);
    const mid = filteredQueries(h).length;
    await run(h);
    expect(filteredQueries(h).slice(mid).map((q) => q.cursor ?? null)).toEqual(['2', null]);
    expect(observed(h)).toEqual(expect.arrayContaining([14, 15].map(sha)));
    expect(branchCheckpoint(h, 'main')).toMatchObject({ last_tip_sha: sha(15), incomplete_runs: 0 });
  });

  it('confirming an unlinked email exits filtered mode; the next run walks unfiltered and observes its commits', async () => {
    const commits = history(10);
    commits[1] = dated(2, [1], OTHER, '2026-01-03T00:00:00.000Z', 'Pair@Example.test');
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits });
    await run(h);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBe(HASH);
    expect(observed(h)).not.toContain(sha(2));

    // The account's own provider-reported email keeps the repository eligible.
    h.handle.sqlite.prepare("UPDATE identity_alias SET status = 'confirmed' WHERE source = 'provider_email_api'").run();
    h.engine.reattribute();
    expect(commitsCheckpoint(h)?.author_filter_hash).toBe(HASH);
    expect(detachedWalks(h)).toBe(0);

    confirmEmail(h, 'pair@example.test', 'manual', null);
    h.engine.reattribute();
    expect(commitsCheckpoint(h)).toMatchObject({ author_filter_hash: null, last_reconciled_at: null });
    expect(branchCheckpoint(h, 'main')).toBeUndefined();
    expect(filteredIssue(h)[0]?.resolved_at).not.toBeNull();

    const before = queries(h).length;
    h.clock.advance(DAY);
    await run(h);
    // Unfiltered: the graph walk from the tip (no switch, the repository is not eligible) and the observation pass.
    expect(queries(h).slice(before).filter((q) => q.authorFilter !== undefined)).toEqual([]);
    expect(queries(h)[before]).toEqual({ ref: 'main', fields: 'graph' });
    expect(branchCheckpoint(h, 'main')).toMatchObject({ author_filter_hash: null, query_hash: `graph:${sha(10)}` });
    expect(observed(h)).toEqual([1, 2, 3, 5, 7, 9].map(sha));
    expect(commitsCheckpoint(h)?.author_filter_hash).toBeNull();
    expect(filteredIssue(h).filter((i) => i.resolved_at === null)).toEqual([]);
    // Reachability is the graph walk's again.
    expect(flags(h, 10)).toEqual({ reachable: 1, on_default_branch: 1 });
  });

  it('a run of a filtered repository that became ineligible exits by itself', async () => {
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) });
    await run(h);
    confirmEmail(h, 'pair@example.test', 'manual', null);
    const before = queries(h).length;
    h.clock.advance(DAY);
    await run(h);
    expect(queries(h).slice(before).filter((q) => q.authorFilter !== undefined)).toEqual([]);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBeNull();
    expect(filteredIssue(h)[0]?.resolved_at).not.toBeNull();
    expect(branchCheckpoint(h, 'main')).toMatchObject({ query_hash: `graph:${sha(10)}`, incomplete_runs: 0 });
  });

  it('an ineligible repository never switches, whatever its volume', async () => {
    // Semantics without authorFilteredWalk.
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) }, { semantics: { branchExclude: true } }, 1);
    await run(h);
    expect(filteredQueries(h)).toEqual([]);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBeNull();
    expect(filteredIssue(h)).toEqual([]);
    expect(branchCheckpoint(h, 'main')).toMatchObject({ query_hash: `graph:${sha(10)}`, incomplete_runs: 0 });
    await h.engine.stop();
    h.close();

    // Eligible semantics, but a confirmed email the account filter cannot cover.
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) }, FILTERED, 1);
    confirmEmail(h, 'pair@example.test', 'manual', null);
    await run(h);
    expect(filteredQueries(h)).toEqual([]);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBeNull();
    expect(filteredIssue(h)).toEqual([]);
    expect(observed(h)).toEqual([1, 3, 5, 7, 9].map(sha));
    await h.engine.stop();
    h.close();

    // Eligible, but under the threshold.
    h = setup({ branches: [{ name: 'main', tipSha: sha(10) }], commits: history(10) }, FILTERED, 10);
    await run(h);
    expect(filteredQueries(h)).toEqual([]);
    expect(commitsCheckpoint(h)?.author_filter_hash).toBeNull();
  });
});
