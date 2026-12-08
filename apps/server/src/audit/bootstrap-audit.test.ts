// The audit log as the real server wires it (plan §11): off by default (ODW_AUDIT=off: no row, no 503, no audit
// route, as in v1.2.5); with ODW_AUDIT=on, address hashes keyed from the master key (stable across a restart with the
// same key) and no raw address unless ODW_AUDIT_RAW_IP=on. Real key bootstrap on a temp data directory; no network
// beyond loopback.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { ADMIN as LIFECYCLE_ADMIN, httpSend, setupAdminOverHttp, signInOverHttp } from '../test-support/lifecycle.js';
import { createTestWiring } from '../test-support/wiring.js';

let dir: string;
const servers: RunningServer[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-audit-boot-'));
  mkdirSync(join(dir, 'web'));
});
afterEach(async () => {
  for (const s of servers.splice(0).reverse()) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

async function boot(env: Record<string, string> = {}): Promise<RunningServer> {
  const { config, secrets } = loadConfig(
    { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ODW_AUDIT: 'on', ...env },
    dir,
  );
  config.port = 0;
  const server = await startServer(config, secrets, createLogger({ level: 'error', destination: { write: () => undefined } }), createTestWiring());
  servers.push(server);
  return server;
}

function send(port: number, method: string, path: string, body?: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: 'localhost:3000', origin: 'http://localhost:3000' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const ADMIN = { name: 'Octo Cat', email: 'octocat@example.com', password: 'correct horse battery staple' };
const signIn = (port: number) => send(port, 'POST', '/api/auth/sign-in/email', { email: ADMIN.email, password: ADMIN.password });

describe('audit log wiring', () => {
  it('keys the address hash from the master key: equal across a restart with the same key, no raw address by default', async () => {
    let server = await boot();
    const token = readFileSync(join(dir, 'data', 'setup-token'), 'utf8').trim();
    expect(await send(server.port, 'POST', '/api/setup/admin', { setupToken: token, ...ADMIN })).toBe(201);
    expect(await signIn(server.port)).toBe(200);
    await servers.pop()?.close();

    server = await boot();
    expect(await signIn(server.port)).toBe(200);
    const logins = server.handle.sqlite.prepare("SELECT ip_hash FROM audit_events WHERE action = 'auth.login' ORDER BY ts, id").all() as Array<{ ip_hash: string }>;
    expect(logins).toHaveLength(2);
    expect(logins[0]?.ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(logins[1]?.ip_hash).toBe(logins[0]?.ip_hash);
    expect(server.handle.sqlite.prepare('SELECT count(*) AS n FROM audit_ip_raw').get()).toEqual({ n: 0 });
  });

  it('keeps the raw client address only with ODW_AUDIT_RAW_IP=on', async () => {
    const server = await boot({ ODW_AUDIT_RAW_IP: 'on' });
    const token = readFileSync(join(dir, 'data', 'setup-token'), 'utf8').trim();
    expect(await send(server.port, 'POST', '/api/setup/admin', { setupToken: token, ...ADMIN })).toBe(201);
    expect(await signIn(server.port)).toBe(200);
    const raw = server.handle.sqlite.prepare('SELECT ip FROM audit_ip_raw').all() as Array<{ ip: string }>;
    expect(raw.length).toBe(2);
    for (const r of raw) expect(r.ip).toMatch(/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/);
  });

  it('a separate connection cannot rewrite an audit row (append-only)', async () => {
    const server = await boot();
    const token = readFileSync(join(dir, 'data', 'setup-token'), 'utf8').trim();
    expect(await send(server.port, 'POST', '/api/setup/admin', { setupToken: token, ...ADMIN })).toBe(201);
    const other = openDatabase(join(dir, 'data', 'odw.db'));
    try {
      expect(() => other.sqlite.prepare("UPDATE audit_events SET action = 'auth.logout'").run()).toThrow();
      expect(() => other.sqlite.prepare('DELETE FROM audit_events').run()).toThrow();
    } finally {
      other.close();
    }
  });
});

describe('audit log off (ODW_AUDIT unset, the self-host default)', () => {
  it('writes no row and refuses nothing, even when the audit table rejects every insert, and serves no audit route', async () => {
    const server = await boot({ ODW_AUDIT: '' });
    // A broken audit table would answer 503 audit_unavailable with the log on; off, nothing touches it.
    server.handle.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END");
    const dataDir = join(dir, 'data');
    const jar = await setupAdminOverHttp(server.port, dataDir);
    const ok = (r: { status: number; text: string }) => expect(r.status, r.text).toBeLessThan(300);
    ok(await httpSend(server.port, 'POST', '/api/setup/key/confirm-backup', { cookie: jar, body: {} }));
    // Without the audit log, /api/owner/audit is an unknown path, for the owner and for everyone else.
    expect((await httpSend(server.port, 'GET', '/api/owner/audit', { cookie: jar })).status).toBe(404);
    expect((await httpSend(server.port, 'GET', '/api/owner/audit')).status).toBe(404);
    ok(await httpSend(server.port, 'POST', '/api/auth/sign-out', { cookie: jar, body: {} }));
    const jar2 = await signInOverHttp(server.port);
    ok(
      await httpSend(server.port, 'POST', '/api/account/delete-everything', {
        cookie: jar2,
        body: { password: LIFECYCLE_ADMIN.password, confirm: 'DELETE EVERYTHING' },
      }),
    );
    expect(server.handle.sqlite.prepare('SELECT count(*) AS n FROM audit_events').get()).toEqual({ n: 0 });
    expect(server.handle.sqlite.prepare('SELECT count(*) AS n FROM audit_ip_raw').get()).toEqual({ n: 0 });
  });
});
