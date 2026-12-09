import { statSync, writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPORT_EXCLUDED_TABLES, EXPORT_TABLES, bundledMigrationCount, createLookupStore, enqueueJob, insertReportSnapshot, openDatabase, type OdwExport } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, describe, expect, it } from 'vitest';
import { authCookieNames } from '../../auth.js';
import { ADMIN, createLifecycleHarness, type LifecycleHarness } from '../../test-support/lifecycle.js';
import { seedConnection, seedRepo } from '../../test-support/seed.js';
import { DELETE_CONFIRMATION } from './account.js';

const harnesses: LifecycleHarness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

const MARKER = 'zz-account-marker';
const NOW = new Date('2026-07-04T23:30:00.000Z');

function setup(o: { withBackupDir?: boolean } = {}) {
  const h = createLifecycleHarness({ now: () => NOW, ...o });
  harnesses.push(h);
  return h;
}

function seedDomain(h: LifecycleHarness): void {
  const conn = seedConnection(h.handle, { id: 'conn-acct-1', login: 'octocat', externalAccountId: '583231' });
  seedRepo(h.handle.db, { id: 'repo-1', connectionId: conn, name: `${MARKER}-repo` });
  h.handle.sqlite
    .prepare(
      `INSERT INTO provider_credential (connection_id, field, provider, key_id, nonce, ciphertext, aad_context)
       VALUES (?, 'access_token', 'github', 'kid-test-01', 'AAAAAAAAAAAAAAAA', ?, ?)`,
    )
    .run(conn, `ct-${MARKER}`, `${conn}|github|access_token|kid-test-01`);
}

const del = (h: LifecycleHarness, cookie: string, body: unknown) => h.post('/api/account/delete-everything', body, cookie);

describe('POST /api/account/export', () => {
  it('returns an attachment with the UTC date, no-store and a valid odw-export document', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    const res = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="odw-export-2026-07-04.json"');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const doc = JSON.parse(await res.text()) as OdwExport;
    expect(doc).toMatchObject({ format: 'odw-export', version: 1, exportedAt: NOW.toISOString(), migrationCount: bundledMigrationCount() });
    expect(doc.tables['repository']).toEqual([expect.objectContaining({ id: 'repo-1', name: `${MARKER}-repo` })]);
  });

  it('contains no password hash, session token, credential ciphertext or email', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    const hash = (h.handle.sqlite.prepare("SELECT password FROM account WHERE provider_id = 'credential'").get() as { password: string }).password;
    const tokens = (h.handle.sqlite.prepare('SELECT token FROM session').all() as Array<{ token: string }>).map((r) => r.token);
    expect(tokens.length).toBeGreaterThan(0);
    const text = await (await h.post('/api/account/export', { password: ADMIN.password }, cookie)).text();
    expect(text).not.toContain(hash);
    for (const t of tokens) expect(text).not.toContain(t);
    expect(text).not.toContain(`ct-${MARKER}`);
    expect(text).not.toContain(ADMIN.email);
    expect(text).not.toContain(ADMIN.password);
    const doc = JSON.parse(text) as OdwExport;
    for (const t of EXPORT_EXCLUDED_TABLES) expect(doc.tables[t]).toBeUndefined();
  });

  it('lists every SQLite table in exactly one of EXPORT_TABLES and EXPORT_EXCLUDED_TABLES', () => {
    const h = setup();
    const tables = (
      h.handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const t of tables) {
      expect(Number(t in EXPORT_TABLES) + Number(EXPORT_EXCLUDED_TABLES.includes(t)), t).toBe(1);
    }
    expect(new Set([...Object.keys(EXPORT_TABLES), ...EXPORT_EXCLUDED_TABLES])).toEqual(new Set(tables));
  });

  it('streams from a snapshot: the live connection stays writable while the export is read', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const insert = h.handle.sqlite.prepare('INSERT INTO developer (id, display_name) VALUES (?, ?)');
    for (let i = 0; i < 2000; i++) insert.run(`dev-${i}`, `Developer ${i} with a display name long enough to span chunks`);
    const res = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // A write on the live connection while the export statement is open elsewhere.
    insert.run('dev-late', 'Written during the export');
    const parts: Uint8Array[] = [first.value as Uint8Array];
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
    }
    const doc = JSON.parse(Buffer.concat(parts).toString('utf8')) as OdwExport;
    expect(doc.tables['developer']).toHaveLength(2000);
  });

  it('requires the password', async () => {
    const h = setup();
    const cookie = await h.signIn();
    expect((await h.post('/api/account/export', { password: 'wrong password entirely' }, cookie)).status).toBe(401);
    expect((await h.post('/api/account/export', {}, cookie)).status).toBe(400);
  });
});

describe('POST /api/account/delete-everything', () => {
  it('re-authenticates before checking the confirmation', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const res = await del(h, cookie, { password: 'wrong password entirely' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'reauth_failed' });
  });

  it('requires the exact confirmation phrase', async () => {
    const h = setup();
    const cookie = await h.signIn();
    for (const confirm of [undefined, '', 'delete everything', 'DELETE EVERYTHING ', 'DELETE']) {
      const res = await del(h, cookie, { password: ADMIN.password, ...(confirm !== undefined ? { confirm } : {}) });
      expect(res.status, String(confirm)).toBe(400);
      expect(await res.json()).toEqual({ error: 'confirm_required' });
    }
    const typed = await del(h, cookie, { password: ADMIN.password, confirm: 1 });
    expect(typed.status).toBe(400);
    expect(await typed.json()).toEqual({ error: 'invalid_body' });
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n).toBe(1);
  });

  it('refuses with 409 sync_running while a sync job is queued, running, waiting or retry_scheduled', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const { id } = enqueueJob(h.handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: '2026-07-04T00:00:00.000Z' });
    for (const state of ['queued', 'running', 'waiting', 'retry_scheduled']) {
      h.handle.sqlite.prepare('UPDATE sync_job SET state = ? WHERE id = ?').run(state, id);
      const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
      expect(res.status, state).toBe(409);
      expect(await res.json()).toEqual({ error: 'sync_running' });
    }
    // A job parked on missing authorization does no work: it does not block the wipe.
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'blocked_auth' WHERE id = ?").run(id);
    expect((await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION })).status).toBe(200);
  });

  it('refuses with 409 maintenance_running while the maintenance lock is held', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const release = h.lock.tryAcquire('maintenance');
    const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'maintenance_running' });
    release?.();
    expect((await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION })).status).toBe(200);
    expect(h.lock.isHeld()).toBe(false);
  });

  it('looks for sync jobs again once the lock is held: a worker process may claim one in between (P1.5)', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const acquire = h.lock.tryAcquire.bind(h.lock);
    // Another process claims a job between the route's first check and its lock.
    h.lock.tryAcquire = (holder) => {
      const release = acquire(holder);
      enqueueJob(h.handle.db, { type: 't', dedupeKey: 'race', connectionId: null, runId: null, runAfter: '2026-07-04T00:00:00.000Z' });
      h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running'").run();
      return release;
    };
    const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'sync_running' });
    expect(h.lock.isHeld()).toBe(false);
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n).toBe(1);
  });

  it('refuses with 409 export_running while an export is still streaming, and deletes nothing', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    const insert = h.handle.sqlite.prepare('INSERT INTO developer (id, display_name) VALUES (?, ?)');
    for (let i = 0; i < 500; i++) insert.run(`dev-${i}`, `Developer ${MARKER} ${i} with a display name long enough to span chunks`);
    h.handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const exp = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    expect(exp.status).toBe(200);
    const reader = (exp.body as ReadableStream<Uint8Array>).getReader();
    expect((await reader.read()).done).toBe(false);

    const started = Date.now();
    const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'export_running' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM developer WHERE display_name LIKE ?').get(`Developer ${MARKER} %`) as { n: number }).n).toBe(500);
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n).toBe(1);

    // Once the export is cancelled (the client went away), the wipe runs and leaves no marker in any file.
    await reader.cancel();
    expect(h.lock.openExports()).toBe(0);
    const ok = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'deleted', backupsRemain: false });
    for (const f of readdirSync(h.dataDir)) expect(readFileSync(join(h.dataDir, f)).includes(Buffer.from(MARKER, 'utf8')), f).toBe(false);
  });

  it('checkpoints the WAL when the export closes, finishing a delete the export snapshot blocked', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const insert = h.handle.sqlite.prepare('INSERT INTO developer (id, display_name, created_at) VALUES (?, ?, ?)');
    insert.run('dev-0000', 'Primary', '2000-01-01T00:00:00.000Z');
    for (let i = 1; i < 500; i++) insert.run(`dev-${String(i).padStart(4, '0')}`, `Developer ${i} with a display name long enough to span chunks`, '2026-01-01T00:00:00.000Z');
    const { id } = insertReportSnapshot(h.handle.db, {
      developerId: 'dev-0000',
      kind: 'wrapped',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      reportJson: JSON.stringify({ note: `${MARKER}-report` }),
    });
    h.handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const walBytes = () => (existsSync(`${h.handle.sqlite.name}-wal`) ? statSync(`${h.handle.sqlite.name}-wal`).size : 0);

    const exp = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    const reader = (exp.body as ReadableStream<Uint8Array>).getReader();
    expect((await reader.read()).done).toBe(false);
    // The export's read snapshot keeps the delete's checkpoint from finishing.
    const res = await h.request(`/api/wrapped/${id}`, { method: 'DELETE', headers: { cookie, origin: h.origin } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ walCheckpoint: 'pending' });
    expect(walBytes()).toBeGreaterThan(0);

    for (;;) if ((await reader.read()).done) break;
    expect(h.lock.openExports()).toBe(0);
    // Closing the export ran the checkpoint the delete could not.
    expect(walBytes()).toBe(0);
    expect(h.logs.some((l) => l.includes('"reason":"export_closed"'))).toBe(false);
    expect(h.logs.some((l) => l.includes(id))).toBe(false);
  });

  it('releases the export slot when the export is read to the end', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    const exp = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    expect(h.lock.openExports()).toBe(1);
    await exp.text();
    expect(h.lock.openExports()).toBe(0);
    expect((await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION })).status).toBe(200);
  });

  it('never reports deleted when the final checkpoint is blocked by another reader: 500 wipe_incomplete, setup still re-issued', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    h.handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    // A reader outside the export route (another process, e.g. a backup run from the CLI), with a snapshot open.
    const other = openDatabase(join(h.dataDir, 'odw.db'), { readonly: true });
    other.sqlite.exec('BEGIN');
    other.sqlite.prepare('SELECT count(*) AS n FROM repository').get();
    h.handle.sqlite.pragma('busy_timeout = 50');
    try {
      const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'wipe_incomplete', backupsRemain: false });
      for (const { name } of Object.values(authCookieNames(false))) {
        expect(res.headers.getSetCookie().some((c) => c.startsWith(`${name}=;`) && /Max-Age=0/.test(c))).toBe(true);
      }
      expect(statSync(h.setupTokenPath).mode & 0o777).toBe(0o600);
      expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n).toBe(0);
      const events = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(events.find((e) => e['event'] === 'data.delete_incomplete')).toBeDefined();
      expect(events.find((e) => e['event'] === 'data.deleted_everything')).toBeUndefined();
      expect(h.lock.isHeld()).toBe(false);
    } finally {
      other.sqlite.exec('COMMIT');
      other.close();
    }
  });

  it('keeps the public lookup opt-out list (default scope, as the settings page sends it) and deletes the cached reports', async () => {
    const h = setup();
    const cookie = await h.signIn();
    const key = { provider: LOOKUP_PROVIDER.provider, instance: LOOKUP_PROVIDER.instance };
    const store = createLookupStore(h.handle.sqlite);
    store.block(key, '583231', 'subject_request', NOW.toISOString());
    store.putSnapshot({
      ...key,
      externalId: '1',
      year: 2026,
      scope: 'aggregate',
      login: 'octocat',
      schemaVersion: 1,
      payloadJson: '{"v":1}',
      etag: '"e"',
      fetchedAt: NOW.toISOString(),
      freshUntil: '2026-07-05T05:30:00.000Z',
      staleUntil: '2026-07-05T23:30:00.000Z',
    });
    const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(res.status).toBe(200);
    expect(store.isBlocked(key, '583231')).toBe(true);
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM lookup_snapshot').get() as { n: number }).n).toBe(0);
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n).toBe(0);
  });

  it('wipes the data, issues a setup token, expires the cookies and signs the old jar out', async () => {
    const h = setup();
    const cookie = await h.signIn();
    seedDomain(h);
    const res = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'deleted', backupsRemain: false });
    const setCookies = res.headers.getSetCookie();
    for (const { name } of Object.values(authCookieNames(false))) {
      expect(setCookies.some((c) => c.startsWith(`${name}=;`) && /Max-Age=0/.test(c))).toBe(true);
    }
    for (const t of ['user', 'session', 'account', 'repository', 'provider_credential', 'provider_connection']) {
      expect((h.handle.sqlite.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n, t).toBe(0);
    }
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get() as { n: number }).n).toBe(bundledMigrationCount());
    expect(statSync(h.setupTokenPath).mode & 0o777).toBe(0o600);
    for (const path of ['/api/me', '/api/dashboard', '/api/wrapped', '/api/setup/key', '/api/connections']) {
      expect((await h.get(path, cookie)).status, path).toBe(401);
    }
    const events = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e['event'] === 'data.deleted_everything')).toMatchObject({ backupsRemain: false });
    expect(events.filter((e) => e['event'] === 'setup.token_issued').at(-1)).toMatchObject({ path: h.setupTokenPath });
    const all = h.logs.join('\n');
    for (const s of [ADMIN.password, ADMIN.email, ADMIN.name, MARKER]) expect(all).not.toContain(s);
  });

  it('reports backupsRemain when dated backups exist in ODW_BACKUP_DIR, and only then', async () => {
    const h = setup({ withBackupDir: true });
    const backupDir = h.backupDir ?? '';
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'notes.txt'), 'not a backup');
    const cookie = await h.signIn();
    const none = await del(h, cookie, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(await none.json()).toEqual({ status: 'deleted', backupsRemain: false });

    const again = await h.signIn();
    writeFileSync(join(backupDir, 'odw-2026-07-03.db'), 'backup');
    const some = await del(h, again, { password: ADMIN.password, confirm: DELETE_CONFIRMATION });
    expect(await some.json()).toEqual({ status: 'deleted', backupsRemain: true });
    expect(existsSync(join(backupDir, 'odw-2026-07-03.db'))).toBe(true);
  });
});
