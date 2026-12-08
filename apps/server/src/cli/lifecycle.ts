// `odw backup now`, `odw backup verify` and `odw restore` (report §11.1): online VACUUM INTO backups, an offline
// check of a backup file against this build and the available master keys, and an offline restore.
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, chmodSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  backupTo,
  bundledMigrationCount,
  currentDbLock,
  inspectBackup,
  newLockOwnerId,
  openDatabase,
  releaseDbLock,
  tryAcquireDbLock,
  type BackupInspection,
} from '@odw/db';
import { loadConfig } from '../config.js';
import { InvalidKeyFormatError, MasterKey, parseKeyFile, parseKeyText, rotationFilePattern } from '../secrets/index.js';

export class LifecycleCliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

function errnoCode(err: unknown): string | undefined {
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

// ---------- read-only key loading ----------

export interface AvailableKeys {
  /** Key ids of the key file, its rotation files and APP_ENCRYPTION_KEY (no material). */
  keyIds: Set<string>;
  /** Problems found while reading (unreadable or malformed key sources), without key material. */
  problems: string[];
}

function keyIdOfFile(path: string, problems: string[]): string | null {
  let content: Buffer;
  try {
    if (!statSync(path).isFile()) {
      problems.push(`${path} is not a regular file`);
      return null;
    }
    content = readFileSync(path);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') problems.push(`cannot read key file ${path} (${errnoCode(err) ?? 'error'})`);
    return null;
  }
  try {
    const material = parseKeyFile(content, `key file ${path}`);
    const id = new MasterKey(material, 'file', path).keyId;
    material.fill(0);
    return id;
  } catch (err) {
    if (err instanceof InvalidKeyFormatError) problems.push(err.message);
    else throw err;
    return null;
  } finally {
    content.fill(0);
  }
}

/**
 * Loads the ids of every master key the server would load (key file, rotation files next to it, APP_ENCRYPTION_KEY)
 * without generating, writing or changing anything. Unlike the server's key bootstrap, a missing key file is not
 * replaced by a new one.
 */
export function loadAvailableKeyIds(keyFile: string, envKey: string | undefined): AvailableKeys {
  const keyIds = new Set<string>();
  const problems: string[] = [];
  const own = keyIdOfFile(keyFile, problems);
  if (own !== null) keyIds.add(own);
  let names: string[] = [];
  try {
    names = readdirSync(dirname(keyFile));
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') problems.push(`cannot list key directory ${dirname(keyFile)} (${errnoCode(err) ?? 'error'})`);
  }
  const pattern = rotationFilePattern(keyFile);
  for (const name of names.sort()) {
    if (name === basename(keyFile) || !pattern.test(name)) continue;
    const id = keyIdOfFile(join(dirname(keyFile), name), problems);
    if (id !== null) keyIds.add(id);
  }
  if (envKey !== undefined && envKey.trim() !== '') {
    try {
      const material = parseKeyText(envKey, 'APP_ENCRYPTION_KEY');
      keyIds.add(new MasterKey(material, 'env', null).keyId);
      material.fill(0);
    } catch (err) {
      if (err instanceof InvalidKeyFormatError) problems.push(err.message);
      else throw err;
    }
  }
  return { keyIds, problems };
}

// ---------- verify ----------

export interface BackupVerdict {
  file: string;
  inspection: BackupInspection;
  bundledMigrations: number;
  /** Key ids used by stored credentials that no available key matches (ids only). */
  missingKeyIds: string[];
  keyProblems: string[];
  /** Fatal problems: the file cannot be restored by this build. */
  errors: string[];
}

function verifyBackup(file: string, keyFile: string, envKey: string | undefined): BackupVerdict {
  let inspection: BackupInspection;
  try {
    if (!statSync(file).isFile()) throw new LifecycleCliError(`${file} is not a regular file`);
    inspection = inspectBackup(file);
  } catch (err) {
    if (err instanceof LifecycleCliError) throw err;
    if (errnoCode(err) === 'ENOENT') throw new LifecycleCliError(`backup file not found: ${file}`);
    throw new LifecycleCliError(`${file} is not a readable SQLite database (${errnoCode(err) ?? 'error'})`);
  }
  const bundledMigrations = bundledMigrationCount();
  const errors: string[] = [];
  let walBytes = 0;
  try {
    walBytes = statSync(`${file}-wal`).size;
  } catch {
    walBytes = 0;
  }
  // A copy of the main file alone would lose the committed pages still in the WAL.
  if (walBytes > 0) errors.push(`${basename(file)}-wal holds uncheckpointed changes; use a file written by \`odw backup now\` or checkpoint it first`);
  if (inspection.integrity !== 'ok') errors.push(`integrity check failed: ${inspection.integrity.split('\n')[0] ?? ''}`);
  if (inspection.migrationCount === 0) errors.push('not an ODW database (no migration history)');
  if (inspection.migrationCount > bundledMigrations) {
    errors.push(`the backup has ${inspection.migrationCount} migrations but this build ships ${bundledMigrations}; restore it with a newer ODW image`);
  }
  const keys = loadAvailableKeyIds(keyFile, envKey);
  const missingKeyIds = inspection.keyIds.filter((id) => !keys.keyIds.has(id));
  return { file, inspection, bundledMigrations, missingKeyIds, keyProblems: keys.problems, errors };
}

function describeVerdict(v: BackupVerdict): string {
  const lines = [
    `Backup: ${v.file}`,
    `  integrity: ${v.inspection.integrity === 'ok' ? 'ok' : 'FAILED'}`,
    `  migrations: ${v.inspection.migrationCount} (this build ships ${v.bundledMigrations})`,
    `  credential key ids: ${v.inspection.keyIds.length === 0 ? 'none' : v.inspection.keyIds.join(', ')}`,
  ];
  if (v.missingKeyIds.length > 0) {
    lines.push(`  missing master keys: ${v.missingKeyIds.join(', ')}`);
    lines.push('    `odw restore` refuses this file until the matching key file (or a rotation file or APP_ENCRYPTION_KEY)');
    lines.push('    is in place, so a restore never leaves a database the server cannot start with (ODW_KEY_MISSING).');
  } else if (v.inspection.keyIds.length > 0) {
    lines.push('  master keys: every stored credential has its key');
  }
  lines.push(`  live public pages: ${v.inspection.livePublications}`);
  if (v.inspection.livePublications > 0) {
    lines.push('    A restore makes these public links reachable again, including any revoked after the backup was taken;');
    lines.push('    revoke them again from the Share screen after the restore if needed.');
  }
  for (const p of v.keyProblems) lines.push(`  key warning: ${p}`);
  for (const e of v.errors) lines.push(`  ERROR: ${e}`);
  return `${lines.join('\n')}\n`;
}

// ---------- commands ----------

export interface LifecycleIo {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  env: NodeJS.ProcessEnv;
  cwd: string;
  now?: () => Date;
}

/** `odw backup now [--dir <dir>]`: an online, consistent copy (the server may keep running). */
export function backupNow(dirArg: string | undefined, io: LifecycleIo): number {
  const { config } = loadConfig(io.env, io.cwd);
  const dir = dirArg !== undefined ? resolve(io.cwd, dirArg) : config.backupDir;
  if (dir === null) throw new LifecycleCliError('no backup directory: pass --dir <dir> or set ODW_BACKUP_DIR');
  try {
    statSync(config.databasePath);
  } catch {
    throw new LifecycleCliError(`no database at ${config.databasePath}`);
  }
  const handle = openDatabase(config.databasePath);
  const now = io.now ?? (() => new Date());
  // A server running as separate web and worker processes takes the database maintenance lock for its own backups,
  // VACUUM and "Delete everything"; with a split role this backup refuses instead of copying a half-erased database.
  // Role `all` keeps its in-process lock only, as before.
  const owner = newLockOwnerId('cli');
  const split = config.capabilities.processRole !== 'all';
  try {
    if (split && !tryAcquireDbLock(handle.sqlite, { holder: 'backup', owner, ttlMs: CLI_BACKUP_LOCK_TTL_MS, now: now() })) {
      const held = currentDbLock(handle.sqlite, now());
      throw new LifecycleCliError(
        `the database is busy (${held?.holder ?? 'maintenance'} in progress); try again in a few minutes`,
      );
    }
    try {
      const result = backupTo(handle, dir, now());
      io.stdout.write(`Wrote ${result.path} (${result.bytes} bytes)\n`);
      return 0;
    } finally {
      if (split) releaseDbLock(handle.sqlite, owner);
    }
  } finally {
    handle.close();
  }
}

/** Lifetime of the CLI backup's lock row; the copy runs synchronously, so a killed CLI frees it after this. */
const CLI_BACKUP_LOCK_TTL_MS = 30 * 60_000;

/** `odw backup verify <file>`: exit 0 when this build can restore the file and every credential key is available. */
export function backupVerify(file: string, io: LifecycleIo): number {
  const { config, secrets } = loadConfig(io.env, io.cwd);
  const verdict = verifyBackup(resolve(io.cwd, file), config.keyFile, secrets.appEncryptionKey);
  io.stdout.write(describeVerdict(verdict));
  const ok = verdict.errors.length === 0 && verdict.missingKeyIds.length === 0;
  io.stdout.write(
    ok ? 'Backup verified.\n' : verdict.errors.length > 0 ? 'Backup cannot be restored.\n' : 'Backup cannot be restored until the missing master keys are in place.\n',
  );
  return ok ? 0 : 1;
}

function fsyncPath(path: string, flags: 'r' | 'r+'): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const RESTORE_HELP = `Restore replaces the database file. Stop the server first (from the repository root):
  docker compose -f docker/compose.yaml -f docker/compose.backup.yaml stop odw
  docker compose -f docker/compose.yaml -f docker/compose.backup.yaml run --rm odw odw restore /backups/odw-YYYY-MM-DD.db --yes
  docker compose -f docker/compose.yaml -f docker/compose.backup.yaml start odw
`;

/**
 * `odw restore <file> --yes` (offline): verifies the file, copies it next to the database as `<db>.restore-tmp`,
 * fsyncs and re-checks the copy, switches it to WAL mode, removes the old `-wal`/`-shm` files and renames the copy
 * over the database. A backup whose credentials use a key id that no loaded key matches is refused before anything
 * is touched (P6-A17), so a restore never ends in ODW_KEY_MISSING.
 */
export function restore(file: string, yes: boolean, io: LifecycleIo): number {
  const { config, secrets } = loadConfig(io.env, io.cwd);
  const source = resolve(io.cwd, file);
  const target = config.databasePath;
  const verdict = verifyBackup(source, config.keyFile, secrets.appEncryptionKey);
  io.stdout.write(describeVerdict(verdict));
  if (verdict.errors.length > 0) throw new LifecycleCliError('refusing to restore: the backup failed verification');
  if (verdict.missingKeyIds.length > 0) {
    throw new LifecycleCliError(
      `refusing to restore: no loaded master key for key ids ${verdict.missingKeyIds.join(', ')}; put the matching key file in place and run the restore again`,
    );
  }
  if (!yes) {
    io.stdout.write(`\nPlan: replace ${target} with a copy of ${source} (the current database and its -wal/-shm files are removed).\n`);
    io.stdout.write(RESTORE_HELP);
    io.stdout.write('Nothing was changed. Re-run with --yes to restore.\n');
    return 1;
  }
  if (resolve(source) === resolve(target)) throw new LifecycleCliError('the backup file is the database itself');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.restore-tmp`;
  const removeTmp = () => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${tmp}${suffix}`, { force: true });
  };
  removeTmp();
  try {
    copyFileSync(source, tmp);
    chmodSync(tmp, 0o600);
    fsyncPath(tmp, 'r+');
    // The copy must still be sound before it replaces anything.
    if (inspectBackup(tmp).integrity !== 'ok') throw new LifecycleCliError('the copied file failed the integrity check; nothing was replaced');
    // Backups are self-contained rollback-journal files; switch the copy to WAL now (as the server would on its first
    // open) so a server that then refuses to start (e.g. a key file removed after the restore) leaves the file untouched.
    openDatabase(tmp).close();
    for (const suffix of ['-wal', '-shm']) rmSync(`${tmp}${suffix}`, { force: true });
    fsyncPath(tmp, 'r+');
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${target}${suffix}`, { force: true });
    renameSync(tmp, target);
  } catch (err) {
    removeTmp();
    throw err;
  }
  try {
    fsyncPath(dirname(target), 'r');
  } catch {
    // Directory fsync is not supported everywhere; the rename itself has happened.
  }
  io.stdout.write(`Restored ${target} from ${source}. Start the server; it applies any newer migrations on boot.\n`);
  return 0;
}
