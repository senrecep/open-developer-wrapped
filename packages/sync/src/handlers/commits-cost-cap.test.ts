// §9.5 client-side cost cap: providers whose commit walks have no server-side bound declare
// `semantics.walkCostCap`; a run fetches at most that many graph-walk pages per repository, checkpoints the cursor
// and resumes on the next run. Synthetic data only.
import type { CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { INCOMPLETE_RUN_LIMIT } from './commits.js';
import { commit, createHarness, repo, sha, type EngineOptions, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

/** Semantics of a provider with branch exclude and a client-side cost cap (no server-side bound on commit walks). */
const capped = (defaultMaxPages: number) => ({ semantics: { branchExclude: true, walkCostCap: { defaultMaxPages } } });

/** A linear history 1 ← 2 ← … ← n; the fake serves two commits per page, newest first. */
function linear(n: number): CommitDTO[] {
  return Array.from({ length: n }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'ext-k1'));
}

function setup(
  branches: Array<{ name: string; tip: number }>,
  commits: CommitDTO[],
  caps: unknown,
  commitWalk: EngineOptions['commitWalk'] = {},
): Harness {
  const x = createHarness(
    {
      repos: [repo(1)],
      capabilities: caps,
      commitQueries: [],
      graphs: new Map([['r1', { branches: branches.map((b) => ({ name: b.name, tipSha: sha(b.tip) })), commits }]]),
    },
    { commitWalk },
  );
  x.addConnection('k1');
  return x;
}

async function run(x: Harness): Promise<void> {
  x.engine.start();
  x.engine.requestSync('k1', 'manual');
  await x.engine.settled();
}

const graphQueries = (x: Harness, ref?: string) =>
  (x.script.commitQueries ?? []).filter((q) => q.fields === 'graph' && (ref === undefined || q.ref === ref));

const checkpoint = (x: Harness, stream: string) =>
  x.handle.sqlite
    .prepare('SELECT cursor, status, restart_count, incomplete_runs FROM sync_checkpoint WHERE stream = ? AND repository_id IS NOT NULL')
    .get(stream) as { cursor: string | null; status: string; restart_count: number; incomplete_runs: number } | undefined;

const issues = (x: Harness, code: string) =>
  x.handle.sqlite
    .prepare('SELECT stream, repository_id, detail_json, resolved_at FROM sync_issue WHERE code = ? ORDER BY first_seen_at')
    .all(code) as Array<{ stream: string; repository_id: string | null; detail_json: string; resolved_at: string | null }>;

const openCount = (x: Harness, code: string) => issues(x, code).filter((i) => i.resolved_at === null).length;

const seenCount = (x: Harness) => (x.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha').get() as { n: number }).n;

const closedCount = (x: Harness) =>
  (x.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha WHERE closed = 1').get() as { n: number }).n;

describe('repo.commits cost cap (§9.5)', () => {
  it('a 5-page history under a 2-page cap raises heuristic_stop, keeps the cursor, completes later and resolves it', async () => {
    h = setup([{ name: 'main', tip: 10 }], linear(10), capped(2));
    await run(h);
    expect(graphQueries(h)).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(seenCount(h)).toBe(4);
    expect(closedCount(h)).toBe(0);
    // The capped stream has not ended: the cursor stays, no restart, no missing_parent.
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: '4', status: 'in_progress', restart_count: 0, incomplete_runs: 1 });
    expect(openCount(h, 'missing_parent')).toBe(0);
    const stop = issues(h, 'heuristic_stop');
    expect(stop).toHaveLength(1);
    expect(stop[0]).toMatchObject({ stream: 'commits', resolved_at: null });
    expect(stop[0]?.repository_id).not.toBeNull();
    expect(JSON.parse(stop[0]!.detail_json)).toEqual({ pagesUsed: 2 });
    // Capped: reachability is recomputed as incomplete (rows only gain flags).
    const flags = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha WHERE reachable = 1').get() as { n: number };
    expect(flags.n).toBe(4);
    const runOutcome = h.handle.sqlite.prepare('SELECT outcome FROM sync_run ORDER BY started_at DESC LIMIT 1').get() as { outcome: string };
    expect(runOutcome.outcome).toBe('partial');

    await run(h);
    expect(graphQueries(h)).toEqual([
      { ref: 'main', fields: 'graph' },
      { ref: 'main', fields: 'graph', cursor: '4' },
    ]);
    expect(seenCount(h)).toBe(8);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: '8', status: 'in_progress', restart_count: 0, incomplete_runs: 2 });
    expect(openCount(h, 'heuristic_stop')).toBe(1);

    await run(h);
    expect(graphQueries(h)).toHaveLength(3);
    expect(graphQueries(h)[2]).toEqual({ ref: 'main', fields: 'graph', cursor: '8' });
    expect(seenCount(h)).toBe(10);
    expect(closedCount(h)).toBe(10);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle', restart_count: 0, incomplete_runs: 0 });
    expect(openCount(h, 'heuristic_stop')).toBe(0);
    expect(issues(h, 'heuristic_stop')).toHaveLength(1);
    expect(openCount(h, 'missing_parent')).toBe(0);

    // A routine run of the closed walk fetches nothing and raises nothing.
    await run(h);
    expect(graphQueries(h)).toHaveLength(3);
    expect(openCount(h, 'heuristic_stop')).toBe(0);
  });

  it('counts pages across branch walks and skips the branches the budget no longer reaches', async () => {
    // main: 1 ← 2 ← 3 ← 4 (two pages); feat: 4 ← 5 ← 6 (one excluded page).
    h = setup(
      [
        { name: 'main', tip: 4 },
        { name: 'feat', tip: 6 },
      ],
      [...linear(4), commit(5, [4], 'ext-k1'), commit(6, [5], 'ext-k1')],
      capped(2),
    );
    await run(h);
    expect(graphQueries(h)).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ status: 'idle', incomplete_runs: 0 });
    // feat was skipped untouched: no checkpoint, no incomplete count.
    expect(checkpoint(h, 'commits@feat')).toBeUndefined();
    expect(issues(h, 'heuristic_stop').map((i) => JSON.parse(i.detail_json) as unknown)).toEqual([{ pagesUsed: 2 }]);
    expect(openCount(h, 'heuristic_stop')).toBe(1);

    await run(h);
    // main's closed tip costs no page; feat gets the budget.
    expect(graphQueries(h)).toEqual([
      { ref: 'main', fields: 'graph' },
      { ref: 'feat', fields: 'graph', exclude: ['main'] },
    ]);
    expect(checkpoint(h, 'commits@feat')).toMatchObject({ status: 'idle', incomplete_runs: 0 });
    expect(openCount(h, 'heuristic_stop')).toBe(0);
    expect(closedCount(h)).toBe(6);
  });

  it('commitWalk.maxPagesOverride replaces the provider default', async () => {
    h = setup([{ name: 'main', tip: 10 }], linear(10), capped(2), { maxPagesOverride: 5 });
    await run(h);
    expect(graphQueries(h)).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(closedCount(h)).toBe(10);
    expect(issues(h, 'heuristic_stop')).toEqual([]);
    await h.engine.stop();
    h.close();

    h = setup([{ name: 'main', tip: 10 }], linear(10), capped(5), { maxPagesOverride: 1 });
    await run(h);
    expect(seenCount(h)).toBe(2);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: '2', status: 'in_progress' });
    expect(issues(h, 'heuristic_stop').map((i) => JSON.parse(i.detail_json) as unknown)).toEqual([{ pagesUsed: 1 }]);
  });

  it('the override also replaces the engine default of a provider without walkCostCap', async () => {
    h = setup([{ name: 'main', tip: 10 }], linear(10), { semantics: { branchExclude: true } }, { maxPagesOverride: 1 });
    await run(h);
    expect(graphQueries(h)).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(seenCount(h)).toBe(2);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: '2', status: 'in_progress' });
    expect(issues(h, 'heuristic_stop').map((i) => JSON.parse(i.detail_json) as unknown)).toEqual([{ pagesUsed: 1 }]);
  });

  it('a provider without walkCostCap and without override walks a small history in one run', async () => {
    h = setup([{ name: 'main', tip: 10 }], linear(10), { semantics: { branchExclude: true } });
    await run(h);
    expect(graphQueries(h)).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(closedCount(h)).toBe(10);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ status: 'idle', incomplete_runs: 0 });
    expect(issues(h, 'heuristic_stop')).toEqual([]);
  });

  it('a page that spends the last budget unit and ends the stream completes the walk', async () => {
    h = setup([{ name: 'main', tip: 4 }], linear(4), capped(2));
    await run(h);
    expect(closedCount(h)).toBe(4);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle', incomplete_runs: 0 });
    expect(issues(h, 'heuristic_stop')).toEqual([]);
  });

  it('capped runs count as incomplete: walk_not_converging after the limit, both resolved on completion', async () => {
    const pages = INCOMPLETE_RUN_LIMIT + 2;
    h = setup([{ name: 'main', tip: 2 * pages }], linear(2 * pages), capped(1));
    for (let i = 1; i < INCOMPLETE_RUN_LIMIT; i++) await run(h);
    expect(checkpoint(h, 'commits@main')?.incomplete_runs).toBe(INCOMPLETE_RUN_LIMIT - 1);
    expect(openCount(h, 'walk_not_converging')).toBe(0);
    await run(h);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ incomplete_runs: INCOMPLETE_RUN_LIMIT, restart_count: 0 });
    expect(openCount(h, 'walk_not_converging')).toBe(1);
    expect(openCount(h, 'heuristic_stop')).toBe(1);
    // Every run resumed from the previous cursor: no restart from the tip.
    expect(graphQueries(h).map((q) => q.cursor ?? null)).toEqual([null, '2', '4', '6', '8']);
    await run(h);
    await run(h);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ status: 'idle', incomplete_runs: 0, cursor: null });
    expect(closedCount(h)).toBe(2 * pages);
    expect(openCount(h, 'walk_not_converging')).toBe(0);
    expect(openCount(h, 'heuristic_stop')).toBe(0);
  });
});

// F1 (P8 hardening): a capped walk resumes its checkpointed stream even when the branch tip moved between runs; the
// cursor's scope is the branch name (and excluded branch), not the tip SHA. F2: the observation pass shares the run's
// page budget, and own commits it cannot reach under the cap are promoted from their graph rows.
describe('repo.commits cost cap with a moving tip and the observation pass (P8 hardening)', () => {
  const seenShas = (x: Harness) =>
    new Set((x.handle.sqlite.prepare('SELECT sha FROM repo_seen_sha').all() as Array<{ sha: string }>).map((r) => r.sha));

  it('a capped walk keeps making progress while the tip moves before every run, then closes', async () => {
    const commits = linear(20);
    h = setup([{ name: 'main', tip: 20 }], commits, capped(2));
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    const counts: number[] = [];
    await run(h);
    counts.push(seenCount(h));
    for (let n = 21; n <= 26; n++) {
      commits.push(commit(n, [n - 1], 'ext-k1'));
      g.branches = [{ name: 'main', tipSha: sha(n) }];
      await run(h);
      counts.push(seenCount(h));
    }
    // Every run reads deeper history (the fake's offset cursor re-reads one shifted row per push), reaching the root
    // while the pushes go on; a walk restarted from each new tip would add only the pushed commit (4, 5, ..., 10).
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThan(counts[i - 1]!);
    expect(counts).toEqual([4, 7, 10, 13, 16, 19, 22]);
    expect(seenShas(h).has(sha(1))).toBe(true);
    // Runs 2-6 resumed the checkpointed stream; run 7 finished it and started the new tip's walk.
    expect(graphQueries(h).map((q) => q.cursor ?? null)).toEqual([null, '4', '8', '12', '16', '20', '24', null]);
    expect(openCount(h, 'heuristic_stop')).toBe(1);

    // Once the pushes stop, the next run closes the walk at the current tip.
    await run(h);
    expect(seenCount(h)).toBe(26);
    expect(closedCount(h)).toBe(26);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle', incomplete_runs: 0, restart_count: 0 });
    expect(openCount(h, 'heuristic_stop')).toBe(0);
    expect(openCount(h, 'walk_not_converging')).toBe(0);
    expect(openCount(h, 'missing_parent')).toBe(0);
  });

  it('a walk under the engine default budget finishes a cursor left from an earlier tip, then walks the new tip', async () => {
    const commits = linear(10);
    h = setup([{ name: 'main', tip: 10 }], commits, { semantics: { branchExclude: true } });
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    await run(h);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle' });
    // The state a run that failed after two pages of the stream started at 10 leaves: 10 to 7 stored and open, the
    // cursor of page three kept.
    const db = h.handle.sqlite;
    for (let n = 1; n <= 6; n++) db.prepare('DELETE FROM repo_seen_sha WHERE sha = ?').run(sha(n));
    db.prepare('UPDATE repo_seen_sha SET closed = 0').run();
    db.prepare("UPDATE sync_checkpoint SET cursor = '4', status = 'in_progress', query_hash = ?, walk_mode = 'default' WHERE stream = 'commits@main'").run(
      `graph:${sha(10)}`,
    );
    commits.push(commit(11, [10], 'ext-k1'));
    g.branches = [{ name: 'main', tipSha: sha(11) }];
    await run(h);
    // The carried stream of tip 10 resumes at its cursor (the fake's offset shifts by the pushed commit); then 11's walk.
    const second = graphQueries(h).slice(1);
    expect(second[0]).toEqual({ ref: 'main', fields: 'graph', cursor: '4' });
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle' });
    expect(closedCount(h)).toBe(11);
  });

  it('a rewritten branch abandons the old stream and completes from the new tip', async () => {
    const commits = linear(10);
    h = setup([{ name: 'main', tip: 10 }], commits, capped(1));
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    await run(h);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: '2', status: 'in_progress' });
    // Force-push: main now ends in 11, whose parent is 5; 10, 9, 8, 7 and 6 are gone from the branch.
    commits.push(commit(11, [5], 'ext-k1'));
    g.branches = [{ name: 'main', tipSha: sha(11) }];
    for (let i = 0; i < 4 && checkpoint(h, 'commits@main')?.status !== 'idle'; i++) await run(h);
    expect(checkpoint(h, 'commits@main')).toMatchObject({ cursor: null, status: 'idle', incomplete_runs: 0 });
    const lastTip = h.handle.sqlite.prepare("SELECT last_tip_sha FROM sync_checkpoint WHERE stream = 'commits@main'").get() as {
      last_tip_sha: string;
    };
    expect(lastTip.last_tip_sha).toBe(sha(11));
    const reachable = h.handle.sqlite.prepare('SELECT sha FROM repo_seen_sha WHERE reachable = 1 ORDER BY sha').all() as Array<{ sha: string }>;
    expect(reachable.map((r) => r.sha)).toEqual([1, 2, 3, 4, 5, 11].map(sha).sort());
    expect(openCount(h, 'missing_parent')).toBe(0);
    expect(openCount(h, 'heuristic_stop')).toBe(0);
  });

  it('an excluded branch walk resumes its stream when its tip moves', async () => {
    // main: 1 ← 2 (one page); feat: 2 ← 3 ← … ← 12 (five excluded pages).
    const commits = [...linear(2), ...Array.from({ length: 10 }, (_, i) => commit(i + 3, [i + 2], 'ext-k1'))];
    h = setup(
      [
        { name: 'main', tip: 2 },
        { name: 'feat', tip: 12 },
      ],
      commits,
      capped(2),
    );
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    await run(h);
    expect(checkpoint(h, 'commits@feat')).toMatchObject({ cursor: '2', status: 'in_progress' });
    commits.push(commit(13, [12], 'ext-k1'));
    g.branches = [
      { name: 'main', tipSha: sha(2) },
      { name: 'feat', tipSha: sha(13) },
    ];
    await run(h);
    expect(graphQueries(h, 'feat')).toEqual([
      { ref: 'feat', fields: 'graph', exclude: ['main'] },
      { ref: 'feat', fields: 'graph', exclude: ['main'], cursor: '2' },
    ]);
    // 12, 11 from run 1; run 2 resumed at the shifted offset: 11 (again), 10, 9, 8.
    expect(seenCount(h)).toBe(2 + 5);
    for (let i = 0; i < 4 && checkpoint(h, 'commits@feat')?.status !== 'idle'; i++) await run(h);
    expect(checkpoint(h, 'commits@feat')).toMatchObject({ cursor: null, status: 'idle', incomplete_runs: 0 });
    expect(closedCount(h)).toBe(13);
    expect(openCount(h, 'heuristic_stop')).toBe(0);
  });

  it('the observation pass is charged to the page budget; unreached own commits are promoted', async () => {
    const pages: Array<{ fields: string }> = [];
    const detailRequests: string[][] = [];
    h = createHarness(
      {
        repos: [repo(1)],
        capabilities: capped(2),
        commitQueries: [],
        graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(40) }], commits: linear(40) }]]),
        // getCommitDetails (one request per commit on Bitbucket): the message of a promoted own commit.
        details: new Map(Array.from({ length: 40 }, (_, i) => [sha(i + 1), { message: `feat: change ${i + 1}` }] as const)),
        detailRequests,
      },
      { commitWalk: {} },
    );
    h.addConnection('k1');
    h.handle.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES ('privacy.sensitive_fields', ?)")
      .run(JSON.stringify({ commitMessage: 'store', prTitle: 'not_collected', repoDescription: 'not_collected' }));
    h.script.beforeCommitsPage = (p) => {
      pages.push({ fields: p.fields });
    };
    const observed = () =>
      h.handle.sqlite.prepare("SELECT sha, json_extract(source_json, '$.origin') AS origin FROM commit_observation").all() as Array<{
        sha: string;
        origin: string | null;
      }>;
    for (let i = 0; i < 6; i++) {
      const before = pages.length;
      await run(h);
      const slice = pages.slice(before);
      const graph = slice.filter((p) => p.fields === 'graph').length;
      const full = slice.filter((p) => p.fields === 'full').length;
      expect(graph + full).toBeLessThanOrEqual(2);
      // Every stored own commit is observed: the pass found it or it was promoted from its graph row.
      expect(observed()).toHaveLength(seenCount(h));
      expect(openCount(h, 'observation_unavailable')).toBe(0);
    }
    expect(seenCount(h)).toBe(24);
    expect(observed().every((o) => o.origin === 'promoted_from_seen')).toBe(true);
    // Detail requests are outside the page budget: each promoted commit is requested once, and its message is filled.
    const requested = detailRequests.flat();
    expect(requested).toHaveLength(24);
    expect(new Set(requested)).toEqual(seenShas(h));
    const modes = h.handle.sqlite.prepare('SELECT message_mode, message_text FROM commit_observation').all() as Array<{
      message_mode: string;
      message_text: string | null;
    }>;
    expect(modes.every((m) => m.message_mode === 'stored' && m.message_text !== null)).toBe(true);
  });

  it('the observation pass uses the budget the graph walks left', async () => {
    const pages: Array<{ fields: string }> = [];
    h = setup([{ name: 'main', tip: 4 }], linear(4), capped(5));
    h.script.beforeCommitsPage = (p) => {
      pages.push({ fields: p.fields });
    };
    await run(h);
    // 2 graph pages + 2 full pages, inside the 5-page budget: full observations, no promotion.
    expect(pages.map((p) => p.fields)).toEqual(['graph', 'graph', 'full', 'full']);
    const origins = h.handle.sqlite.prepare("SELECT json_extract(source_json, '$.origin') AS origin FROM commit_observation").all() as Array<{
      origin: string | null;
    }>;
    expect(origins).toHaveLength(4);
    expect(origins.every((o) => o.origin !== 'promoted_from_seen')).toBe(true);
  });
});
