// A repository lost on one connection is no gap while this report still reads the same repository through another one.
import { asConnectionId } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from './index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, yearParams } from './test-support/index.js';
import type { AnalyticsParams, CoverageCell } from './types.js';

/** r1 (lost, on c1) and r2 (on c2) are copies of one repository, both holding the March commit. */
function run(o: { copy?: CoverageCell['status']; canonical?: string; copyLost?: boolean; change?: (f: FixtureBuilder) => void; params?: Partial<AnalyticsParams> } = {}) {
  const f = new FixtureBuilder()
    .connection('c1', PROV_ALPHA)
    .connection('c2', PROV_ALPHA)
    .repo('r1', 'c1', { canonical: 'canon', accessState: 'lost' })
    .repo('r2', 'c2', { canonical: o.canonical ?? 'canon', accessState: o.copyLost === true ? 'lost' : 'accessible' });
  const s = f.commit('r1', '2026-03-02T10:00:00Z');
  f.commit('r2', '2026-03-02T10:00:00Z', {}, s);
  f.cells('r1', ['2026-03'], 'failed', { reason: 'access_lost', pushedInMonth: true }).cells('r2', ['2026-03'], o.copy ?? 'synced');
  o.change?.(f);
  const { failingRepos, blocking } = computeAnalytics(f.build(), { ...yearParams(2026, DEFAULT_NOW), ...o.params }).coverage;
  return { failing: failingRepos.map((r) => [r.repositoryId, r.reason]), blocking };
}
const GAP = { failing: [['r1', 'access_lost']], blocking: true };

describe('coverage of a lost repository copy', () => {
  it('is complete when another connection reads the repository', () => {
    expect(run()).toEqual({ failing: [], blocking: false });
  });

  it('stays a gap when the copy is not fully synced', () => {
    for (const copy of ['not_synced', 'partial', 'failed'] as const) expect(run({ copy }).failing).toContainEqual(['r1', 'access_lost']);
  });

  it('stays a gap when the copy is another repository', () => {
    expect(run({ canonical: 'other' })).toEqual(GAP);
  });

  it('stays a gap when the copy is excluded, or its connection no longer syncs', () => {
    expect(run({ change: (f) => f.excluded.push('r2') })).toEqual(GAP);
    for (const status of ['disabled', 'needs_auth'] as const) expect(run({ change: (f) => void (f.connections[1]!.status = status) })).toEqual(GAP);
  });

  it('stays a gap when the report is filtered to the lost copy', () => {
    expect(run({ params: { connectionIds: [asConnectionId('c1')] } })).toEqual(GAP);
    expect(run({ params: { repositoryIds: ['r1'] } })).toEqual(GAP);
  });

  it('stays a gap when every copy is lost', () => {
    expect(run({ copyLost: true, copy: 'failed' }).failing).toEqual([['r1', 'access_lost'], ['r2', 'failed']]);
  });

  it('stays a gap in a month the copy does not cover', () => {
    expect(run({ change: (f) => void f.cells('r1', ['2026-02'], 'failed', { reason: 'access_lost' }) })).toEqual(GAP);
  });
});
