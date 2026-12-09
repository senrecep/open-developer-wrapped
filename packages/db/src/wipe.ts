// "Delete everything" (report §11.6): empties every table except migration bookkeeping, the maintenance lock, the
// public lookup's opt-out list and the audit log (whose account ids it replaces with tombstones), then rewrites the file so the deleted rows leave no
// recoverable bytes in the database, WAL or free pages (secure_delete is also on).
import { createHmac, randomBytes } from 'node:crypto';
import { anonymiseAuditAccounts } from './audit.js';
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
 * Tables a wipe keeps: migration bookkeeping, the cross-process maintenance lock, which the wipe itself holds while it
 * runs (emptying it would let another process start a backup or VACUUM in the middle of the wipe), the append-only
 * audit log, whose account ids the wipe replaces with tombstones instead (its triggers reject a DELETE), and the public
 * lookup's opt-out list (`lookup_block`: only provider account ids of people who asked to be left out; wiping the data
 * must not undo an opt-out). None of them holds user data of the instance afterwards. With the audit log off
 * (`ODW_AUDIT=off`, the self-host default) and never on before, and the lookup never on (`ODW_PUBLIC_LOOKUP=off`, the
 * default), `audit_events` and `lookup_block` have no rows, so the wipe leaves every table empty, as in v1.2.5.
 */
const KEPT_TABLES = ['__drizzle_migrations', 'maintenance_lock', 'audit_events', 'lookup_block'];

export interface DeleteEverythingOptions {
  /**
   * Keyed, non-reversible hash that replaces each account id in the audit log. Default: HMAC-SHA256 under a random key
   * used for this wipe only.
   */
  auditTombstone?: (accountId: string) => string;
  /**
   * `instance` (default, the v1.2.5 behaviour): every table. `data`: the synced and derived data only; accounts,
   * sessions, passkeys, sign-in tokens and instance settings stay, so every user stays signed in (P1.5-e).
   */
  scope?: WipeScope;
}

export const WIPE_SCOPES = ['instance', 'data'] as const;
export type WipeScope = (typeof WIPE_SCOPES)[number];

/** Tables a `data` wipe keeps in addition to {@link KEPT_TABLES}: accounts, their credentials and instance settings. */
const ACCOUNT_TABLES = ['user', 'session', 'account', 'verification', 'passkey', 'step_up_token', 'app_settings', 'rate_limit'];

function ephemeralTombstone(): (accountId: string) => string {
  const key = randomBytes(32);
  return (id) => createHmac('sha256', key).update(id, 'utf8').digest('hex').slice(0, 32);
}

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
 * no deleted content. The schema, the applied-migration list, the maintenance lock rows, the lookup opt-out list and
 * the audit log stay; the audit log's account ids are replaced with tombstones in the same transaction.
 *
 * Only the final checkpoint decides: when it reports busy (another connection holds a read snapshot) the deleted
 * pages may still be in the main file, and `WipeIncompleteError` is thrown after the delete. The first checkpoint only
 * keeps the WAL small and does not wait for readers, so a blocked wipe stalls for at most one busy_timeout.
 */
export function deleteEverything(
  handle: Pick<DatabaseHandle, 'sqlite'>,
  options: DeleteEverythingOptions = {},
): DeleteEverythingResult {
  const { sqlite } = handle;
  const scope = options.scope ?? 'instance';
  const tables = wipeableTables(handle).filter((t) => scope === 'instance' || !ACCOUNT_TABLES.includes(t));
  const hasAudit =
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'").get() !== undefined;
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    sqlite.pragma('defer_foreign_keys = ON');
    for (const t of tables) sqlite.prepare(`DELETE FROM ${quoteIdent(t)}`).run();
    // A data wipe keeps the accounts, so their audit rows keep naming them.
    if (hasAudit && scope === 'instance') anonymiseAuditAccounts(sqlite, null, options.auditTombstone ?? ephemeralTombstone());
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

/** The account `deleteUserAccount` was asked to delete is the instance owner: only "Delete everything" removes it. */
export class OwnerAccountDeleteError extends Error {
  readonly code = 'owner_account';
  constructor() {
    super('the owner account is removed only by deleting everything');
    this.name = 'OwnerAccountDeleteError';
  }
}

/**
 * A public user's self-delete (P1.5-e): removes that user's row and with it (foreign-key cascade) their sessions,
 * sign-in accounts and tokens, and passkeys; their developer link is cleared and their audit rows get tombstones, all
 * in one transaction. Nothing of another user or of the instance is touched. Refuses the owner. Returns whether a
 * user row was deleted (false: already gone).
 */
export function deleteUserAccount(
  handle: Pick<DatabaseHandle, 'sqlite'>,
  userId: string,
  options: Pick<DeleteEverythingOptions, 'auditTombstone'> = {},
): boolean {
  const { sqlite } = handle;
  return sqlite.transaction(() => {
    const row = sqlite.prepare('SELECT role FROM "user" WHERE id = ?').get(userId) as { role: string } | undefined;
    if (row === undefined) return false;
    if (row.role === 'owner') throw new OwnerAccountDeleteError();
    sqlite.prepare('DELETE FROM "user" WHERE id = ?').run(userId);
    const hasAudit = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'").get() !== undefined;
    if (hasAudit) anonymiseAuditAccounts(sqlite, userId, options.auditTombstone ?? ephemeralTombstone());
    return true;
  }).immediate();
}
