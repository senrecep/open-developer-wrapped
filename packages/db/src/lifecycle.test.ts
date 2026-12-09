import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORT_TABLES,
  account,
  backupTo,
  bundledMigrationCount,
  credentials,
  deleteEverything,
  developer,
  enqueueJob,
  inspectBackup,
  listBackups,
  openDatabase,
  providerAccount,
  providerConnection,
  pruneBackups,
  pruneFinishedSyncJobs,
  runMigrations,
  streamDomainExport,
  syncJob,
  user,
  type DatabaseHandle,
  type OdwExport,
  WipeIncompleteError,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-lifecycle-test-'));
  handle = openDatabase(join(dir, 'data', 'odw.db'));
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const MARKER = 'zz-lifecycle-marker';

function seed(): void {
  const { db } = handle;
  db.insert(user).values({ id: 'u1', name: 'Admin', email: 'admin@example.com', role: 'owner' }).run();
  db.insert(account).values({ id: 'a1', accountId: 'u1', providerId: 'credential', userId: 'u1', password: `hash-${MARKER}` }).run();
  db.insert(developer).values({ id: 'dev-1', displayName: `Dev ${MARKER}` }).run();
  db.insert(providerAccount)
    .values({ id: 'acc-1', developerId: 'dev-1', provider: 'test-provider', instanceBaseUrl: 'https://api.example.test', externalAccountId: 'ext-1', username: 'octo' })
    .run();
  db.insert(providerConnection)
    .values({
      id: 'conn-1',
      developerId: 'dev-1',
      providerAccountId: 'acc-1',
      provider: 'test-provider',
      instanceBaseUrl: 'https://api.example.test',
      externalAccountId: 'ext-1',
      credentialScopeKey: 'default',
      authKind: 'pat',
      authMethodId: 'pat',
    })
    .run();
  credentials.upsert(db, {
    connectionId: 'conn-1',
    field: 'access_token',
    provider: 'test-provider',
    keyId: 'key-one',
    nonce: 'AAAAAAAAAAAAAAAA',
    ciphertext: `ct-${MARKER}`,
    aadContext: 'conn-1|test-provider|access_token|key-one',
    expiresAt: null,
    refreshExpiresAt: null,
  });
}

function sqliteTables(): string[] {
  return (
    handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as Array<{ name: string }>
  ).map((r) => r.name);
}

describe('export', () => {
  it('classifies every SQLite table exactly once', () => {
    const included = Object.keys(EXPORT_TABLES);
    for (const t of sqliteTables()) {
      const hits = (included.includes(t) ? 1 : 0) + (EXPORT_EXCLUDED_TABLES.includes(t) ? 1 : 0);
      expect(hits, t).toBe(1);
    }
    for (const t of [...included, ...EXPORT_EXCLUDED_TABLES]) expect(sqliteTables(), t).toContain(t);
  });

  it('writes valid JSON with domain rows and no authentication or credential material', () => {
    seed();
    let text = '';
    streamDomainExport(handle, new Date('2026-07-01T10:00:00.000Z'), (chunk) => {
      text += chunk;
    });
    const doc = JSON.parse(text) as OdwExport;
    expect(doc).toMatchObject({ format: 'odw-export', version: 1, exportedAt: '2026-07-01T10:00:00.000Z', migrationCount: bundledMigrationCount() });
    expect(doc.tables['developer']).toEqual([expect.objectContaining({ id: 'dev-1', display_name: `Dev ${MARKER}` })]);
    expect(doc.tables['provider_connection']).toHaveLength(1);
    for (const t of EXPORT_EXCLUDED_TABLES) expect(doc.tables[t]).toBeUndefined();
    expect(text).not.toContain(`hash-${MARKER}`);
    expect(text).not.toContain(`ct-${MARKER}`);
    expect(text).not.toContain('admin@example.com');
  });

  it('batches large tables into several chunks that join to one valid document', () => {
    const rows = 3000;
    const insert = handle.db.$client.prepare('INSERT INTO developer (id, display_name) VALUES (?, ?)');
    for (let i = 0; i < rows; i++) insert.run(`dev-${i}`, `Developer number ${i} with a reasonably long display name`);
    const chunks: string[] = [];
    streamDomainExport(handle, new Date('2026-07-01T00:00:00.000Z'), (c) => chunks.push(c));
    expect(chunks.length).toBeGreaterThan(1);
    expect((JSON.parse(chunks.join('')) as OdwExport).tables['developer']).toHaveLength(rows);
  });
});

describe('deleteEverything', () => {
  it('empties every table except the migration list, the audit log and the lookup opt-out list and leaves no marker in the files', () => {
    seed();
    const dbPath = join(dir, 'data', 'odw.db');
    const migrations = handle.sqlite.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get() as { n: number };
    const r = deleteEverything(handle);
    expect(r.tablesCleared).toBe(sqliteTables().length - 4);
    for (const t of sqliteTables()) {
      const n = (handle.sqlite.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
      expect(n, t).toBe(t === '__drizzle_migrations' ? migrations.n : 0);
    }
    for (const f of readdirSync(join(dir, 'data'))) {
      const bytes = readFileSync(join(dir, 'data', f));
      expect(bytes.includes(Buffer.from(MARKER, 'utf8')), f).toBe(false);
    }
    expect(statSync(dbPath).size).toBeGreaterThan(0);
  });

  it('refuses to report success while another connection holds a read snapshot; closing the connections finishes the erase', () => {
    seed();
    const dbPath = join(dir, 'data', 'odw.db');
    const insert = handle.sqlite.prepare('INSERT INTO developer (id, display_name) VALUES (?, ?)');
    for (let i = 0; i < 300; i++) insert.run(`dev-bulk-${i}`, `Bulk ${MARKER} ${i}`);
    handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const markerHits = (path: string): number => {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        return 0;
      }
      let n = 0;
      for (let at = bytes.indexOf(MARKER); at !== -1; at = bytes.indexOf(MARKER, at + 1)) n++;
      return n;
    };
    expect(markerHits(dbPath)).toBeGreaterThan(300);
    // What a streaming export does: a second connection with an open read transaction that has read a page.
    const reader = openDatabase(dbPath, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM developer').get();
    handle.sqlite.pragma('busy_timeout = 50');
    try {
      expect(() => deleteEverything(handle)).toThrow(WipeIncompleteError);
      // The rows are gone (the delete committed), but the old pages could not be overwritten in the main file.
      expect((handle.sqlite.prepare('SELECT count(*) AS n FROM developer').get() as { n: number }).n).toBe(0);
      expect(markerHits(dbPath)).toBeGreaterThan(0);
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    // A restart (the last connection closes, SQLite checkpoints the WAL into the main file) completes the erase.
    handle.close();
    handle = openDatabase(dbPath);
    for (const f of readdirSync(join(dir, 'data'))) expect(markerHits(join(dir, 'data', f)), f).toBe(0);
  });

  it('throws WipeIncompleteError when the final checkpoint lost the lock (busy = 1, log = -1), not only when frames remain', () => {
    seed();
    const dbPath = join(dir, 'data', 'odw.db');
    // A reader holding a read transaction, as in the test above; the final checkpoint is then made to report the
    // shape SQLite returns when it could not take the checkpoint lock at all (no frame counts). An earlier version
    // counted that shape as success because of a log = -1 check.
    const reader = openDatabase(dbPath, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM developer').get();
    const sqlite = handle.sqlite;
    let checkpoints = 0;
    const lostLock = new Proxy(sqlite, {
      get(target, prop, receiver) {
        if (prop === 'pragma') {
          return (source: string, options?: { simple?: boolean }) => {
            if (source === 'wal_checkpoint(TRUNCATE)' && ++checkpoints === 2) return [{ busy: 1, log: -1, checkpointed: -1 }];
            return target.pragma(source, options);
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    try {
      expect(() => deleteEverything({ sqlite: lostLock })).toThrow(WipeIncompleteError);
      expect(checkpoints).toBe(2);
      expect((sqlite.prepare('SELECT count(*) AS n FROM developer').get() as { n: number }).n).toBe(0);
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
  });

  it('succeeds once the reader is gone', () => {
    seed();
    const dbPath = join(dir, 'data', 'odw.db');
    const reader = openDatabase(dbPath, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM developer').get();
    reader.sqlite.exec('COMMIT');
    reader.close();
    expect(deleteEverything(handle).tablesCleared).toBe(sqliteTables().length - 4);
    for (const f of readdirSync(join(dir, 'data'))) {
      expect(readFileSync(join(dir, 'data', f)).includes(Buffer.from(MARKER, 'utf8')), f).toBe(false);
    }
  });
});

describe('pruneFinishedSyncJobs', () => {
  it('removes old terminal jobs only', () => {
    const old = '2026-01-01T00:00:00.000Z';
    const recent = '2026-06-30T00:00:00.000Z';
    const mk = (key: string, state: string, finishedAt: string | null, updatedAt: string) => {
      const { id } = enqueueJob(handle.db, { type: 't', dedupeKey: key, connectionId: null, runId: null, runAfter: old, now: old });
      handle.db.update(syncJob).set({ state, finishedAt, updatedAt }).where(eqId(id)).run();
      return id;
    };
    mk('a', 'succeeded', old, old);
    mk('b', 'failed', null, old);
    const keepRecent = mk('c', 'cancelled', recent, recent);
    const keepRunning = mk('d', 'queued', null, old);
    const keepBlocked = mk('e', 'blocked_auth', null, old);
    expect(pruneFinishedSyncJobs(handle, new Date('2026-06-01T00:00:00.000Z'))).toBe(2);
    const left = handle.db.select({ id: syncJob.id }).from(syncJob).all().map((r) => r.id).sort();
    expect(left).toEqual([keepRecent, keepRunning, keepBlocked].sort());
  });
});

function eqId(id: string) {
  return eq(syncJob.id, id);
}

describe('backups', () => {
  const backupDir = () => join(dir, 'backups');

  it('writes odw-YYYY-MM-DD.db with mode 0600 in a 0700 directory and leaves no partial file', () => {
    seed();
    const r = backupTo(handle, backupDir(), new Date('2026-07-04T23:59:00.000Z'));
    expect(r.path).toBe(join(backupDir(), 'odw-2026-07-04.db'));
    expect(r.bytes).toBe(statSync(r.path).size);
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
    expect(statSync(backupDir()).mode & 0o777).toBe(0o700);
    expect(readdirSync(backupDir())).toEqual(['odw-2026-07-04.db']);
  });

  it('replaces a same-day backup', () => {
    const now = new Date('2026-07-04T01:00:00.000Z');
    backupTo(handle, backupDir(), now);
    seed();
    backupTo(handle, backupDir(), now);
    expect(readdirSync(backupDir())).toEqual(['odw-2026-07-04.db']);
    expect(inspectBackup(join(backupDir(), 'odw-2026-07-04.db')).keyIds).toEqual(['key-one']);
  });

  it('inspects a backup: integrity, migration count and key ids, opened read-only', () => {
    seed();
    const { path } = backupTo(handle, backupDir(), new Date('2026-07-04T00:00:00.000Z'));
    const before = readFileSync(path);
    expect(inspectBackup(path)).toEqual({ integrity: 'ok', migrationCount: bundledMigrationCount(), keyIds: ['key-one'], livePublications: 0 });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(backupDir())).toEqual(['odw-2026-07-04.db']);
    expect(bundledMigrationCount()).toBe(16);
  });

  it('refuses a missing file and reports a damaged one', () => {
    expect(() => inspectBackup(join(backupDir(), 'odw-2026-01-01.db'))).toThrow();
    seed();
    const { path } = backupTo(handle, backupDir(), new Date('2026-07-04T00:00:00.000Z'));
    const bytes = readFileSync(path);
    // Corrupt every page after the header page; integrity_check must not report 'ok' (or the open must fail).
    for (let i = 4096; i < bytes.length; i++) bytes[i] = 0x5a;
    writeFileSync(path, bytes);
    let integrity: string;
    try {
      integrity = inspectBackup(path).integrity;
    } catch (err) {
      integrity = String(err);
    }
    expect(integrity).not.toBe('ok');
  });

  it('keeps the newest N dates, removes stale partial files and never touches other files', () => {
    mkdirBackups();
    const days = Array.from({ length: 10 }, (_, i) => `2026-07-${String(i + 1).padStart(2, '0')}`);
    for (const d of days) writeFileSync(join(backupDir(), `odw-${d}.db`), 'x');
    const others = ['notes.txt', 'odw-2026-07-01.db.bak', 'odw.db', 'odw-latest.db', '.odw-2026-07-09.db.partial'];
    for (const f of others) writeFileSync(join(backupDir(), f), 'keep');
    const stale = join(backupDir(), '.odw-2026-07-02.db.partial');
    writeFileSync(stale, 'old');
    const now = new Date('2026-07-10T12:00:00.000Z');
    const twoDaysAgo = new Date(now.getTime() - 2 * 86_400_000);
    utimesSync(stale, twoDaysAgo, twoDaysAgo);
    utimesSync(join(backupDir(), '.odw-2026-07-09.db.partial'), now, now);

    const removed = pruneBackups(backupDir(), 7, now);
    expect(removed.sort()).toEqual(['.odw-2026-07-02.db.partial', 'odw-2026-07-01.db', 'odw-2026-07-02.db', 'odw-2026-07-03.db'].sort());
    expect(listBackups(backupDir()).map((b) => b.date)).toEqual(days.slice(3).reverse());
    for (const f of others) expect(readdirSync(backupDir())).toContain(f);
    expect(() => pruneBackups(backupDir(), 0, now)).toThrow(RangeError);
    expect(pruneBackups(join(dir, 'absent'), 7, now)).toEqual([]);
    expect(listBackups(join(dir, 'absent'))).toEqual([]);
  });

  function mkdirBackups(): void {
    backupTo(handle, backupDir(), new Date('2026-07-10T00:00:00.000Z'));
    rmSync(join(backupDir(), 'odw-2026-07-10.db'));
  }
});
