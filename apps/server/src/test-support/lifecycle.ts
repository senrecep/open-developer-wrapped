// Test harnesses for the data-lifecycle features (report §11.6): an in-process app with the account routes, a
// shared maintenance lock and an optional backup directory, plus helpers to boot the real server (startServer, with
// the real key bootstrap) on a temp data directory. Nothing here imports the secrets module (rule R11).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import type { Hono } from 'hono';
import { createApp, type AppDeps } from '../app.js';
import { createAuth, type CreateAuthOptions, type OdwAuth } from '../auth.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { MaintenanceLock } from '../jobs/maintenance-lock.js';
import { createLogger, type Logger } from '../logger.js';
import { SetupToken } from '../setup-token.js';
import { ADMIN } from './p2-harness.js';
import { emptyP2 } from './wiring.js';

export { ADMIN };

const ORIGIN = 'http://localhost:3000';
let harnessCount = 0;

export interface LifecycleHarnessOptions {
  /** Configure ODW_BACKUP_DIR as `<harness dir>/backups` (not created). */
  withBackupDir?: boolean;
  secure?: boolean;
  /** OAuth sign-in providers and the token cipher (P1.5-e); none by default. */
  auth?: Pick<CreateAuthOptions, 'socialProviders' | 'genericOAuthProviders' | 'tokenCipher'>;
  /** Clock of the login throttle (ms). */
  clock?: () => number;
  now?: () => Date;
  /** Extra application dependencies built per database (the P2 lookup service and own-token reader). */
  appDeps?: (handle: DatabaseHandle, logger: Logger) => Pick<AppDeps, 'lookup' | 'ownLookup' | 'readOwnToken'>;
}

export interface LifecycleHarness {
  app: Hono;
  handle: DatabaseHandle;
  /** The Better Auth instance behind `app` (server-side `auth.account.*` calls in tests). */
  auth: OdwAuth;
  dir: string;
  dataDir: string;
  /** ODW_BACKUP_DIR of this harness, or null. */
  backupDir: string | null;
  setupTokenPath: string;
  lock: MaintenanceLock;
  logs: string[];
  logger: Logger;
  origin: string;
  /** Peer address of this harness's requests (documentation range). */
  peer: string;
  request(path: string, init?: RequestInit): Promise<Response>;
  /**
   * Simulates a server restart: closes the database connection and opens a new one on the same file, with a new
   * Better Auth instance and a new app (fresh in-memory state). `app`, `auth` and `handle` then refer to the new ones.
   */
  restart(): void;
  get(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  post(path: string, body?: unknown, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  /** Creates the admin from the setup token file and signs in; returns the Cookie header. */
  signIn(): Promise<string>;
  /** Signs in with the admin password only (the admin must exist). */
  signInExisting(password?: string): Promise<Response>;
  close(): void;
}

/** Cookie header from a response's Set-Cookie values (name=value pairs only). */
export function cookieJar(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

export function createLifecycleHarness(o: LifecycleHarnessOptions = {}): LifecycleHarness {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lifecycle-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'odw.db');
  const firstHandle = openDatabase(dbPath);
  runMigrations(firstHandle.db);
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const setupTokenPath = join(dataDir, 'setup-token');
  const setupToken = new SetupToken(setupTokenPath);
  setupToken.issue();
  const origin = o.secure === true ? 'https://localhost:3000' : ORIGIN;
  const lock = new MaintenanceLock();
  const backupDir = o.withBackupDir === true ? join(dir, 'backups') : null;
  const build = (handle: DatabaseHandle) => {
    const auth = createAuth({ db: handle.db, publicOrigin: origin, secret: 'test-session-secret-with-enough-length-0123', logger, ...o.auth });
    const app = createApp({
      config: { publicOrigin: origin, secure: o.secure === true, allowedHosts: [new URL(origin).host], webDist },
      handle,
      auth,
      keyInfo: { keyId: 'kid-test-01', source: 'file', path: '/secrets/odw.key' },
      setupToken,
      logger,
      ...(o.clock !== undefined ? { clock: o.clock } : {}),
      p2: emptyP2(handle.db),
      lifecycle: { backupDir, lock, ...(o.now !== undefined ? { now: o.now } : {}) },
      ...(o.appDeps !== undefined ? o.appDeps(handle, logger) : {}),
    });
    return { handle, auth, app };
  };
  let current = build(firstHandle);
  harnessCount += 1;
  const peer = `198.51.100.${(harnessCount % 250) + 1}`;
  const env = { incoming: { socket: { remoteAddress: peer, remoteFamily: 'IPv4' } } };
  const request = (path: string, init?: RequestInit) => Promise.resolve(current.app.request(`${origin}${path}`, init, env));
  const post = (path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { origin, ...(cookie !== undefined ? { cookie } : {}), ...headers };
    const init: RequestInit = { method: 'POST', headers: h };
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      h['content-type'] ??= 'application/json';
    }
    return request(path, init);
  };
  const signInExisting = (password = ADMIN.password) => post('/api/auth/sign-in/email', { email: ADMIN.email, password });
  return {
    get app() {
      return current.app;
    },
    get handle() {
      return current.handle;
    },
    get auth() {
      return current.auth;
    },
    dir,
    dataDir,
    backupDir,
    setupTokenPath,
    lock,
    logs,
    logger,
    origin,
    peer,
    request,
    restart() {
      current.handle.close();
      current = build(openDatabase(dbPath));
    },
    get: (path, cookie, headers) => request(path, { headers: { ...headers, ...(cookie !== undefined ? { cookie } : {}) } }),
    post,
    async signIn() {
      const token = readFileSync(setupTokenPath, 'utf8').trim();
      const created = await post('/api/setup/admin', { setupToken: token, ...ADMIN });
      if (created.status !== 201) throw new Error(`admin setup failed: ${created.status}`);
      const res = await signInExisting();
      if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
      return cookieJar(res);
    },
    signInExisting,
    close() {
      current.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// --- Real server (startServer) on a temp data directory ---------------------------------------------------------

/** Config for startServer on `dataDir` with the key file at `keyFile`, served on an ephemeral port. */
export function serverConfig(dataDir: string, keyFile: string, extra: Record<string, string> = {}): ServerConfig {
  const webDist = join(dataDir, '..', 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  const { config } = loadConfig({ ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: keyFile, ODW_WEB_DIST: webDist, ...extra }, '/');
  config.port = 0;
  return config;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  setCookies: string[];
}

/** One HTTP request to a running server (Host and Origin match the default public URL). */
export function httpSend(port: number, method: string, path: string, o: { body?: unknown; cookie?: string } = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: 'localhost:3000', origin: ORIGIN };
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    if (o.cookie !== undefined) headers['cookie'] = o.cookie;
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => {
        const sc = res.headers['set-cookie'] ?? [];
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), setCookies: sc });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Cookie header from raw Set-Cookie values. */
export function jarFrom(setCookies: readonly string[]): string {
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

/** Creates the admin through /api/setup/admin with the token file in `dataDir`, then signs in; returns the jar. */
export async function setupAdminOverHttp(port: number, dataDir: string): Promise<string> {
  const token = readFileSync(join(dataDir, 'setup-token'), 'utf8').trim();
  const created = await httpSend(port, 'POST', '/api/setup/admin', { body: { setupToken: token, ...ADMIN } });
  if (created.status !== 201) throw new Error(`admin setup failed: ${created.status}`);
  return signInOverHttp(port);
}

export async function signInOverHttp(port: number): Promise<string> {
  const res = await httpSend(port, 'POST', '/api/auth/sign-in/email', { body: { email: ADMIN.email, password: ADMIN.password } });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
  return jarFrom(res.setCookies);
}

/** A temp directory removed by the returned function. */
export function tempDir(prefix: string): { dir: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
