// The audit log as the real server wires it (plan §11): address hashes keyed from the master key (stable across a
// restart with the same key), no raw address unless ODW_AUDIT_RAW_IP=on, and the CLI's `admin create` audited as
// `system`. Real key bootstrap on a temp data directory; no network beyond loopback.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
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
    { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ...env },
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
