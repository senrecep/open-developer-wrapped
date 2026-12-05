// Persona 8: an empty repository whose commit sync fails every month, next to an active one.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, monthRange, value, yearParams } from '../test-support/index.js';

describe('persona: empty repo', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('main', 'c1').repo('empty', 'c1');
  f.commit('main', '2026-08-10T10:00:00Z');
  f.cells('main', ['2026-08'], 'synced');
  f.cells('empty', monthRange('2026-01', '2026-12'), 'failed', { reason: 'empty_repository' });
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // The empty repository has no commits and no push → none of its cells is expected; (main, 08) is synced.
    expect(headline(r)).toEqual({ commits: 1, activeDays: 1, longestStreak: 1, coverageRatio: 1 });
  });

  it('listed as failing but not blocking; not an active repository', () => {
    expect(r.coverage.failingRepos).toEqual([{ repositoryId: 'empty', fullName: 'octo-org/empty', reason: 'empty_repository' }]);
    // Not in the previous period's top 5 (2025 had no activity) and never pushed.
    expect(r.coverage.blocking).toBe(false);
    expect(value(r.repos.active)).toBe(1);
    expect(value(r.repos.top).map((l) => l.label)).toEqual(['octo-org/main']);
  });
});
