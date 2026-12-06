// Builds the ProviderDeps every adapter receives (report §9.4, §9.5): the guarded HTTP clients, one process-wide rate
// governor per provider, the credential handle, the clock and a redacting logger.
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
  validateBaseUrl(raw: string, o: { allowPrivateNetwork: boolean }): Promise<URL>;
}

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
  /** Outbound audit log (report §11.6): called once per provider request with the connection it was made for. */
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
  const governors = new Map<ProviderId, RateGovernor>();
  const baseUrls = new Map<string, URL>();

  function governorFor(manifest: ProviderManifest): RateGovernor {
    let g = governors.get(manifest.id);
    if (g === undefined) {
      g = sdk.createRateGovernor({
        clock: o.clock,
        seeds: manifest.rateBuckets,
        ...(o.governorStore !== undefined ? { store: o.governorStore } : {}),
      });
      governors.set(manifest.id, g);
    }
    return g;
  }

  async function baseUrlFor(raw: string): Promise<URL> {
    const cached = baseUrls.get(raw);
    if (cached !== undefined) return cached;
    // Only successes are cached: a DNS failure is retried on the next use.
    const url = await sdk.validateBaseUrl(raw, { allowPrivateNetwork: o.allowPrivateNetwork });
    baseUrls.set(raw, url);
    return url;
  }

  async function depsFor(target: ProviderTarget, handle: CredentialHandle, signal: AbortSignal): Promise<ProviderDeps> {
    signal.throwIfAborted();
    const factory = o.registry.get(target.provider);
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
      governor: governorFor(manifest),
      credentials: handle,
      clock: o.clock,
      logger: o.logger.child({ provider: target.provider, connectionId: target.id }),
      baseUrl: target.instanceBaseUrl,
    };
  }

  async function adapterFor(target: ProviderTarget, handle: CredentialHandle, signal: AbortSignal): Promise<ProviderAdapter> {
    const deps = await depsFor(target, handle, signal);
    return o.registry.get(target.provider).create(deps, {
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
