// "Delete everything" while a connect waits on its provider: the wipe answers 200 and the connect, once the provider
// answers, fails 409 instance_reset and stores nothing. Real database stores and credential sealing, a fake provider
// adapter whose connection check is a deferred promise, no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueueJob, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { toInstantUtc } from '@odw/domain';
import { createProviderRegistry, type AuthStrategy, type ConnectionCheck, type ProviderAdapter } from '@odw/provider-sdk';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiEnv } from '../http/env.js';
import { accountRoutes, DELETE_CONFIRMATION } from '../http/routes/account.js';
import { connectionRoutes } from '../http/routes/connections.js';
import { MaintenanceLock } from '../jobs/maintenance-lock.js';
import { createLogger, createRedactingLogger } from '../logger.js';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { SetupToken } from '../setup-token.js';
import { createTestClock } from '../test-support/clock.js';
import { createFakeEngine } from '../test-support/fake-engine.js';
import { createFakeProvider } from '../test-support/fake-provider.js';
import { API_BASE, FAKE_PROVIDER_ID, fakeToken, METHOD } from '../test-support/fixtures/provider.js';
import { createCredentialSource } from './credential-source.js';
import { dbConnectionStore, dbCredentialRowStore, dbOptInStore } from './db-stores.js';
import type { ProviderDepsFactory } from './deps-factory.js';
import { createSecret } from './secret.js';
import { createConnectionsService } from './service.js';

const ORIGIN = 'http://localhost:3000';
const TABLES = ['developer', 'provider_account', 'provider_connection', 'provider_credential', 'sync_job'] as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'odw-wipe-epoch-'));
  const handle: DatabaseHandle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  cleanups.push(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const logger = createLogger({ level: 'silent', destination: { write: () => undefined } });
  const redacting = createRedactingLogger(logger);
  const clock = createTestClock();
  const registry = createProviderRegistry();
  registry.register(createFakeProvider({}));

  // Each connect waits on its own deferred check; `entered` resolves once the provider call is in flight.
  const checks: Array<ReturnType<typeof deferred<ConnectionCheck>>> = [];
  let entered = deferred<void>();
  const account = { externalAccountId: '4242', username: 'octocat', instanceBaseUrl: API_BASE };
  // The OAuth token exchange (device poll, web callback) waits on `exchange` and resolves `exchanging` once in flight.
  const exchange = deferred<void>();
  const exchanging = deferred<void>();
  const exchanged = async () => {
    exchanging.resolve();
    await exchange.promise;
  };
  const tokens = () => ({ accessToken: createSecret(fakeToken.access()), tokenType: 'bearer' });
  const auth: Pick<
    AuthStrategy,
    'validate' | 'beginDeviceAuthorization' | 'pollDeviceAuthorization' | 'beginAuthorization' | 'completeAuthorization'
  > = {
    validate: async () => ({
      account,
      credentialScopeKey: 'fg:octocat',
      expiresAt: toInstantUtc(Date.parse('2027-01-01T00:00:00Z')),
    }),
    beginDeviceAuthorization: async () => ({
      deviceCode: createSecret(fakeToken.deviceCode()),
      userCode: 'ABCD-1234',
      verificationUri: 'https://provider.example.test/device',
      expiresInSec: 900,
      intervalSec: 5,
    }),
    pollDeviceAuthorization: async () => {
      await exchanged();
      return { status: 'complete', tokens: tokens() };
    },
    beginAuthorization: ({ state }) => new URL(`https://provider.example.test/authorize?state=${encodeURIComponent(state)}`),
    completeAuthorization: async () => {
      await exchanged();
      return tokens();
    },
  };
  const factory: ProviderDepsFactory = {
    providerDeps: () => {
      throw new Error('providerDeps is not used by this test');
    },
    async adapterFor() {
      const check = deferred<ConnectionCheck>();
      checks.push(check);
      const adapter: Pick<ProviderAdapter, 'validateConnection' | 'auth'> = {
        validateConnection: () => {
          entered.resolve();
          return check.promise;
        },
        auth: auth as AuthStrategy,
      };
      return adapter as ProviderAdapter;
    },
    async authFor() {
      return auth as AuthStrategy;
    },
  };

  const connections = dbConnectionStore(handle.db);
  const credentials = createCredentialSource({
    keyring: createKeyring(new MasterKey(generateKeyMaterial(), 'env', null)),
    rows: dbCredentialRowStore(handle.db),
    connections,
    authFor: (conn, signal) => factory.authFor(conn, signal),
    clock,
    logger: redacting,
  });
  // The fake engine records requestSync; it also writes the sync_job row the real engine would queue.
  const engine = createFakeEngine(() => clock.now());
  const requestSync = engine.requestSync.bind(engine);
  engine.requestSync = (connectionId, trigger) => {
    enqueueJob(handle.db, { type: 'sync', dedupeKey: `sync:${connectionId}`, connectionId, runId: null, runAfter: clock.now().toISOString() });
    return requestSync(connectionId, trigger);
  };
  const service = createConnectionsService({
    registry,
    factory,
    credentials,
    connections,
    optIns: dbOptInStore(handle.db, () => 0),
    engine,
    clients: { [FAKE_PROVIDER_ID]: { clientId: true, clientSecret: true } },
    publicOrigin: ORIGIN,
    clock,
    logger: redacting,
  });

  const app = new Hono<ApiEnv>();
  app.route('/connections', connectionRoutes(service, logger));
  app.route(
    '/account',
    accountRoutes({
      handle,
      verifyReauth: async () => 'ok',
      setupToken: new SetupToken(join(dir, 'setup-token')),
      authCookieNames: [],
      secureCookies: false,
      backupDir: null,
      lock: new MaintenanceLock(),
      logger,
      now: () => new Date(),
      onWiped: () => service.clearFlows(),
    }),
  );
  const post = (path: string, body: unknown) =>
    app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify(body) });
  const count = (table: string) => (handle.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    exchanging: () => exchanging.promise,
    releaseExchange: () => exchange.resolve(),
    service,
    clock,
    engine,
    post,
    count,
    checks,
    pass: { ok: true, account } satisfies ConnectionCheck,
    entered: () => entered.promise,
    resetEntered: () => {
      entered = deferred<void>();
    },
  };
}

const connectBody = () => ({ provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: fakeToken.fineGrained() });

describe('delete everything during an in-flight connect', () => {
  it('answers 200, then the connect fails 409 instance_reset and leaves every connection table empty', async () => {
    const t = setup();
    const connecting = t.post('/connections/token', connectBody());
    await t.entered();

    const wiped = await t.post('/account/delete-everything', { password: 'pw', confirm: DELETE_CONFIRMATION });
    expect(wiped.status).toBe(200);
    expect(await wiped.json()).toMatchObject({ status: 'deleted' });

    t.checks[0]?.resolve(t.pass);
    const res = await connecting;
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'instance_reset' });
    for (const table of TABLES) expect(t.count(table), table).toBe(0);
    expect(t.engine.calls.requestSync).toEqual([]);
  });

  it('a connect started after the wipe still succeeds', async () => {
    const t = setup();
    const wiped = await t.post('/account/delete-everything', { password: 'pw', confirm: DELETE_CONFIRMATION });
    expect(wiped.status).toBe(200);

    const connecting = t.post('/connections/token', connectBody());
    await t.entered();
    t.checks[0]?.resolve(t.pass);
    const res = await connecting;
    expect(res.status).toBe(201);
    for (const table of TABLES) expect(t.count(table), table).toBe(1);
    expect(t.engine.calls.requestSync).toHaveLength(1);
  });

  it('device flow: a poll whose token exchange is in flight when the wipe runs fails 409 instance_reset and stores nothing', async () => {
    const t = setup();
    const signal = new AbortController().signal;
    const started = await t.service.startDevice({ provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, 'admin-1', signal);
    t.clock.advance(started.intervalSec * 1000);
    const polling = t.service.pollDevice({ flowId: started.flowId }, 'admin-1', signal);
    await t.exchanging();

    const wiped = await t.post('/account/delete-everything', { password: 'pw', confirm: DELETE_CONFIRMATION });
    expect(wiped.status).toBe(200);

    t.releaseExchange();
    await t.entered();
    t.checks[0]?.resolve(t.pass);
    await expect(polling).rejects.toMatchObject({ status: 409, code: 'instance_reset' });
    for (const table of TABLES) expect(t.count(table), table).toBe(0);
    expect(t.engine.calls.requestSync).toEqual([]);
  });

  it('web flow: a callback whose token exchange is in flight when the wipe runs fails 409 instance_reset and stores nothing', async () => {
    const t = setup();
    const signal = new AbortController().signal;
    const url = await t.service.startWeb(FAKE_PROVIDER_ID, METHOD.app, 'admin-1', signal);
    const state = url.searchParams.get('state') ?? '';
    const completing = t.service.completeWeb({ code: 'code-1', state }, 'admin-1', signal);
    await t.exchanging();

    const wiped = await t.post('/account/delete-everything', { password: 'pw', confirm: DELETE_CONFIRMATION });
    expect(wiped.status).toBe(200);

    t.releaseExchange();
    await t.entered();
    t.checks[0]?.resolve(t.pass);
    await expect(completing).rejects.toMatchObject({ status: 409, code: 'instance_reset' });
    for (const table of TABLES) expect(t.count(table), table).toBe(0);
    expect(t.engine.calls.requestSync).toEqual([]);
  });
});
