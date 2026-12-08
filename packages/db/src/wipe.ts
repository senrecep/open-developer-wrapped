// "Delete everything" (report §11.6): empties every table except migration bookkeeping, then rewrites the file so the
// deleted rows leave no recoverable bytes in the database, WAL or free pages (secure_delete is also on).
import type { DatabaseHandle } from './database.js';
import { checkpointTruncateNoWait, checkpointTruncateOnce } from './wal-checkpoint.js';

export interface DeleteEverythingResult {
  /** Tables that were emptied (excluding sqlite_sequence). */
  tablesCleared: number;
}

/**
 * The rows were deleted, but the final `wal_checkpoint(TRUNCATE)` could not copy every page back into the main file
 * because another connection (in this or another process) still reads an older snapshot. Until a later checkpoint
 * succeeds (at the latest when the last connection closes, e.g. on a restart), the deleted content can remain in the
 * main database file. Callers must not report the wipe as complete.
 */
export class WipeIncompleteError extends Error {
  readonly code = 'wipe_incomplete';
  constructor(readonly tablesCleared: number) {
    super('the rows were deleted, but another connection kept the WAL from being checkpointed into the database file');
    this.name = 'WipeIncompleteError';
  }
}

/** One `wal_checkpoint(TRUNCATE)` with the connection's busy_timeout; true when the WAL was copied back and reset. */
function checkpointTruncate(sqlite: DatabaseHandle['sqlite']): boolean {
  return checkpointTruncateOnce(sqlite).ok;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Tables a wipe keeps: migration bookkeeping, and the cross-process maintenance lock, which the wipe itself holds while
 * it runs (emptying it would let another process start a backup or VACUUM in the middle of the wipe). Neither holds
 * user data.
 */
const KEPT_TABLES = ['__drizzle_migrations', 'maintenance_lock'];

/** Names of the tables `deleteEverything` empties: every table except {@link KEPT_TABLES} and SQLite internals. */
export function wipeableTables(handle: Pick<DatabaseHandle, 'sqlite'>): string[] {
  return (
    handle.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  )
    .map((r) => r.name)
    .filter((n) => !KEPT_TABLES.includes(n));
}

/**
 * Deletes all rows from every application table in one IMMEDIATE transaction (foreign keys are checked at commit),
 * resets AUTOINCREMENT counters, then checkpoints the WAL, VACUUMs and checkpoints again so the file and the WAL hold
 * no deleted content. The schema, the applied-migration list and the maintenance lock rows stay.
 *
 * Only the final checkpoint decides: when it reports busy (another connection holds a read snapshot) the deleted
 * pages may still be in the main file, and `WipeIncompleteError` is thrown after the delete. The first checkpoint only
 * keeps the WAL small and does not wait for readers, so a blocked wipe stalls for at most one busy_timeout.
 */
export function deleteEverything(handle: Pick<DatabaseHandle, 'sqlite'>): DeleteEverythingResult {
  const { sqlite } = handle;
  const tables = wipeableTables(handle);
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    sqlite.pragma('defer_foreign_keys = ON');
    for (const t of tables) sqlite.prepare(`DELETE FROM ${quoteIdent(t)}`).run();
    const hasSequence = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
    if (hasSequence !== undefined) sqlite.prepare('DELETE FROM sqlite_sequence').run();
    sqlite.exec('COMMIT');
  } catch (err) {
    if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
    throw err;
  }
  checkpointTruncateNoWait(sqlite);
  sqlite.exec('VACUUM');
  if (!checkpointTruncate(sqlite)) throw new WipeIncompleteError(tables.length);
  return { tablesCleared: tables.length };
}
