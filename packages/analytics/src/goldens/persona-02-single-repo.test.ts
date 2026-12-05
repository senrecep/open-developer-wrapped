// Persona 2: one repository, a Monday-Friday run in February and two commits on 2026-07-15.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: single repo', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  for (const d of ['02', '03', '04', '05', '06']) f.commit('r1', `2026-02-${d}T10:00:00Z`);
  f.commit('r1', '2026-07-15T09:00:00Z');
  f.commit('r1', '2026-07-15T15:00:00Z');
  f.cells('r1', ['2026-02', '2026-07'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // 5 + 2 = 7 commits on 6 distinct days; longest run Feb 2-6 = 5; expected cells (r1, 02) and (r1, 07) both synced.
    expect(headline(r)).toEqual({ commits: 7, activeDays: 6, longestStreak: 5, coverageRatio: 1 });
  });

  it('busiest month and per-active-day average', () => {
    // Feb has 5 commits, Jul 2.
    expect(value(r.activity.busiestMonth)).toEqual({ month: '2026-02', count: 5 });
    // 7 commits / 6 active days.
    expect(value(r.activity.avgPerActiveDay)).toBe(7 / 6);
    // Busiest day: 2026-07-15 with 2 commits.
    expect(value(r.activity.busiestDay)).toEqual({ date: '2026-07-15', count: 2 });
    // Rolling 7-day window: Jan 31 - Feb 6 is the earliest window holding all 5 February commits.
    expect(value(r.activity.busiestWeek)).toEqual({ start: '2026-01-31', end: '2026-02-06', count: 5 });
  });
});
