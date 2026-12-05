// Persona 9: the same repository reached through two connections (two tokens of one provider).
import { describe, expect, it } from 'vitest';
import { buildCanonical, computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: same repo via two connections', () => {
  const f = new FixtureBuilder()
    .connection('c1', PROV_ALPHA, { priority: 0 })
    .connection('c2', PROV_ALPHA, { priority: 1 })
    .repo('r1', 'c1', { canonical: 'canon-shared', fullName: 'octo-org/shared' })
    .repo('r2', 'c2', { canonical: 'canon-shared', fullName: 'octo-org/shared' });
  for (const d of ['10', '11', '12']) {
    const s = f.commit('r1', `2026-09-${d}T10:00:00Z`);
    f.commit('r2', `2026-09-${d}T10:00:00Z`, {}, s);
  }
  f.cells('r1', ['2026-09'], 'synced').cells('r2', ['2026-09'], 'synced');
  const input = f.build();
  const r = computeAnalytics(input, yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // 6 observations of 3 SHAs → 3 commits; expected (r1, 09) and (r2, 09), both synced.
    expect(headline(r)).toEqual({ commits: 3, activeDays: 3, longestStreak: 3, coverageRatio: 1 });
  });

  it('one canonical commit per SHA, one lineage, both connections credited', () => {
    const build = buildCanonical(input, { dateBasis: 'author' });
    expect(build.commits.size).toBe(3);
    expect([...build.commits.values()].map((c) => c.observationCount)).toEqual([2, 2, 2]);
    expect(value(r.repos.top)).toEqual([
      { lineageId: 'canon-shared', label: 'octo-org/shared', fullNames: ['octo-org/shared'], repositoryIds: ['r1', 'r2'], commits: 3, prs: 0, reviews: 0 },
    ]);
    expect(r.perConnection.map((p) => [p.connectionId, value(p.commits)])).toEqual([
      ['c1', 3],
      ['c2', 3],
    ]);
    expect(value(r.commits.venn)).toEqual([{ providers: ['prov-alpha'], count: 3 }]);
  });
});
