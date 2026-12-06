// The provider instances a server serves (P8-A31): one primary instance per provider (ODW_<ID>_BASE_URL, or the
// cloud default) and, for GitHub and GitLab, any extra instances an operator lists in ODW_<ID>_EXTRA_BASE_URLS. Every
// instance has its own provider factory (its own manifest, route allow-list and GraphQL documents); a connection is
// served by the factory of the instance it was created against. Nothing here names a concrete provider (rule R12).
import type { ProviderFactory, ProviderManifest, ProviderRegistry } from '@odw/provider-sdk';

export interface ProviderInstance {
  /** The instance factory's `manifest.defaultBaseUrl`: the value stored on the connections created against it. */
  baseUrl: string;
  /** Host (and path, for a GitLab instance under a path) shown to users, e.g. `github.com` or `ghe.example.com`. */
  label: string;
  /** The ODW_<ID>_BASE_URL instance (or the cloud default). Exactly one per provider. */
  primary: boolean;
  /**
   * False for an extra instance: the OAuth app (ODW_<ID>_CLIENT_ID / ODW_<ID>_CLIENT_SECRET) is registered at the
   * primary instance only, so an extra instance is built without it and offers token methods only.
   */
  oauth: boolean;
  factory: ProviderFactory;
}

/** A registry that also knows every instance of each provider (providers.ts loadProviderRegistry builds one). */
export interface InstanceRegistry extends ProviderRegistry {
  /** The instances of `provider`, primary first; empty for an unknown provider. */
  instances(provider: string): readonly ProviderInstance[];
}

/** Origin and path of an instance root without trailing slashes (host lower-cased by URL), or null if unparsable. */
export function instanceRootKey(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** The instance a connection stored against `instanceBaseUrl` belongs to, or undefined. */
export function findInstance(list: readonly ProviderInstance[], instanceBaseUrl: string): ProviderInstance | undefined {
  const key = instanceRootKey(instanceBaseUrl);
  return key === null ? undefined : list.find((i) => instanceRootKey(i.baseUrl) === key);
}

/** The instances of `provider` when `registry` knows them; undefined for a plain registry (tests, single instance). */
export function instancesOf(registry: ProviderRegistry, provider: string): readonly ProviderInstance[] | undefined {
  const r = registry as Partial<InstanceRegistry>;
  return typeof r.instances === 'function' ? r.instances(provider) : undefined;
}

/**
 * The factory serving a connection stored against `instanceBaseUrl`: its instance's factory when the registry knows
 * it, otherwise the provider's registered factory (whose `create` refuses a connection of an unknown instance).
 */
export function factoryForInstance(registry: ProviderRegistry, provider: string, instanceBaseUrl: string): ProviderFactory {
  const list = instancesOf(registry, provider);
  const instance = list === undefined ? undefined : findInstance(list, instanceBaseUrl);
  return instance?.factory ?? registry.get(provider);
}

/**
 * What users see for an instance: the host of the sign-in origin when the API sits at a host root (`api.github.com`
 * reads as `github.com`), otherwise host and path of the instance root.
 */
export function instanceLabelOf(manifest: Pick<ProviderManifest, 'defaultBaseUrl' | 'authOrigin'>): string {
  const base = manifest.defaultBaseUrl;
  if (base === undefined) return '';
  const u = URL.parse(base);
  if (u === null) return '';
  const path = u.pathname.replace(/\/+$/, '');
  if (path === '' && manifest.authOrigin !== undefined) {
    const auth = URL.parse(manifest.authOrigin);
    if (auth !== null) return auth.host;
  }
  return u.host + path;
}

/**
 * The instances to show for `provider`: the registry's when it knows them, otherwise the registered factory as the
 * only (primary) instance, or none when its manifest names no base URL.
 */
export function listInstances(registry: ProviderRegistry, provider: string): readonly ProviderInstance[] {
  const list = instancesOf(registry, provider);
  if (list !== undefined && list.length > 0) return list;
  const factory = registry.get(provider);
  const baseUrl = factory.manifest.defaultBaseUrl;
  if (baseUrl === undefined) return [];
  return [{ baseUrl, label: instanceLabelOf(factory.manifest), primary: true, oauth: true, factory }];
}
