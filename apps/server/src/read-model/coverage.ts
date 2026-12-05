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
}

/** Upper bound on months per repository (50 years), so a corrupt range start cannot blow up the cell list. */
export const MAX_COVERAGE_MONTHS = 600;

/** Job states that mean the last walk of the repository did not complete. */
const FAILED_JOB_STATES: ReadonlySet<string> = new Set(['failed', 'blocked_auth']);
/** Checkpoint states that mean the walk stopped short. */
const FAILED_CHECKPOINT_STATES: ReadonlySet<string> = new Set(['failed', 'partial']);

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
  if (checkpoint !== undefined && checkpoint.status === 'idle' && checkpoint.lastCompletedAt !== null) return { status: 'synced' };
  return { status: 'not_synced' };
}

/**
 * One cell per accessible-or-lost repository × month, from the earliest month the walk covers (its checkpoint's
 * range start, else the default window start: January of the previous year) — or the month of the last push when
 * that is earlier — through the current month. Months before the walk's range start were never asked for and are
 * 'not_synced' unless the repository failed. Deleted repositories have no cells.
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

  const cells: CoverageCell[] = [];
  for (const repo of src.repositories) {
    if (repo.accessState !== 'accessible' && repo.accessState !== 'lost') continue;
    const checkpoint = checkpointByRepo.get(repo.id);
    const { status, reason } = repositoryStatus(repo, checkpoint, jobByRepo.get(repo.id));
    const rangeMonth = monthOfInstant(checkpoint?.rangeStart, src.timezone) ?? defaultRangeStartMonth(currentMonth);
    const pushedMonth = monthOfInstant(repo.pushedAt, src.timezone);
    const rangeStart = Math.min(monthIndex(rangeMonth), current);
    const first = Math.max(Math.min(rangeStart, pushedMonth !== null ? monthIndex(pushedMonth) : rangeStart), current - (MAX_COVERAGE_MONTHS - 1));
    for (let i = first; i <= current; i++) {
      const month = monthAt(i);
      const beforeRange = i < rangeStart;
      const cellStatus = beforeRange && status === 'synced' ? 'not_synced' : status;
      cells.push({
        repositoryId: repo.id,
        connectionId: asConnectionId(repo.connectionId),
        fullName: repo.fullName,
        month,
        status: cellStatus,
        ...(reason !== undefined && cellStatus === 'failed' ? { reason } : {}),
        pushedInMonth: month === pushedMonth,
      });
    }
  }
  return cells;
}
