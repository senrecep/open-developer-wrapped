// Coverage cells of a repository that one connection lost while another connection still reads it.
import type { Selection } from './selection.js';
import type { AnalyticsInput, CoverageCell } from './types.js';

const RANK: Record<CoverageCell['status'], number> = { failed: 3, not_synced: 2, partial: 1, synced: 0 };
export function rank(c: CoverageCell): number {
  return RANK[c.status];
}

/**
 * The input's coverage cells, where a month of a lost repository takes the best status among the copies that still
 * supply its commits to this report: the same canonical repository, accessible, selected, not excluded, on a connection
 * that is not disabled. A month no such copy covers keeps the lost repository's own status.
 */
export function readableCoverage(input: AnalyticsInput, selection: Selection): CoverageCell[] {
  const disabled = new Set(input.connections.filter((c) => c.status === 'disabled').map((c) => c.connectionId));
  const best = new Map<string, CoverageCell>();
  const keyOf = (canonicalId: string, month: string) => `${month}\u0000${canonicalId}`;
  // Duplicate rows for one cell: the worst status wins, as in computeCoverage.
  const worst = new Map<string, CoverageCell>();
  for (const cell of input.coverage) {
    const k = keyOf(cell.repositoryId, cell.month);
    const prev = worst.get(k);
    if (prev === undefined || rank(cell) > rank(prev)) worst.set(k, cell);
  }
  for (const cell of worst.values()) {
    const repo = selection.repo(cell.repositoryId);
    if (repo?.accessState !== 'accessible' || disabled.has(repo.connectionId)) continue;
    if (!selection.isSelected(repo.id) || selection.isExcluded(repo.id)) continue;
    const k = keyOf(repo.canonicalRepositoryId, cell.month);
    const prev = best.get(k);
    if (prev === undefined || rank(cell) < rank(prev)) best.set(k, cell);
  }
  return input.coverage.map((cell) => {
    const repo = selection.repo(cell.repositoryId);
    const copy = repo?.accessState === 'lost' ? best.get(keyOf(repo.canonicalRepositoryId, cell.month)) : undefined;
    if (copy === undefined) return cell;
    return { ...copy, repositoryId: cell.repositoryId, connectionId: cell.connectionId, fullName: cell.fullName, pushedInMonth: cell.pushedInMonth };
  });
}
