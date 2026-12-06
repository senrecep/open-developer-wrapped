// Sync coverage (§10.1, §10.9): synced / expected (repository, month) cells, the blocking rule and the failing repos.
import { available, unavailable } from '@odw/domain';
import { monthOf, monthsIn } from './calendar.js';
import type { Facts } from './facts.js';
import type { AnalyticsInput, CoverageCell, CoverageMetrics } from './types.js';
import { countedIn, type Window } from './window.js';

const RANK: Record<CoverageCell['status'], number> = { failed: 3, not_synced: 2, partial: 1, synced: 0 };
function rank(c: CoverageCell): number {
  return RANK[c.status];
}

function key(repositoryId: string, month: string): string {
  return `${month}\u0000${repositoryId}`;
}

/**
 * A (repository, month) cell is expected when the repository has in-scope commits in that month or the provider says
 * it was pushed to in that month. A missing cell for an expected pair counts as not synced. The coverage is blocking
 * when a repository with a non-synced cell was in the previous period's top 5 lineages or was pushed to in the period.
 * A 'partial' cell (heuristic stop) is not synced and lists its repository with its reason; a cell caveat (filtered
 * mode) lists the repository under caveatRepos without changing the ratio.
 */
export function computeCoverage(input: AnalyticsInput, facts: Facts, w: Window, previousTop5: ReadonlySet<string>): CoverageMetrics {
  const { selection } = facts;
  const months = new Set(monthsIn(w.start, w.periodEnd));
  const cells = new Map<string, CoverageCell>();
  const pushedRepos = new Set<string>();
  const caveats = new Map<string, CoverageMetrics['caveatRepos'][number]>();
  for (const cell of input.coverage) {
    if (!months.has(cell.month) || !selection.isSelected(cell.repositoryId) || selection.isExcluded(cell.repositoryId)) continue;
    const k = key(cell.repositoryId, cell.month);
    // Duplicate rows for one cell: the worst status wins (failed > not_synced > partial > synced).
    const prev = cells.get(k);
    if (prev === undefined || rank(cell) > rank(prev)) cells.set(k, cell);
    if (cell.pushedInMonth) pushedRepos.add(cell.repositoryId);
    if (cell.caveat !== undefined && !caveats.has(cell.repositoryId)) caveats.set(cell.repositoryId, { repositoryId: cell.repositoryId, fullName: cell.fullName, caveat: cell.caveat });
  }
  const expected = new Map<string, { repositoryId: string; month: string }>();
  for (const c of countedIn(facts, w)) {
    for (const r of c.scopedRepos) expected.set(key(r, monthOf(c.date)), { repositoryId: r, month: monthOf(c.date) });
  }
  for (const [k, cell] of cells) if (cell.pushedInMonth) expected.set(k, { repositoryId: cell.repositoryId, month: cell.month });

  let synced = 0;
  const problems = new Map<string, { repositoryId: string; month: string; reason: string }>();
  for (const [k, e] of expected) {
    const cell = cells.get(k);
    if (cell?.status === 'synced') synced += 1;
    else problems.set(k, { ...e, reason: cell === undefined ? 'not_synced' : (cell.reason ?? cell.status) });
  }
  // Failed cells are always listed, expected or not.
  for (const [k, cell] of cells) {
    if (cell.status === 'failed' && !problems.has(k)) problems.set(k, { repositoryId: cell.repositoryId, month: cell.month, reason: cell.reason ?? 'failed' });
  }
  const failingRepos: CoverageMetrics['failingRepos'] = [];
  const listed = new Set<string>();
  for (const k of [...problems.keys()].sort()) {
    const p = problems.get(k);
    if (p === undefined || listed.has(p.repositoryId)) continue;
    listed.add(p.repositoryId);
    failingRepos.push({ repositoryId: p.repositoryId, fullName: cells.get(k)?.fullName ?? selection.fullNameOf(p.repositoryId), reason: p.reason });
  }
  failingRepos.sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0));
  const blocking = failingRepos.some((f) => previousTop5.has(selection.lineageOf(f.repositoryId).id) || pushedRepos.has(f.repositoryId));
  return {
    ratio: expected.size === 0 ? unavailable('zero_denominator') : available(synced / expected.size),
    synced,
    expected: expected.size,
    blocking,
    failingRepos,
    caveatRepos: [...caveats.values()].sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0)),
  };
}
