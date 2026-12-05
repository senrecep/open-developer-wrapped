// Goldens A and B (issue 52): streaks that cross a period boundary. Every expectation is a hand-derived literal.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { FixtureBuilder, PROV_ALPHA, yearParams, type ParamsOptions } from '../test-support/index.js';

const NOW_2026 = '2026-03-31T12:00:00Z';
const NOW_2025 = '2026-01-15T00:00:00Z';

/**
 * Golden A, America/Los_Angeles (UTC−8 in winter). Local noon = 20:00Z. Active local days:
 * 2025-12-29, 12-30, 12-31 (the 2026-01-01T07:30Z commit is 2025-12-31 23:30 local), 2026-01-01, 01-02, 01-03
 * → one 6-day run 2025-12-29..2026-01-03.
 */
function goldenA(decStatus: 'synced' | 'not_synced') {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
  for (const at of ['2025-12-29T20:00:00Z', '2025-12-30T20:00:00Z', '2026-01-01T07:30:00Z', '2026-01-01T20:00:00Z', '2026-01-02T20:00:00Z', '2026-01-03T20:00:00Z']) {
    f.commit('ra', at);
  }
  f.cells('ra', ['2025-12'], decStatus).cells('ra', ['2026-01', '2026-02', '2026-03'], 'synced');
  return f.build();
}

const LA: Partial<ParamsOptions> = { timezone: 'America/Los_Angeles' };

describe('golden A (timezone boundary)', () => {
  it('2026: clipped to Jan 1-3, continues from the previous year', () => {
    const r = computeAnalytics(goldenA('synced'), yearParams(2026, NOW_2026, LA));
    expect(r.activity.longestStreak).toEqual({
      status: 'available',
      value: {
        // 2026-01-01..2026-01-03 inside the period = 3 days; the run started 2025-12-29 (6 days unclipped).
        length: 3,
        start: '2026-01-01',
        end: '2026-01-03',
        continuesFromPreviousPeriod: true,
        continuesIntoNextPeriod: false,
        previousPeriodDataAvailable: { status: 'available', value: true },
        crossBoundaryRuns: [{ side: 'start', clippedLength: 3, unclippedLength: 6 }],
      },
    });
    // 3 commits on Jan 1-3 local; the 07:30Z commit is Dec 31 local.
    expect(r.commits.total.status === 'available' && r.commits.total.value.value).toBe(3);
  });

  it('2025: clipped to Dec 29-31, continues into the next year', () => {
    const r = computeAnalytics(goldenA('synced'), yearParams(2025, NOW_2025, LA));
    const s = r.activity.longestStreak;
    expect(s.status).toBe('available');
    if (s.status !== 'available') return;
    // 2025-12-29..12-31 = 3 days (Dec 31 comes from the 2026-01-01T07:30Z commit).
    expect(s.value.length).toBe(3);
    expect(s.value.start).toBe('2025-12-29');
    expect(s.value.end).toBe('2025-12-31');
    expect(s.value.continuesIntoNextPeriod).toBe(true);
    expect(s.value.continuesFromPreviousPeriod).toBe(false);
    expect(s.value.crossBoundaryRuns).toEqual([{ side: 'end', clippedLength: 3, unclippedLength: 6 }]);
    // 2025 local days: Dec 29, 30, 31 → 3 commits.
    expect(r.commits.total.status === 'available' && r.commits.total.value.value).toBe(3);
    // The period is over (today 2026-01-14 local): the current streak is out of range.
    expect(r.activity.currentStreak).toEqual({ status: 'not_collected', reason: 'out_of_range' });
  });

  it('Dec-2025 not synced: previous-period data is unavailable', () => {
    const r = computeAnalytics(goldenA('not_synced'), yearParams(2026, NOW_2026, LA));
    const s = r.activity.longestStreak;
    if (s.status !== 'available') throw new Error('expected available');
    // ra is active in 2026-01-01..01-07 and its 2025-12 cell is not synced.
    expect(s.value.previousPeriodDataAvailable).toEqual({ status: 'unavailable', reason: 'previous_period_not_collected' });
    expect(s.value.length).toBe(3);
  });

  it('in UTC the 07:30Z commit lands on Jan 1 and the run is unchanged in length', () => {
    const r = computeAnalytics(goldenA('synced'), yearParams(2026, NOW_2026));
    const s = r.activity.longestStreak;
    if (s.status !== 'available') throw new Error('expected available');
    // UTC days: Dec 29, 30, Jan 1 (07:30Z and 20:00Z), Jan 2, Jan 3; Dec 31 is empty → 2026 run Jan 1-3 = 3,
    // not continuing from 2025 (Dec 31 inactive).
    expect(s.value.length).toBe(3);
    expect(s.value.continuesFromPreviousPeriod).toBe(false);
    expect(s.value.crossBoundaryRuns).toEqual([]);
  });
});

/**
 * Golden B, UTC. Run 1: 2025-11-23..2026-01-02 = 8 (Nov) + 31 (Dec) + 2 (Jan) = 41 days. Run 2: 2026-03-02..03-06 = 5.
 */
function goldenB() {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('rb', 'c1');
  for (let d = Date.parse('2025-11-23T12:00:00Z'); d <= Date.parse('2026-01-02T12:00:00Z'); d += 86_400_000) {
    f.commit('rb', new Date(d).toISOString());
  }
  for (const dd of ['02', '03', '04', '05', '06']) f.commit('rb', `2026-03-${dd}T12:00:00Z`);
  f.cells('rb', ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03'], 'synced');
  return f.build();
}

describe('golden B (long run across the year boundary)', () => {
  it('2026: the 5-day March run wins over the clipped 2-day January tail', () => {
    const r = computeAnalytics(goldenB(), yearParams(2026, NOW_2026));
    const s = r.activity.longestStreak;
    if (s.status !== 'available') throw new Error('expected available');
    expect(s.value.length).toBe(5);
    expect(s.value.start).toBe('2026-03-02');
    expect(s.value.end).toBe('2026-03-06');
    expect(s.value.continuesFromPreviousPeriod).toBe(false);
    // Jan 1-2 = 2 days in the period, 41 days unclipped.
    expect(s.value.crossBoundaryRuns).toContainEqual({ side: 'start', clippedLength: 2, unclippedLength: 41 });
    expect(s.value.previousPeriodDataAvailable).toEqual({ status: 'available', value: true });
    // 2 (Jan) + 5 (Mar) commits.
    expect(r.commits.total.status === 'available' && r.commits.total.value.value).toBe(7);
  });

  it('2025: Nov 23 - Dec 31 = 39 days, continuing into 2026', () => {
    const r = computeAnalytics(goldenB(), yearParams(2025, NOW_2025));
    const s = r.activity.longestStreak;
    if (s.status !== 'available') throw new Error('expected available');
    // 8 (Nov 23-30) + 31 (Dec) = 39.
    expect(s.value.length).toBe(39);
    expect(s.value.continuesIntoNextPeriod).toBe(true);
    expect(s.value.crossBoundaryRuns).toEqual([{ side: 'end', clippedLength: 39, unclippedLength: 41 }]);
  });
});
