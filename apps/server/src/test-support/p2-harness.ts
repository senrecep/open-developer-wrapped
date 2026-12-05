// The server wired for the provider-connection tests: a temp database, the real connections module (stores,
// credential source, deps factory with the real SDK HTTP stack, service, routes) over the fake provider, a fake sync
// engine and a manual clock. Provider HTTP is answered by the test file's MSW server. The keyring is passed in, so
// this module never touches the secrets module (rule R11).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGovernorStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { createProviderRegistry, validateBaseUrl, type ProviderRegistry } from '@odw/provider-sdk';
import type { Hono } from 'hono';
import { createApp } from '../app.js';
import { createAuth } from '../auth.js';
import { createCredentialSource, type ConnectionCredentials, type CredentialSourceOptions } from '../connections/credential-source.js';
import { dbConnectionStore, dbCredentialRowStore, dbIdentityStore } from '../connections/db-stores.js';
import { createProviderDepsFactory, DEFAULT_DEPS_SDK, type DepsFactorySdk, type ProviderDepsFactory } from '../connections/deps-factory.js';
import type { ConnectionStore } from '../connections/ports.js';
import { createConnectionsService, type ConnectionsService } from '../connections/service.js';
import { createLogger, createRedactingLogger, type Logger } from '../logger.js';
import { SetupToken } from '../setup-token.js';
import { createTestClock, type TestClock } from './clock.js';
import { createFakeEngine, type FakeEngine } from './fake-engine.js';
import { createFakeProvider } from './fake-provider.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_PROVIDER_ID } from './fixtures/provider.js';

export const ADMIN = { name: 'Admin Person', email: 'admin@example.com', password: 'correct horse battery staple' };
/** A documentation address (RFC 5737 TEST-NET-3), classified public by validateBaseUrl. */
export const PROVIDER_ADDRESS = '203.0.113.10';

/** The real SDK, except that base-URL validation resolves every host to a documentation address (no DNS). */
export const TEST_DEPS_SDK: DepsFactorySdk = {
  ...DEFAULT_DEPS_SDK,
  validateBaseUrl: (raw, o) => validateBaseUrl(raw, { ...o, resolve: async () => [PROVIDER_ADDRESS] }),
};

export interface P2HarnessOptions {
  keyring: CredentialSourceOptions['keyring'];
  /** OAuth client values configured for the fake provider. Default: both. */
  client?: { id: boolean; secret: boolean };
}

export interface P2Harness {
  app: Hono;
  handle: DatabaseHandle;
  origin: string;
  clock: TestClock;
  engine: FakeEngine;
  registry: ProviderRegistry;
  connections: ConnectionStore;
  credentials: ConnectionCredentials;
  factory: ProviderDepsFactory;
  service: ConnectionsService;
  logger: Logger;
  /** Raw pino output lines. */
  logs: string[];
  /** Text of every JSON response body this harness returned. */
  bodies: string[];
  request(path: string, init?: RequestInit): Promise<Response>;
  get(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  post(path: string, body?: unknown, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  del(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  /** Creates the admin account and returns a session cookie header. */
  signIn(): Promise<string>;
  close(): void;
}

let harnessCount = 0;

export function createP2Harness(o: P2HarnessOptions): P2Harness {
  const dir = mkdtempSync(join(tmpdir(), 'odw-p2-test-'));
  const handle = openDatabase(join(dir, 'data', 'odw.db'));
  runMigrations(handle.db);
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');

  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const redacting = createRedactingLogger(logger);
  const origin = 'http://localhost:3000';
  const clock = createTestClock();
  const engine = createFakeEngine(() => clock.now());

  const client = o.client ?? { id: true, secret: true };
  const registry = createProviderRegistry();
  registry.register(
    createFakeProvider({
      ...(client.id ? { clientId: FAKE_CLIENT_ID } : {}),
      ...(client.secret ? { clientSecret: FAKE_CLIENT_SECRET } : {}),
    }),
  );

  const connections = dbConnectionStore(handle.db);
  let factory: ProviderDepsFactory | undefined;
  const credentials = createCredentialSource({
    keyring: o.keyring,
    rows: dbCredentialRowStore(handle.db),
    connections,
    authFor: (conn, signal) => {
      if (factory === undefined) throw new Error('deps factory not ready');
      return factory.authFor(conn, signal);
    },
    clock,
    logger: redacting.child({ module: 'credentials' }),
  });
  factory = createProviderDepsFactory(
    {
      registry,
      connections,
      credentials,
      governorStore: createGovernorStore(handle.db),
      clock,
      logger: redacting,
      allowPrivateNetwork: false,
      userAgent: 'odw-test',
    },
    TEST_DEPS_SDK,
  );
  const service = createConnectionsService({
    registry,
    factory,
    credentials,
    connections,
    engine,
    clients: { [FAKE_PROVIDER_ID]: { clientId: client.id, clientSecret: client.secret } },
    publicOrigin: origin,
    clock,
    logger: redacting.child({ module: 'connections' }),
  });

  const tokenPath = join(dir, 'data', 'setup-token');
  const setupToken = new SetupToken(tokenPath, () => Date.now());
  setupToken.issue();
  const auth = createAuth({ db: handle.db, publicOrigin: origin, secret: 'test-session-secret-with-enough-length-0123', logger });
  const app = createApp({
    config: { publicOrigin: origin, secure: false, allowedHosts: [new URL(origin).host], webDist },
    handle,
    auth,
    keyInfo: { keyId: 'kid-test-01', source: 'file', path: '/secrets/odw.key' },
    setupToken,
    logger,
    p2: { connections: service, engine, identity: dbIdentityStore(handle.db) },
  });

  // Better Auth's rate-limit store is process-wide: a distinct client address per harness keeps tests apart.
  harnessCount += 1;
  const peer = `192.0.2.${(harnessCount % 250) + 1}`;
  const env = { incoming: { socket: { remoteAddress: peer, remoteFamily: 'IPv4' } } };
  const bodies: string[] = [];

  async function request(path: string, init?: RequestInit): Promise<Response> {
    const res = await app.request(`${origin}${path}`, init, env);
    if ((res.headers.get('content-type') ?? '').includes('json')) bodies.push(await res.clone().text());
    return res;
  }

  const withCookie = (cookie: string | undefined, headers: Record<string, string>) => ({ ...(cookie !== undefined ? { cookie } : {}), ...headers });

  function post(path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { origin, ...withCookie(cookie, headers) };
    const init: RequestInit = { method: 'POST', headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    return request(path, init);
  }

  async function signIn(): Promise<string> {
    const token = readFileSync(tokenPath, 'utf8').trim();
    const created = await post('/api/setup/admin', { setupToken: token, ...ADMIN });
    if (created.status !== 201) throw new Error(`admin setup failed: ${created.status}`);
    const res = await post('/api/auth/sign-in/email', { email: ADMIN.email, password: ADMIN.password });
    if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
    return res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  }

  return {
    app,
    handle,
    origin,
    clock,
    engine,
    registry,
    connections,
    credentials,
    factory,
    service,
    logger,
    logs,
    bodies,
    request,
    get: (path, cookie, headers = {}) => request(path, { headers: withCookie(cookie, headers) }),
    post,
    del: (path, cookie, headers = {}) => request(path, { method: 'DELETE', headers: { origin, ...withCookie(cookie, headers) } }),
    signIn,
    close() {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
