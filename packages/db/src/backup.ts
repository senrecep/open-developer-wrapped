// Online backups (report §11.6): `VACUUM INTO` a dated file in the backup directory, with retention by date.
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS_FOLDER, type DatabaseHandle } from './database.js';
import { listOAuthTokenKeyIds } from './oauth-account-tokens.js';

/** Completed backup file names: `odw-YYYY-MM-DD.db` (UTC date of the backup). */
export const BACKUP_FILE_PATTERN = /^odw-(\d{4}-\d{2}-\d{2})\.db$/;
/** In-progress backup files; renamed to the final name only after the data is on disk. */
export const PARTIAL_BACKUP_PATTERN = /^\.odw-\d{4}-\d{2}-\d{2}\.db\.partial$/;

const STALE_PARTIAL_MS = 24 * 60 * 60 * 1000;

export interface BackupResult {
  path: string;
  bytes: number;
}

export interface BackupFile {
  file: string;
  path: string;
  /** YYYY-MM-DD from the file name. */
  date: string;
  bytes: number;
}

export interface BackupInspection {
  /** 'ok', or the integrity_check messages joined with newlines. */
  integrity: 'ok' | string;
  migrationCount: number;
  /** Distinct key ids of the encrypted provider credentials in the backup. */
  keyIds: string[];
  /** Public pages (`publication` rows not revoked) that are live in the backup; a restore makes them reachable again. */
  livePublications: number;
}

function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function fsyncPath(path: string, flags: 'r' | 'r+' = 'r'): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(dir: string): void {
  try {
    fsyncPath(dir);
  } catch {
    // Some platforms cannot open or fsync a directory; the file itself is already synced.
  }
}

/** File name of the backup taken at `now`. */
export function backupFileName(now: Date): string {
  return `odw-${utcDate(now)}.db`;
}

/**
 * Writes a consistent copy of the live database to `<dir>/odw-YYYY-MM-DD.db` (UTC date) with `VACUUM INTO`: the
 * directory is created with mode 0700, the copy goes to a hidden `.partial` file created with mode 0600, is switched
 * to rollback-journal mode so it is one self-contained file, fsynced, and renamed over any same-day backup.
 */
export function backupTo(handle: Pick<DatabaseHandle, 'sqlite'>, dir: string, now: Date): BackupResult {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalName = backupFileName(now);
  const partial = join(dir, `.${finalName}.partial`);
  const target = join(dir, finalName);
  rmSync(partial, { force: true });
  // VACUUM INTO accepts an existing empty file; creating it first keeps it private from the start.
  closeSync(openSync(partial, 'wx', 0o600));
  try {
    handle.sqlite.prepare('VACUUM INTO ?').run(partial);
    const copy = new Database(partial, { fileMustExist: true });
    try {
      copy.pragma('journal_mode = DELETE');
      // A lock row is about the live database's processes (often the one writing this backup): a restored copy must
      // not start out locked.
      if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'maintenance_lock'").get() !== undefined) {
        copy.prepare('DELETE FROM maintenance_lock').run();
      }
    } finally {
      copy.close();
    }
    chmodSync(partial, 0o600);
    fsyncPath(partial, 'r+');
    renameSync(partial, target);
    fsyncDir(dir);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return { path: target, bytes: statSync(target).size };
}

/** Completed backups in `dir`, newest first; an absent directory has none. */
export function listBackups(dir: string): BackupFile[] {
  if (!existsSync(dir)) return [];
  const out: BackupFile[] = [];
  for (const file of readdirSync(dir)) {
    const m = BACKUP_FILE_PATTERN.exec(file);
    if (!m?.[1]) continue;
    const path = join(dir, file);
    const st = statSync(path);
    if (!st.isFile()) continue;
    out.push({ file, path, date: m[1], bytes: st.size });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * Keeps the newest `retentionDays` dated backups and removes older ones, plus `.partial` leftovers older than a day.
 * Files that match neither pattern are never touched. Returns the removed file names.
 */
export function pruneBackups(dir: string, retentionDays: number, now: Date): string[] {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new RangeError('retentionDays must be a positive integer');
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const b of listBackups(dir).slice(retentionDays)) {
    rmSync(b.path, { force: true });
    removed.push(b.file);
  }
  for (const file of readdirSync(dir)) {
    if (!PARTIAL_BACKUP_PATTERN.test(file)) continue;
    const path = join(dir, file);
    const st = statSync(path);
    if (st.isFile() && now.getTime() - st.mtimeMs > STALE_PARTIAL_MS) {
      rmSync(path, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

/** Opens a backup read-only (it must exist) and reports integrity, applied migrations and credential key ids. */
export function inspectBackup(path: string): BackupInspection {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const messages = rows.map((r) => r.integrity_check);
    const integrity = messages.length === 1 && messages[0] === 'ok' ? 'ok' : messages.join('\n');
    const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const migrationCount = has('__drizzle_migrations') ? (db.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get() as { n: number }).n : 0;
    const credentialKeyIds = has('provider_credential')
      ? (db.prepare('SELECT DISTINCT key_id AS k FROM provider_credential ORDER BY key_id').all() as Array<{ k: string }>).map((r) => r.k)
      : [];
    // Sealed OAuth login tokens in Better Auth's `account` table carry their key id in the envelope (P1.5-e).
    const keyIds = [...new Set([...credentialKeyIds, ...(has('account') ? listOAuthTokenKeyIds(db) : [])])].sort();
    const livePublications = has('publication') ? (db.prepare('SELECT count(*) AS n FROM publication WHERE revoked_at IS NULL').get() as { n: number }).n : 0;
    return { integrity, migrationCount, keyIds, livePublications };
  } finally {
    db.close();
  }
}

/** Number of migrations this build ships (entries of the drizzle-kit journal). */
export function bundledMigrationCount(migrationsFolder: string = MIGRATIONS_FOLDER): number {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as { entries?: unknown[] };
  return Array.isArray(journal.entries) ? journal.entries.length : 0;
}
