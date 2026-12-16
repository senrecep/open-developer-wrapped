// The server wired for the provider-connection tests: a temp database, the real connections module (stores,
// credential source, deps factory with the real SDK HTTP stack, service, routes) over the fake provider, a fake sync
// engine and a manual clock. Provider HTTP is answered by the test file's MSW server. The keyring is passed in, so
// this module never touches the secrets module (rule R11).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGovernorStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { createProviderRegistry, validateBaseUrl, type ProviderFactory, type ProviderRegistry } from '@odw/provider-sdk';
import type { Hono } from 'hono';
import type { AnalyticsForwarder } from '../analytics/events.js';
import { createAuditLog, type AuditLog } from '../audit/audit-log.js';
import { createApp } from '../app.js';
import { createAuth, type CreateAuthOptions } from '../auth.js';
import { createCredentialSource, type ConnectionCredentials, type CredentialSourceOptions } from '../connections/credential-source.js';
import { dbConnectionStore, dbCredentialRowStore, dbIdentityStore, dbOptInStore } from '../connections/db-stores.js';
import { createProviderDepsFactory, DEFAULT_DEPS_SDK, type DepsFactorySdk, type ProviderDepsFactory } from '../connections/deps-factory.js';
import type { ConnectionStore, SyncEnginePort } from '../connections/ports.js';
import { instanceLabelOf, type InstanceRegistry, type ProviderInstance } from '../connections/instances.js';
import { createConnectionsService, type ConnectionsService } from '../connections/service.js';
import { createLogger, createRedactingLogger, type Logger } from '../logger.js';
import type { LookupService } from '../lookup/types.js';
import type { DashboardBuilder } from '../read-model/dashboard.js';
import type { WrappedBuilder, WrappedDigester } from '../read-model/wrapped.js';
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
  /** ODW_PRIVACY_FILE contents, served at GET /privacy. Default: none. */
  privacyHtml?: Buffer;
  /**
   * Keyring of the credential source. Default: none — sealing a credential throws and opening one fails as an unknown
   * key. Tests that never store credentials leave it out, so they need not import the secrets module (rule R11).
   */
  keyring?: CredentialSourceOptions['keyring'];
  /** OAuth client values configured for the fake provider. Default: both. */
  client?: { id: boolean; secret: boolean };
  /** Dashboard builder behind GET /api/dashboard. Default: `buildDashboard` from @odw/reports. */
  dashboard?: DashboardBuilder;
  /** Wrapped and monthly report builder behind /api/wrapped and /api/reports (P5). Default: `buildWrapped` from @odw/reports. */
  buildWrapped?: WrappedBuilder;
  /** Snapshot digest behind the Wrapped stale check (P5). Default: `wrappedDigest` from @odw/reports. */
  wrappedDigest?: WrappedDigester;
  /**
   * An already migrated database to serve instead of a new temp one (the read e2e tests share the sync harness's).
   * The caller owns it: `close()` leaves it open.
   */
  database?: DatabaseHandle;
  /**
   * The sync engine behind the connection and identity routes instead of the fake (the read e2e tests pass the real
   * engine of the sync harness). `engine` then still holds the unused fake.
   */
  syncEngine?: SyncEnginePort;
  /** Pending items an opt-in would fetch (sync's selector in production). Default: 0 for every capability. */
  optInPending?: (connectionId: string, capability: string) => number;
  /**
   * Roots of extra instances of the fake provider (P8-A31), as ODW_<ID>_EXTRA_BASE_URLS lists them: each is served by
   * a fake factory whose API and sign-in hosts are that root, built without the OAuth app values (token methods only).
   */
  extraInstances?: readonly string[];
  /** Analytics forwarder (ODW_ANALYTICS_SINK=umami); absent keeps the sink off. */
  analytics?: AnalyticsForwarder;
  /** OAuth sign-in providers and their token cipher, passed to createAuth (absent: no social sign-in, as by default). */
  auth?: Pick<CreateAuthOptions, 'socialProviders' | 'tokenCipher'>;
  /** Public username lookup (ODW_PUBLIC_LOOKUP=on), built over this harness's database, audit log, logger and clock. */
  lookup?: (ctx: { handle: DatabaseHandle; audit: AuditLog; logger: Logger; clock: TestClock }) => LookupService;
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
  /** The audit log shared by the app, the connections service and the credential source. */
  audit: AuditLog;
  /** The Better Auth instance the app uses (tests may stub its session read). */
  auth: ReturnType<typeof createAuth>;
  logger: Logger;
  /** Raw pino output lines. */
  logs: string[];
  /** Text of every JSON response body this harness returned. */
  bodies: string[];
  request(path: string, init?: RequestInit): Promise<Response>;
  get(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  post(path: string, body?: unknown, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  del(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  /** JSON write with another method (PATCH, PUT, DELETE with a body). */
  send(method: string, path: string, body?: unknown, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  /** Creates the admin account and returns a session cookie header. */
  signIn(): Promise<string>;
  close(): void;
}

let harnessCount = 0;

/** A keyring with no key: every seal throws, every open fails as an unknown key. */
const NO_KEYRING: CredentialSourceOptions['keyring'] = {
  get active(): never {
    throw new Error('this test harness holds no keyring: pass one to store credentials');
  },
  byId: new Map(),
};

/** A registry of `primary` that also lists one fake instance per extra root (the shape loadProviderRegistry builds). */
function withInstances(primary: ProviderFactory, extraRoots: readonly string[]): InstanceRegistry {
  const registry = createProviderRegistry();
  registry.register(primary);
  const instance = (factory: ProviderFactory, isPrimary: boolean): ProviderInstance => ({
    baseUrl: factory.manifest.defaultBaseUrl ?? '',
    label: instanceLabelOf(factory.manifest),
    primary: isPrimary,
    oauth: isPrimary,
    factory,
  });
  const list = [
    instance(primary, true),
    ...extraRoots.map((root) => {
      const inner = createFakeProvider({});
      return instance({ ...inner, manifest: { ...inner.manifest, defaultBaseUrl: root, authOrigin: new URL(root).origin } }, false);
    }),
  ];
  return { register: (f) => registry.register(f), get: (id) => registry.get(id), list: () => registry.list(), instances: (id) => (id === primary.manifest.id ? list : []) };
}

export function createP2Harness(o: P2HarnessOptions = {}): P2Harness {
  const dir = mkdtempSync(join(tmpdir(), 'odw-p2-test-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  const ownsDatabase = o.database === undefined;
  const handle = o.database ?? openDatabase(join(dir, 'data', 'odw.db'));
  if (ownsDatabase) runMigrations(handle.db);
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');

  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const redacting = createRedactingLogger(logger);
  const origin = 'http://localhost:3000';
  const clock = createTestClock();
  const engine = createFakeEngine(() => clock.now());
  const routedEngine: SyncEnginePort = o.syncEngine ?? engine;

  const client = o.client ?? { id: true, secret: true };
  const registry = withInstances(
    createFakeProvider({
      ...(client.id ? { clientId: FAKE_CLIENT_ID } : {}),
      ...(client.secret ? { clientSecret: FAKE_CLIENT_SECRET } : {}),
    }),
    o.extraInstances ?? [],
  );

  const connections = dbConnectionStore(handle.db);
  const audit = createAuditLog({ sqlite: handle.sqlite, logger, now: () => new Date(clock.now()) });
  let factory: ProviderDepsFactory | undefined;
  const credentials = createCredentialSource({
    keyring: o.keyring ?? NO_KEYRING,
    rows: dbCredentialRowStore(handle.db),
    connections,
    authFor: (conn, signal) => {
      if (factory === undefined) throw new Error('deps factory not ready');
      return factory.authFor(conn, signal);
    },
    clock,
    logger: redacting.child({ module: 'credentials' }),
    audit,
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
    optIns: dbOptInStore(handle.db, o.optInPending ?? (() => 0)),
    engine: routedEngine,
    clients: { [FAKE_PROVIDER_ID]: { clientId: client.id, clientSecret: client.secret } },
    publicOrigin: origin,
    clock,
    logger: redacting.child({ module: 'connections' }),
    audit,
  });

  const tokenPath = join(dir, 'data', 'setup-token');
  const setupToken = new SetupToken(tokenPath, () => Date.now());
  setupToken.issue();
  const auth = createAuth({ db: handle.db, publicOrigin: origin, secret: 'test-session-secret-with-enough-length-0123', logger, ...o.auth });
  const lookup = o.lookup?.({ handle, audit, logger, clock });
  const app = createApp({
    ...(lookup !== undefined ? { lookup } : {}),
    config: { publicOrigin: origin, secure: false, allowedHosts: [new URL(origin).host], webDist, ...(o.privacyHtml !== undefined ? { privacyHtml: o.privacyHtml } : {}) },
    handle,
    auth,
    keyInfo: { keyId: 'kid-test-01', source: 'file', path: '/secrets/odw.key' },
    setupToken,
    logger,
    audit,
    ...(o.analytics !== undefined ? { analytics: o.analytics } : {}),
    p2: {
      connections: service,
      engine: routedEngine,
      identity: dbIdentityStore(handle.db),
      read: {
        now: () => clock.now(),
        ...(o.dashboard !== undefined ? { buildDashboard: o.dashboard } : {}),
        ...(o.buildWrapped !== undefined ? { buildWrapped: o.buildWrapped } : {}),
        ...(o.wrappedDigest !== undefined ? { wrappedDigest: o.wrappedDigest } : {}),
      },
    },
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

  function send(method: string, path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { origin, ...withCookie(cookie, headers) };
    const init: RequestInit = { method, headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    return request(path, init);
  }

  function post(path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
    return send('POST', path, body, cookie, headers);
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
    audit,
    auth,
    logger,
    logs,
    bodies,
    request,
    get: (path, cookie, headers = {}) => request(path, { headers: withCookie(cookie, headers) }),
    post,
    send,
    del: (path, cookie, headers = {}) => request(path, { method: 'DELETE', headers: { origin, ...withCookie(cookie, headers) } }),
    signIn,
    close() {
      lookup?.close();
      if (ownsDatabase) handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
