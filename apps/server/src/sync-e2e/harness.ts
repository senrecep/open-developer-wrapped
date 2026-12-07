// The server wired as in production for one or more providers, with nothing faked but the network and the keyring: a
// temp database, the real provider registry (loadProviderRegistry), the real deps factory and SDK HTTP stack, the real
// connections service and routes, and the real sync engine. Provider HTTP is answered by one MSW server from every
// provider's fixtures plus the test's programmatic handlers; a request nothing answers is recorded and refused with a
// network error, and nothing ever reaches a real host.
//
// Credentials live in memory (no keyring) by default: this folder may not import the secrets module (rule R11), and the
// test is about the sync path, not about encryption at rest. A test under connections/ may pass `credentials` to wire
// the real keyring-backed credential source instead (OAuth refresh and needs_reauth end to end).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGovernorStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { asConnectionId, type ConnectionId } from '@odw/domain';
import { ProviderFailure, type Credentials } from '@odw/provider-sdk';
import { fixtureHandlers, graphqlDocumentId, type FixtureExchange } from '@odw/provider-sdk/testkit';
import { createSyncEngine, optInPendingCount } from '@odw/sync';
import type { TestableSyncEngine } from '@odw/sync';
import type { Hono } from 'hono';
import { http, HttpResponse, type RequestHandler } from 'msw';
import { setupServer, type SetupServer } from 'msw/node';
import { createApp } from '../app.js';
import { createAuth } from '../auth.js';
import type { ConnectionCredentials } from '../connections/credential-source.js';
import { dbConnectionStore, dbIdentityStore, dbOptInStore } from '../connections/db-stores.js';
import { createProviderDepsFactory, type DepsFactorySdk, type ProviderDepsFactory } from '../connections/deps-factory.js';
import type { ConnectionStore } from '../connections/ports.js';
import { createConnectionsService } from '../connections/service.js';
import { createLogger, createRedactingLogger } from '../logger.js';
import { loadProviderRegistry, type ProviderClientConfig } from '../providers.js';
import { SetupToken } from '../setup-token.js';
import { createTestClock, type TestClock } from '../test-support/clock.js';
import { ADMIN, TEST_DEPS_SDK } from '../test-support/p2-harness.js';

/** One request the provider side saw, as MSW received it. */
export interface CapturedRequest {
  method: string;
  url: string;
  /** Request body text (GraphQL POSTs); undefined for bodiless requests. */
  bodyText: string | undefined;
  /** The authorization header value, kept only to prove the token was sent (never printed). */
  authorization: string | null;
}

/** One provider the harness loads, with the recorded exchanges that answer its HTTP. */
export interface E2eProviderSetup {
  providerId: string;
  exchanges?: readonly FixtureExchange[];
  graphqlDocuments?: Readonly<Record<string, string>>;
}

/** Credentials by connection id; pass the same map to a second harness on the same data dir to resume a run. */
export type MemoryCredentialMap = Map<ConnectionId, Credentials>;

interface E2eCommonOptions {
  /** Programmatic MSW handlers, tried after the fixtures and before the refuse-unmatched handler. */
  handlers?: readonly RequestHandler[];
  /**
   * Directory holding the database (created when missing). Given: `close()` keeps it, so another harness can reopen
   * the same database ("restart"). Default: a temp directory removed on close.
   */
  dataDir?: string;
  /** The clock (default: a new test clock). Share it across a restart so time keeps moving forward. */
  clock?: TestClock;
  /** The credential map (default: a new one). Share it across a restart: the keyring-less store is in memory. */
  credentialMap?: MemoryCredentialMap;
  /** Engine commit-walk boundary K (default: the engine's). */
  boundaryK?: number;
  /** Engine parallelism limits (default: the engine's). */
  limits?: { maxParallel?: number; maxPerConnection?: number };
  /** Pending items behind an opt-in. Default: sync's `optInPendingCount`, as in production. */
  optInPending?: (db: DatabaseHandle['db'], connectionId: ConnectionId, capability: string) => number;
  /**
   * Provider client configuration by provider id, as bootstrap hands it to the registry (OAuth client id/secret, a
   * self-managed base URL). The connections service sees `clientId`/`clientSecret` as configured when present.
   * Default: none.
   */
  clients?: Readonly<Record<string, ProviderClientConfig>>;
  /** ODW_ALLOW_PRIVATE_PROVIDER_HOSTS (default false). */
  allowPrivateProviderHosts?: boolean;
  /** The deps factory's SDK building blocks (default: TEST_DEPS_SDK, every host resolving to a public test address). */
  depsSdk?: DepsFactorySdk;
  /**
   * Builds the credential source instead of the in-memory one (for example the real keyring-backed source, from a
   * test folder that may import the secrets module). `credentialMap` is ignored when given.
   */
  credentials?: (w: CredentialsWiring) => ConnectionCredentials;
}

/** What a `credentials` builder gets: the stores and the auth strategy lookup the real credential source needs. */
export interface CredentialsWiring {
  db: DatabaseHandle['db'];
  connections: ConnectionStore;
  /** The auth strategy of a stored connection (refresh), resolved through the deps factory once it exists. */
  authFor: ProviderDepsFactory['authFor'];
  clock: TestClock;
  logger: ReturnType<typeof createRedactingLogger>;
}

/** Either the original single-provider shape or a list of providers (served by one MSW server). */
export type E2eHarnessOptions = E2eCommonOptions &
  (
    | { providerId: string; exchanges: readonly FixtureExchange[]; graphqlDocuments: Readonly<Record<string, string>>; providers?: never }
    | { providers: readonly E2eProviderSetup[]; providerId?: never; exchanges?: never; graphqlDocuments?: never }
  );

/** Token connect body of `POST /api/connections/token`. */
export interface TokenConnectBody {
  provider: string;
  authMethodId: string;
  token: string;
  username?: string;
  email?: string;
  resourceOwner?: string;
  acknowledgeWriteScope?: boolean;
}

/** The connection JSON the API returns (fields the e2e tests read). */
export interface E2eConnectionView {
  id: string;
  provider: string;
  login: string;
  authMethodId: string;
  createdAt: string;
  capabilities: unknown;
  lastRun: { outcome: string | null; finishedAt: string | null; jobCounts: Record<string, number> } | null;
  activeRun: unknown;
}

export interface E2eHarness {
  app: Hono;
  handle: DatabaseHandle;
  clock: TestClock;
  engine: TestableSyncEngine;
  /** The connection store (status, records) the service and the engine share. */
  connections: ConnectionStore;
  /** Raw log lines (pino JSON) of the server, the connections service, the SDK and the engine. */
  logs: string[];
  /** Every request that reached the provider side, in arrival order. */
  requests(): Promise<CapturedRequest[]>;
  /** Requests no fixture answered: `METHOD url`, plus the GraphQL document id (`?` when unknown) and variables. */
  unmatched: string[];
  get(path: string, cookie: string): Promise<Response>;
  post(path: string, body: unknown, cookie: string): Promise<Response>;
  /** JSON write with another method (PUT, PATCH). */
  send(method: string, path: string, body: unknown, cookie: string): Promise<Response>;
  /** Creates the admin account (unless a previous harness on this data dir did) and returns a session cookie header. */
  signIn(): Promise<string>;
  /** Connects one token over the API; throws with the status and error code when it is not created. */
  connect(cookie: string, body: TokenConnectBody): Promise<E2eConnectionView>;
  /**
   * Connects the bodies one after another in the order given, each with a strictly later `created_at` than the one
   * before (connection order is provider priority in the read model).
   */
  connectAll(cookie: string, bodies: readonly TokenConnectBody[]): Promise<E2eConnectionView[]>;
  /** The provider ids the harness loaded, in the order given. */
  providerIds: readonly string[];
  /** Stops the engine and the MSW server and closes the database; removes the temp dir unless `dataDir` was given. */
  close(): Promise<void>;
}

const authExpired = () => new ProviderFailure({ kind: 'AuthExpired', refreshable: false });

/** Credentials kept in a map: same contract as the keyring-backed source, without encryption. */
function memoryCredentials(connections: Pick<ConnectionStore, 'get'>, stored: MemoryCredentialMap): ConnectionCredentials {
  return {
    async forConnection(connectionId, signal) {
      signal.throwIfAborted();
      if (connections.get(connectionId) === undefined) throw authExpired();
      return {
        connectionId,
        async get(s) {
          s.throwIfAborted();
          const creds = stored.get(connectionId);
          if (creds === undefined) throw authExpired();
          return creds;
        },
        refresh: () => Promise.reject(authExpired()),
      };
    },
    store(conn, creds) {
      stored.set(conn.id, creds);
    },
    read(conn) {
      return stored.get(conn.id);
    },
    tokenExpiresAt(connectionId) {
      const creds = stored.get(connectionId);
      if (creds === undefined) return null;
      return (creds.kind === 'token' ? creds.expiresAt : creds.tokens.expiresAt) ?? null;
    },
    invalidate: () => Promise.resolve(),
  };
}

/** MSW: fixtures, then the test's handlers; whatever they do not answer is recorded and refused (no passthrough). */
function providerServer(providers: readonly E2eProviderSetup[], extra: readonly RequestHandler[], unmatched: string[]): SetupServer {
  const documents: Record<string, string> = {};
  for (const p of providers) Object.assign(documents, p.graphqlDocuments ?? {});
  const refuseUnmatched = http.all('*', async ({ request }) => {
    const body = request.method === 'POST' ? await request.clone().text() : '';
    let doc = '';
    if (body !== '') {
      try {
        const parsed = JSON.parse(body) as { query?: unknown; variables?: unknown };
        doc = ` ${graphqlDocumentId(documents, parsed.query) ?? '?'} ${JSON.stringify(parsed.variables ?? {})}`;
      } catch {
        doc = ' ?';
      }
    }
    unmatched.push(`${request.method} ${request.url}${doc}`);
    return HttpResponse.error();
  });
  const fixtures = providers.flatMap((p) =>
    p.exchanges === undefined || p.exchanges.length === 0
      ? []
      : fixtureHandlers(p.exchanges, { graphqlDocuments: p.graphqlDocuments ?? {}, unmatched: 'fallthrough' }),
  );
  return setupServer(...fixtures, ...extra, refuseUnmatched);
}

function providersOf(o: E2eHarnessOptions): readonly E2eProviderSetup[] {
  if (o.providers !== undefined) {
    if (o.providers.length === 0) throw new Error('the e2e harness needs at least one provider');
    const ids = o.providers.map((p) => p.providerId);
    if (new Set(ids).size !== ids.length) throw new Error('each provider may be listed once');
    return o.providers;
  }
  return [{ providerId: o.providerId, exchanges: o.exchanges, graphqlDocuments: o.graphqlDocuments }];
}

/** Real time, briefly: `created_at` of a connection is wall-clock milliseconds. */
const wallTick = () => new Promise<void>((resolve) => setTimeout(resolve, 3));

let harnessCount = 0;

export async function createE2eHarness(o: E2eHarnessOptions): Promise<E2eHarness> {
  const providers = providersOf(o);
  const providerIds = providers.map((p) => p.providerId);
  const ownsDir = o.dataDir === undefined;
  const dir = o.dataDir ?? mkdtempSync(join(tmpdir(), 'odw-sync-e2e-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  const handle = openDatabase(join(dir, 'data', 'odw.db'));
  runMigrations(handle.db);
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');

  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const sdkLogger = createRedactingLogger(logger);
  const origin = 'http://localhost:3000';
  const clock = o.clock ?? createTestClock();

  const clients = o.clients ?? {};
  const registry = await loadProviderRegistry({ ids: providerIds, clients });
  const connections = dbConnectionStore(handle.db);
  // The factory needs the credential source and a builder may need the factory (refresh): resolve it lazily.
  let factoryRef: ProviderDepsFactory | undefined;
  const credentials =
    o.credentials === undefined
      ? memoryCredentials(connections, o.credentialMap ?? new Map())
      : o.credentials({
          db: handle.db,
          connections,
          authFor: (target, signal) => {
            if (factoryRef === undefined) throw new Error('deps factory not ready');
            return factoryRef.authFor(target, signal);
          },
          clock,
          logger: sdkLogger,
        });
  const factory = createProviderDepsFactory(
    {
      registry,
      connections,
      credentials,
      governorStore: createGovernorStore(handle.db),
      clock,
      logger: sdkLogger,
      allowPrivateNetwork: o.allowPrivateProviderHosts ?? false,
      userAgent: 'odw-test',
    },
    o.depsSdk ?? TEST_DEPS_SDK,
  );
  factoryRef = factory;
  const engine = createSyncEngine({
    db: handle.db,
    registry,
    providerDeps: (id, signal) => factory.providerDeps(asConnectionId(id), signal),
    clock,
    logger: sdkLogger.child({ component: 'sync' }),
    ...(o.boundaryK !== undefined ? { commitWalk: { boundaryK: o.boundaryK } } : {}),
    ...(o.limits !== undefined ? { limits: o.limits } : {}),
  });
  const optInPending = o.optInPending ?? optInPendingCount;
  const service = createConnectionsService({
    registry,
    factory,
    credentials,
    connections,
    optIns: dbOptInStore(handle.db, (id, capability) => optInPending(handle.db, id, capability)),
    engine,
    clients: Object.fromEntries(
      providerIds.map((id) => [id, { clientId: clients[id]?.clientId !== undefined, clientSecret: clients[id]?.clientSecret !== undefined }]),
    ),
    publicOrigin: origin,
    clock,
    logger: sdkLogger.child({ component: 'connections' }),
  });

  const tokenPath = join(dir, 'data', 'setup-token');
  const setupToken = new SetupToken(tokenPath, () => Date.now());
  if (!existsSync(join(dir, 'data', 'admin-created'))) setupToken.issue();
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

  const unmatched: string[] = [];
  const captured: Array<Promise<CapturedRequest>> = [];
  const server = providerServer(providers, o.handlers ?? [], unmatched);
  server.events.on('request:start', ({ request }) => {
    const copy = request.clone();
    captured.push(
      (async () => {
        const text = copy.body === null ? undefined : await copy.text();
        return { method: copy.method, url: copy.url, bodyText: text, authorization: copy.headers.get('authorization') };
      })(),
    );
  });
  server.listen({ onUnhandledFrame: 'error' });
  engine.start();

  // Better Auth's rate-limit store is process-wide: a distinct client address per harness keeps tests apart.
  harnessCount += 1;
  const env = { incoming: { socket: { remoteAddress: `192.0.2.${200 + (harnessCount % 50)}`, remoteFamily: 'IPv4' } } };
  const request = async (path: string, init?: RequestInit): Promise<Response> => app.request(`${origin}${path}`, init, env);
  const send = (method: string, path: string, body: unknown, cookie?: string) =>
    request(path, {
      method,
      headers: { origin, 'content-type': 'application/json', ...(cookie !== undefined ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const post = (path: string, body: unknown, cookie?: string) => send('POST', path, body, cookie);

  async function connect(cookie: string, body: TokenConnectBody): Promise<E2eConnectionView> {
    const res = await post('/api/connections/token', body, cookie);
    const json = (await res.json()) as { connection?: E2eConnectionView; error?: unknown };
    // The error code only: never the request body, which holds the token.
    if (res.status !== 201 || json.connection === undefined) throw new Error(`connect failed: ${res.status} ${String(json.error)}`);
    return json.connection;
  }

  let closed = false;
  return {
    app,
    handle,
    clock,
    engine,
    connections,
    logs,
    requests: () => Promise.all(captured),
    unmatched,
    get: (path, cookie) => request(path, { headers: { cookie } }),
    post,
    send,
    connect,
    async connectAll(cookie, bodies) {
      const out: E2eConnectionView[] = [];
      for (const body of bodies) {
        if (out.length > 0) await wallTick();
        out.push(await connect(cookie, body));
      }
      return out;
    },
    providerIds,
    async signIn() {
      if (!existsSync(join(dir, 'data', 'admin-created'))) {
        const token = readFileSync(tokenPath, 'utf8').trim();
        const created = await post('/api/setup/admin', { setupToken: token, ...ADMIN });
        if (created.status !== 201) throw new Error(`admin setup failed: ${created.status}`);
        writeFileSync(join(dir, 'data', 'admin-created'), '');
      }
      const res = await post('/api/auth/sign-in/email', { email: ADMIN.email, password: ADMIN.password });
      if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
      return res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
    },
    async close() {
      if (closed) return;
      closed = true;
      await engine.stop();
      server.close();
      handle.close();
      if (ownsDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}
