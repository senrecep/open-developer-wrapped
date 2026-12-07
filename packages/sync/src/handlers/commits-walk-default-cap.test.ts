// §9.5 engine default walk budget: a provider that declares no `walkCostCap` (GitHub, GitLab) still walks under a page
// budget per repository and run, and a stream that never converges stops being resumed by scheduled runs after
// INCOMPLETE_RUN_LIMIT capped runs in a row, until a manual sync. Synthetic data only.
import { ProviderFailure, type CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { backoffMs } from '../engine.js';
import { BRANCH_LIST_MAX_PAGES, DEFAULT_WALK_MAX_PAGES, INCOMPLETE_RUN_LIMIT } from './commits.js';
import { commit, createHarness, repo, sha, type EngineOptions, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

/** No `walkCostCap`: the engine default budget applies. */
const UNCAPPED = { semantics: { branchExclude: true } };
const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');

/**
 * A linear history 1 ← 2 ← … ← n whose commits are all dated inside the synced range (newest one hour before now,
 * one second apart), so the frontier never meets an old boundary: for a walk that reads fewer commits than `n`, it is
 * indistinguishable from a provider streaming unique pages without end. The fake serves two commits per page.
 */
function inRange(n: number, authorId = 'ext-other'): CommitDTO[] {
  return Array.from({ length: n }, (_, i) => {
    const c = commit(i + 1, i === 0 ? [] : [i], authorId);
    const iso = new Date(NOW_MS - 3_600_000 - (n - i) * 1000).toISOString();
    return {
      ...c,
      authorDate: { status: 'available', value: iso },
      committerDate: { status: 'available', value: iso },
      providerDate: iso,
    } as CommitDTO;
  });
}

function setup(n: number, commitWalk: EngineOptions['commitWalk'] = {}, authorId?: string): { x: Harness; pages: string[] } {
  const pages: string[] = [];
  const x = createHarness(
    {
      repos: [repo(1)],
      capabilities: UNCAPPED,
      commitQueries: [],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(n) }], commits: inRange(n, authorId) }]]),
      beforeCommitsPage: (p) => {
        pages.push(p.fields);
      },
    },
    { commitWalk },
  );
  x.addConnection('k1', { capabilities: UNCAPPED });
  return { x, pages };
}

async function run(x: Harness, trigger: 'scheduled' | 'manual' = 'scheduled'): Promise<void> {
  x.engine.start();
  x.engine.requestSync('k1', trigger);
  await x.engine.settled();
}

const seenCount = (x: Harness) => (x.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha').get() as { n: number }).n;

const issues = (x: Harness, code: string) =>
  x.handle.sqlite
    .prepare('SELECT stream, detail_json, resolved_at FROM sync_issue WHERE code = ? AND repository_id IS NOT NULL ORDER BY first_seen_at')
    .all(code) as Array<{ stream: string; detail_json: string; resolved_at: string | null }>;

const open = (x: Harness, code: string, stream = 'commits') =>
  issues(x, code).filter((i) => i.resolved_at === null && i.stream === stream);

const cappedRuns = (x: Harness) =>
  (
    x.handle.sqlite
      .prepare("SELECT incomplete_runs AS n FROM sync_checkpoint WHERE stream = 'commits' AND repository_id IS NOT NULL")
      .get() as { n: number } | undefined
  )?.n;

describe('repo.commits engine default walk budget (§9.5)', () => {
  it(`fetches at most DEFAULT_WALK_MAX_PAGES (${DEFAULT_WALK_MAX_PAGES}) pages per run for a provider without walkCostCap`, async () => {
    const s = setup(2 * DEFAULT_WALK_MAX_PAGES + 20);
    h = s.x;
    const pages = s.pages;
    await run(h);
    expect(pages).toHaveLength(DEFAULT_WALK_MAX_PAGES);
    expect(seenCount(h)).toBe(2 * DEFAULT_WALK_MAX_PAGES);
    const stop = open(h, 'heuristic_stop');
    expect(stop).toHaveLength(1);
    expect(JSON.parse(stop[0]!.detail_json)).toEqual({ pagesUsed: DEFAULT_WALK_MAX_PAGES });
    // The cursor is checkpointed for the next run.
    const cp = h.handle.sqlite.prepare("SELECT cursor, status FROM sync_checkpoint WHERE stream = 'commits@main'").get() as {
      cursor: string | null;
      status: string;
    };
    expect(cp).toEqual({ cursor: String(2 * DEFAULT_WALK_MAX_PAGES), status: 'in_progress' });
    expect(cappedRuns(h)).toBe(1);
  }, 60_000);

  it('an endless stream: at most the budget per run, then no page at all after INCOMPLETE_RUN_LIMIT capped runs', async () => {
    const budget = 3;
    // Far more pages than INCOMPLETE_RUN_LIMIT runs can read: the walk never converges. Own commits, so the observation
    // pass would list pages too if the budget let it.
    const s = setup(2 * budget * (INCOMPLETE_RUN_LIMIT + 10), { maxPagesOverride: budget }, 'ext-k1');
    h = s.x;
    const pages = s.pages;
    for (let i = 1; i <= INCOMPLETE_RUN_LIMIT; i++) {
      const before = pages.length;
      await run(h);
      expect(pages.length - before).toBeGreaterThan(0);
      expect(pages.length - before).toBeLessThanOrEqual(budget);
      expect(open(h, 'heuristic_stop')).toHaveLength(1);
      expect(cappedRuns(h)).toBe(i);
      expect(open(h, 'walk_not_converging')).toHaveLength(i < INCOMPLETE_RUN_LIMIT ? 0 : 1);
    }
    expect(JSON.parse(open(h, 'walk_not_converging')[0]!.detail_json)).toEqual({ cappedRuns: INCOMPLETE_RUN_LIMIT, halted: true });
    const stored = seenCount(h);
    const requested = pages.length;
    const queries = (h.script.commitQueries ?? []).length;

    // Halted: scheduled runs request no commit page (graph or observation) and store nothing more.
    for (let i = 0; i < 3; i++) await run(h);
    expect(pages).toHaveLength(requested);
    expect(h.script.commitQueries ?? []).toHaveLength(queries);
    expect(seenCount(h)).toBe(stored);
    expect(open(h, 'heuristic_stop')).toHaveLength(1);
    expect(open(h, 'walk_not_converging')).toHaveLength(1);
    const run6 = h.handle.sqlite.prepare('SELECT outcome FROM sync_run ORDER BY started_at DESC LIMIT 1').get() as { outcome: string };
    expect(run6.outcome).toBe('partial');

    // A manual sync (admin action) walks one more budget from the checkpoint; scheduled runs stay halted afterwards.
    await run(h, 'manual');
    expect(pages.length - requested).toBeGreaterThan(0);
    expect(pages.length - requested).toBeLessThanOrEqual(budget);
    expect(seenCount(h)).toBeGreaterThan(stored);
    const afterManual = pages.length;
    await run(h);
    expect(pages).toHaveLength(afterManual);
  });

  it('a large but finite history under the default budget completes across resumed runs and clears the issues', async () => {
    const budget = 3;
    // 2 commits per page: 8 graph pages, three capped-or-finishing runs (fewer than INCOMPLETE_RUN_LIMIT).
    const s = setup(16, { maxPagesOverride: budget });
    h = s.x;
    await run(h);
    expect(open(h, 'heuristic_stop')).toHaveLength(1);
    await run(h);
    expect(cappedRuns(h)).toBe(2);
    await run(h);
    expect(seenCount(h)).toBe(16);
    const cp = h.handle.sqlite.prepare("SELECT cursor, status FROM sync_checkpoint WHERE stream = 'commits@main'").get() as {
      cursor: string | null;
      status: string;
    };
    expect(cp).toEqual({ cursor: null, status: 'idle' });
    expect(open(h, 'heuristic_stop')).toHaveLength(0);
    expect(cappedRuns(h)).toBe(0);
    expect(issues(h, 'walk_not_converging')).toEqual([]);
    // Resumed, never restarted from the tip.
    expect((h.script.commitQueries ?? []).filter((q) => q.fields === 'graph').map((q) => q.cursor ?? null)).toEqual([null, '6', '12']);
  });

  it('a manual sync that completes a halted walk lifts the halt and resolves walk_not_converging', async () => {
    const budget = 1;
    // INCOMPLETE_RUN_LIMIT capped runs read 2 commits each; the manual run reads the last page and completes.
    const s = setup(2 * (INCOMPLETE_RUN_LIMIT + 1), { maxPagesOverride: budget });
    h = s.x;
    for (let i = 0; i < INCOMPLETE_RUN_LIMIT; i++) await run(h);
    expect(open(h, 'walk_not_converging')).toHaveLength(1);
    await run(h);
    expect(seenCount(h)).toBe(2 * INCOMPLETE_RUN_LIMIT);
    await run(h, 'manual');
    expect(seenCount(h)).toBe(2 * (INCOMPLETE_RUN_LIMIT + 1));
    expect(cappedRuns(h)).toBe(0);
    expect(open(h, 'walk_not_converging')).toHaveLength(0);
    expect(open(h, 'heuristic_stop')).toHaveLength(0);
  });

  it('the filtered walk shares the run budget: a switch to filtered mode stops at the budget with its cursor kept', async () => {
    const caps = { semantics: { branchExclude: true, authorFilteredWalk: true } };
    const pages: string[] = [];
    h = createHarness(
      {
        repos: [repo(1)],
        capabilities: caps,
        commitQueries: [],
        graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(40) }], commits: inRange(40, 'ext-k1') }]]),
        beforeCommitsPage: (p) => {
          pages.push(p.fields);
        },
      },
      { commitWalk: { maxPagesOverride: 3, filteredThresholdPerYear: 3 } },
    );
    h.addConnection('k1', { capabilities: caps });
    await run(h);
    // Two graph pages cross the threshold; the filtered walk gets the one page left.
    expect(pages).toHaveLength(3);
    const filtered = (h.script.commitQueries ?? []).filter((q) => q.authorFilter !== undefined);
    expect(filtered).toHaveLength(1);
    const cp = h.handle.sqlite.prepare("SELECT cursor, status, last_tip_sha FROM sync_checkpoint WHERE stream = 'commits@main'").get() as {
      cursor: string | null;
      status: string;
      last_tip_sha: string | null;
    };
    expect(cp).toEqual({ cursor: '2', status: 'in_progress', last_tip_sha: null });
    expect(open(h, 'heuristic_stop')).toHaveLength(1);
    expect(open(h, 'filtered_mode')).toHaveLength(1);
    expect(cappedRuns(h)).toBe(1);
    const reconciled = h.handle.sqlite
      .prepare("SELECT last_reconciled_at AS r FROM sync_checkpoint WHERE stream = 'commits' AND repository_id IS NOT NULL")
      .get() as { r: string | null };
    // The capped re-walk is given up for this week (no reachability clearing); routine runs resume the cursor.
    expect(reconciled.r).toBe('2026-06-01T00:00:00.000Z');
  });

  it('a job retried within the run keeps the pages its failed attempt spent', async () => {
    const budget = 4;
    const s = setup(200, { maxPagesOverride: budget });
    h = s.x;
    const pages = s.pages;
    // Every third page fails transiently: each attempt reads two pages, then the engine retries the job in the same run.
    let served = 0;
    h.script.beforeCommitsPage = (p) => {
      served++;
      if (served % 3 === 0) throw new ProviderFailure({ kind: 'Transient', status: 503, retryable: true });
      pages.push(p.fields);
    };
    h.engine.start();
    h.engine.requestSync('k1', 'scheduled');
    await h.engine.settled();
    for (let attempt = 1; attempt <= 6 && h.engine.view({}).runs[0]?.finishedAt === null; attempt++) {
      h.clock.advance(backoffMs(attempt));
      await new Promise((r) => setImmediate(r));
      await h.engine.settled();
    }
    expect(h.engine.view({}).runs[0]?.outcome).toBe('partial');
    // One budget for the whole run, however many attempts it took.
    expect(pages.length).toBeLessThanOrEqual(budget);
    expect(open(h, 'heuristic_stop')).toHaveLength(1);
  });

  it('a capped filtered re-walk over several branches converges in routine runs instead of restarting', async () => {
    const caps = { semantics: { branchExclude: true, authorFilteredWalk: true } };
    const budget = 3;
    // main: 20 own commits; feat-a and feat-b fork from main's tip with 2 commits each. The re-walk lists every branch
    // from rangeStart - 30 d without exclude: 10 + 11 + 11 pages, far more than one run's budget.
    const commits = inRange(20, 'ext-k1');
    const extra = (n: number, parent: number): CommitDTO => ({ ...commits[19]!, sha: sha(n), parentShas: [sha(parent)] }) as CommitDTO;
    commits.push(extra(101, 20), extra(102, 101), extra(201, 20), extra(202, 201));
    const pages: string[] = [];
    h = createHarness(
      {
        repos: [repo(1)],
        capabilities: caps,
        commitQueries: [],
        graphs: new Map([
          [
            'r1',
            {
              branches: [
                { name: 'main', tipSha: sha(20) },
                { name: 'feat-a', tipSha: sha(102) },
                { name: 'feat-b', tipSha: sha(202) },
              ],
              commits,
            },
          ],
        ]),
        beforeCommitsPage: (p) => {
          pages.push(p.fields);
        },
      },
      { commitWalk: { maxPagesOverride: budget, filteredThresholdPerYear: 3 } },
    );
    h.addConnection('k1', { capabilities: caps });
    const idle = () =>
      (
        h.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_checkpoint WHERE stream LIKE 'commits@%' AND status = 'idle'").get() as {
          n: number;
        }
      ).n;
    let runs = 0;
    while (idle() < 3 && runs < 20) {
      const before = pages.length;
      await run(h, runs >= INCOMPLETE_RUN_LIMIT ? 'manual' : 'scheduled');
      expect(pages.length - before).toBeLessThanOrEqual(budget);
      runs++;
    }
    expect(idle()).toBe(3);
    // 2 graph pages before the switch, then the 32 filtered pages, each read once: no run restarted the re-walk.
    expect(pages).toHaveLength(2 + 32);
    expect(open(h, 'heuristic_stop')).toHaveLength(0);
  });

  it('a provider-declared walkCostCap is not halted: it keeps resuming past INCOMPLETE_RUN_LIMIT capped runs', async () => {
    const caps = { semantics: { branchExclude: true, walkCostCap: { defaultMaxPages: 1 } } };
    const n = 2 * (INCOMPLETE_RUN_LIMIT + 2);
    h = createHarness(
      {
        repos: [repo(1)],
        capabilities: caps,
        commitQueries: [],
        graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(n) }], commits: inRange(n) }]]),
      },
      {},
    );
    h.addConnection('k1', { capabilities: caps });
    for (let i = 0; i < INCOMPLETE_RUN_LIMIT + 2; i++) await run(h);
    expect(seenCount(h)).toBe(n);
    expect(open(h, 'walk_not_converging')).toHaveLength(0);
  });
  it('a run that walks nothing (empty branch listing) does not reset the capped-run counter', async () => {
    const budget = 3;
    const s = setup(2 * budget * (INCOMPLETE_RUN_LIMIT + 10), { maxPagesOverride: budget });
    h = s.x;
    for (let i = 1; i < INCOMPLETE_RUN_LIMIT; i++) await run(h);
    expect(cappedRuns(h)).toBe(INCOMPLETE_RUN_LIMIT - 1);
    const graph = h.script.graphs!.get('r1')!;
    const branches = graph.branches;
    // A complete but empty listing drops the unfinished stream; that is no completion.
    graph.branches = [];
    await run(h);
    expect(cappedRuns(h)).toBe(INCOMPLETE_RUN_LIMIT - 1);
    graph.branches = branches;
    await run(h);
    expect(cappedRuns(h)).toBe(INCOMPLETE_RUN_LIMIT);
    expect(open(h, 'walk_not_converging')).toHaveLength(1);
    const requested = s.pages.length;
    await run(h);
    expect(s.pages).toHaveLength(requested);
  });

  it('runs kept just under the cap (at least 90% of the budget) count as capped and halt the walk', async () => {
    const budget = 10;
    // Every run the tip moves 18 commits ahead: 9 new pages (90% of the budget), and the walk ends on stored history.
    const grow = 18;
    const s = setup(grow, { maxPagesOverride: budget });
    h = s.x;
    const graph = h.script.graphs!.get('r1')!;
    for (let i = 1; i <= INCOMPLETE_RUN_LIMIT; i++) {
      const n = grow * i;
      graph.commits = inRange(n);
      graph.branches = [{ name: 'main', tipSha: sha(n) }];
      const before = s.pages.length;
      await run(h);
      expect(s.pages.length - before).toBe(9);
      expect(cappedRuns(h)).toBe(i);
    }
    expect(open(h, 'walk_not_converging')).toHaveLength(1);
    const n = grow * (INCOMPLETE_RUN_LIMIT + 1);
    graph.commits = inRange(n);
    graph.branches = [{ name: 'main', tipSha: sha(n) }];
    const requested = s.pages.length;
    await run(h);
    expect(s.pages).toHaveLength(requested);
  });

  it('runs that spend most of the budget and then fail for good (Forbidden) still count as capped and halt the walk', async () => {
    const budget = 10;
    const s = setup(2 * budget * 20, { maxPagesOverride: budget });
    h = s.x;
    // Every 10th page fails with a non-retryable Forbidden: each run reads 9 pages (90% of the budget), then the job
    // fails for good, so the success path never classifies the run.
    let served = 0;
    h.script.beforeCommitsPage = (p) => {
      served++;
      if (served % budget === 0) throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown' });
      s.pages.push(p.fields);
    };
    const perRun: number[] = [];
    for (let i = 1; i <= 10; i++) {
      const before = s.pages.length;
      await run(h);
      perRun.push(s.pages.length - before);
      if (i <= INCOMPLETE_RUN_LIMIT) expect(cappedRuns(h)).toBe(i);
    }
    expect(open(h, 'walk_not_converging')).toHaveLength(1);
    expect(JSON.parse(open(h, 'walk_not_converging')[0]!.detail_json)).toMatchObject({ halted: true });
    // Halted after INCOMPLETE_RUN_LIMIT failing runs: later scheduled runs request no page.
    expect(perRun.slice(0, INCOMPLETE_RUN_LIMIT).every((n) => n === budget - 1)).toBe(true);
    expect(perRun.slice(INCOMPLETE_RUN_LIMIT).every((n) => n === 0)).toBe(true);
  });

  it('a short branch that completes while a capped stream was dropped from the listing does not reset the counter', async () => {
    const budget = 3;
    const s = setup(2 * budget * (INCOMPLETE_RUN_LIMIT + 10), { maxPagesOverride: budget });
    h = s.x;
    for (let i = 1; i < INCOMPLETE_RUN_LIMIT; i++) await run(h);
    expect(cappedRuns(h)).toBe(INCOMPLETE_RUN_LIMIT - 1);
    const graph = h.script.graphs!.get('r1')!;
    // The capped branch disappears; a short branch is walked to its end in the same run.
    graph.branches = [{ name: 'short', tipSha: sha(2) }];
    const before = s.pages.length;
    await run(h);
    expect(s.pages.length - before).toBeGreaterThan(0);
    expect(cappedRuns(h)).toBe(INCOMPLETE_RUN_LIMIT - 1);
  });

  it('a run whose tips are all stored (no walk page) does not reset the counter', async () => {
    const budget = 10;
    // One heavy run (9 pages of a budget of 10) that completes: the counter is 1 and no cursor is left.
    const s = setup(18, { maxPagesOverride: budget });
    h = s.x;
    await run(h);
    expect(cappedRuns(h)).toBe(1);
    const cursors = h.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM sync_checkpoint WHERE stream LIKE 'commits@%' AND cursor IS NOT NULL")
      .get() as { n: number };
    expect(cursors.n).toBe(0);
    const before = (h.script.commitQueries ?? []).filter((q) => q.fields === 'graph').length;
    await run(h);
    expect((h.script.commitQueries ?? []).filter((q) => q.fields === 'graph')).toHaveLength(before);
    expect(cappedRuns(h)).toBe(1);
  });

  it(`stops listing branches after BRANCH_LIST_MAX_PAGES (${BRANCH_LIST_MAX_PAGES}) pages`, async () => {
    const s = setup(2);
    h = s.x;
    h.script.branchPageSize = 1;
    const graph = h.script.graphs!.get('r1')!;
    graph.branches = Array.from({ length: BRANCH_LIST_MAX_PAGES + 5 }, (_, i) => ({ name: `b${String(i).padStart(4, '0')}`, tipSha: sha(2) }));
    await run(h);
    const partial = open(h, 'partial_listing', 'branches');
    expect(partial).toHaveLength(1);
    expect(JSON.parse(partial[0]!.detail_json)).toEqual({ reason: 'page_cap' });
    const walked = h.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM sync_checkpoint WHERE stream LIKE 'commits@%'")
      .get() as { n: number };
    expect(walked.n).toBeLessThanOrEqual(BRANCH_LIST_MAX_PAGES);
  });
});
