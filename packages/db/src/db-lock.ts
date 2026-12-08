// Cross-process maintenance lock (P1.5, plan §14.4): one `maintenance_lock` row per lock name while it is held. Two
// processes sharing the database file (process roles `web` and `worker`, or the `odw backup now` CLI next to a running
// server) never run a backup, a VACUUM, the daily maintenance run or "Delete everything" at the same time. A holder
// that died leaves its row until `expires_at`; anyone may take an expired lock over. Release and renewal are fenced on
// the owner id, so a holder whose lock was taken over can never release or extend the new holder's lock.
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';

/** The single database-wide lock name used by maintenance, backups, VACUUM and wipes. */
export const DB_MAINTENANCE_LOCK = 'db';

export interface DbLockOptions {
  /** Lock name (default {@link DB_MAINTENANCE_LOCK}). */
  name?: string;
  /** Who holds it, for operators and for the job claim ('maintenance', 'wipe', 'backup'). */
  holder: string;
  /** Opaque id of the holding process; see {@link newLockOwnerId}. */
  owner: string;
  /** How long the lock stays valid without renewal. */
  ttlMs: number;
  now: Date;
}

export interface DbLockState {
  holder: string;
  owner: string;
  expiresAt: string;
}

/** A random, opaque owner id (no hostname or pid: lock rows end up in backups). */
export function newLockOwnerId(prefix = 'p'): string {
  return `${prefix}-${randomBytes(9).toString('base64url')}`;
}

function hasLockTable(sqlite: Database.Database): boolean {
  return sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'maintenance_lock'").get() !== undefined;
}

/**
 * Takes the lock when it is free, expired, or already held by `owner` (re-entrant renewal). One statement, so two
 * processes racing for it cannot both win. Returns true when `owner` holds the lock afterwards. A database without the
 * table (not migrated yet) has no other process to exclude: true.
 */
export function tryAcquireDbLock(sqlite: Database.Database, o: DbLockOptions): boolean {
  if (!hasLockTable(sqlite)) return true;
  const name = o.name ?? DB_MAINTENANCE_LOCK;
  const now = o.now.toISOString();
  const expires = new Date(o.now.getTime() + o.ttlMs).toISOString();
  const changes = sqlite
    .prepare(
      `INSERT INTO maintenance_lock (name, holder, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, owner = excluded.owner, acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE maintenance_lock.expires_at <= excluded.acquired_at OR maintenance_lock.owner = excluded.owner`,
    )
    .run(name, o.holder, o.owner, now, expires).changes;
  return changes === 1;
}

/** Extends a held lock; false when `owner` no longer holds it. */
export function renewDbLock(sqlite: Database.Database, o: Omit<DbLockOptions, 'holder'>): boolean {
  if (!hasLockTable(sqlite)) return true;
  const expires = new Date(o.now.getTime() + o.ttlMs).toISOString();
  return sqlite.prepare('UPDATE maintenance_lock SET expires_at = ? WHERE name = ? AND owner = ?').run(expires, o.name ?? DB_MAINTENANCE_LOCK, o.owner).changes === 1;
}

/** Releases the lock if `owner` still holds it (idempotent). */
export function releaseDbLock(sqlite: Database.Database, owner: string, name: string = DB_MAINTENANCE_LOCK): void {
  if (!sqlite.open || !hasLockTable(sqlite)) return;
  sqlite.prepare('DELETE FROM maintenance_lock WHERE name = ? AND owner = ?').run(name, owner);
}

/** The live (unexpired) holder of the lock, or null. */
export function currentDbLock(sqlite: Database.Database, now: Date, name: string = DB_MAINTENANCE_LOCK): DbLockState | null {
  if (!hasLockTable(sqlite)) return null;
  const row = sqlite
    .prepare('SELECT holder, owner, expires_at AS expiresAt FROM maintenance_lock WHERE name = ? AND expires_at > ?')
    .get(name, now.toISOString()) as DbLockState | undefined;
  return row ?? null;
}
