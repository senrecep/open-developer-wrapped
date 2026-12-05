// Persona 6: one repository failed to sync in a month it was pushed to.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: partial coverage', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').repo('r2', 'c1');
  for (const d of ['02', '03', '04']) f.commit('r1', `2026-03-${d}T10:00:00Z`);
  f.commit('r2', '2026-04-06T10:00:00Z');
  f.commit('r2', '2026-04-07T10:00:00Z');
  f.cells('r1', ['2026-03'], 'synced');
  f.cells('r2', ['2026-04'], 'failed', { reason: 'provider_error', pushedInMonth: true });
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // Stored commits still count: 3 + 2 = 5 on 5 days; longest Mar 2-4 = 3.
    // Expected cells (r1, 03) synced and (r2, 04) failed → 1 / 2.
    expect(headline(r)).toEqual({ commits: 5, activeDays: 5, longestStreak: 3, coverageRatio: 0.5 });
  });

  it('blocking with the failing repository listed', () => {
    expect(r.coverage.blocking).toBe(true);
    expect(r.coverage.failingRepos).toEqual([{ repositoryId: 'r2', fullName: 'octo-org/r2', reason: 'provider_error' }]);
    expect(value(r.commits.total).coverage).toEqual({ available: 1, total: 2 });
  });
});
