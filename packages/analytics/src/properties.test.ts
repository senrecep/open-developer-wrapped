// Property tests (fast-check, fixed seed, ≥ 200 runs) for the canonical build and the period metrics.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addDays, available, daysBetween, type CanonicalCommit, type CommitObservation, type Sha } from '@odw/domain';
import { buildCanonical, computeAnalytics, type AnalyticsInput, type AnalyticsParams, type CanonicalBuild } from './index.js';
import { DEV_EMAIL, FixtureBuilder, OTHER_EMAIL, PROV_ALPHA, PROV_BETA, makeParams, sha } from './test-support/index.js';

const RUNS = { numRuns: 200, seed: 20260101 };

const shaSpec = fc.record({ dayOffset: fc.integer({ min: 0, max: 500 }), hour: fc.integer({ min: 0, max: 23 }), merge: fc.boolean(), mine: fc.boolean() });
const obsSpec = fc.record({
  shaIdx: fc.integer({ min: 0, max: 24 }),
  repoIdx: fc.integer({ min: 0, max: 3 }),
  additions: fc.option(fc.integer({ min: 0, max: 50 }), { nil: null }),
  reachable: fc.boolean(),
});
const world = fc.record({
  shas: fc.array(shaSpec, { minLength: 25, maxLength: 25 }),
  obs: fc.array(obsSpec, { minLength: 0, maxLength: 60 }),
  timezone: fc.constantFrom('UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati'),
  kind: fc.constantFrom<'year' | 'month' | 'custom'>('year', 'month', 'custom'),
  nowOffset: fc.integer({ min: 0, max: 520 }),
  basis: fc.constantFrom<'commits_only' | 'all_events'>('commits_only', 'all_events'),
});

const DAY_MS = 86_400_000;
const BASE = Date.parse('2025-06-01T00:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();

type World = typeof world extends fc.Arbitrary<infer T> ? T : never;

function buildWorld(w: World): { input: AnalyticsInput; params: AnalyticsParams } {
  const f = new FixtureBuilder()
    .connection('c1', PROV_ALPHA, { priority: 0 })
    .connection('c2', PROV_BETA, { priority: 1 })
    .repo('r0', 'c1')
    .repo('r1', 'c1', { isFork: true })
    .repo('r2', 'c2', { canonical: 'canon-r0' })
    .repo('r3', 'c2');
  const seen = new Set<string>();
  for (const o of w.obs) {
    const key = `${o.shaIdx}:${o.repoIdx}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const s = w.shas[o.shaIdx];
    if (s === undefined) continue;
    f.commit(
      `r${o.repoIdx}`,
      iso(BASE + s.dayOffset * DAY_MS + s.hour * 3_600_000),
      { email: s.mine ? DEV_EMAIL : OTHER_EMAIL, parents: s.merge ? 2 : 1, additions: o.additions, reachable: o.reachable },
      sha(o.shaIdx + 1),
    );
  }
  for (const r of ['r0', 'r1', 'r2', 'r3']) f.cells(r, ['2025-06', '2025-12', '2026-03'], 'synced');
  const now = iso(BASE + w.nowOffset * DAY_MS + 12 * 3_600_000);
  const period =
    w.kind === 'year'
      ? { start: '2026-01-01', endExclusive: '2027-01-01' }
      : w.kind === 'month'
        ? { start: '2026-02-01', endExclusive: '2026-03-01' }
        : { start: '2025-10-10', endExclusive: '2026-02-20' };
  const params = makeParams({ now, kind: w.kind, ...period, timezone: w.timezone, activeDayBasis: w.basis, includeOrphaned: true });
  return { input: f.build(), params };
}

function shuffle<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let s = seed >>> 0 || 1;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1_103_515_245 + 12_345) >>> 0;
    const j = s % (i + 1);
    const a = out[i];
    const b = out[j];
    if (a !== undefined && b !== undefined) {
      out[i] = b;
      out[j] = a;
    }
  }
  return out;
}

function plain(b: CanonicalBuild): unknown {
  return {
    commits: [...b.commits.entries()].sort(),
    attribution: [...b.attribution.entries()].sort(),
    repoMembership: [...b.repoMembership.entries()].sort(),
    issues: b.issues,
  };
}

/** The part of a canonical commit that survives re-feeding it as observations (not observationCount/statsConflict). */
function projection(b: CanonicalBuild): unknown {
  return [...b.commits.values()]
    .map((c) => ({ sha: c.sha, isMerge: c.isMerge, activityAt: c.activityAt, kind: c.activityAtKind, providers: c.providers, stats: c.stats }))
    .sort((x, y) => (x.sha < y.sha ? -1 : 1))
    .concat([{ attribution: [...b.attribution.entries()].sort(), membership: [...b.repoMembership.entries()].sort() } as never]);
}

/** Re-feed: one synthetic observation per SHA × membership, built from the canonical output. */
function refeed(input: AnalyticsInput, b: CanonicalBuild): AnalyticsInput {
  const byRepo = new Map(input.repositories.map((r) => [r.id, r]));
  const observations: CommitObservation[] = [];
  for (const [s, c] of b.commits as ReadonlyMap<Sha, CanonicalCommit>) {
    for (const repoId of b.repoMembership.get(s) ?? []) {
      const r = byRepo.get(repoId);
      if (r === undefined) continue;
      const template = input.observations.find((o) => o.sha === s && o.repositoryId === repoId) ?? input.observations.find((o) => o.sha === s);
      if (template === undefined) continue;
      observations.push({
        ...template,
        connectionId: r.connectionId,
        repositoryId: repoId,
        author: { provider: r.provider, instanceBaseUrl: template.author.instanceBaseUrl, email: b.attribution.has(s) ? DEV_EMAIL : OTHER_EMAIL },
        authorDate: available(c.activityAt),
        providerDate: c.activityAt,
        providerDateKind: c.activityAtKind,
        parentShas: c.isMerge ? [sha(0xfff000), sha(0xfff001)] : [sha(0xfff000)],
        stats: c.stats,
      });
    }
  }
  return { ...input, observations };
}

function finiteEverywhere(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(finiteEverywhere);
  if (v !== null && typeof v === 'object') return Object.values(v).every(finiteEverywhere);
  return true;
}

describe('buildCanonical properties', () => {
  it('is idempotent: re-feeding its output reproduces it', () => {
    fc.assert(
      fc.property(world, (w) => {
        const { input, params } = buildWorld(w);
        const once = buildCanonical(input, params);
        const twice = buildCanonical(refeed(input, once), params);
        expect(projection(twice)).toEqual(projection(once));
      }),
      RUNS,
    );
  });

  it('is order-invariant', () => {
    fc.assert(
      fc.property(world, fc.integer({ min: 1, max: 1_000_000 }), (w, seed) => {
        const { input, params } = buildWorld(w);
        const shuffled = { ...input, observations: shuffle(input.observations, seed), repoShas: shuffle(input.repoShas, seed + 1) };
        expect(plain(buildCanonical(shuffled, params))).toEqual(plain(buildCanonical(input, params)));
        expect(computeAnalytics(shuffled, params)).toEqual(computeAnalytics(input, params));
      }),
      RUNS,
    );
  });

  it('is duplicate-insensitive', () => {
    fc.assert(
      fc.property(world, (w) => {
        const { input, params } = buildWorld(w);
        const doubled = { ...input, observations: [...input.observations, ...input.observations], repoShas: [...input.repoShas, ...input.repoShas] };
        expect(plain(buildCanonical(doubled, params))).toEqual(plain(buildCanonical(input, params)));
        expect(computeAnalytics(doubled, params)).toEqual(computeAnalytics(input, params));
      }),
      RUNS,
    );
  });
});

/**
 * A reported streak lies inside [period.start, periodEnd): its start and end are in the period, its length is the
 * number of days from start to end, and every one of those days is an active day of the period.
 */
function expectClipped(r: ReturnType<typeof computeAnalytics>, streak: { length: number; start: string | null; end: string | null }): void {
  if (streak.length === 0) {
    expect(streak.start).toBeNull();
    expect(streak.end).toBeNull();
    return;
  }
  const { start, end } = streak;
  if (start === null || end === null) throw new Error('a non-empty streak has a start and an end');
  expect(start >= r.period.start).toBe(true);
  expect(end < r.period.periodEnd).toBe(true);
  expect(r.period.periodEnd <= r.period.endExclusive).toBe(true);
  expect(daysBetween(start as never, end as never) + 1).toBe(streak.length);
  // `daily` lists the period's active days under the chosen active-day basis.
  const active = new Set(r.activity.daily.map((d) => d.date as string));
  for (let i = 0; i < streak.length; i += 1) expect(active.has(addDays(start as never, i))).toBe(true);
}

describe('computeAnalytics properties', () => {
  it('keeps totals, Venn cells, streaks and numbers consistent', () => {
    fc.assert(
      fc.property(world, (w) => {
        const { input, params } = buildWorld(w);
        const r = computeAnalytics(input, params);
        if (r.commits.total.status !== 'available') throw new Error('total should be available');
        const total = r.commits.total.value.value;
        // totals ≤ Σ per-lineage (a commit credited to several lineages counts once in the total).
        if (r.commits.byRepoGroup.status === 'available') {
          expect(total).toBeLessThanOrEqual(r.commits.byRepoGroup.value.reduce((s, l) => s + l.commits, 0));
        }
        // Venn cells partition the total.
        if (r.commits.venn.status === 'available') expect(r.commits.venn.value.reduce((s, c) => s + c.count, 0)).toBe(total);
        const longest = r.activity.longestStreak;
        if (longest.status === 'available') {
          expectClipped(r, longest.value);
          expect(longest.value.length).toBeLessThanOrEqual(r.period.elapsedDays);
          for (const run of longest.value.crossBoundaryRuns) expect(run.clippedLength).toBeLessThanOrEqual(run.unclippedLength);
          const current = r.activity.currentStreak;
          if (current.status === 'available') {
            expectClipped(r, current.value);
            expect(longest.value.length).toBeGreaterThanOrEqual(current.value.length);
            expect(current.value.length).toBeLessThanOrEqual(current.value.unclippedLength);
          }
        }
        expect(finiteEverywhere(r)).toBe(true);
      }),
      RUNS,
    );
  });
});

/** Dense runs of active days placed around the period's start and end, so the boundary clips some of them. */
const streakWorld = fc.record({
  timezone: fc.constantFrom('UTC', 'America/Los_Angeles', 'Pacific/Kiritimati'),
  kind: fc.constantFrom<'year' | 'month' | 'custom'>('year', 'month', 'custom'),
  /** Days after the period start for `now`; past the end means the whole period has elapsed. */
  nowOffset: fc.integer({ min: 0, max: 400 }),
  runs: fc.array(
    fc.record({ anchor: fc.constantFrom<'start' | 'end'>('start', 'end'), offset: fc.integer({ min: -25, max: 25 }), length: fc.integer({ min: 1, max: 30 }) }),
    { minLength: 1, maxLength: 5 },
  ),
});
type StreakWorld = typeof streakWorld extends fc.Arbitrary<infer T> ? T : never;

const STREAK_PERIODS = {
  year: { start: '2026-01-01', endExclusive: '2027-01-01' },
  month: { start: '2026-02-01', endExclusive: '2026-03-01' },
  custom: { start: '2025-10-10', endExclusive: '2026-02-20' },
} as const;

/** Local noon in each zone: UTC noon shifted by the zone offset (LA standard time; DST keeps the same civil date). */
const NOON_SHIFT_HOURS: Record<StreakWorld['timezone'], number> = { UTC: 0, 'America/Los_Angeles': 8, 'Pacific/Kiritimati': -14 };

function buildStreakWorld(w: StreakWorld): ReturnType<typeof computeAnalytics> {
  const period = STREAK_PERIODS[w.kind];
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  const days = new Set<string>();
  for (const run of w.runs) {
    const first = addDays((run.anchor === 'start' ? period.start : period.endExclusive) as never, run.offset);
    for (let i = 0; i < run.length; i += 1) days.add(addDays(first as never, i));
  }
  for (const d of days) f.commit('r1', iso(Date.parse(`${d}T12:00:00Z`) + NOON_SHIFT_HOURS[w.timezone] * 3_600_000));
  const nowMs = Date.parse(`${period.start}T12:00:00Z`) + w.nowOffset * DAY_MS;
  return computeAnalytics(f.build(), makeParams({ now: iso(nowMs), kind: w.kind, ...period, timezone: w.timezone }));
}

describe('streak clipping property', () => {
  it('reports longest and current streaks inside [period.start, periodEnd)', () => {
    fc.assert(
      fc.property(streakWorld, (w) => {
        const r = buildStreakWorld(w);
        const longest = r.activity.longestStreak;
        if (longest.status !== 'available') throw new Error(`longest streak should be available: ${JSON.stringify(longest)}`);
        expectClipped(r, longest.value);
        expect(longest.value.length).toBeLessThanOrEqual(r.period.elapsedDays);
        for (const run of longest.value.crossBoundaryRuns) expect(run.clippedLength).toBeLessThan(run.unclippedLength);
        // The current streak exists only while today is inside the period (out_of_range otherwise).
        const current = r.activity.currentStreak;
        if (current.status === 'available') {
          expectClipped(r, current.value);
          expect(longest.value.length).toBeGreaterThanOrEqual(current.value.length);
        }
      }),
      RUNS,
    );
  });

  it('generates runs the period boundary cuts, on both sides', () => {
    const sides = new Set<string>();
    for (const w of fc.sample(streakWorld, { seed: RUNS.seed, numRuns: 200 })) {
      const longest = buildStreakWorld(w).activity.longestStreak;
      if (longest.status === 'available') for (const x of longest.value.crossBoundaryRuns) sides.add(x.side);
    }
    expect(sides).toEqual(new Set(['start', 'end']));
  });
});

describe('generator sanity', () => {
  it('produces worlds with counted commits, merges and multi-repository SHAs', () => {
    const samples = fc.sample(world, { seed: RUNS.seed, numRuns: 200 }).map(buildWorld);
    const totals = samples.map(({ input, params }) => computeAnalytics(input, params).commits.total);
    expect(totals.some((t) => t.status === 'available' && t.value.value > 0)).toBe(true);
    expect(samples.some(({ input, params }) => [...buildCanonical(input, params).repoMembership.values()].some((m) => m.length > 1))).toBe(true);
    expect(samples.some(({ input, params }) => [...buildCanonical(input, params).commits.values()].some((c) => c.isMerge))).toBe(true);
  });
});
