// "Delete everything" end to end (report §11.6) on the real server (startServer, real key bootstrap, real Better
// Auth): a connected provider token, an email alias, and stored repository names, PR titles and commit messages all
// carrying a marker are written through the running services. After the wipe, every non-migration table is empty, the
// marker bytes are gone from the database, WAL and shared-memory files (UTF-8 and UTF-16LE), the old session is
// refused, a fresh 0600 setup token exists and a new admin can be created. The provider is MSW (no network).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { PUBLIC_DEFAULT_OPTIONS } from '../test-support/public-persona.js';
import { createFakeHub, FAKE_PROVIDER_ID, fakeToken, METHOD } from '../test-support/fixtures/provider.js';
import { ADMIN, httpSend, serverConfig, setupAdminOverHttp, tempDir } from '../test-support/lifecycle.js';
import { seedCommit, seedPr, seedRepo } from '../test-support/seed.js';
import { createTestWiring } from '../test-support/wiring.js';

const MARKER = 'zz-wipe-marker';
const hub = createFakeHub();
const msw = setupServer(...hub.handlers);
beforeAll(() => msw.listen({ onUnhandledFrame: 'error' }));
afterAll(() => msw.close());

let tmp: ReturnType<typeof tempDir> | undefined;
let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  tmp?.remove();
  tmp = undefined;
});

/** Contents of the database file and its -wal/-shm companions (missing files read as empty). */
function dbFiles(dbPath: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    out[suffix === '' ? 'db' : suffix.slice(1)] = existsSync(p) ? readFileSync(p) : Buffer.alloc(0);
  }
  return out;
}

function holds(buf: Buffer, needle: string): boolean {
  return buf.includes(Buffer.from(needle, 'utf8')) || buf.includes(Buffer.from(needle, 'utf16le'));
}

function rowCounts(server: RunningServer): Record<string, number> {
  const tables = server.handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as Array<{
    name: string;
  }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    if (name === '__drizzle_migrations') continue;
    counts[name] = (server.handle.sqlite.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n;
  }
  return counts;
}

describe('delete everything (real server)', () => {
  // Audit off is the self-host default (every table emptied, as in v1.2.5); with ODW_AUDIT=on the audit log is kept.
  it.each([
    ['the audit log off (default)', false],
    ['ODW_AUDIT=on', true],
  ])('leaves no row and no marker byte behind, ends the session and reopens first-run setup, with %s', async (_label, auditOn) => {
    tmp = tempDir('odw-wipe-e2e-');
    const dataDir = join(tmp.dir, 'data');
    const keyFile = join(tmp.dir, 'secrets', 'odw.key');
    const config = serverConfig(dataDir, keyFile, auditOn ? { ODW_AUDIT: 'on' } : {});
    const { secrets } = loadConfig({}, '/');
    const logs: string[] = [];
    const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
    server = await startServer(config, secrets, logger, createTestWiring());
    const port = server.port;

    // --- seed through the running services ---
    const jar = await setupAdminOverHttp(port, dataDir);
    const token = fakeToken.fineGrained();
    hub.grant(token, { id: 583231, login: 'octocat' });
    const connected = await httpSend(port, 'POST', '/api/connections/token', { cookie: jar, body: { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token } });
    expect(connected.status, connected.text).toBe(201);
    const connectionId = (JSON.parse(connected.text) as { connection: { id: string } }).connection.id;
    const alias = await httpSend(port, 'POST', '/api/identity/aliases', { cookie: jar, body: { kind: 'email', email: `${MARKER}@example.com` } });
    expect(alias.status, alias.text).toBe(201);

    const db = server.handle.db;
    const repositoryId = seedRepo(db, { id: 'repo-wipe', connectionId, name: `${MARKER}-repo` });
    seedCommit(db, { connectionId, repositoryId, sha: 'a'.repeat(40), at: '2025-06-01T10:00:00.000Z', authorEmail: `${MARKER}@example.com`, authorUserId: '583231' });
    seedPr(db, { connectionId, repositoryId, number: 7, createdAt: '2025-06-02T10:00:00.000Z', authorUserId: '583231', authorLogin: 'octocat' });
    server.handle.sqlite.prepare("UPDATE commit_observation SET message_mode = 'stored', message_text = ?").run(`${MARKER} commit message`);
    server.handle.sqlite.prepare("UPDATE pull_request SET title_mode = 'stored', title_text = ?").run(`${MARKER} pull request title`);
    const created = await httpSend(port, 'POST', '/api/wrapped', { cookie: jar, body: { year: 2025 } });
    expect(created.status, created.text).toBe(201);
    // A live public page: its row and slug must go with the wipe and the public surfaces must 404 afterwards.
    const reportId = (JSON.parse(created.text) as { id: string }).id;
    const published = await httpSend(port, 'PUT', `/api/publications/${reportId}`, {
      cookie: jar,
      body: { options: PUBLIC_DEFAULT_OPTIONS },
    });
    expect(published.status, published.text).toBe(201);
    const slug = (JSON.parse(published.text) as { publication: { slug: string } }).publication.slug;
    expect((await httpSend(port, 'GET', `/api/public/${slug}`)).status).toBe(200);

    const before = rowCounts(server);
    const adminId = (server.handle.sqlite.prepare('SELECT id FROM "user"').get() as { id: string }).id;
    for (const t of ['user', 'session', 'provider_credential', 'provider_connection', 'identity_alias', 'repository', 'commit_observation', 'pull_request', 'report_snapshot', 'publication']) expect(before[t], t).toBeGreaterThan(0);
    const ciphertexts = (server.handle.sqlite.prepare('SELECT ciphertext FROM provider_credential').all() as Array<{ ciphertext: string }>).map((r) => r.ciphertext);
    expect(ciphertexts.length).toBeGreaterThan(0);
    const carriers = [`${MARKER}-repo`, `${MARKER} commit message`, `${MARKER} pull request title`, `${MARKER}@example.com`, ADMIN.email, ...ciphertexts];
    const filesBefore = Buffer.concat(Object.values(dbFiles(config.databasePath)));
    for (const needle of carriers) expect(holds(filesBefore, needle), `${needle.slice(0, 18)}… present before the wipe`).toBe(true);

    // --- wipe ---
    const wiped = await httpSend(port, 'POST', '/api/account/delete-everything', { cookie: jar, body: { password: ADMIN.password, confirm: 'DELETE EVERYTHING' } });
    expect(wiped.status, wiped.text).toBe(200);
    expect(JSON.parse(wiped.text)).toEqual({ status: 'deleted', backupsRemain: false });

    const after = rowCounts(server);
    expect(Object.keys(after).length).toBeGreaterThan(10);
    if (!auditOn) for (const [t, n] of Object.entries(after)) expect(n, t).toBe(0);
    else {
      // The audit log is kept (plan §11), with every account id replaced by a keyed tombstone.
      const { audit_events: auditRows, ...others } = after;
      for (const [t, n] of Object.entries(others)) expect(n, t).toBe(0);
      expect(auditRows).toBeGreaterThan(0);
      const audit = server.handle.sqlite.prepare('SELECT action, outcome, actor_id, actor_tombstone, target_kind, target_id FROM audit_events').all() as Array<Record<string, string | null>>;
      expect(audit.map((r) => r['action'])).toEqual(expect.arrayContaining(['admin.create', 'connection.add', 'share.publish', 'account.delete_everything']));
      expect(audit.find((r) => r['action'] === 'account.delete_everything')).toMatchObject({ outcome: 'ok', actor_id: null });
      for (const r of audit) {
        expect(r['actor_id']).toBeNull();
        if (r['target_kind'] === 'user') expect(r['target_id']).toBeNull();
      }
      expect(audit.some((r) => r['actor_tombstone'] !== null)).toBe(true);
    }
    expect(holds(Buffer.concat(Object.values(dbFiles(config.databasePath))), adminId)).toBe(false);
    expect((await httpSend(port, 'GET', `/api/public/${slug}`)).status).toBe(404);
    expect((await httpSend(port, 'GET', `/embed/${slug}/card.svg`)).status).toBe(404);
    for (const [name, buf] of Object.entries(dbFiles(config.databasePath))) {
      for (const needle of [MARKER, token, ...carriers]) expect(holds(buf, needle), `${needle.slice(0, 18)}… in ${name}`).toBe(false);
    }

    // The old session is gone; first-run setup is open again with a private token file; the key file was kept.
    expect((await httpSend(port, 'GET', '/api/me', { cookie: jar })).status).toBe(401);
    expect(statSync(join(dataDir, 'setup-token')).mode & 0o777).toBe(0o600);
    expect(existsSync(keyFile)).toBe(true);
    const status = await httpSend(port, 'GET', '/api/setup/status');
    expect(JSON.parse(status.text)).toMatchObject({ adminExists: false });
    const jar2 = await setupAdminOverHttp(port, dataDir);
    expect((await httpSend(port, 'GET', '/api/me', { cookie: jar2 })).status).toBe(200);

    // The outbound audit recorded the provider request without the token; nothing logged the token or the marker email.
    const outbound = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'provider.request');
    expect(outbound.length).toBeGreaterThan(0);
    expect(outbound[0]).toMatchObject({ method: 'GET', host: 'api.github.com', provider: FAKE_PROVIDER_ID, status: 200 });
    const text = logs.join('');
    expect(text).not.toContain(token);
    expect(text).not.toContain(ADMIN.password);
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(slug);
  });
});
