// P1.5 process roles: `all` is the v1.2.5 single process; `web` serves HTTP and never runs jobs, the schedule or
// maintenance; `worker` runs them, serves no public HTTP and never migrates. Fake provider and fake engine, no network.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SchemaWaitTimeoutError, startServer, type RunningServer } from './bootstrap.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { shutdownTimeoutMs } from './main.js';
import { createTestWiring } from './test-support/wiring.js';

let dir: string;
const servers: RunningServer[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-roles-'));
  mkdirSync(join(dir, 'web'));
});
afterEach(async () => {
  for (const s of servers.splice(0).reverse()) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(env: Record<string, string> = {}) {
  const { config, secrets } = loadConfig(
    {
      ODW_DATA_DIR: join(dir, 'data'),
      APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'),
      ODW_WEB_DIST: join(dir, 'web'),
      ...env,
    },
    dir,
  );
  config.port = 0;
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  return { config, secrets, logger, logs, events: () => logs.map((l) => (JSON.parse(l) as { event?: string }).event) };
}

function send(port: number, method: string, path: string, body?: string): Promise<{ status: number; body: string; retryAfter?: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: 'localhost:3000', origin: 'http://localhost:3000' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => {
        const retryAfter = res.headers['retry-after'];
        resolve({ status: res.statusCode ?? 0, body: text, ...(typeof retryAfter === 'string' ? { retryAfter } : {}) });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('process roles', () => {
  it('all (default): runs the engine, the schedule and maintenance, without leases or database locks', async () => {
    const s = setup();
    const wiring = createTestWiring();
    const server = await startServer(s.config, s.secrets, s.logger, wiring);
    servers.push(server);
    expect(wiring.engine()?.started).toBe(true);
    expect(wiring.engineDeps()?.lease).toBeUndefined();
    expect(s.events()).toEqual(expect.arrayContaining(['server.listening', 'scheduler.started', 'maintenance.started', 'setup.token_issued']));
    expect(server.handle.sqlite.pragma('busy_timeout', { simple: true })).toBe(5_000);
    expect(shutdownTimeoutMs('all')).toBe(10_000);
  });

  it('web: serves HTTP, migrates, never starts the engine, the schedule or maintenance', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'web' });
    const wiring = createTestWiring();
    const server = await startServer(s.config, s.secrets, s.logger, wiring);
    servers.push(server);
    expect(wiring.engine()?.started).toBe(false);
    expect(wiring.engineDeps()?.lease?.owner).toMatch(/^web-[A-Za-z0-9_-]+$/);
    expect(s.events()).not.toContain('scheduler.started');
    expect(s.events()).not.toContain('maintenance.started');
    expect(s.events()).toContain('setup.token_issued');
    expect(await send(server.port, 'GET', '/healthz')).toMatchObject({ status: 200 });
    expect(server.handle.sqlite.pragma('busy_timeout', { simple: true })).toBe(250);
    expect(shutdownTimeoutMs('web')).toBe(10_000);
  });

  it('web: a write that finds the database busy answers 503 with Retry-After instead of hanging', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'web' });
    const server = await startServer(s.config, s.secrets, s.logger, createTestWiring());
    servers.push(server);
    const token = readFileSync(s.config.setupTokenPath, 'utf8').trim();
    // Another process (the worker) holds the write lock.
    const other = openDatabase(s.config.databasePath);
    other.sqlite.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    const body = JSON.stringify({ setupToken: token, name: 'Octo Cat', email: 'octocat@example.com', password: 'correct horse battery staple' });
    const busy = await send(server.port, 'POST', '/api/setup/admin', body);
    other.sqlite.exec('ROLLBACK');
    other.close();
    expect(busy).toEqual({ status: 503, body: '{"error":"busy"}', retryAfter: '2' });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(s.events()).toContain('db.busy');
    // Once the lock is free the same request succeeds.
    expect((await send(server.port, 'POST', '/api/setup/admin', body)).status).toBe(201);
  });

  it('web: a Better Auth write that finds the database busy answers 503 too', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'web' });
    const server = await startServer(s.config, s.secrets, s.logger, createTestWiring());
    servers.push(server);
    const token = readFileSync(s.config.setupTokenPath, 'utf8').trim();
    const password = 'correct horse battery staple';
    const admin = JSON.stringify({ setupToken: token, name: 'Octo Cat', email: 'octocat@example.com', password });
    expect((await send(server.port, 'POST', '/api/setup/admin', admin)).status).toBe(201);
    const other = openDatabase(s.config.databasePath);
    other.sqlite.exec('BEGIN IMMEDIATE');
    const signIn = JSON.stringify({ email: 'octocat@example.com', password });
    const busy = await send(server.port, 'POST', '/api/auth/sign-in/email', signIn);
    other.sqlite.exec('ROLLBACK');
    other.close();
    expect(busy).toEqual({ status: 503, body: '{"error":"busy"}', retryAfter: '2' });
    expect((await send(server.port, 'POST', '/api/auth/sign-in/email', signIn)).status).toBe(200);
  });

  it('worker: waits for the schema without migrating, then gives up with a clear error', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'worker' });
    const wiring = { ...createTestWiring(), schemaWait: { timeoutMs: 150, pollMs: 20 } };
    await expect(startServer(s.config, s.secrets, s.logger, wiring)).rejects.toBeInstanceOf(SchemaWaitTimeoutError);
    expect(s.events()).toContain('worker.schema_wait');
    const db = openDatabase(s.config.databasePath);
    expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = '__drizzle_migrations'").get()).toBeUndefined();
    db.close();
    expect(existsSync(s.config.setupTokenPath)).toBe(false);
  });

  it('worker: starts once the web process has migrated, runs jobs and maintenance, serves no public HTTP', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'worker' });
    const wiring = { ...createTestWiring(), schemaWait: { timeoutMs: 5_000, pollMs: 20 } };
    mkdirSync(s.config.dataDir, { recursive: true });
    const starting = startServer(s.config, s.secrets, s.logger, wiring);
    await new Promise((r) => setTimeout(r, 60));
    const web = openDatabase(s.config.databasePath);
    runMigrations(web.db); // the web process migrates
    web.close();
    const server = await starting;
    servers.push(server);
    expect(server.port).toBe(0);
    expect(wiring.engine()?.started).toBe(true);
    expect(wiring.engineDeps()?.lease?.owner).toMatch(/^worker-[A-Za-z0-9_-]+$/);
    expect(s.events()).toEqual(expect.arrayContaining(['worker.schema_wait', 'worker.schema_ready', 'worker.started', 'scheduler.started', 'maintenance.started']));
    expect(s.events()).not.toContain('server.listening');
    expect(s.events()).not.toContain('setup.token_issued');
    expect(existsSync(s.config.setupTokenPath)).toBe(false);
    expect(shutdownTimeoutMs('worker')).toBe(60_000);
  });

  it('worker: the optional health port answers liveness and readiness only', async () => {
    const s = setup({ ODW_PROCESS_ROLE: 'worker', ODW_WORKER_HEALTH_PORT: '3001' });
    s.config.capabilities.workerHealthPort = 0; // ephemeral port for the test
    const db = openDatabase(s.config.databasePath);
    runMigrations(db.db);
    db.close();
    const server = await startServer(s.config, s.secrets, s.logger, createTestWiring());
    servers.push(server);
    expect(server.port).toBeGreaterThan(0);
    expect(await send(server.port, 'GET', '/health/live')).toMatchObject({ status: 200, body: '{"status":"ok"}' });
    expect(await send(server.port, 'GET', '/health/ready')).toMatchObject({ status: 200, body: '{"status":"ready"}' });
    expect(await send(server.port, 'GET', '/api/setup/status')).toMatchObject({ status: 404 });
    expect(await send(server.port, 'GET', '/healthz')).toMatchObject({ status: 404 });
  });
});
