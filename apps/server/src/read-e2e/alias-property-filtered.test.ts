// Filtered mode end to end (§12.4 "filtered mode", P8): a repository walked with the provider account filter gives the
// same analytics as the same repository walked unfiltered, and leaving the mode converges.
//
// Property 1: path F declares `semantics.authorFilteredWalk` and a small yearly threshold, so its repositories switch
// to filtered walks part-way through the first run; path U walks the same world unfiltered. Both sync, wait more than
// seven days (so F's second run is a weekly re-walk) and sync again; then totals, per-repository counts, activity, lines,
// message statistics and verification agree. coAuthored is left out of property 1: it counts other people's commits
// naming the developer, and filtered mode does not fetch other people's commits (a documented limitation).
// Property 2: after a filtered sync, an email the account filter cannot cover (b) is confirmed over /api/identity:
// reattribute takes the repositories out of filtered mode, and after the next run the analytics, coAuthored included,
// equal those of a world where b was confirmed before its first sync.
//
// The fake's account filter returns the account's own commits and commits by its verified (linked) emails. This test
// proves the engine's behaviour against that model only; it does not prove how GitHub's author filter really treats
// linked emails, co-authors or rewritten history (OQ-GH5 stays open). Synthetic data only.
import { computeAnalytics, type AnalyticsResult } from '@odw/analytics';
import { capabilities } from '@odw/analytics/test-support';
import { analyticsSettings, type AnalyticsScope } from '@odw/db';
import { toInstantUtc } from '@odw/domain';
import type { BranchDTO, CommitDTO } from '@odw/provider-sdk';
import { commit, createHarness, repo, sha, VIEWER_EMAILS, type Harness } from '@odw/sync/test-support';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { buildParams, developerTimezone } from '../read-model/dashboard.js';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { parseDashboardQuery } from '../read-model/query.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';

const DAY = 86_400_000;
/** The account id addConnection('k1') gives the developer (the confirmed provider_account alias). */
const ACCOUNT = 'ext-k1';
/** The account's verified provider email: the account filter matches it, and it is confirmed in every world. */
const LINKED = (VIEWER_EMAILS.find((v) => v.verified)?.email ?? '').toLowerCase();
const EMAIL = { me: 'dev-unlisted@example.com', v: LINKED, b: 'b@example.com', s: 'stranger@example.com' } as const;
/** me: the account's commits; v: commits by its linked email; b: an email not linked to the account; s: a stranger. */
type Who = keyof typeof EMAIL;
const USER: Record<Who, string | undefined> = { me: ACCOUNT, v: undefined, b: 'user-b', s: 'user-s' };
const TYPES = ['feat', 'fix', 'docs', 'chore'] as const;

/** A stranger's commit names b or the developer as a co-author on some n; nobody's otherwise. */
function coAuthorsOf(n: number, who: Who): string[] {
  if (who !== 's') return [];
  return n % 3 === 0 ? [EMAIL.b] : n % 3 === 1 ? [EMAIL.v] : [];
}

function by(n: number, parents: number[], who: Who, iso: string): CommitDTO {
  const c = commit(n, parents, USER[who] ?? 'unused');
  const { externalUserId: _drop, ...author } = c.author as CommitDTO['author'] & { externalUserId?: string };
  const coAuthors = coAuthorsOf(n, who);
  return {
    ...c,
    author: { ...author, ...(USER[who] !== undefined ? { externalUserId: USER[who] } : {}), email: EMAIL[who] },
    authorDate: { status: 'available', value: iso },
    committerDate: { status: 'available', value: iso },
    providerDate: iso,
    message: `${TYPES[n % TYPES.length]}: change ${n}${'x'.repeat(n % 5)}`,
    verification: { status: 'available', value: n % 3 === 0 ? { verified: true, reason: 'valid' } : { verified: false, reason: 'unsigned' } },
    coAuthors: coAuthors.map((email) => ({ email, externalUserId: null })),
  } as CommitDTO;
}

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

const commitArb = (authors: readonly Who[]): fc.Arbitrary<GenCommit> =>
  fc.record({
    who: fc.constantFrom(...authors),
    parents: fc.array(fc.nat(), { maxLength: 2 }),
    day: fc.integer({ min: -60, max: 140 }),
    minute: fc.nat(24 * 60 - 1),
  });
const repoArb = (authors: readonly Who[]): fc.Arbitrary<GenRepo> =>
  fc.record({ commits: fc.array(commitArb(authors), { minLength: 1, maxLength: 9 }), otherTip: fc.nat() });

interface WorldSpec {
  repos: number[];
  graphs: Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }>;
  stats: Map<string, [number, number, number]>;
}

function generatedWorld(repos: readonly GenRepo[]): WorldSpec {
  const graphs = new Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }>();
  const stats = new Map<string, [number, number, number]>();
  repos.forEach((r, ri) => {
    const base = 100 * (ri + 1);
    const commits = r.commits.map((c, i) => {
      const parents = i === 0 ? [] : [...new Set(c.parents.map((p) => base + (p % i)))];
      const at = new Date(Date.UTC(2026, 0, 1 + c.day) + c.minute * 60_000).toISOString();
      stats.set(sha(base + i), [3 * i + 1, i, 1]);
      return by(base + i, parents, c.who, at);
    });
    graphs.set(`r${ri + 1}`, {
      branches: [
        { name: 'main', tipSha: sha(base + commits.length - 1) },
        { name: 'topic', tipSha: sha(base + (r.otherTip % commits.length)) },
      ] as BranchDTO[],
      commits,
    });
  });
  return { repos: repos.map((_, i) => i + 1), graphs, stats };
}

interface World {
  h: Harness;
  p: P2Harness;
  cookie: string;
}

const worlds: World[] = [];
async function closeWorlds(): Promise<void> {
  while (worlds.length > 0) {
    const w = worlds.pop() as World;
    await w.h.engine.stop();
    w.p.close();
    w.h.close();
  }
}
afterEach(closeWorlds);

function insertEmailAlias(h: Harness, email: string, source: 'manual' | 'provider_email_api'): void {
  h.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at, connection_id)
       VALUES (?, 'dev-1', 'email', ?, 'confirmed', ?, '2026-05-01T00:00:00.000Z', ?)`,
    )
    .run(`alias-${email}`, email, source, source === 'provider_email_api' ? 'k1' : null);
}

const FILTERED_CAPS = { ...capabilities(), semantics: { ...capabilities().semantics, authorFilteredWalk: true } };

/**
 * A world over `spec`: the developer's account and its linked email are confirmed (and b with `bConfirmed`), the app is
 * served over the same database and the real engine. `filtered` declares the account-filtered walk with the yearly
 * threshold `threshold`.
 */
async function world(spec: WorldSpec, scope: AnalyticsScope, filtered: boolean, threshold: number, bConfirmed: boolean): Promise<World> {
  const h = createHarness(
    {
      repos: spec.repos.map((n) => repo(n)),
      graphs: spec.graphs,
      capabilities: filtered ? FILTERED_CAPS : capabilities(),
      stats: spec.stats,
    },
    { commitWalk: { filteredThresholdPerYear: threshold } },
  );
  h.addConnection('k1');
  insertEmailAlias(h, EMAIL.v, 'provider_email_api');
  if (bConfirmed) insertEmailAlias(h, EMAIL.b, 'manual');
  analyticsSettings.setDefaultScope(h.db, scope);
  const p = createP2Harness({ database: h.handle, syncEngine: h.engine });
  const w: World = { h, p, cookie: '' };
  worlds.push(w);
  w.cookie = await p.signIn();
  w.h.engine.start();
  return w;
}

async function sync(w: World): Promise<void> {
  w.h.engine.requestSync('k1', 'manual');
  await w.h.engine.settled();
  w.p.clock.advance(w.h.clock.now().getTime() - w.p.clock.now().getTime());
}

function advance(w: World, ms: number): void {
  w.h.clock.advance(ms);
  w.p.clock.advance(w.h.clock.now().getTime() - w.p.clock.now().getTime());
}

/** Repositories whose 'commits' checkpoint carries an author filter (filtered mode). */
const filteredRepos = (w: World): number =>
  (
    w.h.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM sync_checkpoint WHERE stream = 'commits' AND author_filter_hash IS NOT NULL")
      .get() as { n: number }
  ).n;

const openFilteredIssues = (w: World): number =>
  (
    w.h.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'filtered_mode' AND resolved_at IS NULL").get() as {
      n: number;
    }
  ).n;

function analytics(h: Harness): AnalyticsResult {
  const now = toInstantUtc(h.clock.now());
  const parsed = parseDashboardQuery(new URLSearchParams(), { timezone: developerTimezone(h.db), now });
  if (!parsed.ok) throw new Error('default query did not parse');
  const input = loadAnalyticsInput(h.db, { now: h.clock.now() });
  return computeAnalytics(input, { ...buildParams(parsed.query, input, analyticsSettings.get(h.db), now), includeOrphaned: true });
}

/** What the properties compare: repository groups without local ids, every commit-derived fact; coAuthored on request. */
function compared(r: AnalyticsResult, withCoAuthored: boolean): unknown {
  const { commits: c, activity: a } = r;
  const groups =
    c.byRepoGroup.status === 'available'
      ? c.byRepoGroup.value.map(({ label, fullNames, commits }) => ({ label, fullNames, commits }))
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
    busiestDay: a.busiestDay,
    linesAdded: r.lines.added,
    linesDeleted: r.lines.deleted,
    message: r.message,
    verifiedShare: r.verifiedShare,
    ...(withCoAuthored ? { coAuthored: r.coAuthored } : {}),
  };
}

const totalOf = (r: AnalyticsResult): number => (r.commits.total.status === 'available' ? r.commits.total.value.value : -1);

const SCOPES = ['all_branches', 'default_branch'] as const;
const RUNS = 100;

describe('filtered mode equals an unfiltered walk (generated worlds)', () => {
  it('property: totals and per-repository counts agree after the weekly re-walk', async () => {
    let switched = 0;
    let counted = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(repoArb(['me', 'v', 's']), { minLength: 1, maxLength: 2 }),
        fc.constantFrom(...SCOPES),
        fc.integer({ min: 0, max: 4 }),
        async (repos, scope, threshold) => {
          try {
            const u = await world(generatedWorld(repos), scope, false, threshold, false);
            const f = await world(generatedWorld(repos), scope, true, threshold, false);
            for (const w of [u, f]) {
              await sync(w);
              advance(w, 8 * DAY);
              await sync(w);
            }
            expect(filteredRepos(u)).toBe(0);
            expect(openFilteredIssues(f)).toBe(filteredRepos(f));
            if (filteredRepos(f) > 0) switched++;
            const expected = analytics(u.h);
            if (totalOf(expected) > 0) counted++;
            expect(compared(analytics(f.h), false)).toEqual(compared(expected, false));
          } finally {
            await closeWorlds();
          }
        },
      ),
      { numRuns: RUNS, seed: 20261206 },
    );
    // The generator must reach filtered worlds that count commits, or the property proves little.
    expect(switched).toBeGreaterThan(RUNS / 4);
    expect(counted).toBeGreaterThan(RUNS / 4);
  }, 600_000);

  it('property: confirming an unlinked email exits filtered mode and converges after the next run', async () => {
    let exited = 0;
    let bCounted = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(repoArb(['me', 'v', 'b', 's']), { minLength: 1, maxLength: 2 }),
        fc.constantFrom(...SCOPES),
        fc.integer({ min: 0, max: 2 }),
        async (repos, scope, threshold) => {
          try {
            const y = await world(generatedWorld(repos), scope, true, threshold, true);
            await sync(y);
            advance(y, DAY);
            await sync(y);
            // b cannot be covered by the account filter: y never switches.
            expect(filteredRepos(y)).toBe(0);

            const x = await world(generatedWorld(repos), scope, true, threshold, false);
            await sync(x);
            const wasFiltered = filteredRepos(x);
            const before = totalOf(analytics(x.h));
            const res = await x.p.post('/api/identity/aliases', { kind: 'email', email: 'B@Example.com' }, x.cookie);
            expect(res.status).toBe(201);
            // reattribute took every repository out of filtered mode; no provider call was needed for that.
            expect(filteredRepos(x)).toBe(0);
            expect(openFilteredIssues(x)).toBe(0);
            if (wasFiltered > 0) exited++;
            advance(x, DAY);
            await sync(x);
            const expected = analytics(y.h);
            if (totalOf(expected) > before) bCounted++;
            expect(compared(analytics(x.h), true)).toEqual(compared(expected, true));
          } finally {
            await closeWorlds();
          }
        },
      ),
      { numRuns: RUNS, seed: 20261207 },
    );
    expect(exited).toBeGreaterThan(RUNS / 4);
    expect(bCounted).toBeGreaterThan(0);
  }, 600_000);
});
