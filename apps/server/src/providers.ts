// The one place that names concrete providers (rule R12): a static map of loaders, so a provider package is imported
// only when ODW_PROVIDERS enables it.
import { createProviderRegistry, type ProviderFactory, type ProviderRegistry } from '@odw/provider-sdk';

/** OAuth app values for one provider (ODW_<ID>_CLIENT_ID / ODW_<ID>_CLIENT_SECRET). */
export interface ProviderClientConfig {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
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
};

export const DEFAULT_PROVIDER_IDS: readonly string[] = ['github', 'bitbucket'];

export class UnknownProviderError extends Error {
  override readonly name = 'UnknownProviderError';
  constructor(readonly providerId: string) {
    super(`unknown provider "${providerId}" in ODW_PROVIDERS (known: ${Object.keys(PROVIDER_LOADERS).join(', ')})`);
  }
}

/** `ODW_<ID>_<SUFFIX>`, with the id upper-cased and any non-alphanumeric character replaced by `_`. */
export function providerEnvName(id: string, suffix: 'CLIENT_ID' | 'CLIENT_SECRET'): string {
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

/** Imports and registers every enabled provider. An unknown id is a startup error. */
export async function loadProviderRegistry(o: LoadProviderRegistryOptions, deps: LoadProviderRegistryDeps = {}): Promise<ProviderRegistry> {
  const loaders = deps.loaders ?? PROVIDER_LOADERS;
  const registry = (deps.createRegistry ?? createProviderRegistry)();
  for (const id of o.ids) {
    const load = Object.hasOwn(loaders, id) ? loaders[id] : undefined;
    if (load === undefined) throw new UnknownProviderError(id);
    const build = await load();
    registry.register(build(o.clients[id] ?? {}));
  }
  return registry;
}

const blank = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v.trim());

/** Client id and secret of every provider in `ids`, read from `env`. */
export function providerClientsFromEnv(ids: readonly string[], env: NodeJS.ProcessEnv): Record<string, ProviderClientConfig> {
  return Object.fromEntries(
    ids.map((id) => [id, { clientId: blank(env[providerEnvName(id, 'CLIENT_ID')]), clientSecret: blank(env[providerEnvName(id, 'CLIENT_SECRET')]) }]),
  );
}

/** ODW_PROVIDERS and the client values from `env` -> a registry with every enabled provider. */
export async function loadProviders(env: NodeJS.ProcessEnv, deps: LoadProviderRegistryDeps = {}): Promise<ProviderRegistry> {
  const ids = parseProviderIds(env['ODW_PROVIDERS'], deps.loaders);
  return loadProviderRegistry({ ids, clients: providerClientsFromEnv(ids, env) }, deps);
}
