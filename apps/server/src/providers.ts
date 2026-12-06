// The one place that names concrete providers (rule R12): a static map of loaders, so a provider package is imported
// only when ODW_PROVIDERS enables it.
import { ProviderFailure, createProviderRegistry, type ProviderFactory, type ProviderRegistry } from '@odw/provider-sdk';

/**
 * Per-provider server settings: the OAuth app values (ODW_<ID>_CLIENT_ID / ODW_<ID>_CLIENT_SECRET) and, for a
 * provider that can run self-managed, the instance root URL (ODW_<ID>_BASE_URL; absent: the provider's cloud
 * default).
 */
export interface ProviderClientConfig {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  baseUrl?: string | undefined;
}

export type ProviderBuilder = (client: ProviderClientConfig) => ProviderFactory;
export type ProviderLoaders = Readonly<Record<string, () => Promise<ProviderBuilder>>>;

export const PROVIDER_LOADERS: ProviderLoaders = {
  github: async () => {
    const { createGithubProvider } = await import('@odw/provider-github');
    return (c) =>
      createGithubProvider({
        ...(c.clientId !== undefined ? { appClientId: c.clientId } : {}),
        ...(c.clientSecret !== undefined ? { appClientSecret: c.clientSecret } : {}),
        ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
      });
  },
  bitbucket: async () => {
    const { createBitbucketProvider } = await import('@odw/provider-bitbucket');
    return (c) =>
      createBitbucketProvider({
        ...(c.clientId !== undefined ? { oauthClientId: c.clientId } : {}),
        ...(c.clientSecret !== undefined ? { oauthClientSecret: c.clientSecret } : {}),
      });
  },
  gitlab: async () => {
    const { createGitlabProvider } = await import('@odw/provider-gitlab');
    return (c) =>
      createGitlabProvider({
        ...(c.clientId !== undefined ? { oauthClientId: c.clientId } : {}),
        ...(c.clientSecret !== undefined ? { oauthClientSecret: c.clientSecret } : {}),
        ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
      });
  },
};

export const DEFAULT_PROVIDER_IDS: readonly string[] = ['github', 'bitbucket', 'gitlab'];

/**
 * Providers with a self-managed edition (GitHub Enterprise Server, GitLab self-managed): only these read
 * ODW_<ID>_BASE_URL. Bitbucket Cloud has no such edition, so ODW_BITBUCKET_BASE_URL is never read.
 */
export const SELF_MANAGED_CAPABLE: ReadonlySet<string> = new Set(['github', 'gitlab']);

export type ProviderEnvSuffix = 'CLIENT_ID' | 'CLIENT_SECRET' | 'BASE_URL';

export class UnknownProviderError extends Error {
  override readonly name = 'UnknownProviderError';
  constructor(readonly providerId: string) {
    super(`unknown provider "${providerId}" in ODW_PROVIDERS (known: ${Object.keys(PROVIDER_LOADERS).join(', ')})`);
  }
}

/** `ODW_<ID>_<SUFFIX>`, with the id upper-cased and any non-alphanumeric character replaced by `_`. */
export function providerEnvName(id: string, suffix: ProviderEnvSuffix): string {
  return `ODW_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${suffix}`;
}

/**
 * Parses ODW_PROVIDERS (comma list; empty or absent: the defaults). Throws {@link UnknownProviderError} for an id
 * without a loader. Duplicates are dropped.
 */
export function parseProviderIds(raw: string | undefined, loaders: ProviderLoaders = PROVIDER_LOADERS): string[] {
  const ids = (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  const list = ids.length > 0 ? ids : [...DEFAULT_PROVIDER_IDS];
  for (const id of list) if (!Object.hasOwn(loaders, id)) throw new UnknownProviderError(id);
  return [...new Set(list)];
}

export interface LoadProviderRegistryOptions {
  ids: readonly string[];
  clients: Readonly<Record<string, ProviderClientConfig>>;
}

export interface LoadProviderRegistryDeps {
  loaders?: ProviderLoaders;
  createRegistry?: () => ProviderRegistry;
}

/** Origin and path of an instance root without trailing slashes (host lower-cased by URL), or null if unparsable. */
function instanceRootKey(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Pins every connection to the instance the provider is configured for. A connection stores the instance root it was
 * created against; if ODW_<ID>_BASE_URL has since changed, the provider's token, revoke and authorize routes point at
 * the new host, which never issued (and must never receive) the connection's credentials. Such a connection gets no
 * adapter and no auth strategy: building one fails with a non-refreshable AuthExpired, so sync marks it needs_reauth,
 * a refresh never runs and disconnect deletes the credentials without a revoke request. Reconnecting creates a new
 * connection against the configured instance.
 */
export function pinConfiguredInstance(factory: ProviderFactory): ProviderFactory {
  const configured = factory.manifest.defaultBaseUrl;
  if (configured === undefined) return factory;
  const key = instanceRootKey(configured);
  return {
    ...factory,
    create(deps, conn) {
      if (key === null || instanceRootKey(conn.instanceBaseUrl) !== key) {
        deps.logger.warn(
          { event: 'connection.instance_changed', provider: factory.manifest.id },
          'the configured provider instance differs from the one this connection was created against; reconnect required',
        );
        throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      }
      return factory.create(deps, conn);
    },
  };
}

/** Imports and registers every enabled provider. An unknown id is a startup error. */
export async function loadProviderRegistry(o: LoadProviderRegistryOptions, deps: LoadProviderRegistryDeps = {}): Promise<ProviderRegistry> {
  const loaders = deps.loaders ?? PROVIDER_LOADERS;
  const registry = (deps.createRegistry ?? createProviderRegistry)();
  for (const id of o.ids) {
    const load = Object.hasOwn(loaders, id) ? loaders[id] : undefined;
    if (load === undefined) throw new UnknownProviderError(id);
    const build = await load();
    registry.register(pinConfiguredInstance(build(o.clients[id] ?? {})));
  }
  return registry;
}

const blank = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v.trim());

/**
 * Client id and secret of every provider in `ids`, read from `env`, plus the base URL of a
 * {@link SELF_MANAGED_CAPABLE} provider when ODW_<ID>_BASE_URL is set (the key is absent otherwise). The base URL
 * is returned as written (trimmed); config.ts validates it.
 */
export function providerClientsFromEnv(ids: readonly string[], env: NodeJS.ProcessEnv): Record<string, ProviderClientConfig> {
  return Object.fromEntries(
    ids.map((id) => {
      const baseUrl = SELF_MANAGED_CAPABLE.has(id) ? blank(env[providerEnvName(id, 'BASE_URL')]) : undefined;
      const client: ProviderClientConfig = {
        clientId: blank(env[providerEnvName(id, 'CLIENT_ID')]),
        clientSecret: blank(env[providerEnvName(id, 'CLIENT_SECRET')]),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
      };
      return [id, client];
    }),
  );
}

/** ODW_PROVIDERS and the client values from `env` -> a registry with every enabled provider. */
export async function loadProviders(env: NodeJS.ProcessEnv, deps: LoadProviderRegistryDeps = {}): Promise<ProviderRegistry> {
  const ids = parseProviderIds(env['ODW_PROVIDERS'], deps.loaders);
  return loadProviderRegistry({ ids, clients: providerClientsFromEnv(ids, env) }, deps);
}
