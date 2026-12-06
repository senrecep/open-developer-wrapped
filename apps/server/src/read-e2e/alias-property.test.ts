// Retroactive attribution end to end (§10.4, §16 P3): an alias change made over HTTP after a sync gives the same
// analytics as a fresh database where the alias was confirmed before the sync. Author a@example.com is confirmed in
// both. Path X syncs with b@example.com suggested, absent or rejected, changes b through /api/identity (confirm, add a
// manual alias, confirm), reads the dashboard at once, then lets the queued stats jobs finish. Path Y confirms both
// before its only sync. The scripted adapter must see no listCommits/listBranches between the alias change and the
// first read after it: the new attribution comes from stored graph rows, not from a re-walk. Line counts, message
// statistics and verifiedShare are compared once the queued commit.stats jobs ran: those jobs fill every column a
// promoted row lacks (§12.4 step 4), so only the immediate read leaves them out. coAuthored (P8, §10.2) is compared at
// both reads: it comes from the co-authors the walk stored on the seen-graph rows, so confirming b counts a stranger's
// commit that names b as a co-author at once, with no re-walk, and never changes a total. The fixed world also
// runs with one repository excluded over /api/repos in both paths: exclusion is a read-time filter, so it must not
// change what the alias change attributes. (This is the user-exclusion variant, not §12.4's author-filtered walk
// mode.) Synthetic data only.
import { computeAnalytics, type AnalyticsResult } from '@odw/analytics';
import { capabilities } from '@odw/analytics/test-support';
import { analyticsSettings, type AnalyticsScope } from '@odw/db';
import { toInstantUtc } from '@odw/domain';
import type { BranchDTO, CommitDTO } from '@odw/provider-sdk';
import { commit, createHarness, repo, sha, type Harness } from '@odw/sync/test-support';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { developerTimezone, buildParams } from '../read-model/dashboard.js';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { parseDashboardQuery } from '../read-model/query.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';

const EMAIL = { a: 'a@example.com', b: 'b@example.com', s: 'stranger@example.com' } as const;
type Who = keyof typeof EMAIL;

const TYPES = ['feat', 'fix', 'docs', 'chore'] as const;

/**
 * The parsed co-authors of commit `n` by `who` (contract 1.2.0 `CommitDTO.coAuthors`). A stranger's commit names b
 * (n % 3 = 0), a (n % 3 = 1) or nobody, and is not parsed at all when n % 5 = 4; a or b commits name the stranger when
 * n is even.
 */
function coAuthorsOf(n: number, who: Who): Who[] | undefined {
  if (who === 's') return n % 5 === 4 ? undefined : n % 3 === 0 ? ['b'] : n % 3 === 1 ? ['a'] : [];
  return n % 2 === 0 ? ['s'] : [];
}

/**
 * A commit by `who` at `iso` (author, committer and provider date), attributable by its email only. Message length,
 * conventional type, the co-author trailers and the signature vary with `n`, so message statistics and verifiedShare
 * tell a promoted row without its detail from a fully fetched one.
 */
function by(n: number, parents: number[], who: Who, iso: string): CommitDTO {
  const c = commit(n, parents, `user-${who}`);
  const body = 'x'.repeat(n % 7);
  const coAuthors = coAuthorsOf(n, who);
  const trailer = (coAuthors ?? []).map((x) => `\n\nCo-authored-by: Pair <${EMAIL[x]}>`).join('');
  return {
    ...c,
    author: { ...c.author, email: EMAIL[who] },
    authorDate: { status: 'available', value: iso },
    committerDate: { status: 'available', value: iso },
    providerDate: iso,
    message: `${TYPES[n % TYPES.length]}: change ${n}${body}${trailer}`,
    verification: { status: 'available', value: n % 3 === 0 ? { verified: true, reason: 'valid' } : { verified: false, reason: 'unsigned' } },
    ...(coAuthors === undefined ? {} : { coAuthors: coAuthors.map((x) => ({ email: EMAIL[x], externalUserId: null })) }),
  } as CommitDTO;
}

/**
 * r1 main: 9(b, 2025) ← 1(a) ← 2(b) ← 3(stranger) ← 4(b) ← 6(b, merge of 4 and 5) ← 8(a); feature: 2 ← 5(b) ← 7(b).
 * r2 main: 20(b) ← 21(a) ← 22(b); dev: 21 ← 23(b). Commits 7 and 23 are off the default branch.
 */
function graphs(): Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }> {
  const branch = (name: string, tip: number) => ({ name, tipSha: sha(tip) }) as BranchDTO;
  return new Map([
    [
      'r1',
      {
        branches: [branch('main', 8), branch('feature', 7)],
        commits: [
          by(9, [], 'b', '2025-11-20T12:00:00.000Z'),
          by(1, [9], 'a', '2026-01-05T09:15:00.000Z'),
          by(2, [1], 'b', '2026-01-06T22:40:00.000Z'),
          by(3, [2], 's', '2026-01-07T10:00:00.000Z'),
          by(4, [3], 'b', '2026-02-10T14:30:00.000Z'),
          by(5, [2], 'b', '2026-02-11T03:05:00.000Z'),
          by(6, [4, 5], 'b', '2026-02-12T16:00:00.000Z'),
          by(7, [5], 'b', '2026-03-01T11:11:00.000Z'),
          by(8, [6], 'a', '2026-03-02T08:00:00.000Z'),
        ],
      },
    ],
    [
      'r2',
      {
        branches: [branch('main', 22), branch('dev', 23)],
        commits: [
          by(20, [], 'b', '2026-04-01T20:00:00.000Z'),
          by(21, [20], 'a', '2026-04-02T07:45:00.000Z'),
          by(22, [21], 'b', '2026-04-02T19:30:00.000Z'),
          by(23, [21], 'b', '2026-04-20T13:00:00.000Z'),
        ],
      },
    ],
  ]);
}

const SHAS = [9, 1, 2, 3, 4, 5, 6, 7, 8, 20, 21, 22, 23];
/** In-period (2026) attributed non-merge commits once b is confirmed, per scope. */
const EXPECTED_TOTAL: Record<AnalyticsScope, number> = { all_branches: 10, default_branch: 8 };
/** The same before the change: a's commits only (all on the default branches). */
const A_ONLY_TOTAL = 3;
/** The repository the exclusion variant leaves out, and the totals once it is excluded (r1 only). */
const EXCLUDED_REPO = 'octocat/repo-2';
const EXPECTED_TOTAL_EXCLUDED: Record<AnalyticsScope, number> = { all_branches: 6, default_branch: 5 };
const A_ONLY_TOTAL_EXCLUDED = 2;

type BState = 'suggested' | 'absent' | 'rejected' | 'confirmed';

interface World {
  h: Harness;
  p: P2Harness;
  cookie: string;
}

const worlds: World[] = [];
afterEach(async () => {
  while (worlds.length > 0) {
    const w = worlds.pop() as World;
    await w.h.engine.stop();
    w.p.close();
    w.h.close();
  }
});

function insertEmailAlias(h: Harness, id: string, email: string, status: Exclude<BState, 'absent'>): void {
  h.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
       VALUES (?, 'dev-1', 'email', ?, ?, 'manual', ?)`,
    )
    .run(id, email, status, status === 'confirmed' ? '2026-05-01T00:00:00.000Z' : null);
}

/** What the scripted provider serves: repositories, their branches and commits, and per-SHA line stats. */
interface WorldSpec {
  repos: number[];
  graphs: Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }>;
  stats: Map<string, [number, number, number]>;
}

function fixedWorld(): WorldSpec {
  return { repos: [1, 2], graphs: graphs(), stats: new Map(SHAS.map((n) => [sha(n), [10 * n, n, 1] as [number, number, number]])) };
}

/**
 * A synced world with a confirmed and b in `b`, the app served over the same database and the real engine. With
 * `exclude`, that repository is excluded over HTTP once the sync settled (the way the repository screen does it).
 */
async function syncedWorld(spec: WorldSpec, b: BState, scope: AnalyticsScope, exclude?: string): Promise<World> {
  const h = createHarness({
    repos: spec.repos.map((n) => repo(n)),
    graphs: spec.graphs,
    // Discovery stores these on the connection: every capability native, so no metric is gated off.
    capabilities: capabilities(),
    stats: spec.stats,
  });
  h.addConnection('k1');
  insertEmailAlias(h, 'alias-a', EMAIL.a, 'confirmed');
  if (b !== 'absent') insertEmailAlias(h, 'alias-b', EMAIL.b, b);
  analyticsSettings.setDefaultScope(h.db, scope);
  const p = createP2Harness({
    database: h.handle,
    syncEngine: h.engine,
  });
  const w: World = { h, p, cookie: '' };
  worlds.push(w);
  w.cookie = await p.signIn();

  const e = h.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  // Both paths read at the same instant: the sync clock's.
  p.clock.advance(h.clock.now().getTime() - p.clock.now().getTime());
  if (exclude !== undefined) await excludeRepository(w, exclude);
  return w;
}

/** Excludes one repository through PATCH /api/repos/:id and checks the list reports it excluded. */
async function excludeRepository(w: World, fullName: string): Promise<void> {
  const list = (await (await w.p.get('/api/repos', w.cookie)).json()) as { repos: Array<{ id: string; fullName: string; excluded: boolean }> };
  const target = list.repos.find((r) => r.fullName === fullName);
  if (target === undefined) throw new Error(`repository ${fullName} is not listed`);
  const res = await w.p.send('PATCH', `/api/repos/${target.id}`, { excluded: true }, w.cookie);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { excluded: boolean }).excluded).toBe(true);
}

function analytics(h: Harness): AnalyticsResult {
  const now = toInstantUtc(h.clock.now());
  const parsed = parseDashboardQuery(new URLSearchParams(), { timezone: developerTimezone(h.db), now });
  if (!parsed.ok) throw new Error('default query did not parse');
  const input = loadAnalyticsInput(h.db, { now: h.clock.now() });
  // Orphaned commits are counted (the dashboard leaves them out), so `orphaned` is compared as a value.
  return computeAnalytics(input, { ...buildParams(parsed.query, input, analyticsSettings.get(h.db), now), includeOrphaned: true });
}

/**
 * What the property compares; repository groups without the local ids (they differ between the databases), and the
 * co-authored count (read from the seen-graph rows). With `withLines`, also every fact the commit.stats jobs fill
 * (lines, message statistics, verification).
 */
function compared(r: AnalyticsResult, withLines: boolean): unknown {
  const { commits: c, activity: a } = r;
  const groups =
    c.byRepoGroup.status === 'available'
      ? c.byRepoGroup.value.map(({ label, fullNames, commits, prs, reviews }) => ({ label, fullNames, commits, prs, reviews }))
      : c.byRepoGroup;
  return {
    total: c.total,
    merges: c.merges,
    orphaned: c.orphaned,
    venn: c.venn,
    byMonth: c.byMonth,
    byRepoGroup: groups,
    byHour: c.byHour,
    punchCard: c.punchCard,
    activeDays: a.activeDays,
    longestStreak: a.longestStreak,
    currentStreak: a.currentStreak,
    busiestMonth: a.busiestMonth,
    busiestWeekday: a.busiestWeekday,
    busiestHour: a.busiestHour,
    busiestDay: a.busiestDay,
    busiestWeek: a.busiestWeek,
    coAuthored: r.coAuthored,
    ...(withLines
      ? {
          linesAdded: r.lines.added,
          linesDeleted: r.lines.deleted,
          message: r.message,
          verifiedShare: r.verifiedShare,
        }
      : {}),
  };
}

function totalOf(r: AnalyticsResult): number {
  if (r.commits.total.status !== 'available') throw new Error(`commit total is ${r.commits.total.status}`);
  return r.commits.total.value.value;
}

interface KpiJson {
  id: string;
  state: unknown;
}

async function dashboardKpis(w: World): Promise<Map<string, unknown>> {
  const res = await w.p.get('/api/dashboard', w.cookie);
  expect(res.status).toBe(200);
  const view = (await res.json()) as { state: string; kpis: KpiJson[] };
  // The view state ('empty' when nothing is attributed yet) is compared with the tiles.
  return new Map<string, unknown>([['view', view.state], ...view.kpis.map((k): [string, unknown] => [k.id, k.state])]);
}

/** Changes b over HTTP the way the review screen does; each route re-runs attribution once. */
async function changeB(w: World, b: Exclude<BState, 'confirmed'>): Promise<{ status: number; body: { reattribution?: unknown } }> {
  const res =
    b === 'absent'
      ? await w.p.post('/api/identity/aliases', { kind: 'email', email: 'B@Example.com' }, w.cookie)
      : await w.p.post('/api/identity/aliases/alias-b/confirm', undefined, w.cookie);
  return { status: res.status, body: (await res.json()) as { reattribution?: unknown } };
}

const SCOPES = ['all_branches', 'default_branch'] as const;
const NON_LINE_KPIS = ['view', 'commits', 'active_days', 'current_streak', 'longest_streak', 'active_repos', 'prs_merged', 'reviews_given'];

/** Path Y: both authors confirmed before the only sync, stats settled. */
async function pathY(spec: WorldSpec, scope: AnalyticsScope, exclude?: string): Promise<{ result: AnalyticsResult; kpis: Map<string, unknown> }> {
  const y = await syncedWorld(spec, 'confirmed', scope, exclude);
  await y.h.engine.settled();
  return { result: analytics(y.h), kpis: await dashboardKpis(y) };
}

/**
 * Path X from the synced world `x`: change b over HTTP, read the dashboard at once, then settle; every step is compared
 * with path Y. Returns the reattribution result the route answered with.
 */
async function pathX(x: World, b: Exclude<BState, 'confirmed'>, y: { result: AnalyticsResult; kpis: Map<string, unknown> }): Promise<unknown> {
  x.h.script.adapterCalls = [];
  const changed = await changeB(x, b);
  expect(changed.status).toBe(b === 'absent' ? 201 : 200);

  // The first read after the change: new totals already, and no re-walk happened in between.
  const xKpis = await dashboardKpis(x);
  expect(x.h.script.adapterCalls.filter((m) => m === 'listCommits' || m === 'listBranches')).toEqual([]);
  for (const id of NON_LINE_KPIS) expect(xKpis.get(id), id).toEqual(y.kpis.get(id));
  expect(compared(analytics(x.h), false)).toEqual(compared(y.result, false));

  // Once the queued stats jobs ran, lines, message statistics and verifiedShare agree too; still only stats were
  // fetched.
  await x.h.engine.settled();
  expect(compared(analytics(x.h), true)).toEqual(compared(y.result, true));
  expect(await dashboardKpis(x)).toEqual(y.kpis);
  expect(x.h.script.adapterCalls.filter((m) => m !== 'getCommitStats')).toEqual([]);
  return changed.body.reattribution;
}

const CASES = [
  ['suggested', 'confirm'],
  ['absent', 'POST a manual alias'],
  ['rejected', 'confirm'],
] as const;

const VARIANTS = [
  ['no repository excluded', undefined, EXPECTED_TOTAL, A_ONLY_TOTAL],
  [`${EXCLUDED_REPO} excluded`, EXCLUDED_REPO, EXPECTED_TOTAL_EXCLUDED, A_ONLY_TOTAL_EXCLUDED],
] as const;

describe.each(SCOPES)('alias change after a sync equals a fresh sync (scope %s)', (scope) => {
  describe.each(VARIANTS)('%s', (_label, exclude, expectedTotal, aOnlyTotal) => {
    it.each(CASES)('b %s → %s', async (b, _how) => {
      const y = await pathY(fixedWorld(), scope, exclude);
      expect(totalOf(y.result)).toBe(expectedTotal[scope]);
      expect(y.kpis.get('view')).toBe('ready');
      // The settled comparison is not vacuous: path Y measures message and signature on every counted commit.
      const full = { status: 'available', value: { coverage: { available: expectedTotal[scope], total: expectedTotal[scope] } } };
      expect(y.result.verifiedShare).toMatchObject(full);
      expect(y.result.message.medianLength).toMatchObject(full);
      // Commit 3 (the stranger's, on r1's default branch) names b as a co-author: the only co-authored commit, and r1
      // the only repository with someone else's commit once b is confirmed.
      expect(y.result.coAuthored).toEqual({ status: 'available', value: { value: 1, coverage: { available: 1, total: 1 } } });

      const x = await syncedWorld(fixedWorld(), b, scope, exclude);
      expect(totalOf(analytics(x.h))).toBe(aOnlyTotal);
      // Before the change b is someone else: commit 3 does not count yet (b's own commits name only the stranger).
      expect(analytics(x.h).coAuthored).toMatchObject({ status: 'available', value: { value: 0 } });
      expect((await dashboardKpis(x)).get('commits')).toMatchObject({ kind: 'value', value: aOnlyTotal });

      const reattribution = await pathX(x, b, y);
      expect(totalOf(analytics(x.h))).toBe(expectedTotal[scope]);
      // a's 3 commits plus b's 9 (2025 and the merge included); b's commits were fetched in full only while suggested,
      // otherwise they are promoted from the stored graph rows. Attribution ignores exclusion (it is a read-time
      // filter); stats are fetched once per included repository only, as sync never fetches for an excluded one.
      expect(reattribution).toEqual({
        attributed: 12,
        unattributed: 0,
        promoted: b === 'suggested' ? 0 : 9,
        statsJobsEnqueued: exclude === undefined ? 2 : 1,
      });
      // The recorder is live: the stats jobs queued by the change did reach the adapter.
      expect(x.h.script.adapterCalls).toContain('getCommitStats');
    });
  });
});

// Generated worlds: up to two repositories, each a random DAG (merges, several roots, a second branch whose tip may be
// anywhere, commits only that branch reaches) by a, b or a stranger, dated from late 2025 to May 2026.
interface GenCommit {
  who: Who;
  /** Indices into the earlier commits of the same repository (taken modulo their count). */
  parents: number[];
  /** Day offset from 2026-01-01. */
  day: number;
  minute: number;
}
interface GenRepo {
  commits: GenCommit[];
  /** Index (modulo the commit count) of the second branch's tip. */
  otherTip: number;
}

const commitArb: fc.Arbitrary<GenCommit> = fc.record({
  who: fc.constantFrom<Who>('a', 'b', 's'),
  parents: fc.array(fc.nat(), { maxLength: 2 }),
  day: fc.integer({ min: -60, max: 140 }),
  minute: fc.nat(24 * 60 - 1),
});
const repoArb: fc.Arbitrary<GenRepo> = fc.record({ commits: fc.array(commitArb, { minLength: 1, maxLength: 10 }), otherTip: fc.nat() });

function generatedWorld(repos: readonly GenRepo[]): WorldSpec {
  const graphsOut = new Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }>();
  const stats = new Map<string, [number, number, number]>();
  repos.forEach((r, ri) => {
    const base = 100 * (ri + 1);
    const commits = r.commits.map((c, i) => {
      const parents = i === 0 ? [] : [...new Set(c.parents.map((p) => base + (p % i)))];
      const at = new Date(Date.UTC(2026, 0, 1 + c.day) + c.minute * 60_000).toISOString();
      stats.set(sha(base + i), [3 * i + 1, i, 1]);
      return by(base + i, parents, c.who, at);
    });
    const tip = (i: number) => ({ name: '', tipSha: sha(base + i) });
    graphsOut.set(`r${ri + 1}`, {
      branches: [
        { ...tip(commits.length - 1), name: 'main' },
        { ...tip(r.otherTip % commits.length), name: 'topic' },
      ] as BranchDTO[],
      commits,
    });
  });
  return { repos: repos.map((_, i) => i + 1), graphs: graphsOut, stats };
}

describe('alias change after a sync equals a fresh sync (generated worlds)', () => {
  it('property: every b case and scope agree with path Y', async () => {
    let bAttributed = 0;
    let promotedRuns = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(repoArb, { minLength: 1, maxLength: 2 }),
        fc.constantFrom('suggested', 'absent', 'rejected' as const),
        fc.constantFrom(...SCOPES),
        async (repos, b, scope) => {
          try {
            const spec = generatedWorld(repos);
            const y = await pathY(spec, scope);
            const x = await syncedWorld(generatedWorld(repos), b, scope);
            const before = totalOf(analytics(x.h));
            const reattribution = (await pathX(x, b, y)) as { promoted: number };
            if (totalOf(analytics(x.h)) > before) bAttributed++;
            if (reattribution.promoted > 0) promotedRuns++;
          } finally {
            while (worlds.length > 0) {
              const w = worlds.pop() as World;
              await w.h.engine.stop();
              w.p.close();
              w.h.close();
            }
          }
        },
      ),
      { numRuns: 40, seed: 20261205 },
    );
    // The generator must reach worlds where the change matters, or the property proves little.
    expect(bAttributed).toBeGreaterThan(0);
    expect(promotedRuns).toBeGreaterThan(0);
  }, 300_000);
});
