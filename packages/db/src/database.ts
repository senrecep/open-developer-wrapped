import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import * as schema from './schema.js';
import { registerAuditGuard } from './audit.js';

export type Schema = typeof schema;
export type OdwDatabase = BetterSQLite3Database<Schema> & { $client: Database.Database };
/** A database or a transaction: what repository functions accept. */
export type DbExecutor = BaseSQLiteDatabase<'sync', Database.RunResult, Schema>;

export interface OpenDatabaseOptions {
  /** busy_timeout in ms (default 5000). */
  busyTimeoutMs?: number;
  /** Open read-only (no directory creation, no WAL switch). */
  readonly?: boolean;
}

export interface DatabaseHandle {
  /** Drizzle database bound to the full schema (pass to Better Auth's drizzleAdapter). */
  db: OdwDatabase;
  /** Underlying better-sqlite3 connection. */
  sqlite: Database.Database;
  close(): void;
}

/**
 * Folder holding the drizzle-kit migrations. Resolved relative to this module, so it works from
 * `src/` (tests, `@odw/source` condition) and from `dist/` (production) alike: both sit next to
 * `migrations/` in the package root.
 */
export const MIGRATIONS_FOLDER: string = fileURLToPath(new URL('../migrations', import.meta.url));

/**
 * Opens (creating if needed) the SQLite database at `path` and applies connection pragmas:
 * journal_mode=WAL, foreign_keys=ON, secure_delete=ON, busy_timeout, synchronous=NORMAL.
 * `path` may be ':memory:' (WAL is then not applicable and SQLite reports 'memory').
 */
export function openDatabase(path: string, options: OpenDatabaseOptions = {}): DatabaseHandle {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  const readonly = options.readonly ?? false;
  if (!readonly && path !== ':memory:' && !path.startsWith('file:')) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const sqlite = new Database(path, { readonly, timeout: busyTimeoutMs });
  try {
    sqlite.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    if (!readonly) {
      sqlite.pragma('journal_mode = WAL');
      sqlite.pragma('synchronous = NORMAL');
    }
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('secure_delete = ON');
    registerAuditGuard(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }
  const db = drizzle({ client: sqlite, schema }) as OdwDatabase;
  return {
    db,
    sqlite,
    close: () => {
      if (sqlite.open) sqlite.close();
    },
  };
}

/** True when `migrationsFolder` holds a migration newer than the last one recorded (drizzle's own pending rule). */
function hasPendingMigrations(sqlite: Database.Database, migrationsFolder: string): boolean {
  const newest = Math.max(0, ...readMigrationFiles({ migrationsFolder }).map((m) => m.folderMillis));
  const table = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
  if (table === undefined) return newest > 0;
  const last = sqlite.prepare('SELECT created_at AS at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1').get() as { at: number | string } | undefined;
  return last === undefined || Number(last.at) < newest;
}

/**
 * True when every migration bundled in `migrationsFolder` has been applied. Read-only: unlike {@link runMigrations} it
 * never writes, so a process that must not migrate (role `worker`) can wait on it.
 */
export function schemaIsCurrent(sqlite: Database.Database, migrationsFolder: string = MIGRATIONS_FOLDER): boolean {
  return !hasPendingMigrations(sqlite, migrationsFolder);
}

/** Changes the connection's busy_timeout (e.g. lowered after the migrations ran with the default). */
export function setBusyTimeout(sqlite: Database.Database, ms: number): void {
  sqlite.pragma(`busy_timeout = ${Math.max(0, Math.trunc(ms))}`);
}

/** `PRAGMA foreign_key_check` rows as stable keys (child table, child rowid, foreign key index). */
function foreignKeyViolations(sqlite: Database.Database): Set<string> {
  const rows = sqlite.pragma('foreign_key_check') as { table: string; rowid: number | null; parent: string; fkid: number }[];
  return new Set(rows.map((r) => `${r.table}:${String(r.rowid)}:${r.parent}:${r.fkid}`));
}

export class MigrationForeignKeyError extends Error {
  constructor(readonly violations: string[]) {
    super(`a migration left ${violations.length} foreign key violation(s): ${violations.slice(0, 5).join(', ')}`);
    this.name = 'MigrationForeignKeyError';
  }
}

/**
 * Applies every pending drizzle-kit migration from {@link MIGRATIONS_FOLDER}. Synchronous and idempotent.
 *
 * drizzle runs all pending migrations inside one `BEGIN … COMMIT`, where SQLite ignores `PRAGMA foreign_keys`. A
 * table rebuild (`CREATE __new_x`, copy, `DROP TABLE x`, rename) would then cascade the `DROP` into every child
 * table (sessions, passkeys, accounts) or null their references. So, following SQLite's "making other kinds of
 * table schema changes" procedure, enforcement is switched off on the connection before the transaction and back
 * on afterwards, and `PRAGMA foreign_key_check` must report no violation the database did not already have.
 */
export function runMigrations(db: OdwDatabase, migrationsFolder: string = MIGRATIONS_FOLDER): void {
  const sqlite = db.$client;
  if (!hasPendingMigrations(sqlite, migrationsFolder)) {
    migrate(db, { migrationsFolder });
    return;
  }
  const enforced = sqlite.pragma('foreign_keys', { simple: true }) === 1;
  if (enforced) {
    sqlite.pragma('foreign_keys = OFF');
    // Silently ignored inside an open transaction: refuse rather than let a rebuild cascade.
    if (sqlite.pragma('foreign_keys', { simple: true }) !== 0) throw new Error('runMigrations: foreign key enforcement could not be switched off');
  }
  try {
    const before = foreignKeyViolations(sqlite);
    migrate(db, { migrationsFolder });
    const added = [...foreignKeyViolations(sqlite)].filter((v) => !before.has(v));
    if (added.length > 0) throw new MigrationForeignKeyError(added);
  } finally {
    if (enforced) sqlite.pragma('foreign_keys = ON');
  }
}
