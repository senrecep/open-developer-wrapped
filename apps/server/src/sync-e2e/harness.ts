// The server wired as in production for one provider, with nothing faked but the network and the keyring: a temp
// database, the real provider registry (loadProviderRegistry), the real deps factory and SDK HTTP stack, the real
// connections service and routes, and the real sync engine. Provider HTTP is answered by MSW from fixtures; a request
// no fixture answers is recorded and refused with a network error, and nothing ever reaches a real host.
//
// Credentials live in memory (no keyring): this folder may not import the secrets module (rule R11), and the test is
// about the sync path, not about encryption at rest.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGovernorStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { asConnectionId, type ConnectionId } from '@odw/domain';
import { ProviderFailure, type Credentials } from '@odw/provider-sdk';
import { fixtureHandlers, graphqlDocumentId, type FixtureExchange } from '@odw/provider-sdk/testkit';
import { createSyncEngine } from '@odw/sync';
import type { TestableSyncEngine } from '@odw/sync';
import type { Hono } from 'hono';
import { http, HttpResponse } from 'msw';
import { setupServer, type SetupServer } from 'msw/node';
import { createApp } from '../app.js';
import { createAuth } from '../auth.js';
import type { ConnectionCredentials } from '../connections/credential-source.js';
import { dbConnectionStore, dbIdentityStore } from '../connections/db-stores.js';
import { createProviderDepsFactory } from '../connections/deps-factory.js';
import type { ConnectionStore } from '../connections/ports.js';
import { createConnectionsService } from '../connections/service.js';
import { createLogger, createRedactingLogger } from '../logger.js';
import { loadProviderRegistry } from '../providers.js';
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

export interface E2eHarnessOptions {
  providerId: string;
  exchanges: readonly FixtureExchange[];
  graphqlDocuments: Readonly<Record<string, string>>;
}

export interface E2eHarness {
  app: Hono;
  handle: DatabaseHandle;
  clock: TestClock;
  engine: TestableSyncEngine;
  /** Raw log lines (pino JSON) of the server, the connections service, the SDK and the engine. */
  logs: string[];
  /** Every request that reached the provider side, in arrival order. */
  requests(): Promise<CapturedRequest[]>;
  /** Requests no fixture answered: `METHOD url`, plus the GraphQL document id (`?` when unknown) and variables. */
  unmatched: string[];
  get(path: string, cookie: string): Promise<Response>;
  post(path: string, body: unknown, cookie: string): Promise<Response>;
  /** Creates the admin account and returns a session cookie header. */
  signIn(): Promise<string>;
  close(): Promise<void>;
}

const authExpired = () => new ProviderFailure({ kind: 'AuthExpired', refreshable: false });

/** Credentials kept in a map: same contract as the keyring-backed source, without encryption. */
function memoryCredentials(connections: Pick<ConnectionStore, 'get'>): ConnectionCredentials {
  const stored = new Map<ConnectionId, Credentials>();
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

/** MSW: fixtures first; whatever they do not answer is recorded and refused (no passthrough, no real request). */
function providerServer(o: E2eHarnessOptions, unmatched: string[]): SetupServer {
  const refuseUnmatched = http.all('*', async ({ request }) => {
    const body = request.method === 'POST' ? await request.clone().text() : '';
    let doc = '';
    if (body !== '') {
      try {
        const parsed = JSON.parse(body) as { query?: unknown; variables?: unknown };
        doc = ` ${graphqlDocumentId(o.graphqlDocuments, parsed.query) ?? '?'} ${JSON.stringify(parsed.variables ?? {})}`;
      } catch {
        doc = ' ?';
      }
    }
    unmatched.push(`${request.method} ${request.url}${doc}`);
    return HttpResponse.error();
  });
  return setupServer(...fixtureHandlers(o.exchanges, { graphqlDocuments: o.graphqlDocuments, unmatched: 'fallthrough' }), refuseUnmatched);
}

let harnessCount = 0;

export async function createE2eHarness(o: E2eHarnessOptions): Promise<E2eHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'odw-sync-e2e-'));
  const handle = openDatabase(join(dir, 'data', 'odw.db'));
  runMigrations(handle.db);
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');

  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const sdkLogger = createRedactingLogger(logger);
  const origin = 'http://localhost:3000';
  const clock = createTestClock();

  const registry = await loadProviderRegistry({ ids: [o.providerId], clients: {} });
  const connections = dbConnectionStore(handle.db);
  const credentials = memoryCredentials(connections);
  const factory = createProviderDepsFactory(
    {
      registry,
      connections,
      credentials,
      governorStore: createGovernorStore(handle.db),
      clock,
      logger: sdkLogger,
      allowPrivateNetwork: false,
      userAgent: 'odw-test',
    },
    TEST_DEPS_SDK,
  );
  const engine = createSyncEngine({
    db: handle.db,
    registry,
    providerDeps: (id, signal) => factory.providerDeps(asConnectionId(id), signal),
    clock,
    logger: sdkLogger.child({ component: 'sync' }),
  });
  const service = createConnectionsService({
    registry,
    factory,
    credentials,
    connections,
    engine,
    clients: { [o.providerId]: { clientId: false, clientSecret: false } },
    publicOrigin: origin,
    clock,
    logger: sdkLogger.child({ component: 'connections' }),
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

  const unmatched: string[] = [];
  const captured: Array<Promise<CapturedRequest>> = [];
  const server = providerServer(o, unmatched);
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
  const post = (path: string, body: unknown, cookie?: string) =>
    request(path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(cookie !== undefined ? { cookie } : {}) },
      body: JSON.stringify(body),
    });

  let closed = false;
  return {
    app,
    handle,
    clock,
    engine,
    logs,
    requests: () => Promise.all(captured),
    unmatched,
    get: (path, cookie) => request(path, { headers: { cookie } }),
    post,
    async signIn() {
      const token = readFileSync(tokenPath, 'utf8').trim();
      const created = await post('/api/setup/admin', { setupToken: token, ...ADMIN });
      if (created.status !== 201) throw new Error(`admin setup failed: ${created.status}`);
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
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
