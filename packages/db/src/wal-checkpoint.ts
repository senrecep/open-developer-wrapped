// `PRAGMA wal_checkpoint(TRUNCATE)` with its result checked. After a delete the zeroed pages (secure_delete is on)
// sit in the -wal file until a checkpoint copies them into the main file; the checkpoint reports `busy = 1` when
// another connection's read snapshot keeps it from finishing, and the deleted content can then linger in the
// main file and the WAL. Callers report that state instead of claiming the erase is complete.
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
/** Upper bound of the summed backoff: the retries run synchronously on the event loop. */
const MAX_TOTAL_DELAY_MS = 500;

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

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `wal_checkpoint(TRUNCATE)` and retries with a short doubling backoff while it reports busy. The connection's
 * busy_timeout is set to 0 for the attempts (and restored), so the whole call blocks for at most the summed backoff
 * (capped at 500 ms) plus the checkpoints themselves. A reader in this process (e.g. a streaming export) cannot finish
 * during the wait, so `ok: false` is expected then; a later checkpoint (the next delete, daily maintenance or a
 * restart) completes it.
 */
export function checkpointTruncate(sqlite: Sqlite, options: CheckpointTruncateOptions = {}): WalCheckpointResult {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? DEFAULT_ATTEMPTS));
  let delay = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  let waited = 0;
  const busyTimeout = sqlite.pragma('busy_timeout', { simple: true }) as number;
  sqlite.pragma('busy_timeout = 0');
  try {
    let attempt = 1;
    for (;;) {
      const r = checkpointTruncateOnce(sqlite);
      if (r.ok || attempt >= attempts) return { ...r, attempts: attempt };
      const pause = Math.min(delay, MAX_TOTAL_DELAY_MS - waited);
      sleepSync(pause);
      waited += pause;
      delay *= 2;
      attempt++;
    }
  } finally {
    sqlite.pragma(`busy_timeout = ${Math.trunc(busyTimeout)}`);
  }
}

/** `done` when the checkpoint completed, `pending` when a reader blocked it. */
export function walCheckpointStatus(result: Pick<WalCheckpointResult, 'ok'>): WalCheckpointStatus {
  return result.ok ? 'done' : 'pending';
}
