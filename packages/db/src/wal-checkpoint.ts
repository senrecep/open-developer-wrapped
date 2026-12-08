// `PRAGMA wal_checkpoint(TRUNCATE)` with its result checked. After a delete the zeroed pages (secure_delete is on)
// sit in the -wal file until a checkpoint copies them into the main file; the checkpoint reports `busy = 1` when
// another connection's read snapshot keeps it from finishing, and the deleted content can then linger in the
// main file and the WAL. Callers report that state instead of claiming the erase is complete.
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseHandle } from './database.js';

type Sqlite = DatabaseHandle['sqlite'];

/** `done`: the WAL was copied back and truncated. `pending`: a reader blocked it; a later checkpoint finishes it. */
export type WalCheckpointStatus = 'done' | 'pending';

export interface WalCheckpointResult {
  /** True when every WAL frame was copied back and the WAL was reset (or the database is not in WAL mode). */
  ok: boolean;
  /** SQLite's `busy` column: 1 when another connection kept the checkpoint from completing. */
  busy: number;
  /** Frames in the WAL (-1 when the database is not in WAL mode). */
  log: number;
  /** Frames copied back into the database file (-1 when not in WAL mode). */
  checkpointed: number;
  /** Checkpoint attempts made. */
  attempts: number;
}

export interface CheckpointTruncateOptions {
  /** Attempts in total (default 5, at least 1). */
  attempts?: number;
  /** Wait before the second attempt in ms, doubled for each later one (default 20; at most 500 ms in total). */
  delayMs?: number;
}

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_DELAY_MS = 20;
/** Upper bound of the summed backoff between attempts (sync and async). */
export const MAX_TOTAL_DELAY_MS = 500;

interface CheckpointRow {
  busy: number;
  log: number;
  checkpointed: number;
}

/** One `wal_checkpoint(TRUNCATE)` with the connection's current busy_timeout. */
export function checkpointTruncateOnce(sqlite: Sqlite): Omit<WalCheckpointResult, 'attempts'> {
  const rows = sqlite.pragma('wal_checkpoint(TRUNCATE)') as CheckpointRow[];
  const row = rows[0];
  // Not in WAL mode (e.g. an in-memory database): there is no WAL that could hold pages back.
  if (row === undefined) return { ok: true, busy: 0, log: -1, checkpointed: -1 };
  // busy alone decides: a checkpoint that lost the lock to another connection reports busy = 1 with log = -1.
  return { ok: row.busy === 0, busy: row.busy, log: row.log, checkpointed: row.checkpointed };
}

/**
 * One `wal_checkpoint(TRUNCATE)` that never waits for a lock: busy_timeout is 0 for the checkpoint and restored right
 * after it (synchronously, so no other code on this connection sees the 0). A failing restore never masks an error of
 * the checkpoint itself.
 */
export function checkpointTruncateNoWait(sqlite: Sqlite): Omit<WalCheckpointResult, 'attempts'> {
  const busyTimeout = sqlite.pragma('busy_timeout', { simple: true }) as number;
  sqlite.pragma('busy_timeout = 0');
  let failed = false;
  try {
    return checkpointTruncateOnce(sqlite);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      sqlite.pragma(`busy_timeout = ${Math.trunc(busyTimeout)}`);
    } catch (restoreErr) {
      // Surface a failed restore only when the checkpoint itself succeeded; otherwise its error wins.
      if (!failed) throw restoreErr;
    }
  }
}

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The attempt count and the pause before each retry, summed to at most MAX_TOTAL_DELAY_MS. */
function retryPlan(options: CheckpointTruncateOptions): { attempts: number; pauses: number[] } {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? DEFAULT_ATTEMPTS));
  let delay = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  let waited = 0;
  const pauses: number[] = [];
  for (let i = 1; i < attempts; i++) {
    const pause = Math.min(delay, MAX_TOTAL_DELAY_MS - waited);
    pauses.push(pause);
    waited += pause;
    delay *= 2;
  }
  return { attempts, pauses };
}

/**
 * Runs `wal_checkpoint(TRUNCATE)` and retries with a short doubling backoff while it reports busy; each attempt runs
 * with busy_timeout 0. The backoff BLOCKS THE THREAD (summed pauses capped at 500 ms) and nothing else in this process
 * runs meanwhile, so a reader in this process (e.g. a streaming export) cannot finish during it: use it only where
 * nothing else is served (CLI, startup) or where a short stall is acceptable (the daily maintenance job, which holds the maintenance lock so no export can be the blocker). Request paths use `checkpointTruncateAsync`.
 */
export function checkpointTruncate(sqlite: Sqlite, options: CheckpointTruncateOptions = {}): WalCheckpointResult {
  const { attempts, pauses } = retryPlan(options);
  for (let attempt = 1; ; attempt++) {
    const r = checkpointTruncateNoWait(sqlite);
    if (r.ok || attempt >= attempts) return { ...r, attempts: attempt };
    sleepSync(pauses[attempt - 1] ?? 0);
  }
}

/**
 * Like `checkpointTruncate`, but waits between attempts with a timer, so the event loop keeps serving requests (and
 * an in-process reader such as a streaming export can finish). Each attempt runs with busy_timeout 0, so no attempt
 * blocks; the summed pauses are capped at 500 ms.
 */
export async function checkpointTruncateAsync(sqlite: Sqlite, options: CheckpointTruncateOptions = {}): Promise<WalCheckpointResult> {
  const { attempts, pauses } = retryPlan(options);
  for (let attempt = 1; ; attempt++) {
    const r = checkpointTruncateNoWait(sqlite);
    if (r.ok || attempt >= attempts) return { ...r, attempts: attempt };
    const pause = pauses[attempt - 1] ?? 0;
    if (pause > 0) await delay(pause);
  }
}

/** `done` when the checkpoint completed, `pending` when a reader blocked it. */
export function walCheckpointStatus(result: Pick<WalCheckpointResult, 'ok'>): WalCheckpointStatus {
  return result.ok ? 'done' : 'pending';
}
