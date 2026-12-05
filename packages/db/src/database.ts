import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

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

/** Applies every pending drizzle-kit migration from {@link MIGRATIONS_FOLDER}. Synchronous and idempotent. */
export function runMigrations(db: OdwDatabase, migrationsFolder: string = MIGRATIONS_FOLDER): void {
  migrate(db, { migrationsFolder });
}
