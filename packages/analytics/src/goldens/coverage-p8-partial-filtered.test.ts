// P8 coverage: a heuristic stop ('partial' cells) is never synced and lists the repository with its reason; filtered
// mode is a caveat that leaves the ratio alone.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, yearParams } from '../test-support/index.js';

function fixture() {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').repo('r2', 'c1').repo('r3', 'c1');
  f.commit('r1', '2026-03-02T10:00:00Z');
  f.commit('r2', '2026-03-03T10:00:00Z');
  f.commit('r3', '2026-03-04T10:00:00Z');
  return f;
}

describe('coverage: partial cells and the filtered_mode caveat (P8)', () => {
  it('a partial cell counts as not synced and lists its repository with reason heuristic_stop', () => {
    const f = fixture();
    f.cells('r1', ['2026-03'], 'synced');
    f.cells('r2', ['2026-03'], 'partial', { reason: 'heuristic_stop' });
    f.cells('r3', ['2026-03'], 'synced');
    const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));
    expect(headline(r).coverageRatio).toBeCloseTo(2 / 3);
    expect(r.coverage).toMatchObject({ synced: 2, expected: 3, failingRepos: [{ repositoryId: 'r2', fullName: 'octo-org/r2', reason: 'heuristic_stop' }], caveatRepos: [] });
  });

  it('duplicate rows for one cell: failed > not_synced > partial > synced', () => {
    const worst = (statuses: Array<'synced' | 'partial' | 'not_synced' | 'failed'>) => {
      const f = fixture();
      for (const s of statuses) f.cells('r1', ['2026-03'], s, s === 'partial' ? { reason: 'heuristic_stop' } : {});
      f.cells('r2', ['2026-03']).cells('r3', ['2026-03']);
      return computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW)).coverage.failingRepos.map((x) => x.reason);
    };
    expect(worst(['synced', 'partial'])).toEqual(['heuristic_stop']);
    expect(worst(['partial', 'not_synced'])).toEqual(['not_synced']);
    expect(worst(['not_synced', 'partial', 'failed'])).toEqual(['failed']);
    expect(worst(['synced', 'synced'])).toEqual([]);
  });

  it('the filtered_mode caveat lists the repository under caveatRepos without changing ratio or failing repos', () => {
    const plain = fixture();
    plain.cells('r1', ['2026-03']).cells('r2', ['2026-03']).cells('r3', ['2026-03']);
    const filtered = fixture();
    filtered.cells('r1', ['2026-03']).cells('r2', ['2026-03']).cells('r3', ['2026-03', '2026-04'], 'synced', { caveat: 'filtered_mode' });
    filtered.cells('r1', ['2026-04'], 'synced', { caveat: 'filtered_mode' });
    const a = computeAnalytics(plain.build(), yearParams(2026, DEFAULT_NOW)).coverage;
    const b = computeAnalytics(filtered.build(), yearParams(2026, DEFAULT_NOW)).coverage;
    expect(b.ratio).toEqual(a.ratio);
    expect(b.failingRepos).toEqual([]);
    expect(a.caveatRepos).toEqual([]);
    expect(b.caveatRepos).toEqual([
      { repositoryId: 'r1', fullName: 'octo-org/r1', caveat: 'filtered_mode' },
      { repositoryId: 'r3', fullName: 'octo-org/r3', caveat: 'filtered_mode' },
    ]);
  });

  it('caveats of excluded repositories or outside the period are not listed', () => {
    const f = fixture();
    f.cells('r1', ['2025-06'], 'synced', { caveat: 'filtered_mode' });
    f.cells('r2', ['2026-03'], 'synced', { caveat: 'filtered_mode' });
    f.cells('r3', ['2026-03']).cells('r1', ['2026-03']);
    f.excluded.push('r2');
    const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));
    expect(r.coverage.caveatRepos).toEqual([]);
  });
});
