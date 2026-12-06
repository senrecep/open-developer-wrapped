// Builds the ProviderDeps every adapter receives (report §9.4, §9.5): the guarded HTTP clients, one process-wide rate
// governor per provider instance, the credential handle, the clock and a redacting logger. A connection is served by
// the factory of the instance it was created against (P8-A31): its manifest (route allow-list, hosts, rate buckets)
// and GraphQL documents, never another instance's.
import type { ConnectionId, ProviderId } from '@odw/domain';
import {
  createFetchHttpClient,
  createGuardedHttpClient,
  createRateGovernor,
  validateBaseUrl,
  type AllowedRouteCategory,
  type AuthStrategy,
  type Clock,
  type CredentialHandle,
  type CredentialSource,
  type GovernorStore,
  type HttpClient,
  type OutboundAuditEntry,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderManifest,
  type ProviderRegistry,
  type RateBucketSeed,
  type RateGovernor,
  type RedactingLogger,
} from '@odw/provider-sdk';
import { noCredentials } from './credential-source.js';
import { factoryForInstance, instanceRootKey } from './instances.js';
import type { ConnectionRecord } from './ports.js';

/** Route categories of the two guarded clients: sync code reads, the auth module exchanges and revokes tokens. */
export const READ_CATEGORIES: readonly AllowedRouteCategory[] = ['read', 'graphql_read'];
export const AUTH_CATEGORIES: readonly AllowedRouteCategory[] = ['token', 'revoke'];

/** The SDK building blocks the factory composes (injectable so tests can swap the transport). */
export interface DepsFactorySdk {
  createFetchHttpClient(o: { clock: Clock; userAgent: string }): HttpClient;
  createGuardedHttpClient(o: {
    manifest: ProviderManifest;
    baseUrl: URL;
    categories: readonly AllowedRouteCategory[];
    graphqlDocuments?: Readonly<Record<string, string>>;
    inner: HttpClient;
    audit?: (entry: OutboundAuditEntry) => void;
  }): HttpClient;
  createRateGovernor(o: { clock: Clock; seeds: readonly RateBucketSeed[]; store?: GovernorStore }): RateGovernor;
  /** `resolve` (host -> addresses) replaces the system resolver; the factory never passes one, tests do. */
  validateBaseUrl(raw: string, o: { allowPrivateNetwork: boolean; resolve?: (host: string) => Promise<string[]> }): Promise<URL>;
}

/**
 * How long a successful base-URL check (DNS resolution plus the address screen, report §9.5) is reused before the host
 * is resolved and screened again (P7-SEC-3). Deps are built per sync job, so a job that started before a DNS change
 * keeps its checked URL until it ends; every later job, connect or revoke re-checks once the entry is older than this.
 */
export const BASE_URL_REVALIDATE_TTL_MS = 60_000;

export const DEFAULT_DEPS_SDK: DepsFactorySdk = {
  createFetchHttpClient: (o) => createFetchHttpClient(o),
  createGuardedHttpClient: (o) => createGuardedHttpClient(o),
  createRateGovernor: (o) => createRateGovernor(o),
  validateBaseUrl: (raw, o) => validateBaseUrl(raw, o),
};

/** What an adapter is built for: a stored connection, or a connection being created. */
export type ProviderTarget = Pick<ConnectionRecord, 'id' | 'provider' | 'instanceBaseUrl' | 'authMethodId'> &
  Partial<Pick<ConnectionRecord, 'externalAccountId' | 'credentialScopeKey'>>;

export interface DepsFactoryOptions {
  registry: ProviderRegistry;
  connections: { get(id: ConnectionId): ConnectionRecord | undefined };
  credentials: CredentialSource;
  governorStore?: GovernorStore;
  clock: Clock;
  logger: RedactingLogger;
  /** ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1: private-network base URLs are allowed (self-hosted code hosts). */
  allowPrivateNetwork: boolean;
  userAgent: string;
  /**
   * Outbound audit log (report §11.6, P8-A19): called once per transport attempt (retries included, numbered by
   * `entry.attempt`) with the connection it was made for. Count requests with `attempt === 1`.
   */
  audit?: (entry: OutboundAuditEntry, target: { provider: ProviderId; connectionId: ConnectionId }) => void;
}

export interface ProviderDepsFactory {
  /** Deps for a stored connection (the sync engine's `providerDeps`). */
  providerDeps(connectionId: ConnectionId, signal: AbortSignal): Promise<ProviderDeps>;
  /** An adapter for `target` over `handle` (in-memory credentials while connecting, none for auth-only use). */
  adapterFor(target: ProviderTarget, handle: CredentialHandle, signal: AbortSignal): Promise<ProviderAdapter>;
  /** The auth strategy for `target` (device/web flows, refresh, revoke): credentials travel as arguments there. */
  authFor(target: ProviderTarget, signal: AbortSignal): Promise<AuthStrategy>;
}

export function createProviderDepsFactory(o: DepsFactoryOptions, sdk: DepsFactorySdk = DEFAULT_DEPS_SDK): ProviderDepsFactory {
  // One transport for the process; guards and governors wrap it per provider and connection.
  let transport: HttpClient | undefined;
  const inner = () => (transport ??= sdk.createFetchHttpClient({ clock: o.clock, userAgent: o.userAgent }));
  // Keyed by provider and instance root: two instances of one provider (github.com and a GHES host) have separate
  // budgets. Within one, buckets are per host and provider user (rate_bucket_state), so connections of one account
  // share a budget and connections of different accounts do not (§9.4).
  const governors = new Map<string, RateGovernor>();
  const baseUrls = new Map<string, { url: URL; validatedAt: number }>();

  function governorFor(manifest: ProviderManifest, instanceBaseUrl: string): RateGovernor {
    const key = `${manifest.id}\u0000${instanceRootKey(instanceBaseUrl) ?? instanceBaseUrl}`;
    let g = governors.get(key);
    if (g === undefined) {
      g = sdk.createRateGovernor({
        clock: o.clock,
        seeds: manifest.rateBuckets,
        ...(o.governorStore !== undefined ? { store: o.governorStore } : {}),
      });
      governors.set(key, g);
    }
    return g;
  }

  async function baseUrlFor(raw: string): Promise<URL> {
    const now = o.clock.now().getTime();
    const cached = baseUrls.get(raw);
    // Reused for less than the TTL only; an expired entry is dropped first, so a failed re-check fails closed.
    if (cached !== undefined && now - cached.validatedAt < BASE_URL_REVALIDATE_TTL_MS) return cached.url;
    baseUrls.delete(raw);
    // Only successes are cached: a DNS failure or a refused address is checked again on the next use. The address is
    // not pinned: the transport resolves the host again for each request, so a rebind inside the TTL window (or
    // between this check and the request) is not seen (residual TOCTOU, docs/security.md).
    const url = await sdk.validateBaseUrl(raw, { allowPrivateNetwork: o.allowPrivateNetwork });
    baseUrls.set(raw, { url, validatedAt: now });
    return url;
  }

  async function depsFor(target: ProviderTarget, handle: CredentialHandle, signal: AbortSignal): Promise<ProviderDeps> {
    signal.throwIfAborted();
    const factory = factoryForInstance(o.registry, target.provider, target.instanceBaseUrl);
    const manifest = factory.manifest;
    const baseUrl = await baseUrlFor(target.instanceBaseUrl);
    const docs = factory.graphqlDocuments !== undefined ? { graphqlDocuments: factory.graphqlDocuments } : {};
    const sink = o.audit;
    const audit = sink !== undefined ? { audit: (e: OutboundAuditEntry) => sink(e, { provider: target.provider, connectionId: target.id }) } : {};
    const guarded = (categories: readonly AllowedRouteCategory[]) =>
      sdk.createGuardedHttpClient({ manifest, baseUrl, categories, inner: inner(), ...docs, ...audit });
    return {
      http: guarded(READ_CATEGORIES),
      authHttp: guarded(AUTH_CATEGORIES),
      governor: governorFor(manifest, target.instanceBaseUrl),
      credentials: handle,
      clock: o.clock,
      logger: o.logger.child({ provider: target.provider, connectionId: target.id }),
      baseUrl: target.instanceBaseUrl,
    };
  }

  async function adapterFor(target: ProviderTarget, handle: CredentialHandle, signal: AbortSignal): Promise<ProviderAdapter> {
    const deps = await depsFor(target, handle, signal);
    return factoryForInstance(o.registry, target.provider, target.instanceBaseUrl).create(deps, {
      connectionId: target.id,
      instanceBaseUrl: target.instanceBaseUrl,
      authMethodId: target.authMethodId,
      ...(target.externalAccountId !== undefined ? { externalAccountId: target.externalAccountId } : {}),
      ...(target.credentialScopeKey !== undefined ? { credentialScopeKey: target.credentialScopeKey } : {}),
    });
  }

  return {
    async providerDeps(connectionId, signal) {
      const conn = o.connections.get(connectionId);
      if (conn === undefined) throw new Error('connection not found');
      return depsFor(conn, await o.credentials.forConnection(connectionId, signal), signal);
    },
    adapterFor,
    async authFor(target, signal) {
      return (await adapterFor(target, noCredentials(target.id), signal)).auth;
    },
  };
}
