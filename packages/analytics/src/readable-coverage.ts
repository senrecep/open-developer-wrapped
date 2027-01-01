// Coverage cells of a repository that one connection lost while another connection still reads it.
import type { Selection } from './selection.js';
import type { AnalyticsInput, CoverageCell } from './types.js';

/**
 * The input's coverage cells, where a month of a lost repository is synced when a copy that still supplies its commits
 * to this report is: the same canonical repository, accessible, selected, not excluded, on an active connection.
 * Otherwise the month keeps the lost repository's own status.
 */
export function readableCoverage(input: AnalyticsInput, selection: Selection): CoverageCell[] {
  const active = new Set(input.connections.filter((c) => c.status === 'active').map((c) => c.connectionId));
  const keyOf = (id: string, month: string) => `${month}\u0000${id}`;
  // Duplicate rows for one cell: the worst status wins, as in computeCoverage.
  const incomplete = new Set(input.coverage.filter((c) => c.status !== 'synced').map((c) => keyOf(c.repositoryId, c.month)));
  const synced = new Map<string, CoverageCell>();
  for (const cell of input.coverage) {
    const repo = selection.repo(cell.repositoryId);
    if (repo?.accessState !== 'accessible' || !active.has(repo.connectionId) || incomplete.has(keyOf(repo.id, cell.month))) continue;
    if (selection.isSelected(repo.id) && !selection.isExcluded(repo.id)) synced.set(keyOf(repo.canonicalRepositoryId, cell.month), cell);
  }
  return input.coverage.map((cell) => {
    const repo = selection.repo(cell.repositoryId);
    const copy = repo?.accessState === 'lost' ? synced.get(keyOf(repo.canonicalRepositoryId, cell.month)) : undefined;
    if (copy === undefined) return cell;
    return { ...copy, repositoryId: cell.repositoryId, connectionId: cell.connectionId, fullName: cell.fullName, pushedInMonth: cell.pushedInMonth };
  });
}
