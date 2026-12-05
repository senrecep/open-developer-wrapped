// Persona 1: a synced connection with one repository and no commits in 2026.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: empty year', () => {
  const input = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').cells('r1', ['2026-01'], 'synced').build();
  const r = computeAnalytics(input, yearParams(2026, DEFAULT_NOW));

  it('headline numbers are zero, coverage has nothing expected', () => {
    // No commits → 0 / 0 / 0; no (repo, month) cell is expected (no commits, no push) → zero denominator → null.
    expect(headline(r)).toEqual({ commits: 0, activeDays: 0, longestStreak: 0, coverageRatio: null });
    expect(r.coverage.ratio).toEqual({ status: 'unavailable', reason: 'zero_denominator' });
  });

  it('zero is available, not missing; ratios fall back to zero_denominator', () => {
    expect(r.commits.total).toEqual({ status: 'available', value: { value: 0, coverage: { available: 0, total: 0 } } });
    expect(r.activity.avgPerActiveDay).toEqual({ status: 'unavailable', reason: 'zero_denominator' });
    expect(value(r.activity.busiestMonth)).toBeNull();
    // today (2026-12-05) is in the period; last sync 06:00Z is 6 h before now → not stale.
    expect(value(r.activity.currentStreak)).toEqual({ length: 0, unclippedLength: 0, start: null, end: null, stale: false, lastSyncAt: '2026-12-05T06:00:00.000Z' });
    // 2026-01-01 .. 2026-12-05 inclusive = 365 − 26 = 339 days.
    expect(r.period.elapsedDays).toBe(339);
  });
});
