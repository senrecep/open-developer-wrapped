// Unit tests of the connections service over local fakes: no database, no HTTP, no provider network.
import { asConnectionId, toInstantUtc, type ConnectionId } from '@odw/domain';
import { createProviderRegistry, type AuthStrategy, type ConnectionCheck, type Credentials, type ProviderAdapter, type RevokeResult } from '@odw/provider-sdk';
import { describe, expect, it } from 'vitest';
import { createLogger, createRedactingLogger } from '../logger.js';
import { createTestClock } from '../test-support/clock.js';
import { createFakeEngine } from '../test-support/fake-engine.js';
import { createFakeProvider } from '../test-support/fake-provider.js';
import { API_BASE, FAKE_PROVIDER_ID, METHOD } from '../test-support/fixtures/provider.js';
import type { ConnectionCredentials } from './credential-source.js';
import type { ProviderDepsFactory } from './deps-factory.js';
import { ConnectionError, type ConnectionRecord, type ConnectionStore, type OptInStore } from './ports.js';
import { createSecret } from './secret.js';
import { createConnectionsService, type ConnectionsServiceOptions } from './service.js';

const CONN_ID = asConnectionId('00000000-0000-4000-8000-000000000101');

function storedConnection(instanceBaseUrl: string): ConnectionRecord {
  return {
    id: CONN_ID,
    provider: FAKE_PROVIDER_ID,
    instanceBaseUrl,
    authMethodId: METHOD.fineGrained,
    externalAccountId: '101',
    login: 'octocat101',
    credentialScopeKey: 'fg:octocat101',
    status: 'active',
    scopes: [],
    writeCapable: false,
    createdAt: toInstantUtc(Date.parse('2026-06-01T00:00:00Z')),
  };
}

const notInThisTest = (what: string) => (): never => {
  throw new Error(`${what} is not used by this test`);
};

interface Setup {
  /** What the adapter's connection check answers while connecting. */
  check?: ConnectionCheck;
  /** The stored connection (disconnect tests). */
  stored?: ConnectionRecord;
  instanceChanged?: ConnectionsServiceOptions['instanceChanged'];
}

function setup(s: Setup = {}) {
  const calls = { authFor: 0, revoke: 0, read: 0, invalidate: 0, disconnect: [] as Array<{ id: ConnectionId; mode: string }> };
  const registry = createProviderRegistry();
  registry.register(createFakeProvider({}));
  const revoke = async (): Promise<RevokeResult> => {
    calls.revoke += 1;
    return 'revoked';
  };
  const factory: ProviderDepsFactory = {
    providerDeps: notInThisTest('providerDeps'),
    async adapterFor() {
      // Only the connection check runs before the check result decides the outcome.
      const adapter: Pick<ProviderAdapter, 'validateConnection'> = { validateConnection: async () => s.check ?? { ok: false, code: 'auth_expired' } };
      return adapter as ProviderAdapter;
    },
    async authFor() {
      calls.authFor += 1;
      const auth: Pick<AuthStrategy, 'revoke'> = { revoke };
      return auth as AuthStrategy;
    },
  };
  const stored: Credentials = { kind: 'token', authMethodId: METHOD.fineGrained, token: createSecret(['synthetic', 'stored', 'token'].join('-')) };
  const credentials: ConnectionCredentials = {
    forConnection: notInThisTest('forConnection'),
    store: notInThisTest('store'),
    read: () => {
      calls.read += 1;
      return stored;
    },
    tokenExpiresAt: () => null,
    invalidate: async () => {
      calls.invalidate += 1;
    },
  };
  const connections: ConnectionStore = {
    create: notInThisTest('create'),
    reconnect: notInThisTest('reconnect'),
    get: (id) => (s.stored !== undefined && s.stored.id === id ? s.stored : undefined),
    list: () => (s.stored !== undefined ? [s.stored] : []),
    setStatus: notInThisTest('setStatus'),
    updateValidation: notInThisTest('updateValidation'),
    setLabel: notInThisTest('setLabel'),
    disconnect: async (id, mode) => {
      calls.disconnect.push({ id, mode });
      return { deletedRows: 0, walCheckpoint: 'done' };
    },
    capabilities: () => null,
  };
  const optIns: OptInStore = { flags: () => ({}), set: () => false, pendingCount: () => 0 };
  const lines: string[] = [];
  const service = createConnectionsService({
    registry,
    factory,
    credentials,
    connections,
    optIns,
    engine: createFakeEngine(),
    clients: {},
    publicOrigin: 'https://odw.example.com',
    clock: createTestClock(),
    logger: createRedactingLogger(createLogger({ level: 'debug', destination: { write: (x: string) => void lines.push(x) } })),
    ...(s.instanceChanged !== undefined ? { instanceChanged: s.instanceChanged } : {}),
  });
  return { service, calls, lines };
}

const signal = () => new AbortController().signal;

async function connectError(service: ReturnType<typeof setup>['service']): Promise<unknown> {
  try {
    await service.connectWithToken({ provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: ['synthetic', 'new', 'token'].join('-') }, signal());
    return undefined;
  } catch (err) {
    return err;
  }
}

describe('connections service', () => {
  describe('connection check codes', () => {
    it('answers 422 instance_version_too_old when the instance is older than the provider supports', async () => {
      const err = await connectError(setup({ check: { ok: false, code: 'instance_version_too_old' } }).service);
      expect(err).toBeInstanceOf(ConnectionError);
      expect(err).toMatchObject({ status: 422, code: 'instance_version_too_old' });
    });

    it('still maps an unknown check code to connection_check_failed', async () => {
      const err = await connectError(setup({ check: { ok: false, code: 'something_new' } }).service);
      expect(err).toMatchObject({ status: 422, code: 'connection_check_failed' });
    });
  });

  describe('disconnect when the configured instance changed (P7-SEC-1)', () => {
    const OLD_INSTANCE = 'https://old-forge.example.com';

    it('sends no revoke and builds no auth strategy, deletes the local credentials and reports the stored instance', async () => {
      const seen: ConnectionRecord[] = [];
      const t = setup({
        stored: storedConnection(OLD_INSTANCE),
        instanceChanged: (conn) => (seen.push(conn), true),
      });
      const result = await t.service.disconnect(CONN_ID, 'keep_data', signal());
      expect(result).toEqual({ revoke: 'skipped_instance_changed', dataDeleted: false, instanceBaseUrl: OLD_INSTANCE });
      expect(t.calls.authFor).toBe(0);
      expect(t.calls.revoke).toBe(0);
      expect(t.calls.read).toBe(0);
      // The rest of disconnect is unchanged: refresh stopped first, then the credentials and connection deleted.
      expect(t.calls.invalidate).toBe(1);
      expect(t.calls.disconnect).toEqual([{ id: CONN_ID, mode: 'keep_data' }]);
      expect(seen.map((c) => c.id)).toEqual([CONN_ID]);
      const logged = t.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'connection.disconnected');
      expect(logged).toMatchObject({ revoke: 'skipped_instance_changed', mode: 'keep_data' });
      expect(t.lines.join('')).not.toContain('old-forge');
    });

    it('revokes as before when the instance did not change, and reports the stored instance', async () => {
      const t = setup({ stored: storedConnection(API_BASE), instanceChanged: () => false });
      expect(await t.service.disconnect(CONN_ID, 'delete_data', signal())).toEqual({ revoke: 'revoked', dataDeleted: true, instanceBaseUrl: API_BASE });
      expect(t.calls.authFor).toBe(1);
      expect(t.calls.revoke).toBe(1);
    });

    it('revokes when no instance check is wired', async () => {
      const t = setup({ stored: storedConnection(OLD_INSTANCE) });
      expect((await t.service.disconnect(CONN_ID, 'keep_data', signal())).revoke).toBe('revoked');
      expect(t.calls.authFor).toBe(1);
    });
  });
});
