// Sync coverage cells (§10.1, §10.9): one cell per (repository, month) that the commit walk was asked to cover.
// Pure: the caller passes the stored rows and the current instant; months are civil months in the developer's zone.
import { asConnectionId, toLocalDate, type InstantUtc } from '@odw/domain';
import type { CoverageCell } from '@odw/analytics';
import type { CheckpointRecord, RepoCommitsJobState } from '@odw/db';
import { instantOrNull } from './to-domain.js';

/** The repository columns coverage needs (a subset of the repository row plus the canonical `pushed_at`). */
export interface CoverageRepository {
  id: string;
  connectionId: string;
  /** Shared by the copies of one repository that several connections see. */
  canonicalRepositoryId: string;
  fullName: string;
  accessState: string;
  /** Canonical repository `pushed_at`, when the provider reported one. */
  pushedAt: string | null;
}

export interface CoverageSources {
  repositories: readonly CoverageRepository[];
  /** Repo-level 'commits' checkpoints. */
  checkpoints: readonly CheckpointRecord[];
  /** The latest `repo.commits` job per repository. */
  latestJobs: readonly RepoCommitsJobState[];
  timezone: string;
  now: InstantUtc;
  /**
   * Unresolved repository-scoped sync issues (P8). An open 'heuristic_stop' (the walk stopped at its cost cap and
   * resumes next sync) makes the repository's cells from its range start onward 'partial' (as does a 'partial'
   * commits checkpoint, reason 'partial_sync'); an open 'filtered_mode'
   * adds the 'filtered_mode' caveat to every cell of the repository (only the developer's own commits are listed).
   */
  openIssues?: readonly { repositoryId: string; code: string }[];
  /** Repositories whose commit checkpoint is filtered to the developer's commits: the same caveat as 'filtered_mode'. */
  filteredRepositoryIds?: readonly string[];
}

/** Sync issue codes that change how a repository's cells read. */
export const HEURISTIC_STOP = 'heuristic_stop';
export const FILTERED_MODE = 'filtered_mode';
/** Reason of the cells of a repository whose last walk stopped short (a 'partial' commits checkpoint). */
export const PARTIAL_SYNC = 'partial_sync';

/** Upper bound on months per repository (50 years), so a corrupt range start cannot blow up the cell list. */
export const MAX_COVERAGE_MONTHS = 600;

/** Job states that mean the last walk of the repository did not complete. */
const FAILED_JOB_STATES: ReadonlySet<string> = new Set(['failed', 'blocked_auth']);
/** Checkpoint states that mean the walk failed. */
const FAILED_CHECKPOINT_STATES: ReadonlySet<string> = new Set(['failed']);

function monthOfInstant(at: string | null | undefined, tz: string): string | null {
  const instant = instantOrNull(at);
  if (instant === null) return null;
  try {
    return toLocalDate(instant, tz).slice(0, 7);
  } catch {
    return null;
  }
}

function monthIndex(month: string): number {
  return Number(month.slice(0, 4)) * 12 + (Number(month.slice(5, 7)) - 1);
}

function monthAt(index: number): string {
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
}

/** First month of the default commit window (§12.4): January of the previous year. */
function defaultRangeStartMonth(currentMonth: string): string {
  return `${String(Number(currentMonth.slice(0, 4)) - 1).padStart(4, '0')}-01`;
}

/** What one repository's cells share: the status the walk reached and why. */
function repositoryStatus(
  repo: CoverageRepository,
  checkpoint: CheckpointRecord | undefined,
  job: RepoCommitsJobState | undefined,
): { status: CoverageCell['status']; reason?: string } {
  if (repo.accessState === 'lost') return { status: 'failed', reason: 'access_lost' };
  if (job !== undefined && FAILED_JOB_STATES.has(job.state)) return { status: 'failed', reason: job.lastErrorCode ?? job.state };
  if (checkpoint !== undefined && FAILED_CHECKPOINT_STATES.has(checkpoint.status)) {
    return { status: 'failed', reason: job?.lastErrorCode ?? checkpoint.status };
  }
  // The walk finished but stopped short (an incomplete branch listing, an unfinished walk, observations left
  // unavailable): its totals are lower bounds, never complete (§10.9).
  if (checkpoint !== undefined && checkpoint.status === 'partial') return { status: 'partial', reason: PARTIAL_SYNC };
  if (checkpoint !== undefined && checkpoint.status === 'idle' && checkpoint.lastCompletedAt !== null) return { status: 'synced' };
  return { status: 'not_synced' };
}

/**
 * One cell per accessible-or-lost repository × month, from the earliest month the walk covers (its checkpoint's
 * range start, else the default window start: January of the previous year) — or the month of the last push when
 * that is earlier — through the current month. Months before the walk's range start were never asked for and are
 * 'not_synced' unless the repository failed. Deleted repositories have no cells. An open heuristic stop turns the
 * non-failed cells from the range start onward into 'partial' (reason 'heuristic_stop'); filtered mode (an open
 * 'filtered_mode' issue or a filtered checkpoint) adds caveat 'filtered_mode' to every cell of the repository. A lost
 * repository that another connection still reads is no gap: its cells follow that copy.
 */
export function deriveCoverageCells(src: CoverageSources): CoverageCell[] {
  const currentMonth = toLocalDate(src.now, src.timezone).slice(0, 7);
  const current = monthIndex(currentMonth);
  const checkpointByRepo = new Map<string, CheckpointRecord>();
  for (const cp of src.checkpoints) {
    if (cp.repositoryId === null) continue;
    // Several checkpoints for one repository (one per connection): keep the oldest range start.
    const prev = checkpointByRepo.get(cp.repositoryId);
    if (prev === undefined || cp.rangeStart < prev.rangeStart) checkpointByRepo.set(cp.repositoryId, cp);
  }
  const jobByRepo = new Map(src.latestJobs.map((j) => [j.repositoryId, j]));
  const stopped = new Set<string>();
  const filtered = new Set<string>(src.filteredRepositoryIds ?? []);
  for (const i of src.openIssues ?? []) {
    if (i.code === HEURISTIC_STOP) stopped.add(i.repositoryId);
    else if (i.code === FILTERED_MODE) filtered.add(i.repositoryId);
  }

  const statusOf = (repo: CoverageRepository) => repositoryStatus(repo, checkpointByRepo.get(repo.id), jobByRepo.get(repo.id));
  const readableCopy = new Map<string, CoverageRepository>();
  for (const repo of src.repositories) {
    if (repo.accessState !== 'accessible') continue;
    if (!readableCopy.has(repo.canonicalRepositoryId) || statusOf(repo).status === 'synced') readableCopy.set(repo.canonicalRepositoryId, repo);
  }

  const cells: CoverageCell[] = [];
  for (const repo of src.repositories) {
    if (repo.accessState !== 'accessible' && repo.accessState !== 'lost') continue;
    const walked = repo.accessState === 'lost' ? (readableCopy.get(repo.canonicalRepositoryId) ?? repo) : repo;
    const checkpoint = checkpointByRepo.get(walked.id);
    const { status, reason } = statusOf(walked);
    const rangeMonth = monthOfInstant(checkpoint?.rangeStart, src.timezone) ?? defaultRangeStartMonth(currentMonth);
    const pushedMonth = monthOfInstant(repo.pushedAt, src.timezone);
    const rangeStart = Math.min(monthIndex(rangeMonth), current);
    const first = Math.max(Math.min(rangeStart, pushedMonth !== null ? monthIndex(pushedMonth) : rangeStart), current - (MAX_COVERAGE_MONTHS - 1));
    for (let i = first; i <= current; i++) {
      const month = monthAt(i);
      const beforeRange = i < rangeStart;
      let cellStatus: CoverageCell['status'] = beforeRange && (status === 'synced' || status === 'partial') ? 'not_synced' : status;
      // A walk stopped by the cost heuristic covered only part of its range: never complete, never 'failed'.
      const partial = !beforeRange && cellStatus !== 'failed' && stopped.has(walked.id);
      if (partial) cellStatus = 'partial';
      const cellReason = partial ? HEURISTIC_STOP : cellStatus === 'failed' || cellStatus === 'partial' ? reason : undefined;
      cells.push({
        repositoryId: repo.id,
        connectionId: asConnectionId(repo.connectionId),
        fullName: repo.fullName,
        month,
        status: cellStatus,
        ...(cellReason !== undefined ? { reason: cellReason } : {}),
        ...(filtered.has(walked.id) ? { caveat: FILTERED_MODE } : {}),
        pushedInMonth: month === pushedMonth,
      });
    }
  }
  return cells;
}
