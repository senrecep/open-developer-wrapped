import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle, DbExecutor } from './database.js';
import { newId } from './ids.js';
import { REPO_COMMITS_JOB } from './read-model.js';
import { syncJob, SYNC_JOB_STATES } from './schema.js';

export type SyncJobState = (typeof SYNC_JOB_STATES)[number];

/** States in which a job still has work to do. Exactly one such job may exist per dedupe key (standing decision 1). */
export const NON_TERMINAL_JOB_STATES = ['queued', 'running', 'waiting', 'retry_scheduled', 'blocked_auth'] as const;
export const TERMINAL_JOB_STATES = ['succeeded', 'partial', 'failed', 'cancelled'] as const;

export function isTerminalJobState(s: string): boolean {
  return (TERMINAL_JOB_STATES as readonly string[]).includes(s);
}

export interface EnqueueJobInput {
  type: string;
  dedupeKey: string;
  connectionId: string | null;
  runId: string | null;
  /** Canonical InstantUtc. */
  runAfter: string;
  priority?: number;
  payload?: Readonly<Record<string, unknown>>;
  /**
   * When the reused job is `blocked_auth`, move it back to `queued` (the user re-authorized, §12.3
   * "blocked_auth --> queued"). Rate-limit and backoff parking (`waiting`, `retry_scheduled`) is never shortened.
   */
  requeueBlocked?: boolean;
  /** Row maintenance time (defaults to the wall clock); the engine passes its injected clock. */
  now?: string;
}

export interface EnqueueJobResult {
  id: string;
  /** True when an existing non-terminal job with the same dedupe key was reused instead of inserting. */
  reused: boolean;
  state: SyncJobState;
}

/**
 * The only writer that creates `sync_job` rows. The partial unique index `sync_job_dedupe_active_uq` holds the key
 * only while a job is queued or running, so inserting next to a parked job (waiting, retry_scheduled, blocked_auth)
 * would succeed and later make the parked job's requeue fail with UNIQUE. Reusing the parked job avoids that.
 */
export function enqueueJob(db: DbExecutor, input: EnqueueJobInput): EnqueueJobResult {
  return db.transaction((tx) => {
    const existing = tx
      .select({ id: syncJob.id, state: syncJob.state })
      .from(syncJob)
      .where(and(eq(syncJob.dedupeKey, input.dedupeKey), inArray(syncJob.state, [...NON_TERMINAL_JOB_STATES])))
      .orderBy(syncJob.createdAt)
      .get();
    const now = input.now ?? new Date().toISOString();
    if (existing) {
      if (existing.state === 'blocked_auth' && input.requeueBlocked === true) {
        tx.update(syncJob)
          .set({ state: 'queued', runAfter: input.runAfter, attempt: 0, updatedAt: now })
          .where(eq(syncJob.id, existing.id))
          .run();
        return { id: existing.id, reused: true, state: 'queued' };
      }
      return { id: existing.id, reused: true, state: existing.state as SyncJobState };
    }
    const id = newId();
    tx.insert(syncJob)
      .values({
        id,
        type: input.type,
        dedupeKey: input.dedupeKey,
        connectionId: input.connectionId,
        runId: input.runId,
        state: 'queued',
        priority: input.priority ?? 100,
        attempt: 0,
        runAfter: input.runAfter,
        payloadJson: JSON.stringify(input.payload ?? {}),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { id, reused: false, state: 'queued' };
  });
}

/**
 * Deletes jobs in a terminal state whose `finished_at` (or, when unset, `updated_at`) is before `olderThan`
 * (maintenance job). Non-terminal jobs are never removed, and neither is any job of a run that is still open or that
 * finished at or after `olderThan`: only jobs without a run, or of a run finished before the cutoff, go. The newest `repo.commits` job of each repository (the
 * order of `readModel.latestCommitJobs`: `updated_at`, then `id`, descending) is kept whatever its age: coverage reads
 * its state, and deleting a failed one would show a walk that never completed as synced. Returns the number of deleted
 * rows.
 */
export function pruneFinishedSyncJobs(handle: Pick<DatabaseHandle, 'sqlite'>, olderThan: Date): number {
  const placeholders = TERMINAL_JOB_STATES.map(() => '?').join(',');
  return handle.sqlite
    .prepare(
      `DELETE FROM sync_job
        WHERE state IN (${placeholders})
          AND coalesce(finished_at, updated_at) < ?
          AND (
            run_id IS NULL
            OR EXISTS (
              SELECT 1 FROM sync_run
               WHERE sync_run.id = sync_job.run_id AND sync_run.finished_at IS NOT NULL AND sync_run.finished_at < ?
            )
          )
          AND id NOT IN (
            SELECT id FROM (
              SELECT id, row_number() OVER (
                PARTITION BY json_extract(payload_json, '$.repositoryId') ORDER BY updated_at DESC, id DESC
              ) AS rn
              FROM sync_job
              WHERE type = ? AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.repositoryId') = 'text' ELSE 0 END
            ) WHERE rn = 1
          )`,
    )
    .run(...TERMINAL_JOB_STATES, olderThan.toISOString(), olderThan.toISOString(), REPO_COMMITS_JOB).changes;
}
