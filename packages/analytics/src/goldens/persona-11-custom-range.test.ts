// Persona 11: a custom range 2025-11-15 .. 2026-02-15 (inclusive), with runs crossing both ends.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, makeParams, value } from '../test-support/index.js';

describe('persona: custom range', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  for (const d of ['2025-11-14', '2025-11-15', '2025-11-16', '2025-12-31', '2026-01-01', '2026-02-15', '2026-02-16']) f.commit('r1', `${d}T10:00:00Z`);
  f.cells('r1', ['2025-11', '2025-12', '2026-01', '2026-02'], 'synced');
  const r = computeAnalytics(f.build(), makeParams({ now: DEFAULT_NOW, kind: 'custom', start: '2025-11-15', endExclusive: '2026-02-16' }));

  it('headline numbers', () => {
    // In range: Nov 15, 16, Dec 31, Jan 1, Feb 15 → 5. Clipped runs: Nov 15-16 (2), Dec 31-Jan 1 (2), Feb 15 (1).
    expect(headline(r)).toEqual({ commits: 5, activeDays: 5, longestStreak: 2, coverageRatio: 1 });
  });

  it('boundary runs on both sides; the earliest tied run wins', () => {
    const s = value(r.activity.longestStreak);
    expect(s.start).toBe('2025-11-15');
    expect(s.continuesFromPreviousPeriod).toBe(true);
    // Nov 14-16 is 3 days unclipped; Feb 15-16 is 2 days unclipped, 1 inside.
    expect(s.crossBoundaryRuns).toEqual([
      { side: 'start', clippedLength: 2, unclippedLength: 3 },
      { side: 'end', clippedLength: 1, unclippedLength: 2 },
    ]);
    // Nov 15-30 (16) + Dec (31) + Jan (31) + Feb 1-15 (15) = 93 days.
    expect(r.period.elapsedDays).toBe(93);
    expect(value(r.activity.busiestMonth)).toEqual({ month: '2025-11', count: 2 });
    expect(r.activity.currentStreak).toEqual({ status: 'not_collected', reason: 'out_of_range' });
  });
});
