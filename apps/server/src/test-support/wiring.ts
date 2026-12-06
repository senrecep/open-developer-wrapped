// Test doubles for the P2 parts of the server: an app with no provider connections (the P1 route tests), and the
// startup wiring with the fake provider and the fake sync engine (no provider package or engine is loaded).
import type { OdwDatabase } from '@odw/db';
import { createProviderRegistry } from '@odw/provider-sdk';
import type { P2Deps } from '../app.js';
import type { EngineDeps, ServerWiring } from '../bootstrap.js';
import { systemClock } from '../connections/clock.js';
import { dbIdentityStore } from '../connections/db-stores.js';
import { ConnectionError } from '../connections/ports.js';
import type { ConnectionsService } from '../connections/service.js';
import { createFakeEngine, type FakeEngine } from './fake-engine.js';
import { createFakeProvider } from './fake-provider.js';
import { TEST_DEPS_SDK } from './p2-harness.js';

/** P2 dependencies with no providers and no connections: every connection operation is refused. */
export function emptyP2(db: OdwDatabase, read?: P2Deps['read']): P2Deps & { engine: FakeEngine } {
  const refuse = (): never => {
    throw new ConnectionError(422, 'method_unavailable');
  };
  const missing = (): never => {
    throw new ConnectionError(404, 'connection_not_found');
  };
  const connections: ConnectionsService = {
    listProviders: () => [],
    list: () => [],
    get: missing,
    connectWithToken: async () => refuse(),
    startDevice: async () => refuse(),
    pollDevice: async () => refuse(),
    startWeb: async () => refuse(),
    completeWeb: async () => refuse(),
    disconnect: async () => missing(),
    requestSync: missing,
    coverage: missing,
    listOptIns: missing,
    setOptIn: missing,
    rename: missing,
    clearFlows: () => undefined,
  };
  return { connections, engine: createFakeEngine(), identity: dbIdentityStore(db), ...(read !== undefined ? { read } : {}) };
}

export interface TestWiring extends ServerWiring {
  /** The engine startServer built (set once createEngine ran). */
  engine(): FakeEngine | undefined;
  /** The deps createEngine received. */
  engineDeps(): EngineDeps | undefined;
  /** The provider ids, client presence and (non-secret) base URLs loadRegistry was asked for. */
  registryRequests: Array<{ ids: readonly string[]; clients: Record<string, { clientId: boolean; clientSecret: boolean; baseUrl?: string }> }>;
}

/** Startup wiring over the fake provider and the fake engine, with documentation-address host resolution. */
export function createTestWiring(o: { failEngine?: Error } = {}): TestWiring {
  let engine: FakeEngine | undefined;
  let deps: EngineDeps | undefined;
  const registryRequests: TestWiring['registryRequests'] = [];
  return {
    async loadRegistry({ ids, clients }) {
      const presence: TestWiring['registryRequests'][number]['clients'] = {};
      for (const [id, c] of Object.entries(clients)) {
        presence[id] = { clientId: c.clientId !== undefined, clientSecret: c.clientSecret !== undefined, ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}) };
      }
      registryRequests.push({ ids: [...ids], clients: presence });
      const registry = createProviderRegistry();
      registry.register(createFakeProvider({}));
      return registry;
    },
    async createEngine(d) {
      if (o.failEngine !== undefined) throw o.failEngine;
      deps = d;
      engine = createFakeEngine();
      return engine;
    },
    async loadOptInPending() {
      return () => 0;
    },
    depsSdk: TEST_DEPS_SDK,
    clock: systemClock,
    engine: () => engine,
    engineDeps: () => deps,
    registryRequests,
  };
}
