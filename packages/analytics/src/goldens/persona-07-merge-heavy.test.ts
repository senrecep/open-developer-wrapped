// Persona 7: most commits are merges, which never count as commits, active days or lines.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: merge-heavy', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  f.commit('r1', '2026-02-02T10:00:00Z', { additions: 10 });
  f.commit('r1', '2026-02-03T10:00:00Z', { additions: 10 });
  for (const d of ['04', '05', '06']) f.commit('r1', `2026-02-${d}T10:00:00Z`, { parents: 2, additions: 500 });
  f.cells('r1', ['2026-02'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // 2 non-merge commits on Feb 2-3; the merges on Feb 4-6 add no active day.
    expect(headline(r)).toEqual({ commits: 2, activeDays: 2, longestStreak: 2, coverageRatio: 1 });
  });

  it('merges counted separately and excluded from lines', () => {
    expect(value(r.commits.merges)).toBe(3);
    // 10 + 10; the merges' 3 × 500 are excluded.
    expect(value(r.lines.added)).toEqual({ value: 20, coverage: { available: 2, total: 2 } });
  });
});
