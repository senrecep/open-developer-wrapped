import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import {
  checkpointTruncate,
  createGovernorStore,
  createLookupStore,
  credentials,
  listOAuthTokenKeyIds,
  newLockOwnerId,
  openDatabase,
  runMigrations,
  schemaIsCurrent,
  setBusyTimeout,
  users,
  type DatabaseHandle,
  type OdwDatabase,
} from '@odw/db';
import { Hono } from 'hono';
import type { ConnectionId } from '@odw/domain';
import { createFetchHttpClient, type Clock, type ProviderDeps, type ProviderRegistry, type RedactingLogger } from '@odw/provider-sdk';
import type { AnalyticsForwarder } from './analytics/events.js';
import { ANALYTICS_USER_AGENT, createUmamiForwarder, UMAMI_TIMEOUT_MS } from './analytics/umami.js';
import { createApp } from './app.js';
import { createAuditLog, hmacAuditKeys } from './audit/audit-log.js';
import { createAuth } from './auth.js';
import { ConfigError, LOOKUP_QUOTA_ALARM_DEFAULT, type SecretEnv, type ServerConfig } from './config.js';
import type { LookupConfig } from './lookup/config.js';
import type { LookupService } from './lookup/types.js';
import { systemClock } from './connections/clock.js';
import { createCredentialSource } from './connections/credential-source.js';
import { createLoginTokenSource, createOAuthTokenUpkeep } from './connections/login-tokens.js';
import { createRenderPool } from './render/render-pool.js';
import { dbConnectionStore, dbCredentialRowStore, dbIdentityStore, dbOptInStore } from './connections/db-stores.js';
import { createProviderDepsFactory, DEFAULT_DEPS_SDK, type DepsFactorySdk, type ProviderDepsFactory } from './connections/deps-factory.js';
import type { SyncEnginePort } from './connections/ports.js';
import { createConnectionsService, type ProviderClients } from './connections/service.js';
import { createMaintenance, type Maintenance } from './jobs/maintenance.js';
import { MaintenanceLock } from './jobs/maintenance-lock.js';
import { createScheduler } from './jobs/scheduler.js';
import { createRedactingLogger, type Logger } from './logger.js';
import {
  bitbucketSignInConfig,
  connectionInstanceChanged,
  loadProviderRegistry,
  loginTokenRefreshClients,
  providerDisplayLabel,
  socialProvidersConfig,
  type ProviderClientConfig,
} from './providers.js';
import { bootstrapKeys, deriveSessionSecret, oauthTokenCipher } from './secrets/index.js';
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
  /**
   * Job leases (the @odw/sync SyncEngineDeps `lease`), set for process roles `web` and `worker` only: several
   * processes then share the job queue. Role `all` runs without leases, exactly as v1.2.5.
   */
  lease?: { owner: string };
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
  /** Role `worker`: how long and how often it waits for the web process to migrate the database (tests shorten it). */
  schemaWait?: { timeoutMs: number; pollMs: number };
}

/** Role `worker` waits this long for the schema to be current before giving up (the web process migrates it). */
export const WORKER_SCHEMA_WAIT_MS = 5 * 60_000;
const WORKER_SCHEMA_POLL_MS = 1_000;

/** Thrown when a worker gives up waiting for the database schema. */
export class SchemaWaitTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`the database schema is not current after ${Math.round(timeoutMs / 1000)} s; start the web process (it migrates the database) or check that both run the same image`);
    this.name = 'SchemaWaitTimeoutError';
  }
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
  /** Actual listening port (useful with PORT=0); role `worker`: the health port, or 0 when it is off. */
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
/** What startServer needs beyond loadConfig: the public lookup's own configuration (loadLookupConfig in config.ts). */
export interface StartOptions {
  /** loadLookupConfig's result; required with ODW_PUBLIC_LOOKUP=on, ignored with it off. */
  lookup?: LookupConfig;
}

/** User-Agent of the public lookup's provider and Turnstile requests. */
export const LOOKUP_USER_AGENT = 'open-developer-wrapped-lookup';

export async function startServer(
  config: ServerConfig,
  secrets: SecretEnv,
  logger: Logger,
  wiring: ServerWiring = defaultWiring,
  options: StartOptions = {},
): Promise<RunningServer> {
  if (config.capabilities.publicLookup && config.capabilities.processRole !== 'worker' && options.lookup === undefined) {
    throw new ConfigError('ODW_PUBLIC_LOOKUP=on needs its lookup configuration (loadLookupConfig)');
  }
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

  // P1.5 process roles: `all` (default) is the v1.2.5 single process. `web` serves HTTP and only enqueues sync jobs;
  // `worker` runs the job queue, the sync schedule and the daily maintenance, and serves no public HTTP.
  const role = config.capabilities.processRole;
  const runsJobs = role !== 'web';
  const servesHttp = role !== 'worker';
  const split = role !== 'all';
  // Leases and the database maintenance lock identify this process by an opaque random id.
  const processId = split ? newLockOwnerId(role) : null;

  const handle = openDatabase(config.databasePath);
  let engine: SyncEnginePort | undefined;
  let stopScheduler: (() => void) | undefined;
  let maintenance: Maintenance | undefined;
  let healthServer: ServerType | undefined;
  try {
    if (role === 'worker') {
      // Only one process migrates: the worker waits until the web process has brought the schema up to date.
      await waitForSchema(handle, logger, wiring);
    } else {
      runMigrations(handle.db);
    }
    if (split) setBusyTimeout(handle.sqlite, config.capabilities.dbBusyTimeoutMs);
    // Finishes an erase whose WAL checkpoint another reader blocked before the last shutdown (deleted pages could
    // otherwise stay in the -wal file until SQLite's next automatic checkpoint).
    const checkpoint = servesHttp ? checkpointTruncate(handle.sqlite) : { ok: true as const };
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
      // Provider credentials and sealed OAuth login tokens: either kind of ciphertext needs its key to be present.
      storedKeyIds: [...credentials.listDistinctKeyIds(handle.db), ...listOAuthTokenKeyIds(handle.sqlite)],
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
    if (!servesHttp) {
      // The worker serves no setup page: the web process owns the setup token.
    } else if (users.countOwners(handle.db) === 0) {
      const expiresAt = setupToken.issue();
      logger.warn(
        { event: 'setup.token_issued', path: config.setupTokenPath, expiresAt: expiresAt.toISOString() },
        'no admin account yet: the one-time setup token was written to the setup-token file in the data directory (valid 30 minutes; restart to issue a new one)',
      );
    } else if (removeIfExists(config.setupTokenPath)) {
      logger.info({ event: 'setup.token_removed' }, 'removed a stale setup token file');
    }

    // Bitbucket sign-in (P4) only with ODW_PUBLIC_LOOKUP=on and ODW_BITBUCKET_LOOKUP=on (loadLookupConfig): its profile
    // read goes through the provider client (no retries, bounded response), never the global fetch.
    const bitbucketLogin =
      servesHttp && config.capabilities.publicLookup && options.lookup?.bitbucket !== undefined
        ? await bitbucketSignInConfig({
            ...options.lookup.bitbucket,
            signUp: config.capabilities.publicSignup,
            http: createFetchHttpClient({ clock: wiring.clock, userAgent: LOOKUP_USER_AGENT, maxRetries: 0, timeoutMs: 15_000, maxResponseBytes: 256 * 1024 }),
          })
        : undefined;
    // OAuth sign-in (P1.5-e) is registered only for providers whose ODW_<ID>_LOGIN_CLIENT_* values are set; new users
    // only with ODW_PUBLIC_SIGNUP=on. Tokens are sealed with the master keyring before Better Auth stores them.
    const auth = servesHttp
      ? createAuth({
          db: handle.db,
          publicOrigin: config.publicOrigin,
          secret: sessionSecret,
          logger,
          socialProviders: socialProvidersConfig(secrets.loginProviders, { signUp: config.capabilities.publicSignup }),
          ...(bitbucketLogin !== undefined ? { genericOAuthProviders: [bitbucketLogin] } : {}),
          tokenCipher: oauthTokenCipher(keys.keyring),
        })
      : null;

    // Audit log (plan §11): client addresses and erased account ids are hashed with keys derived from the master key.
    // ODW_AUDIT=off (the self-host default) writes no row and refuses nothing, as in v1.2.5.
    const audit = createAuditLog({
      sqlite: handle.sqlite,
      logger,
      enabled: config.capabilities.audit,
      now: () => new Date(wiring.clock.now()),
      rawIp: config.capabilities.auditRawIp,
      keys: hmacAuditKeys(keys.active.subKey('auditIp'), keys.active.subKey('auditTombstone')),
    });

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
      audit,
      // Separate web and worker processes may both refresh one connection's tokens: serialize across processes.
      ...(processId !== null ? { crossProcess: { sqlite: handle.sqlite, owner: processId } } : {}),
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
      ...(processId !== null ? { lease: { owner: processId } } : {}),
    });
    // Role `web` never starts the engine: it enqueues jobs, cancels them and reads their progress; a worker runs them.
    if (runsJobs) engine.start();
    const syncEngine = engine;
    const scheduler = runsJobs
      ? createScheduler({
          cron: config.syncCron,
          listConnections: () => connections.list(),
          requestSync: (id, trigger) => syncEngine.requestSync(id, trigger),
          logger: sdkLogger.child({ component: 'scheduler' }),
        })
      : null;
    stopScheduler = () => scheduler?.stop();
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
      audit,
    });

    // Backups, retention and housekeeping (report §11.1); the lock keeps "Delete everything" and a run apart. With
    // split roles it is also the database row lock, so the worker's run and the web process's wipe exclude each other.
    const lock = processId !== null ? new MaintenanceLock({ sqlite: handle.sqlite, owner: processId }) : new MaintenanceLock();
    maintenance = runsJobs
      ? createMaintenance({
          cron: config.maintenanceCron,
          handle,
          backupDir: config.backupDir,
          retentionDays: config.backupRetentionDays,
          sizeWarnMb: config.dbSizeWarnMb,
          lock,
          logger: sdkLogger.child({ component: 'maintenance' }),
          now: () => new Date(wiring.clock.now()),
          oauthTokens: createOAuthTokenUpkeep({ sqlite: handle.sqlite, keyring: keys.keyring, audit }),
        })
      : undefined;
    const housekeeping = maintenance;

    const stopJobs = async () => {
      scheduler?.stop();
      housekeeping?.stop();
      try {
        await syncEngine.stop();
      } catch (err) {
        logger.error({ event: 'sync.stop_failed', err }, 'sync engine did not stop cleanly');
      }
    };
    const logJobsArmed = () => {
      if (scheduler === null || housekeeping === undefined) return;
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
    };

    if (auth === null) {
      // Role `worker`: no public HTTP. An internal liveness/readiness port only when ODW_WORKER_HEALTH_PORT is set.
      const healthPort = config.capabilities.workerHealthPort;
      if (healthPort !== null) {
        const health = new Hono();
        health.get('/health/live', (c) => c.json({ status: 'ok' }));
        health.get('/health/ready', (c) => (handle.sqlite.open ? c.json({ status: 'ready' }) : c.json({ status: 'closing' }, 503)));
        health.all('*', (c) => c.json({ error: 'not_found' }, 404));
        // Loopback only: the container's own healthcheck is its only client.
        healthServer = await listen(health.fetch, healthPort, '127.0.0.1');
      }
      const workerHealth = healthServer;
      const port = workerHealth === undefined ? 0 : (workerHealth.address() as AddressInfo).port;
      logger.info({ event: 'worker.started', healthPort: workerHealth === undefined ? null : port }, 'ODW worker running (no public HTTP)');
      logJobsArmed();
      let closing: Promise<void> | undefined;
      return {
        port,
        handle,
        close() {
          closing ??= (async () => {
            // Running jobs stop at their next page boundary, keep their cursor and hand their lease back.
            await stopJobs();
            if (workerHealth !== undefined) await new Promise<void>((resolve) => workerHealth.close(() => resolve()));
            handle.close();
          })();
          return closing;
        },
      };
    }

    // Analytics (plan §14): only with ODW_ANALYTICS_SINK=umami; off builds nothing and sends nothing.
    const umami = config.capabilities.umami;
    const analytics: AnalyticsForwarder | undefined =
      config.capabilities.analyticsSink === 'umami' && umami !== null
        ? createUmamiForwarder({
            target: umami,
            http: createFetchHttpClient({ clock: wiring.clock, userAgent: ANALYTICS_USER_AGENT, maxRetries: 0, timeoutMs: UMAMI_TIMEOUT_MS, maxResponseBytes: 64 * 1024 }),
            hostname: new URL(config.publicOrigin).hostname,
            logger: logger.child({ component: 'analytics' }),
          })
        : undefined;
    if (analytics !== undefined) {
      // Every event reaches Umami from this server with a non-browser User-Agent, which Umami's bot check rejects.
      logger.info(
        { event: 'analytics.umami_enabled' },
        'analytics events are forwarded to Umami; the Umami instance needs DISABLE_BOT_CHECK=1 or it drops every event',
      );
    }

    // ODW_RENDER_WORKERS > 0: card PNGs render in a bounded worker pool; default 0 renders inline (v1.2.5).
    const renderWorkers = config.capabilities.renderWorkers;
    const renderPool =
      renderWorkers > 0
        ? createRenderPool({
            workerUrl: new URL('./render/render-worker.js', import.meta.url),
            size: renderWorkers,
            maxQueue: renderWorkers * 4,
            timeoutMs: 10_000,
            onCircuitOpen: (failures) =>
              logger.error(
                { event: 'render.pool_circuit_open', failures },
                'card render workers keep failing; card images answer 503 busy and one worker is retried every 30 s',
              ),
          })
        : undefined;
    // Public username lookup (ODW_PUBLIC_LOOKUP=on): loaded on demand so an instance with it off never loads it.
    let lookup: LookupService[] | undefined;
    let ownLookup: LookupService[] = [];
    if (config.capabilities.publicLookup && options.lookup !== undefined) {
      const lc = options.lookup;
      const [{ createLookupService }, { githubLookupAdapter, gitlabLookupAdapter }, { createTurnstileVerifier, turnstileHostnames, TURNSTILE_TIMEOUT_MS }] = await Promise.all([
        import('./lookup/service.js'),
        import('./lookup/adapters.js'),
        import('./lookup/turnstile.js'),
      ]);
      const lookupHttp = (timeoutMs: number) =>
        createFetchHttpClient({ clock: wiring.clock, userAgent: LOOKUP_USER_AGENT, maxRetries: 0, timeoutMs, maxResponseBytes: 2 * 1024 * 1024 });
      const clientKey = keys.active.subKey('lookupClient');
      const turnstile =
        lc.turnstile === null
          ? null
          : {
              siteKey: lc.turnstile.siteKey,
              verifier: createTurnstileVerifier({
                http: lookupHttp(TURNSTILE_TIMEOUT_MS),
                secretKey: lc.turnstile.secretKey,
                hostnames: turnstileHostnames(config.allowedHosts),
              }),
            };
      // One service per lane (own gate, breakers and cooldowns); the store, the challenge and the per-client and
      // global daily quotas are shared, so a second lane adds no capacity beyond ODW_LOOKUP_DAILY_LIMIT.
      const lane = (adapter: typeof githubLookupAdapter, token: string | null) =>
        createLookupService({
          store: createLookupStore(handle.sqlite),
          adapter,
          http: lookupHttp(20_000),
          token,
          turnstile,
          dailyLimit: lc.dailyLimit,
          clientHash: (k) => createHmac('sha256', clientKey).update(k, 'utf8').digest('hex').slice(0, 32),
          audit,
          logger: logger.child({ component: 'lookup', provider: adapter.provider }),
          now: () => new Date(wiring.clock.now()),
          // ODW_LOOKUP_QUOTA_ALARM (unset: 30 %; off: null). The sink, when on, also gets `provider_quota`.
          quotaAlarm: lc.quotaAlarm === undefined ? LOOKUP_QUOTA_ALARM_DEFAULT : lc.quotaAlarm,
          ...(analytics !== undefined ? { analytics } : {}),
        });
      // The gitlab.com lane reads the public event feed anonymously: no token of the instance or of anyone is sent.
      lookup = [lane(githubLookupAdapter, lc.token), ...(lc.gitlab === true ? [lane(gitlabLookupAdapter, null)] : [])];
      // Bitbucket Cloud (ODW_BITBUCKET_LOOKUP=on): no lookup by username, only the signed-in user's own report with their
      // own token, generated in the background (bounded by the repository cap, the request ceiling and the time budget).
      if (lc.bitbucket !== undefined) {
        const { bitbucketLookupAdapter, BITBUCKET_PROVIDER_TIMEOUT_MS } = await import('./lookup/bitbucket-adapter.js');
        ownLookup = [
          createLookupService({
            store: createLookupStore(handle.sqlite),
            adapter: bitbucketLookupAdapter,
            http: lookupHttp(20_000),
            token: null,
            turnstile: null,
            dailyLimit: lc.dailyLimit,
            clientHash: (k) => createHmac('sha256', clientKey).update(k, 'utf8').digest('hex').slice(0, 32),
            audit,
            logger: logger.child({ component: 'lookup', provider: bitbucketLookupAdapter.provider }),
            now: () => new Date(wiring.clock.now()),
            // Its own gate: concurrency 16 makes the own-token cap 4, so two accounts cannot keep it busy.
            limits: { providerTimeoutMs: BITBUCKET_PROVIDER_TIMEOUT_MS, concurrency: 16 },
          }),
        ];
      }
      logger.info(
        { event: 'lookup.enabled', challenge: lc.turnstile !== null, lanes: lookup.map((l) => l.provider), ...(ownLookup.length > 0 ? { ownLanes: ownLookup.map((l) => l.provider) } : {}) },
        'public username lookup is on',
      );
    }
    // P2: a public user's claimed-report refresh reads their own sealed sign-in token (opened here, server-side only).
    // F2: an expiring GitLab or Bitbucket token is refreshed first, through the provider client (no global fetch).
    const loginTokens =
      lookup !== undefined && auth.socialProviderIds.length > 0
        ? createLoginTokenSource({
            sqlite: handle.sqlite,
            keyring: keys.keyring,
            now: () => new Date(),
            http: createFetchHttpClient({ clock: wiring.clock, userAgent: LOOKUP_USER_AGENT, maxRetries: 0, timeoutMs: 15_000, maxResponseBytes: 64 * 1024 }),
            clients: await loginTokenRefreshClients({
              loginProviders: secrets.loginProviders,
              bitbucket: bitbucketLogin !== undefined ? options.lookup?.bitbucket : undefined,
              bitbucketJobMs: bitbucketLogin !== undefined ? (await import('./lookup/bitbucket-adapter.js')).BITBUCKET_PROVIDER_TIMEOUT_MS : 0,
            }),
            logger: logger.child({ component: 'oauth_tokens' }),
          })
        : undefined;
    // ODW_PUBLIC_LOOKUP=on without ODW_PRIVACY_FILE: the built-in policy at /privacy, rendered once from the operator's
    // env and the features that are on; the erasure and landing pages then link to it unless ODW_PRIVACY_URL is set.
    const lc = lookup !== undefined ? options.lookup : undefined;
    const builtInPrivacy =
      lc !== undefined && config.privacyHtml === undefined
        ? Buffer.from(
            (await import('./http/privacy-page.js')).renderPrivacyPage({
              publicOrigin: config.publicOrigin,
              ...(lc.operatorName !== undefined ? { operatorName: lc.operatorName } : {}),
              ...(lc.operatorContact !== undefined ? { operatorContact: lc.operatorContact } : {}),
              // Visitors can sign in only with public signup on; otherwise the providers serve the owner alone.
              signInProviders: config.capabilities.publicSignup ? (auth?.socialProviderIds ?? []).map(providerDisplayLabel) : [],
              gitlab: lc.gitlab === true,
              bitbucket: lc.bitbucket !== undefined,
              turnstile: lc.turnstile !== null,
              analytics: analytics !== undefined,
              auditRawIp: config.capabilities.auditRawIp,
              backupRetentionDays: config.backupDir !== null ? config.backupRetentionDays : null,
            }),
          )
        : undefined;
    const privacyUrl = lc?.privacyUrl ?? (builtInPrivacy !== undefined ? `${config.publicOrigin}/privacy` : undefined);
    const app = createApp({
      ...(lookup !== undefined ? { lookup } : {}),
      ...(ownLookup.length > 0 ? { ownLookup } : {}),
      ...(lc !== undefined && (lc.operatorContact !== undefined || privacyUrl !== undefined)
        ? {
            lookupPrivacy: {
              ...(lc.operatorContact !== undefined ? { operatorContact: lc.operatorContact } : {}),
              ...(privacyUrl !== undefined ? { privacyUrl } : {}),
            },
          }
        : {}),
      ...(loginTokens !== undefined ? { readOwnToken: (userId: string, providerId: string) => loginTokens.get(userId, providerId) } : {}),
      ...(renderPool !== undefined ? { renderPng: (svg: string, opts: { width: number; provenance: { generatedAt: string; period: string } }) => renderPool.render(svg, opts) } : {}),
      config: builtInPrivacy !== undefined ? { ...config, privacyHtml: builtInPrivacy } : config,
      handle,
      auth,
      keyInfo: { keyId: keys.active.keyId, source: keys.source, path: keys.path },
      setupToken,
      logger,
      p2: { connections: service, engine: syncEngine, identity: dbIdentityStore(handle.db) },
      audit,
      ...(analytics !== undefined ? { analytics } : {}),
      lifecycle: { backupDir: config.backupDir, lock, onWiped: () => service.clearFlows() },
    });

    const server = await listen(app.fetch, config.port);
    const port = (server.address() as AddressInfo).port;
    logger.info({ event: 'server.listening', port, publicOrigin: config.publicOrigin }, 'ODW server listening');
    if (role === 'web') logger.info({ event: 'server.role', role }, 'process role web: sync jobs and maintenance run in the worker process');
    logJobsArmed();

    let closing: Promise<void> | undefined;
    return {
      port,
      handle,
      close() {
        closing ??= (async () => {
          // No new scheduled runs, running jobs aborted and awaited, pending OAuth flows dropped; then the socket.
          await stopJobs();
          service.clearFlows();
          await analytics?.close();
          for (const l of [...(lookup ?? []), ...ownLookup]) l.close();
          await renderPool?.close();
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
    if (healthServer !== undefined) healthServer.close();
    handle.close();
    throw err;
  }
}

/** Role `worker`: polls until the bundled migrations are applied (by the web process), or times out. */
async function waitForSchema(handle: DatabaseHandle, logger: Logger, wiring: ServerWiring): Promise<void> {
  const { timeoutMs, pollMs } = wiring.schemaWait ?? { timeoutMs: WORKER_SCHEMA_WAIT_MS, pollMs: WORKER_SCHEMA_POLL_MS };
  if (schemaIsCurrent(handle.sqlite)) return;
  logger.info({ event: 'worker.schema_wait', timeoutMs }, 'waiting for the web process to migrate the database');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (schemaIsCurrent(handle.sqlite)) {
      logger.info({ event: 'worker.schema_ready' }, 'database schema is current');
      return;
    }
    if (Date.now() >= deadline) throw new SchemaWaitTimeoutError(timeoutMs);
  }
}

function listen(
  fetch: (req: Request, env: unknown) => Response | Promise<Response>,
  port: number,
  hostname?: string,
): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, port, ...(hostname !== undefined ? { hostname } : {}) }, () => resolve(server));
    server.once('error', reject);
  });
}
