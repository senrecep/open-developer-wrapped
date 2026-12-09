import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { bundledMigrationCount, createPublication, credentials, developer, insertReportSnapshot, openDatabase, providerAccount, providerConnection, runMigrations, type DatabaseHandle } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyring, MasterKey, sealCredential, writeNewKeyFile } from '../secrets/index.js';
import { loadAvailableKeyIds } from './lifecycle.js';
import { runCli, type CliIo } from './run.js';

const NOW = new Date('2026-07-05T03:30:00.000Z');
const MARKER = 'zz-cli-backup-marker';

let dir: string;
let env: NodeJS.ProcessEnv;
let dbPath: string;
let keyFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-cli-life-'));
  dbPath = join(dir, 'data', 'odw.db');
  keyFile = join(dir, 'secrets', 'odw.key');
  env = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: keyFile };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sink() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
  return { stream, text: () => chunks.join('') };
}

async function run(argv: string[]) {
  const out = sink();
  const err = sink();
  const stdin = Readable.from([]) as CliIo['stdin'];
  const code = await runCli(argv, { stdin, stdout: out.stream, stderr: err.stream, env, cwd: dir, now: () => NOW });
  return { code, stdout: out.text(), stderr: err.text() };
}

function withDb<T>(path: string, fn: (h: DatabaseHandle) => T): T {
  const h = openDatabase(path);
  try {
    runMigrations(h.db);
    return fn(h);
  } finally {
    h.close();
  }
}

/** A database with one developer named after MARKER and, with `key`, one credential sealed by it. */
function seed(path: string, key?: MasterKey): void {
  withDb(path, (h) => {
    h.db.insert(developer).values({ id: 'dev-1', displayName: MARKER }).run();
    if (key === undefined) return;
    h.db
      .insert(providerAccount)
      .values({ id: 'pa-1', developerId: 'dev-1', provider: 'example', instanceBaseUrl: 'https://example.test', externalAccountId: '1', username: 'octocat' })
      .run();
    h.db
      .insert(providerConnection)
      .values({
        id: 'conn-1',
        developerId: 'dev-1',
        providerAccountId: 'pa-1',
        provider: 'example',
        instanceBaseUrl: 'https://example.test',
        externalAccountId: '1',
        credentialScopeKey: 'conn-1',
        authKind: 'pat',
        authMethodId: 'pat',
      })
      .run();
    credentials.upsert(h.db, sealCredential(createKeyring(key), { connectionId: 'conn-1', provider: 'example', field: 'access_token' }, 'synthetic-token-value'));
  });
}

const newKey = () => new MasterKey(randomBytes(32), 'file', null);
const displayName = (path: string) => withDb(path, (h) => (h.sqlite.prepare("SELECT display_name AS n FROM developer WHERE id = 'dev-1'").get() as { n: string } | undefined)?.n);

describe('odw backup now', () => {
  it('writes odw-YYYY-MM-DD.db (0600) to --dir and prints the file and its size', async () => {
    seed(dbPath);
    const r = await run(['backup', 'now', '--dir', 'out']);
    expect(r.code).toBe(0);
    const file = join(dir, 'out', 'odw-2026-07-05.db');
    expect(r.stdout).toBe(`Wrote ${file} (${statSync(file).size} bytes)\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(displayName(file)).toBe(MARKER);
  });

  it('defaults to ODW_BACKUP_DIR and fails when neither is set', async () => {
    seed(dbPath);
    const none = await run(['backup', 'now']);
    expect(none.code).toBe(1);
    expect(none.stderr).toBe('odw: no backup directory: pass --dir <dir> or set ODW_BACKUP_DIR\n');
    env['ODW_BACKUP_DIR'] = join(dir, 'backups');
    const r = await run(['backup', 'now']);
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'backups', 'odw-2026-07-05.db'))).toBe(true);
  });

  const insertWipeLock = () =>
    withDb(dbPath, (h) =>
      h.sqlite
        .prepare("INSERT INTO maintenance_lock (name, holder, owner, acquired_at, expires_at) VALUES ('db', 'wipe', 'web-1', ?, ?)")
        .run(NOW.toISOString(), new Date(NOW.getTime() + 60_000).toISOString()),
    );

  it('role all (default) ignores the database maintenance lock, as before', async () => {
    seed(dbPath);
    insertWipeLock();
    const r = await run(['backup', 'now', '--dir', 'out']);
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'out', 'odw-2026-07-05.db'))).toBe(true);
  });

  it('split role: refuses while another process holds the database maintenance lock, succeeds once it is released, and leaves no lock in the copy', async () => {
    env['ODW_PROCESS_ROLE'] = 'worker';
    seed(dbPath);
    insertWipeLock();
    const busy = await run(['backup', 'now', '--dir', 'out']);
    expect(busy.code).toBe(1);
    expect(busy.stderr).toBe('odw: the database is busy (wipe in progress); try again in a few minutes\n');
    expect(existsSync(join(dir, 'out', 'odw-2026-07-05.db'))).toBe(false);

    withDb(dbPath, (h) => h.sqlite.prepare('DELETE FROM maintenance_lock').run());
    const r = await run(['backup', 'now', '--dir', 'out']);
    expect(r.code).toBe(0);
    // The CLI let go of its own lock, and the backup carries none.
    const locks = (path: string) => withDb(path, (h) => (h.sqlite.prepare('SELECT COUNT(*) AS n FROM maintenance_lock').get() as { n: number }).n);
    expect(locks(dbPath)).toBe(0);
    expect(locks(join(dir, 'out', 'odw-2026-07-05.db'))).toBe(0);
  });

  it('refuses when there is no database yet (does not create one)', async () => {
    const r = await run(['backup', 'now', '--dir', 'out']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no database at');
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe('odw backup verify', () => {
  async function backup(key?: MasterKey): Promise<string> {
    seed(dbPath, key);
    expect((await run(['backup', 'now', '--dir', 'out'])).code).toBe(0);
    return join(dir, 'out', 'odw-2026-07-05.db');
  }

  it('exits 0 when integrity, migrations and every credential key check out', async () => {
    const key = newKey();
    writeNewKeyFile(keyFile, key);
    const file = await backup(key);
    const r = await run(['backup', 'verify', file]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('integrity: ok');
    expect(r.stdout).toContain(`migrations: ${bundledMigrationCount()} (this build ships ${bundledMigrationCount()})`);
    expect(r.stdout).toContain(`credential key ids: ${key.keyId}`);
    expect(r.stdout).toContain('Backup verified.');
    expect(r.stdout).toContain('live public pages: 0');
    expect(r.stdout).not.toContain('reachable again');
  });

  it('counts the live public pages of a backup and warns that a restore makes them reachable again', async () => {
    seed(dbPath);
    const slugs = withDb(dbPath, (h) => {
      const now = new Date('2026-07-05T00:00:00.000Z');
      const snap = () => insertReportSnapshot(h.db, { developerId: 'dev-1', kind: 'wrapped', periodStart: '2025-01-01', periodEnd: '2026-01-01', reportJson: '{}' }).id;
      const live = createPublication(h.db, { developerId: 'dev-1', reportSnapshotId: snap(), optionsJson: '{}', now });
      const revoked = createPublication(h.db, { developerId: 'dev-1', reportSnapshotId: snap(), optionsJson: '{}', now });
      h.sqlite.prepare('UPDATE publication SET revoked_at = ? WHERE id = ?').run(now.toISOString(), revoked.id);
      return [live.slug, revoked.slug];
    });
    expect((await run(['backup', 'now', '--dir', 'out'])).code).toBe(0);
    const r = await run(['backup', 'verify', join(dir, 'out', 'odw-2026-07-05.db')]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('live public pages: 1');
    expect(r.stdout).toContain('reachable again, including any revoked after the backup was taken');
    // Counts only: no slug is printed.
    for (const slug of slugs) expect(r.stdout).not.toContain(slug);
  });

  it('also accepts a key from a rotation file or APP_ENCRYPTION_KEY, never generating a key file', async () => {
    const key = newKey();
    const file = await backup(key);
    expect((await run(['backup', 'verify', file])).code).toBe(1);
    expect(existsSync(keyFile)).toBe(false);
    env['APP_ENCRYPTION_KEY'] = key.exportBase64();
    expect((await run(['backup', 'verify', file])).code).toBe(0);
    delete env['APP_ENCRYPTION_KEY'];
    writeNewKeyFile(join(dir, 'secrets', 'odw.2026-01.key'), key);
    expect((await run(['backup', 'verify', file])).code).toBe(0);
    expect(existsSync(keyFile)).toBe(false);
  });

  it('lists missing key ids (ids only) and exits 1', async () => {
    const key = newKey();
    writeNewKeyFile(keyFile, newKey());
    const file = await backup(key);
    const r = await run(['backup', 'verify', file]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`missing master keys: ${key.keyId}`);
    expect(r.stdout).toContain('Backup cannot be restored until the missing master keys are in place.');
    for (const s of [key.exportBase64(), 'synthetic-token-value', MARKER]) expect(r.stdout + r.stderr).not.toContain(s);
  });

  it('fails a damaged file, a non-database and a backup from a newer build', async () => {
    const file = await backup();
    const bytes = readFileSync(file);
    const damaged = join(dir, 'damaged.db');
    const copy = Buffer.from(bytes);
    copy.fill(0x5a, 4096, Math.min(copy.length, 4096 * 3));
    writeFileSync(damaged, copy);
    const bad = await run(['backup', 'verify', damaged]);
    expect(bad.code).toBe(1);

    writeFileSync(join(dir, 'notes.db'), 'not a database at all, just some text that is long enough');
    const notDb = await run(['backup', 'verify', 'notes.db']);
    expect(notDb.code).toBe(1);
    expect(notDb.stderr).toMatch(/not a readable SQLite database/);

    const newer = join(dir, 'newer.db');
    writeFileSync(newer, bytes);
    const h = openDatabase(newer);
    h.sqlite.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)').run('future-migration', Date.now());
    h.sqlite.pragma('journal_mode = DELETE');
    h.close();
    const future = await run(['backup', 'verify', newer]);
    expect(future.code).toBe(1);
    expect(future.stdout).toContain(`this build ships ${bundledMigrationCount()}`);
    expect(future.stdout).toContain('Backup cannot be restored.');

    const missing = await run(['backup', 'verify', 'nope.db']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('backup file not found');
  });

  it('requires exactly one file argument', async () => {
    expect((await run(['backup', 'verify'])).code).toBe(64);
  });
});

describe('odw restore', () => {
  async function prepare(): Promise<{ file: string; key: MasterKey }> {
    const key = newKey();
    writeNewKeyFile(keyFile, key);
    seed(dbPath, key);
    expect((await run(['backup', 'now', '--dir', 'out'])).code).toBe(0);
    // The live database moves on after the backup.
    withDb(dbPath, (h) => h.sqlite.prepare("UPDATE developer SET display_name = 'changed after the backup' WHERE id = 'dev-1'").run());
    return { file: join(dir, 'out', 'odw-2026-07-05.db'), key };
  }

  it('without --yes prints the plan and the stop-the-server steps, changes nothing and exits 1', async () => {
    const { file } = await prepare();
    const before = readFileSync(dbPath);
    const r = await run(['restore', file]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`Plan: replace ${dbPath}`);
    expect(r.stdout).toContain(`docker compose -f docker/compose.yaml -f docker/compose.backup.yaml stop odw`);
    expect(r.stdout).toContain('run --rm odw odw restore /backups/');
    expect(r.stdout).toContain('Nothing was changed.');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('with --yes replaces the database, drops the old -wal/-shm files and leaves no temp file', async () => {
    const { file } = await prepare();
    writeFileSync(`${dbPath}-wal`, 'stale wal');
    writeFileSync(`${dbPath}-shm`, 'stale shm');
    const r = await run(['restore', file, '--yes']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Restored ${dbPath}`);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(existsSync(`${dbPath}.restore-tmp`)).toBe(false);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    // The restored file is already in WAL mode (header bytes 18/19 = 2), so the server's first open rewrites nothing.
    expect([...readFileSync(dbPath).subarray(18, 20)]).toEqual([2, 2]);
    expect([...readFileSync(file).subarray(18, 20)]).toEqual([1, 1]);
    expect(displayName(dbPath)).toBe(MARKER);
  });

  it('restores into an empty data directory', async () => {
    const { file } = await prepare();
    rmSync(join(dir, 'data'), { recursive: true, force: true });
    expect((await run(['restore', file, '--yes'])).code).toBe(0);
    expect(displayName(dbPath)).toBe(MARKER);
  });

  it('refuses a backup whose credential key ids are not loaded and leaves the database alone', async () => {
    const { file, key } = await prepare();
    rmSync(keyFile);
    const before = readFileSync(dbPath);
    for (const argv of [['restore', file, '--yes'], ['restore', file]]) {
      const r = await run(argv);
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.stdout).toContain(`missing master keys: ${key.keyId}`);
      expect(r.stderr).toContain(`refusing to restore: no loaded master key for key ids ${key.keyId}`);
      expect(r.stdout).not.toContain('Restored');
      expect(r.stdout + r.stderr).not.toContain(key.exportBase64());
      expect(readFileSync(dbPath).equals(before)).toBe(true);
      expect(existsSync(`${dbPath}.restore-tmp`)).toBe(false);
      expect(existsSync(keyFile)).toBe(false);
    }
    // With the key back in place the same file restores.
    writeNewKeyFile(keyFile, key);
    expect((await run(['restore', file, '--yes'])).code).toBe(0);
    expect(displayName(dbPath)).toBe(MARKER);
  });

  it('refuses a file that fails verification and leaves the database alone', async () => {
    await prepare();
    writeFileSync(join(dir, 'junk.db'), 'junk junk junk junk junk junk junk junk junk junk junk junk');
    const before = readFileSync(dbPath);
    const r = await run(['restore', 'junk.db', '--yes']);
    expect(r.code).toBe(1);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}.restore-tmp`)).toBe(false);
  });

  it('refuses a source with an uncheckpointed -wal file', async () => {
    const { file } = await prepare();
    mkdirSync(join(dir, 'wal'), { recursive: true });
    const src = join(dir, 'wal', 'odw.db');
    writeFileSync(src, readFileSync(file));
    writeFileSync(`${src}-wal`, 'pending pages');
    const r = await run(['restore', src, '--yes']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('uncheckpointed changes');
  });
});

describe('loadAvailableKeyIds', () => {
  it('reports malformed sources as problems without key material and never creates the key file', () => {
    mkdirSync(join(dir, 'secrets'), { recursive: true });
    writeFileSync(join(dir, 'secrets', 'odw.old.key'), 'definitely-not-a-key');
    const keys = loadAvailableKeyIds(keyFile, 'also-not-a-key');
    expect(keys.keyIds.size).toBe(0);
    expect(keys.problems).toHaveLength(2);
    expect(keys.problems.join('\n')).not.toContain('definitely-not-a-key');
    expect(keys.problems.join('\n')).not.toContain('also-not-a-key');
    expect(existsSync(keyFile)).toBe(false);
  });
});
