import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { checkpointTruncate, createGovernorStore, credentials, openDatabase, runMigrations, users, type DatabaseHandle, type OdwDatabase } from '@odw/db';
import type { ConnectionId } from '@odw/domain';
import { type Clock, type ProviderDeps, type ProviderRegistry, type RedactingLogger } from '@odw/provider-sdk';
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
import { connectionInstanceChanged, loadProviderRegistry, type ProviderClientConfig } from './providers.js';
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
  /**
   * Commit-walk tuning (the @odw/sync SyncEngineDeps `commitWalk`): the boundary threshold K, the
   * ODW_COMMIT_WALK_MAX_PAGES override of a provider's walk cost cap, and the ODW_FILTERED_MODE_THRESHOLD volume
   * (commits per year) above which a repository switches to filtered mode. Absent fields keep the engine defaults.
   */
  commitWalk?: { boundaryK?: number; maxPagesOverride?: number; filteredThresholdPerYear?: number };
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
  // The SDK's validateBaseUrl screens every resolved address itself (special-purpose ranges included, P8).
  depsSdk: DEFAULT_DEPS_SDK,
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
 * Startup sequence (report §11.3, §13.1): load providers (may throw ProviderConfigError) -> open DB -> migrate ->
 * key bootstrap (may throw KeyBootstrapError before anything is served) -> setup token when no admin exists ->
 * Better Auth -> Hono -> listen.
 */
export async function startServer(config: ServerConfig, secrets: SecretEnv, logger: Logger, wiring: ServerWiring = defaultWiring): Promise<RunningServer> {
  // Providers load first: a base URL the provider refuses (ProviderConfigError, e.g. an API path where the instance
  // root belongs) stops startup before the database, the master key or a setup token is touched.
  const clients: Record<string, ProviderClientConfig> = {};
  const configured: Record<string, { clientId: boolean; clientSecret: boolean }> = {};
  for (const id of config.providers) {
    const clientId = config.providerClientIds[id];
    const clientSecret = secrets.providerClientSecrets[id];
    const baseUrl = config.providerBaseUrls[id];
    const extraBaseUrls = config.providerExtraBaseUrls[id];
    // ODW_<ID>_BASE_URL (self-managed instance) becomes the provider's default base URL for new connections;
    // ODW_<ID>_EXTRA_BASE_URLS adds further instances of the same provider (token methods only, P8-A31).
    clients[id] = {
      clientId,
      clientSecret,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(extraBaseUrls !== undefined && extraBaseUrls.length > 0 ? { extraBaseUrls } : {}),
    };
    configured[id] = { clientId: clientId !== undefined, clientSecret: clientSecret !== undefined };
  }
  const registry = await wiring.loadRegistry({ ids: config.providers, clients });

  const handle = openDatabase(config.databasePath);
  let engine: SyncEnginePort | undefined;
  let stopScheduler: (() => void) | undefined;
  let maintenance: Maintenance | undefined;
  try {
    runMigrations(handle.db);
    // Finishes an erase whose WAL checkpoint another reader blocked before the last shutdown (deleted pages could
    // otherwise stay in the -wal file until SQLite's next automatic checkpoint).
    const checkpoint = checkpointTruncate(handle.sqlite);
    if (!checkpoint.ok) {
      const { busy, log, checkpointed, attempts } = checkpoint;
      logger.warn(
        { event: 'db.wal_checkpoint_pending', reason: 'startup', busy, log, checkpointed, attempts },
        'another database reader blocked the startup WAL checkpoint; it is retried by the daily maintenance run',
      );
    }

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
        // Outbound audit log (report §11.6): one line per attempt (retries included) with method, host, matched
        // route pattern, category, status, duration and, once the SDK reports it, the attempt number.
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
      commitWalk: {
        filteredThresholdPerYear: config.filteredModeThreshold,
        ...(config.commitWalkMaxPages !== null ? { maxPagesOverride: config.commitWalkMaxPages } : {}),
      },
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
      // P7-SEC-1: a connection whose stored instance is no longer configured (primary or extra) is never sent a revoke.
      instanceChanged: (conn) => connectionInstanceChanged(registry, conn),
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
