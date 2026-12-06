import { lookup } from 'node:dns/promises';
import { isIP, type AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { createGovernorStore, credentials, openDatabase, runMigrations, users, type DatabaseHandle, type OdwDatabase } from '@odw/db';
import type { ConnectionId } from '@odw/domain';
import { classifyAddress, RouteDeniedError, validateBaseUrl, type Clock, type ProviderDeps, type ProviderRegistry, type RedactingLogger } from '@odw/provider-sdk';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import type { SecretEnv, ServerConfig } from './config.js';
import { systemClock } from './connections/clock.js';
import { createCredentialSource } from './connections/credential-source.js';
import { dbConnectionStore, dbCredentialRowStore, dbIdentityStore, dbOptInStore } from './connections/db-stores.js';
import { createProviderDepsFactory, DEFAULT_DEPS_SDK, type DepsFactorySdk, type ProviderDepsFactory } from './connections/deps-factory.js';
import type { SyncEnginePort } from './connections/ports.js';
import { createConnectionsService, type ProviderClients } from './connections/service.js';
import { createMaintenance, type Maintenance } from './jobs/maintenance.js';
import { MaintenanceLock } from './jobs/maintenance-lock.js';
import { createScheduler } from './jobs/scheduler.js';
import { createRedactingLogger, type Logger } from './logger.js';
import { loadProviderRegistry, type ProviderClientConfig } from './providers.js';
import { bootstrapKeys, deriveSessionSecret } from './secrets/index.js';
import { removeIfExists, SetupToken } from './setup-token.js';

/** The User-Agent of every provider request. */
export const PROVIDER_USER_AGENT = 'open-developer-wrapped (self-hosted)';

/** What the sync engine is built from (the @odw/sync SyncEngineDeps). */
export interface EngineDeps {
  db: OdwDatabase;
  registry: ProviderRegistry;
  providerDeps(connectionId: ConnectionId, signal: AbortSignal): Promise<ProviderDeps>;
  clock: Clock;
  logger: RedactingLogger;
}

/** Items a disabled opt-in capability would collect for one connection. */
export type OptInPendingCount = (db: OdwDatabase, connectionId: ConnectionId, capability: string) => number;

/** The parts of startup that reach provider packages and the sync engine (replaced in tests). */
export interface ServerWiring {
  loadRegistry(o: { ids: readonly string[]; clients: Readonly<Record<string, ProviderClientConfig>> }): Promise<ProviderRegistry>;
  createEngine(deps: EngineDeps): Promise<SyncEnginePort>;
  /** The count of items waiting behind an opt-in capability (the @odw/sync optInPendingCount). */
  loadOptInPending(): Promise<OptInPendingCount>;
  depsSdk: DepsFactorySdk;
  clock: Clock;
}

type AddressScreen = 'public' | 'private' | 'forbidden';

/** Host -> addresses (the system resolver by default). */
export type HostResolver = (host: string) => Promise<string[]>;

async function systemResolve(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

const worse = (a: AddressScreen, b: AddressScreen): AddressScreen => (a === 'forbidden' || b === 'forbidden' ? 'forbidden' : a === 'private' || b === 'private' ? 'private' : 'public');

function ipv4Octets(address: string): number[] {
  return address.split('.').map(Number);
}

/** Eight 16-bit groups of an IPv6 literal (zone removed, an embedded dotted tail folded by URL), or null. */
function ipv6Groups(address: string): number[] | null {
  const bare = address.split('%')[0] ?? '';
  const host = URL.parse(`https://[${bare}]/`)?.hostname;
  if (host === undefined) return null;
  const [head = '', tail] = host.slice(1, -1).split('::');
  const part = (s: string) => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)));
  const h = part(head);
  const t = tail === undefined ? [] : part(tail);
  return tail === undefined ? h : [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
}

/** The IPv4 address in two 16-bit groups, dotted. */
const embeddedIPv4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/**
 * Special-purpose ranges the SDK screen (classifyAddress) treats as public: 192.0.0.0/24 (IETF protocol
 * assignments) and 100::/64 (discard-only) are forbidden; 198.18.0.0/15 (benchmarking, also used by fake-IP
 * proxies) is private. NAT64 (64:ff9b::/96), 6to4 (2002::/16) and IPv4-mapped addresses are judged by the IPv4
 * address they carry, with both screens.
 */
export function specialPurposeScreen(address: string): AddressScreen {
  const family = isIP(address.split('%')[0] ?? '');
  if (family === 4) {
    const [a = 0, b = 0, c = 0] = ipv4Octets(address);
    if (a === 192 && b === 0 && c === 0) return 'forbidden';
    if (a === 198 && (b === 18 || b === 19)) return 'private';
    return 'public';
  }
  if (family !== 6) return 'public';
  const g = ipv6Groups(address);
  if (g === null) return 'forbidden';
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return 'forbidden';
  let carried: string | undefined;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) carried = embeddedIPv4(g6, g7);
  if (g0 === 0x2002) carried = embeddedIPv4(g1, g2);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) carried = embeddedIPv4(g6, g7);
  return carried === undefined ? 'public' : worse(classifyAddress(carried), specialPurposeScreen(carried));
}

/**
 * The SDK base-URL validation plus {@link specialPurposeScreen} on the same addresses (the host is resolved once):
 * a refused address throws RouteDeniedError 'forbidden_address', exactly like the SDK screen.
 */
export function screenedValidateBaseUrl(resolve: HostResolver = systemResolve): DepsFactorySdk['validateBaseUrl'] {
  return async (raw, o) => {
    let resolved: string[] = [];
    const url = await validateBaseUrl(raw, {
      ...o,
      resolve: async (host) => {
        resolved = await resolve(host);
        return resolved;
      },
    });
    const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    for (const address of isIP(host) !== 0 ? [host] : resolved) {
      const screen = specialPurposeScreen(address);
      if (screen === 'forbidden' || (screen === 'private' && !o.allowPrivateNetwork)) throw new RouteDeniedError('forbidden_address');
    }
    return url;
  };
}

export const defaultWiring: ServerWiring = {
  loadRegistry: (o) => loadProviderRegistry(o),
  // Loaded on demand, like the provider packages: the HTTP layer only depends on the engine's interface.
  async createEngine(deps) {
    const { createSyncEngine } = await import('@odw/sync');
    return createSyncEngine(deps);
  },
  async loadOptInPending() {
    const { optInPendingCount } = await import('@odw/sync');
    return optInPendingCount;
  },
  depsSdk: { ...DEFAULT_DEPS_SDK, validateBaseUrl: screenedValidateBaseUrl() },
  clock: systemClock,
};

export interface RunningServer {
  /** Actual listening port (useful with PORT=0). */
  port: number;
  handle: DatabaseHandle;
  /** Stops accepting connections, waits for in-flight requests, closes the DB. Idempotent. */
  close(): Promise<void>;
}

/**
 * Startup sequence (report §11.3, §13.1): open DB -> migrate -> key bootstrap (may throw KeyBootstrapError before
 * anything is served) -> setup token when no admin exists -> Better Auth -> Hono -> listen.
 */
export async function startServer(config: ServerConfig, secrets: SecretEnv, logger: Logger, wiring: ServerWiring = defaultWiring): Promise<RunningServer> {
  const handle = openDatabase(config.databasePath);
  let engine: SyncEnginePort | undefined;
  let stopScheduler: (() => void) | undefined;
  let maintenance: Maintenance | undefined;
  try {
    runMigrations(handle.db);

    const keys = bootstrapKeys({
      keyFile: config.keyFile,
      envKey: secrets.appEncryptionKey,
      storedKeyIds: credentials.listDistinctKeyIds(handle.db),
    });
    for (const w of keys.warnings) logger.warn({ event: 'key.warning' }, w);
    logger.info(
      { event: keys.generated ? 'key.generated' : 'key.loaded', keyId: keys.active.keyId, source: keys.source, path: keys.path },
      keys.generated ? 'generated a new master key; back up the key file now' : 'master key loaded',
    );

    let sessionSecret = secrets.sessionSecret;
    if (sessionSecret !== undefined && sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
    sessionSecret ??= deriveSessionSecret(keys.active);

    const setupToken = new SetupToken(config.setupTokenPath);
    if (users.countAll(handle.db) === 0) {
      const expiresAt = setupToken.issue();
      logger.warn(
        { event: 'setup.token_issued', path: config.setupTokenPath, expiresAt: expiresAt.toISOString() },
        'no admin account yet: the one-time setup token was written to the setup-token file in the data directory (valid 30 minutes; restart to issue a new one)',
      );
    } else if (removeIfExists(config.setupTokenPath)) {
      logger.info({ event: 'setup.token_removed' }, 'removed a stale setup token file');
    }

    const auth = createAuth({ db: handle.db, publicOrigin: config.publicOrigin, secret: sessionSecret, logger });

    // --- Provider connections and sync ------------------------------------------------------------------------
    const sdkLogger = createRedactingLogger(logger);
    const clients: Record<string, ProviderClientConfig> = {};
    const configured: Record<string, { clientId: boolean; clientSecret: boolean }> = {};
    for (const id of config.providers) {
      const clientId = config.providerClientIds[id];
      const clientSecret = secrets.providerClientSecrets[id];
      const baseUrl = config.providerBaseUrls[id];
      // ODW_<ID>_BASE_URL (self-managed instance) becomes the provider's default base URL for new connections.
      clients[id] = { clientId, clientSecret, ...(baseUrl !== undefined ? { baseUrl } : {}) };
      configured[id] = { clientId: clientId !== undefined, clientSecret: clientSecret !== undefined };
    }
    const registry = await wiring.loadRegistry({ ids: config.providers, clients });
    const outboundLogger = sdkLogger.child({ component: 'outbound' });
    const connections = dbConnectionStore(handle.db);
    // The credential source refreshes through the provider's auth strategy, which the deps factory builds; the
    // factory in turn hands the credential source to adapters. The closure below breaks the cycle.
    let depsFactory: ProviderDepsFactory | undefined;
    const credentialSource = createCredentialSource({
      keyring: keys.keyring,
      rows: dbCredentialRowStore(handle.db),
      connections,
      authFor: (conn, signal) => {
        if (depsFactory === undefined) throw new Error('provider deps factory not ready');
        return depsFactory.authFor(conn, signal);
      },
      clock: wiring.clock,
      logger: sdkLogger.child({ component: 'credentials' }),
    });
    depsFactory = createProviderDepsFactory(
      {
        registry,
        connections,
        credentials: credentialSource,
        governorStore: createGovernorStore(handle.db),
        clock: wiring.clock,
        logger: sdkLogger,
        allowPrivateNetwork: config.allowPrivateProviderHosts,
        userAgent: PROVIDER_USER_AGENT,
        // Outbound audit log (report §11.6): method, host, matched route pattern, category, status and duration.
        audit: (entry, target) => outboundLogger.info({ event: 'provider.request', ...entry, ...target }, 'provider request'),
      },
      wiring.depsSdk,
    );
    const factory = depsFactory;
    engine = await wiring.createEngine({
      db: handle.db,
      registry,
      providerDeps: (id, signal) => factory.providerDeps(id, signal),
      clock: wiring.clock,
      logger: sdkLogger.child({ component: 'sync' }),
    });
    engine.start();
    const syncEngine = engine;
    const scheduler = createScheduler({
      cron: config.syncCron,
      listConnections: () => connections.list(),
      requestSync: (id, trigger) => syncEngine.requestSync(id, trigger),
      logger: sdkLogger.child({ component: 'scheduler' }),
    });
    stopScheduler = () => scheduler.stop();
    const optInPending = await wiring.loadOptInPending();
    const service = createConnectionsService({
      registry,
      factory,
      credentials: credentialSource,
      connections,
      engine: syncEngine,
      optIns: dbOptInStore(handle.db, (id, capability) => optInPending(handle.db, id, capability)),
      clients: configured satisfies ProviderClients,
      publicOrigin: config.publicOrigin,
      clock: wiring.clock,
      logger: sdkLogger.child({ component: 'connections' }),
    });

    // Backups, retention and housekeeping (report §11.1); the lock keeps "Delete everything" and a run apart.
    const lock = new MaintenanceLock();
    maintenance = createMaintenance({
      cron: config.maintenanceCron,
      handle,
      backupDir: config.backupDir,
      retentionDays: config.backupRetentionDays,
      sizeWarnMb: config.dbSizeWarnMb,
      lock,
      logger: sdkLogger.child({ component: 'maintenance' }),
      now: () => new Date(wiring.clock.now()),
    });
    const housekeeping = maintenance;

    const app = createApp({
      config,
      handle,
      auth,
      keyInfo: { keyId: keys.active.keyId, source: keys.source, path: keys.path },
      setupToken,
      logger,
      p2: { connections: service, engine: syncEngine, identity: dbIdentityStore(handle.db) },
      lifecycle: { backupDir: config.backupDir, lock, onWiped: () => service.clearFlows() },
    });

    const server = await listen(app.fetch, config.port);
    const port = (server.address() as AddressInfo).port;
    logger.info({ event: 'server.listening', port, publicOrigin: config.publicOrigin }, 'ODW server listening');
    const next = scheduler.nextRun();
    logger.info({ event: 'scheduler.started', cron: config.syncCron, nextRun: next?.toISOString() ?? null }, 'scheduled sync armed');
    logger.info(
      {
        event: 'maintenance.started',
        cron: config.maintenanceCron,
        nextRun: housekeeping.nextRun()?.toISOString() ?? null,
        backups: config.backupDir !== null,
        retentionDays: config.backupRetentionDays,
      },
      config.backupDir !== null ? 'maintenance armed with daily backups' : 'maintenance armed; ODW_BACKUP_DIR is not set, so no automatic backups',
    );

    let closing: Promise<void> | undefined;
    return {
      port,
      handle,
      close() {
        closing ??= (async () => {
          // No new scheduled runs, running jobs aborted and awaited, pending OAuth flows dropped; then the socket.
          scheduler.stop();
          housekeeping.stop();
          try {
            await syncEngine.stop();
          } catch (err) {
            logger.error({ event: 'sync.stop_failed', err }, 'sync engine did not stop cleanly');
          }
          service.clearFlows();
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            // Keep-alive sockets would hold close() open; idle ones are closed now, busy ones after their response.
            (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
          });
          handle.close();
        })();
        return closing;
      },
    };
  } catch (err) {
    stopScheduler?.();
    maintenance?.stop();
    if (engine !== undefined) await engine.stop().catch(() => undefined);
    handle.close();
    throw err;
  }
}

function listen(fetch: (req: Request, env: unknown) => Response | Promise<Response>, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, port }, () => resolve(server));
    server.once('error', reject);
  });
}
