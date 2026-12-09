// Upgrade rehearsal from v1.2.5 (plan P5: "a migration rehearsal on a copy of a 1.2.x database; the single-tenant
// dashboard JSON comes out byte-identical"). The fixture in test-support/fixtures/upgrade-v1.2.5 was produced by the
// real v1.2.5 server (see its README.md): the v1.2.5 migrations, the data of every table (data.sql) and the answers
// v1.2.5 gave to the owner's read requests (golden.json), with the clock frozen and the provider faked over MSW.
//
// Here a database is rebuilt exactly as v1.2.5 left it, then:
// - the current migrator applies exactly 0011..0016, every pre-existing row survives (only `user.role` changes, from
//   'admin' to 'owner'), the new columns are NULL, the new tables are empty and no foreign key breaks;
// - the current server, with every hosted flag off, boots on the v1.2.5 database (the boot migrates it) and answers
//   every recorded request byte-identically to v1.2.5;
// - `odw backup now` / `backup verify` / `odw restore` work on the upgraded instance, and a backup taken by v1.2.5
//   restores into the current release and migrates on boot, with the same answers.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS_FOLDER, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { runCli, type CliIo } from '../cli/run.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { createFakeHub } from '../test-support/fixtures/provider.js';
import { httpSend, serverConfig, signInOverHttp, tempDir } from '../test-support/lifecycle.js';
import { createTestWiring } from '../test-support/wiring.js';

type Sqlite = DatabaseHandle['sqlite'];
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '../test-support/fixtures/upgrade-v1.2.5');
const FIXTURE_MIGRATIONS = join(FIXTURE, 'migrations');

interface Recorded {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  anonymous?: boolean;
  status: number;
  text: string;
}
interface Journal {
  entries: { idx: number; when: number; tag: string }[];
}

const golden = JSON.parse(readFileSync(join(FIXTURE, 'golden.json'), 'utf8')) as { frozenNow: string; release: string; requests: Recorded[] };
const journal = (folder: string) => JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as Journal;

/** The migrations a v1.2.5 database lacks, in order: everything the current release bundles past v1.2.5's last one. */
const UPGRADE_MIGRATIONS = [
  '0011_owner_user_roles',
  '0012_job_lease_maintenance_lock',
  '0013_audit_events',
  '0014_account_oauth_hardening',
  '0015_public_lookup',
  '0016_p2_claims',
];
/** v1.2.5 tables the fixture leaves empty (everything else holds at least one row, so "rows intact" means something). */
const EMPTY_IN_FIXTURE = [
  'canonical_commit',
  'commit_attribution',
  'coverage_item',
  'coverage_restricted',
  'owner',
  'pr_commit',
  'rate_bucket_state',
  'rate_limit',
  'review_comment',
  'verification',
];
/** Columns the migrations add to existing tables; NULL on every upgraded row. */
const ADDED_COLUMNS: Record<string, string[]> = {
  account: ['token_last_used_at'],
  sync_job: ['lease_owner', 'lease_expires_at', 'heartbeat_at'],
};

const hub = createFakeHub();
const msw = setupServer(...hub.handlers);
beforeAll(() => {
  msw.listen({ onUnhandledFrame: 'error' });
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(golden.frozenNow) });
});
afterAll(() => {
  vi.useRealTimers();
  msw.close();
});

let tmp: ReturnType<typeof tempDir> | undefined;
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  tmp?.remove();
  tmp = undefined;
});

/** Not a secret: the fixture's master key is derived from a public label (see the fixture README). */
const fixtureKey = () => createHash('sha256').update('odw-upgrade-rehearsal-fixture-key-v1.2.5').digest().toString('base64');

function instance(root: string, name: string) {
  const dataDir = join(root, name, 'data');
  const keyFile = join(root, name, 'secrets', 'odw.key');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${fixtureKey()}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  return { dataDir, keyFile, dbPath: join(dataDir, 'odw.db'), env: { ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: keyFile } as NodeJS.ProcessEnv };
}

/** Rebuilds the database v1.2.5 left behind: its own migrations, then the data of every table. */
function buildV125Database(dbPath: string): void {
  const h = openDatabase(dbPath);
  try {
    runMigrations(h.db, FIXTURE_MIGRATIONS);
    h.sqlite.pragma('foreign_keys = OFF');
    h.sqlite.exec(`BEGIN; ${readFileSync(join(FIXTURE, 'data.sql'), 'utf8')} COMMIT;`);
    h.sqlite.pragma('foreign_keys = ON');
    expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    h.close();
  }
}

const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
function userTables(sqlite: Sqlite): string[] {
  return (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
}
function columns(sqlite: Sqlite, table: string): string[] {
  return (sqlite.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table) as { name: string }[]).map((c) => c.name);
}
/** Every row of the given tables, restricted to the given columns, in primary-key order. */
function snapshot(sqlite: Sqlite, shape: Record<string, string[]>): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [table, cols] of Object.entries(shape)) {
    const pk = (sqlite.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(table) as { name: string }[]).map((c) => quote(c.name));
    const order = pk.length > 0 ? pk.join(', ') : cols.map(quote).join(', ');
    out[table] = sqlite.prepare(`SELECT ${cols.map(quote).join(', ')} FROM ${quote(table)} ORDER BY ${order}`).all();
  }
  return out;
}

const quietLogger = () => createLogger({ level: 'error', destination: { write: () => undefined } });
async function boot(dataDir: string, keyFile: string): Promise<RunningServer> {
  const { secrets } = loadConfig({}, '/');
  const s = await startServer(serverConfig(dataDir, keyFile), secrets, quietLogger(), createTestWiring());
  servers.push(s);
  return s;
}

/**
 * The answer the current release must give: v1.2.5's, byte for byte. The one intended difference is the account
 * export's `migrationCount`, which states the schema the export was taken from (11 on v1.2.5, every bundled migration
 * after the upgrade); the rest of the export is unchanged.
 */
function expectedText(g: Recorded): string {
  if (g.path !== '/api/account/export') return g.text;
  const before = `"migrationCount":${journal(FIXTURE_MIGRATIONS).entries.length},`;
  expect(g.text.split(before)).toHaveLength(2);
  return g.text.replace(before, `"migrationCount":${journal(MIGRATIONS_FOLDER).entries.length},`);
}

/** Replays golden.json against a running server and expects every answer byte-identical to v1.2.5's. */
async function expectGoldenAnswers(port: number): Promise<void> {
  const cookie = await signInOverHttp(port);
  for (const g of golden.requests) {
    const res = await httpSend(port, g.method, g.path, { ...(g.body !== undefined ? { body: g.body } : {}), ...(g.anonymous === true ? {} : { cookie }) });
    expect({ path: g.path, status: res.status, text: res.text }).toEqual({ path: g.path, status: g.status, text: expectedText(g) });
  }
}

async function cli(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const sink = () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    return { stream, text: () => chunks.join('') };
  };
  const out = sink();
  const err = sink();
  const code = await runCli(argv, { stdin: Readable.from([]) as CliIo['stdin'], stdout: out.stream, stderr: err.stream, env, cwd });
  return { code, stdout: out.text(), stderr: err.text() };
}

function appliedMigrations(sqlite: Sqlite): number[] {
  return (sqlite.prepare('SELECT created_at FROM __drizzle_migrations ORDER BY id').all() as { created_at: number }[]).map((r) => Number(r.created_at));
}

describe('upgrade from v1.2.5', () => {
  it('the fixture carries v1.2.5 migrations that the current release bundles unchanged', () => {
    expect(golden.release).toBe('v1.2.5');
    const old = journal(FIXTURE_MIGRATIONS).entries;
    const current = journal(MIGRATIONS_FOLDER).entries;
    expect(old.map((e) => e.tag)).toEqual(current.slice(0, old.length).map((e) => e.tag));
    expect(old).toEqual(current.slice(0, old.length));
    for (const e of old) {
      expect(readFileSync(join(FIXTURE_MIGRATIONS, `${e.tag}.sql`)).equals(readFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`))), e.tag).toBe(true);
    }
    expect(current.slice(old.length).map((e) => e.tag)).toEqual(UPGRADE_MIGRATIONS);
  });

  it('applies exactly 0011..0016 and keeps every pre-existing row (only the role changes, admin to owner)', () => {
    tmp = tempDir('odw-upgrade-rows-');
    const A = instance(tmp.dir, 'a');
    buildV125Database(A.dbPath);
    const h = openDatabase(A.dbPath);
    try {
      const old = journal(FIXTURE_MIGRATIONS).entries;
      expect(appliedMigrations(h.sqlite)).toEqual(old.map((e) => e.when));
      const tables = userTables(h.sqlite);
      const shape = Object.fromEntries(tables.map((t) => [t, columns(h.sqlite, t)]));
      const empty = tables.filter((t) => (h.sqlite.prepare(`SELECT count(*) AS n FROM ${quote(t)}`).get() as { n: number }).n === 0);
      expect(empty).toEqual(EMPTY_IN_FIXTURE);
      const before = snapshot(h.sqlite, shape);
      expect(before.user).toEqual([expect.objectContaining({ role: 'admin', email: 'admin@example.com' })]);

      runMigrations(h.db);

      const current = journal(MIGRATIONS_FOLDER).entries;
      expect(appliedMigrations(h.sqlite)).toEqual(current.map((e) => e.when));
      expect(current.slice(old.length).map((e) => e.tag)).toEqual(UPGRADE_MIGRATIONS);
      // Every v1.2.5 table still exists with every v1.2.5 column, and every row reads back the same.
      for (const t of tables) expect(columns(h.sqlite, t), t).toEqual(expect.arrayContaining(shape[t]!));
      const after = snapshot(h.sqlite, shape);
      const expected = { ...before, user: before.user!.map((u) => ({ ...(u as object), role: 'owner' })) };
      expect(after).toEqual(expected);
      for (const [t, cols] of Object.entries(ADDED_COLUMNS)) {
        const rows = h.sqlite.prepare(`SELECT ${cols.map(quote).join(', ')} FROM ${quote(t)}`).all() as Record<string, unknown>[];
        expect(rows.length, t).toBeGreaterThan(0);
        for (const r of rows) expect(Object.values(r).every((v) => v === null), t).toBe(true);
      }
      const added = userTables(h.sqlite).filter((t) => !tables.includes(t));
      expect(added).toEqual(['audit_events', 'audit_ip_raw', 'lookup_block', 'lookup_claim', 'lookup_claim_report', 'lookup_login', 'lookup_quota', 'lookup_snapshot', 'maintenance_lock']);
      for (const t of added) expect((h.sqlite.prepare(`SELECT count(*) AS n FROM ${quote(t)}`).get() as { n: number }).n, t).toBe(0);
      expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      h.close();
    }
  });

  it('boots on the v1.2.5 database with hosted flags off and answers every recorded request byte-identically', async () => {
    tmp = tempDir('odw-upgrade-boot-');
    const A = instance(tmp.dir, 'a');
    buildV125Database(A.dbPath);
    const a = await boot(A.dataDir, A.keyFile);
    expect(appliedMigrations(a.handle.sqlite)).toEqual(journal(MIGRATIONS_FOLDER).entries.map((e) => e.when));
    await expectGoldenAnswers(a.port);
    // A second boot (already migrated) answers the same.
    await a.close();
    servers.splice(servers.indexOf(a), 1);
    const again = await boot(A.dataDir, A.keyFile);
    await expectGoldenAnswers(again.port);
  });

  it('backs up and restores the upgraded instance, and restores a v1.2.5 backup that migrates on boot', async () => {
    tmp = tempDir('odw-upgrade-backup-');
    const root = tmp.dir;
    const backups = join(root, 'backups');

    // --- the upgraded instance: online backup, verify, restore into a fresh directory with the same key ---
    const A = instance(root, 'a');
    buildV125Database(A.dbPath);
    await boot(A.dataDir, A.keyFile);
    const made = await cli(['backup', 'now', '--dir', backups], A.env, root);
    expect(made.code, made.stderr).toBe(0);
    const [file] = readdirSync(backups).filter((n) => n.endsWith('.db'));
    expect(file).toBeDefined();
    const backupFile = join(backups, file ?? '');
    const verified = await cli(['backup', 'verify', backupFile], A.env, root);
    expect(verified.code, verified.stderr).toBe(0);
    const B = instance(root, 'b');
    const restored = await cli(['restore', backupFile, '--yes'], B.env, root);
    expect(restored.code, restored.stderr).toBe(0);
    const b = await boot(B.dataDir, B.keyFile);
    await expectGoldenAnswers(b.port);

    // --- a backup v1.2.5 took (VACUUM INTO, rollback journal, 11 migrations) restores and migrates on first boot ---
    const legacyDir = join(root, 'legacy');
    mkdirSync(legacyDir, { recursive: true });
    const legacyLive = join(legacyDir, 'live.db');
    buildV125Database(legacyLive);
    const legacyBackup = join(legacyDir, 'odw-2026-12-14.db');
    const live = openDatabase(legacyLive);
    try {
      live.sqlite.prepare('VACUUM INTO ?').run(legacyBackup);
    } finally {
      live.close();
    }
    const lb = openDatabase(legacyBackup);
    try {
      lb.sqlite.pragma('journal_mode = DELETE');
      expect(appliedMigrations(lb.sqlite)).toHaveLength(journal(FIXTURE_MIGRATIONS).entries.length);
    } finally {
      lb.close();
    }
    const legacyVerified = await cli(['backup', 'verify', legacyBackup], B.env, root);
    expect(legacyVerified.code, legacyVerified.stderr).toBe(0);
    const C = instance(root, 'c');
    const restoredLegacy = await cli(['restore', legacyBackup, '--yes'], C.env, root);
    expect(restoredLegacy.code, restoredLegacy.stderr).toBe(0);
    const c = await boot(C.dataDir, C.keyFile);
    expect(appliedMigrations(c.handle.sqlite)).toEqual(journal(MIGRATIONS_FOLDER).entries.map((e) => e.when));
    await expectGoldenAnswers(c.port);
    // The v1.2.5 backup file itself is left as v1.2.5 wrote it.
    const untouched = openDatabase(legacyBackup, { readonly: true });
    try {
      expect(appliedMigrations(untouched.sqlite)).toHaveLength(journal(FIXTURE_MIGRATIONS).entries.length);
    } finally {
      untouched.close();
    }
  });
});
