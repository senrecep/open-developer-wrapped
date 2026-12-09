// The one place that names concrete providers (rule R12): a static map of loaders, so a provider package is imported
// only when ODW_PROVIDERS enables it.
import type { BetterAuthOptions } from 'better-auth';
import { ProviderFailure, createProviderRegistry, validateProviderFactory, type HttpClient, type ProviderFactory, type ProviderRegistry } from '@odw/provider-sdk';
import {
  findInstance,
  instanceLabelOf,
  instanceRootKey,
  instancesOf,
  type InstanceRegistry,
  type ProviderInstance,
} from './connections/instances.js';

/**
 * Per-provider server settings: the OAuth app values (ODW_<ID>_CLIENT_ID / ODW_<ID>_CLIENT_SECRET) and, for a
 * provider that can run self-managed, the instance root URL (ODW_<ID>_BASE_URL; absent: the provider's cloud
 * default) and the roots of further instances (ODW_<ID>_EXTRA_BASE_URLS, P8-A31).
 */
export interface ProviderClientConfig {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  baseUrl?: string | undefined;
  /** Extra instance roots, in the order listed. Each is built without the OAuth app values (token methods only). */
  extraBaseUrls?: readonly string[] | undefined;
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
 * Display names of the built-in providers for server-rendered surfaces (share card raster and embeds). Mirrors
 * PROVIDER_NAMES in apps/web/src/capability-presentation; both are pinned by tests, so a rename lands in both.
 */
const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = { github: 'GitHub', bitbucket: 'Bitbucket', gitlab: 'GitLab' };

/** "self_hosted-x" → "Self hosted x"; the fallback for an id without a display name (same rule as the web app). */
function humanizeProviderId(id: string): string {
  const text = id.replace(/[_-]+/g, ' ').trim();
  return text === '' ? 'Unknown' : text.charAt(0).toUpperCase() + text.slice(1);
}

/** Display name of a provider id: the built-in name, else the humanized id. */
export function providerDisplayLabel(id: string): string {
  return Object.hasOwn(PROVIDER_DISPLAY_NAMES, id) ? (PROVIDER_DISPLAY_NAMES[id] ?? humanizeProviderId(id)) : humanizeProviderId(id);
}

/**
 * Providers with a self-managed edition (GitHub Enterprise Server, GitLab self-managed): only these read
 * ODW_<ID>_BASE_URL. Bitbucket Cloud has no such edition, so ODW_BITBUCKET_BASE_URL is never read.
 */
export const SELF_MANAGED_CAPABLE: ReadonlySet<string> = new Set(['github', 'gitlab']);

export type ProviderEnvSuffix = 'CLIENT_ID' | 'CLIENT_SECRET' | 'BASE_URL' | 'EXTRA_BASE_URLS';

/** Most extra instances one provider may list in ODW_<ID>_EXTRA_BASE_URLS. */
export const MAX_EXTRA_INSTANCES = 16;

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

/**
 * True when a connection stored against `connInstanceBaseUrl` no longer belongs to the instance a provider is
 * configured for (`configured`, its `manifest.defaultBaseUrl`). No configured instance means nothing to compare
 * (false); an unparsable configured URL never matches (true).
 */
function instanceDiffers(configured: string | undefined, connInstanceBaseUrl: string): boolean {
  if (configured === undefined) return false;
  const key = instanceRootKey(configured);
  return key === null || instanceRootKey(connInstanceBaseUrl) !== key;
}

/**
 * Pins every connection to the instance the provider is configured for. A connection stores the instance root it was
 * created against; if ODW_<ID>_BASE_URL has since changed, the provider's token, revoke and authorize routes point at
 * the new host, which never issued (and must never receive) the connection's credentials. Such a connection gets no
 * adapter and no auth strategy: building one fails with a non-refreshable AuthExpired, so sync marks it needs_reauth,
 * a refresh never runs and disconnect deletes the credentials without a revoke request (see
 * {@link connectionInstanceChanged}). Reconnecting creates a new connection against the configured instance.
 */
export function pinConfiguredInstance(factory: ProviderFactory): ProviderFactory {
  const configured = factory.manifest.defaultBaseUrl;
  if (configured === undefined) return factory;
  return {
    ...factory,
    create(deps, conn) {
      if (instanceDiffers(configured, conn.instanceBaseUrl)) {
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

/**
 * True when `conn` was created against an instance its provider is no longer configured for (the same comparison as
 * {@link pinConfiguredInstance}): with an {@link InstanceRegistry}, none of the provider's configured instances (the
 * primary or an extra one) has the connection's root; with a plain registry, the primary's root differs. Disconnect
 * uses it to skip the revoke request, which would otherwise carry the connection's credentials to another host. A
 * provider that is not registered, or has no configured instance, gives false.
 */
export function connectionInstanceChanged(registry: Pick<ProviderRegistry, 'list'>, conn: { provider: string; instanceBaseUrl: string }): boolean {
  const manifest = registry.list().find((m) => m.id === conn.provider);
  if (manifest === undefined) return false;
  const list = instancesOf(registry as ProviderRegistry, conn.provider);
  if (list !== undefined && list.length > 0) return findInstance(list, conn.instanceBaseUrl) === undefined;
  return instanceDiffers(manifest.defaultBaseUrl, conn.instanceBaseUrl);
}

/**
 * The provider's registered factory when it serves several instances: the primary's manifest and GraphQL documents
 * (what `registry.get(id).manifest` readers expect), and a `create` that builds the adapter with the factory of the
 * instance the connection was created against. A connection of no configured instance gets the non-refreshable
 * AuthExpired of {@link pinConfiguredInstance}.
 */
function routeInstances(instances: readonly ProviderInstance[]): ProviderFactory {
  const primary = instances[0]!;
  return {
    ...primary.factory,
    create(deps, conn) {
      const instance = findInstance(instances, conn.instanceBaseUrl);
      if (instance === undefined) {
        deps.logger.warn(
          { event: 'connection.instance_changed', provider: primary.factory.manifest.id },
          'no configured provider instance matches the one this connection was created against; reconnect required',
        );
        throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      }
      return instance.factory.create(deps, conn);
    },
  };
}

/**
 * A provider factory refused its configuration at startup (P7-CFG-1), e.g. ODW_GITLAB_BASE_URL ending in `/api/v4`.
 * Declared here rather than in config.ts, which imports this module. The message names the variable and never echoes
 * its value. main.ts and the CLI report it like a ConfigError.
 */
export class ProviderConfigError extends Error {
  override readonly name = 'ProviderConfigError';
  constructor(
    readonly providerId: string,
    message: string,
  ) {
    super(message);
  }
}

/** Builds one provider; a TypeError from the factory for a configured base URL becomes a {@link ProviderConfigError}. */
function buildProvider(id: string, build: ProviderBuilder, client: ProviderClientConfig, variable: 'BASE_URL' | 'EXTRA_BASE_URLS' = 'BASE_URL'): ProviderFactory {
  try {
    return build(client);
  } catch (err) {
    if (!(err instanceof TypeError) || client.baseUrl === undefined) throw err;
    const name = providerEnvName(id, variable);
    // Provider messages describe the problem without the value; strip it anyway, it is operator input.
    const reason = client.baseUrl === '' ? err.message : err.message.split(client.baseUrl).join('<value>');
    throw new ProviderConfigError(id, `${name} is not accepted by the ${id} provider: ${reason}`);
  }
}

/**
 * The instances of one provider, primary first: the factory for ODW_<ID>_BASE_URL (with the OAuth app values) and one
 * factory per ODW_<ID>_EXTRA_BASE_URLS entry (without them). Each is pinned to its own root. Two entries that name
 * the same instance once the provider has normalized them (`https://github.com` and the cloud default
 * `https://api.github.com` are one instance) are a {@link ProviderConfigError}. Every factory passes the provider
 * SDK's registry checks ({@link validateProviderFactory}) before it is used.
 */
function buildInstances(id: string, build: ProviderBuilder, client: ProviderClientConfig): ProviderInstance[] {
  const { extraBaseUrls, ...primaryClient } = client;
  const out: ProviderInstance[] = [];
  const add = (factory: ProviderFactory, primary: boolean) => {
    // The registry validates only the factory it is given (the primary's manifest and GraphQL documents, see
    // routeInstances); an extra instance's factory is used directly, so it gets the same checks here (P8-A33).
    validateProviderFactory(factory);
    const baseUrl = factory.manifest.defaultBaseUrl;
    if (baseUrl === undefined) return;
    if (findInstance(out, baseUrl) !== undefined) {
      throw new ProviderConfigError(
        id,
        `${providerEnvName(id, 'EXTRA_BASE_URLS')} names an instance twice, or the one ${providerEnvName(id, 'BASE_URL')} already selects (the cloud default when it is unset)`,
      );
    }
    out.push({ baseUrl, label: instanceLabelOf(factory.manifest), primary, oauth: primary, factory: pinConfiguredInstance(factory) });
  };
  add(buildProvider(id, build, primaryClient), true);
  for (const baseUrl of extraBaseUrls ?? []) add(buildProvider(id, build, { baseUrl }, 'EXTRA_BASE_URLS'), false);
  return out;
}

/**
 * Imports and registers every enabled provider with all its configured instances. An unknown id is a startup error,
 * and so is a base URL the provider factory refuses or an instance listed twice ({@link ProviderConfigError}).
 */
export async function loadProviderRegistry(o: LoadProviderRegistryOptions, deps: LoadProviderRegistryDeps = {}): Promise<InstanceRegistry> {
  const loaders = deps.loaders ?? PROVIDER_LOADERS;
  const registry = (deps.createRegistry ?? createProviderRegistry)();
  const byProvider = new Map<string, readonly ProviderInstance[]>();
  for (const id of o.ids) {
    const load = Object.hasOwn(loaders, id) ? loaders[id] : undefined;
    if (load === undefined) throw new UnknownProviderError(id);
    const build = await load();
    const client = o.clients[id] ?? {};
    const instances = buildInstances(id, build, client);
    if (instances.length === 0) {
      // A manifest without a base URL: nothing to route by, so the provider keeps its single factory.
      registry.register(pinConfiguredInstance(buildProvider(id, build, client)));
      continue;
    }
    registry.register(routeInstances(instances));
    byProvider.set(instances[0]!.factory.manifest.id, instances);
  }
  return {
    register: (factory) => registry.register(factory),
    get: (id) => registry.get(id),
    list: () => registry.list(),
    instances: (provider) => byProvider.get(provider) ?? [],
  };
}

const blank = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v.trim());

/** ODW_<ID>_EXTRA_BASE_URLS split on commas, entries trimmed, blanks dropped; undefined when none is listed. */
export function splitExtraBaseUrls(raw: string | undefined): string[] | undefined {
  const list = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return list.length > 0 ? list : undefined;
}

/**
 * Client id and secret of every provider in `ids`, read from `env`, plus, for a {@link SELF_MANAGED_CAPABLE}
 * provider, the base URL when ODW_<ID>_BASE_URL is set and the extra instance roots when ODW_<ID>_EXTRA_BASE_URLS
 * lists any (the keys are absent otherwise). URLs are returned as written (trimmed); config.ts validates them.
 */
export function providerClientsFromEnv(ids: readonly string[], env: NodeJS.ProcessEnv): Record<string, ProviderClientConfig> {
  return Object.fromEntries(
    ids.map((id) => {
      const selfManaged = SELF_MANAGED_CAPABLE.has(id);
      const baseUrl = selfManaged ? blank(env[providerEnvName(id, 'BASE_URL')]) : undefined;
      const extraBaseUrls = selfManaged ? splitExtraBaseUrls(env[providerEnvName(id, 'EXTRA_BASE_URLS')]) : undefined;
      const client: ProviderClientConfig = {
        clientId: blank(env[providerEnvName(id, 'CLIENT_ID')]),
        clientSecret: blank(env[providerEnvName(id, 'CLIENT_SECRET')]),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(extraBaseUrls !== undefined ? { extraBaseUrls } : {}),
      };
      return [id, client];
    }),
  );
}

/** ODW_PROVIDERS and the client values from `env` -> a registry with every enabled provider. */
export async function loadProviders(env: NodeJS.ProcessEnv, deps: LoadProviderRegistryDeps = {}): Promise<InstanceRegistry> {
  const ids = parseProviderIds(env['ODW_PROVIDERS'], deps.loaders);
  return loadProviderRegistry({ ids, clients: providerClientsFromEnv(ids, env) }, deps);
}

// ---------- Sign-in providers (P1.5-e) ----------
//
// Public sign-in through a code host ("hosted fast lane"). Separate OAuth apps from the deep-lane connections above:
// their client values live in ODW_<ID>_LOGIN_CLIENT_ID / ODW_<ID>_LOGIN_CLIENT_SECRET, and a provider is registered
// with Better Auth only when both are set. No env, no provider: a self-host instance never offers OAuth sign-in.

export const LOGIN_PROVIDER_IDS = ['github', 'gitlab'] as const;
export type LoginProviderId = (typeof LOGIN_PROVIDER_IDS)[number];

export interface LoginProviderClient {
  id: LoginProviderId;
  clientId: string;
  clientSecret: string;
}

export function loginProviderEnvName(id: LoginProviderId, suffix: 'LOGIN_CLIENT_ID' | 'LOGIN_CLIENT_SECRET'): string {
  return `ODW_${id.toUpperCase()}_${suffix}`;
}

/** Sign-in providers whose client id and secret are both set, plus a warning per half-configured one. */
export function loginProvidersFromEnv(env: NodeJS.ProcessEnv): { clients: LoginProviderClient[]; warnings: string[] } {
  const clients: LoginProviderClient[] = [];
  const warnings: string[] = [];
  for (const id of LOGIN_PROVIDER_IDS) {
    const clientId = blank(env[loginProviderEnvName(id, 'LOGIN_CLIENT_ID')]);
    const clientSecret = blank(env[loginProviderEnvName(id, 'LOGIN_CLIENT_SECRET')]);
    if (clientId !== undefined && clientSecret !== undefined) clients.push({ id, clientId, clientSecret });
    else if (clientId !== undefined || clientSecret !== undefined) {
      warnings.push(
        `${loginProviderEnvName(id, 'LOGIN_CLIENT_ID')} and ${loginProviderEnvName(id, 'LOGIN_CLIENT_SECRET')} must both be set: OAuth sign-in with ${providerDisplayLabel(id)} stays off`,
      );
    }
  }
  return { clients, warnings };
}

/** Reserved TLD (RFC 2606): an address no mailbox and no other account can ever have. */
export const SYNTHETIC_EMAIL_DOMAIN = 'oauth.odw.invalid';

/**
 * The email stored for an OAuth sign-in: derived from the provider's stable numeric account id, never the provider
 * email. Better Auth looks users up by email, so a provider email equal to the owner's (or any user's) would otherwise
 * reach that account; a synthetic address keeps every OAuth identity its own user, needs no email scope and works
 * when the profile hides its email. Marked unverified, so nothing treats it as a reachable address.
 */
export function syntheticLoginEmail(id: LoginProviderId, accountId: string | number): string {
  return `${id}-${String(accountId)}@${SYNTHETIC_EMAIL_DOMAIN}`;
}

export type SocialProvidersConfig = NonNullable<BetterAuthOptions['socialProviders']>;

/**
 * Better Auth `socialProviders` for the configured sign-in providers. Scopes are the minimum to read the profile:
 * `read:user` on GitHub (default scopes off, so no email scope), `read_user openid profile` on gitlab.com.
 * `signUp: false` (ODW_PUBLIC_SIGNUP=off) refuses new users even when the client asks for sign-up; existing users
 * still sign in. The avatar URL and the provider email are not stored.
 */
export function socialProvidersConfig(clients: readonly LoginProviderClient[], o: { signUp: boolean }): SocialProvidersConfig {
  const out: SocialProvidersConfig = {};
  for (const c of clients) {
    const common = { clientId: c.clientId, clientSecret: c.clientSecret, disableDefaultScope: true, disableSignUp: !o.signUp };
    if (c.id === 'github') {
      out.github = {
        ...common,
        scope: ['read:user'],
        mapProfileToUser: (p) => ({ email: syntheticLoginEmail('github', p.id), emailVerified: false, name: p.name || p.login, image: undefined }),
      };
    } else {
      out.gitlab = {
        ...common,
        issuer: 'https://gitlab.com',
        scope: ['read_user', 'openid', 'profile'],
        mapProfileToUser: (p) => ({ email: syntheticLoginEmail('gitlab', p.id), emailVerified: false, name: p.name || p.username, image: undefined }),
      };
    }
  }
  return out;
}

// ---------- Bitbucket Cloud sign-in (P4, ODW_PUBLIC_LOOKUP=on with ODW_BITBUCKET_LOOKUP=on only) ----------
//
// Bitbucket has no OpenID Connect and no Better Auth built-in, so it goes through Better Auth's generic OAuth plugin,
// which registers it as one more social provider: the same `/sign-in/social` start (body allow-list, setup gate,
// state row and cookie), the same `/callback/:id` endpoint, the same account hooks (sealed tokens, no owner, no
// implicit linking). Its consumer values are ODW_BITBUCKET_LOGIN_CLIENT_ID/_SECRET, read by loadLookupConfig.

export type GenericOAuthProviderConfig = import('better-auth/plugins/generic-oauth').GenericOAuthConfig;

/** Synthetic address of a Bitbucket sign-in: the account UUID without braces (see {@link syntheticLoginEmail}). */
export function syntheticBitbucketEmail(uuid: string): string {
  return `bitbucket-${uuid.replace(/[{}]/g, '')}@${SYNTHETIC_EMAIL_DOMAIN}`;
}

/**
 * The generic OAuth configuration of Bitbucket Cloud sign-in. No `scope` parameter is sent: a Bitbucket consumer's
 * permissions are fixed on the consumer itself (Account, Repositories and Pull requests, read). The profile is read
 * from `/2.0/user` only after the token's reported scopes are checked against exactly those three, so a consumer
 * configured wider is refused at sign-in (no account row, no stored token). PKCE and HTTP Basic client
 * authentication at the token endpoint. The account id is the canonical account UUID, which never changes on rename.
 */
export async function bitbucketSignInConfig(o: { clientId: string; clientSecret: string; signUp: boolean; http: HttpClient }): Promise<GenericOAuthProviderConfig> {
  const bb = await import('@odw/provider-bitbucket');
  return {
    providerId: bb.LOOKUP_PROVIDER.provider,
    name: providerDisplayLabel(bb.LOOKUP_PROVIDER.provider),
    clientId: o.clientId,
    clientSecret: o.clientSecret,
    authorizationUrl: bb.SIGN_IN_ENDPOINTS.authorizationUrl,
    tokenUrl: bb.SIGN_IN_ENDPOINTS.tokenUrl,
    scopes: [],
    pkce: true,
    authentication: 'basic',
    disableSignUp: !o.signUp,
    async getUserInfo(tokens) {
      const token = tokens.accessToken;
      if (token === undefined || token === '') return null;
      let r: Awaited<ReturnType<typeof bb.fetchSignInProfile>>;
      try {
        r = await bb.fetchSignInProfile({ http: o.http, token, allowedScopes: bb.OWN_TOKEN_SCOPES, now: new Date(), signal: AbortSignal.timeout(15_000) });
      } catch {
        return null;
      }
      if (r.kind !== 'ok') return null;
      return { id: r.uuid, name: r.login, email: syntheticBitbucketEmail(r.uuid), emailVerified: false, image: undefined };
    },
  };
}

// ---------- Refresh of expiring sign-in tokens (F2) ----------
//
// GitLab and Bitbucket sign-in access tokens expire after about two hours; GitHub's OAuth app tokens do not expire
// and are only read. connections/login-tokens.ts `createLoginTokenSource` refreshes with these clients before an
// own-token read; the client values are the sign-in's own (ODW_GITLAB_LOGIN_CLIENT_*, ODW_BITBUCKET_LOGIN_CLIENT_*).

/** One provider's refresh client (connections/login-tokens.ts `LoginTokenRefreshClient`, declared here without an import). */
export interface LoginTokenRefreshClientConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  authentication: 'basic' | 'post';
  extraValidityMs?: number;
  allowedScopes?: readonly string[];
}

/**
 * The token-endpoint clients of the sign-in providers whose access tokens expire, by provider id. GitLab sends its
 * client in the form body (as its sign-in does), Bitbucket with HTTP Basic. A Bitbucket report job runs for up to
 * `bitbucketJobMs` after the token is read, so its token must stay valid that long; a refreshed token reporting any
 * scope beyond the sign-in's own is refused (never stored).
 */
export async function loginTokenRefreshClients(o: {
  loginProviders: readonly LoginProviderClient[];
  bitbucket?: { clientId: string; clientSecret: string } | undefined;
  bitbucketJobMs: number;
}): Promise<Record<string, LoginTokenRefreshClientConfig>> {
  const out: Record<string, LoginTokenRefreshClientConfig> = {};
  const gitlab = o.loginProviders.find((c) => c.id === 'gitlab');
  if (gitlab !== undefined) {
    const gl = await import('@odw/provider-gitlab');
    out[gl.LOOKUP_PROVIDER.provider] = {
      tokenUrl: 'https://gitlab.com/oauth/token',
      clientId: gitlab.clientId,
      clientSecret: gitlab.clientSecret,
      authentication: 'post',
      allowedScopes: gl.OWN_TOKEN_SCOPES,
    };
  }
  if (o.bitbucket !== undefined) {
    const bb = await import('@odw/provider-bitbucket');
    out[bb.LOOKUP_PROVIDER.provider] = {
      tokenUrl: bb.SIGN_IN_ENDPOINTS.tokenUrl,
      clientId: o.bitbucket.clientId,
      clientSecret: o.bitbucket.clientSecret,
      authentication: 'basic',
      extraValidityMs: o.bitbucketJobMs,
      allowedScopes: bb.OWN_TOKEN_SCOPES,
    };
  }
  return out;
}
