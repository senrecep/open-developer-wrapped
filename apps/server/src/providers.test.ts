// Provider loading. Loaders are replaced with the fake provider; the real provider packages are covered by the
// integration test, except for one pinConfiguredInstance check that loads the self-managed-capable providers.
import { asConnectionId } from '@odw/domain';
import { isProviderFailure, type ConnectionConfig, type ProviderFactory } from '@odw/provider-sdk';
import { createTestDeps, type TestDeps } from '@odw/provider-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { createFakeProvider } from './test-support/fake-provider.js';
import { FAKE_CLIENT_ID, FAKE_PROVIDER_ID } from './test-support/fixtures/provider.js';
import {
  DEFAULT_PROVIDER_IDS,
  pinConfiguredInstance,
  loadProviderRegistry,
  loadProviders,
  parseProviderIds,
  PROVIDER_LOADERS,
  providerClientsFromEnv,
  providerEnvName,
  SELF_MANAGED_CAPABLE,
  UnknownProviderError,
  type ProviderClientConfig,
  type ProviderLoaders,
} from './providers.js';

function fakeLoaders() {
  const received: ProviderClientConfig[] = [];
  let loads = 0;
  const loaders: ProviderLoaders = {
    [FAKE_PROVIDER_ID]: async () => {
      loads += 1;
      return (client) => {
        received.push(client);
        return createFakeProvider({ ...(client.clientId !== undefined ? { clientId: client.clientId } : {}), ...(client.clientSecret !== undefined ? { clientSecret: client.clientSecret } : {}) });
      };
    },
  };
  return { loaders, received, loads: () => loads };
}

// Ids are taken from the exported lists, never written out (R12).
const SELF_MANAGED = [...SELF_MANAGED_CAPABLE];
const [CLOUD_ONLY = ''] = DEFAULT_PROVIDER_IDS.filter((id) => !SELF_MANAGED_CAPABLE.has(id));

describe('built-in provider lists', () => {
  it('enables three providers by default, two of which can run self-managed', () => {
    expect(DEFAULT_PROVIDER_IDS).toHaveLength(3);
    expect(Object.keys(PROVIDER_LOADERS).sort()).toEqual([...DEFAULT_PROVIDER_IDS].sort());
    expect(SELF_MANAGED).toHaveLength(2);
    for (const id of SELF_MANAGED) expect(DEFAULT_PROVIDER_IDS).toContain(id);
    expect(CLOUD_ONLY).not.toBe('');
  });
});

describe('parseProviderIds', () => {
  it('defaults to the built-in providers, each of which has a loader', () => {
    expect(parseProviderIds(undefined)).toEqual([...DEFAULT_PROVIDER_IDS]);
    expect(parseProviderIds(' , ')).toEqual([...DEFAULT_PROVIDER_IDS]);
    for (const id of DEFAULT_PROVIDER_IDS) expect(Object.hasOwn(PROVIDER_LOADERS, id)).toBe(true);
  });

  it('trims, lower-cases and dedupes', () => {
    const { loaders } = fakeLoaders();
    expect(parseProviderIds(` ${FAKE_PROVIDER_ID.toUpperCase()},${FAKE_PROVIDER_ID} ,`, loaders)).toEqual([FAKE_PROVIDER_ID]);
  });

  it('refuses an id without a loader, including inherited object keys', () => {
    const { loaders } = fakeLoaders();
    expect(() => parseProviderIds(`${FAKE_PROVIDER_ID},nosuchforge`, loaders)).toThrow(UnknownProviderError);
    expect(() => parseProviderIds('constructor', loaders)).toThrow(UnknownProviderError);
    expect(() => parseProviderIds('__proto__', loaders)).toThrow(UnknownProviderError);
    expect(() => parseProviderIds('nosuchforge', loaders)).toThrow('unknown provider "nosuchforge"');
  });
});

describe('providerEnvName', () => {
  it('upper-cases the id and replaces other characters with underscores', () => {
    expect(providerEnvName('acme', 'CLIENT_ID')).toBe('ODW_ACME_CLIENT_ID');
    expect(providerEnvName('my-forge.v2', 'CLIENT_SECRET')).toBe('ODW_MY_FORGE_V2_CLIENT_SECRET');
    expect(providerEnvName('acme', 'BASE_URL')).toBe('ODW_ACME_BASE_URL');
  });
});

describe('providerClientsFromEnv', () => {
  it('reads trimmed client values per provider and treats blanks as unset', () => {
    const env = { [providerEnvName('acme', 'CLIENT_ID')]: ' id-1 ', [providerEnvName('acme', 'CLIENT_SECRET')]: '   ', [providerEnvName('other', 'CLIENT_SECRET')]: 's-2' };
    expect(providerClientsFromEnv(['acme', 'other', 'none'], env)).toEqual({
      acme: { clientId: 'id-1', clientSecret: undefined },
      other: { clientId: undefined, clientSecret: 's-2' },
      none: { clientId: undefined, clientSecret: undefined },
    });
  });

  it('reads ODW_<ID>_BASE_URL (trimmed) only for self-managed-capable providers', () => {
    const env: NodeJS.ProcessEnv = {};
    SELF_MANAGED.forEach((id, i) => {
      env[providerEnvName(id, 'BASE_URL')] = ` https://forge-${i}.example.com `;
    });
    env[providerEnvName(CLOUD_ONLY, 'BASE_URL')] = 'https://cloud-only.example.com';
    env[providerEnvName('acme', 'BASE_URL')] = 'https://acme.example.com';
    const clients = providerClientsFromEnv([...SELF_MANAGED, CLOUD_ONLY, 'acme'], env);
    SELF_MANAGED.forEach((id, i) => {
      expect(clients[id]).toEqual({ clientId: undefined, clientSecret: undefined, baseUrl: `https://forge-${i}.example.com` });
    });
    // The cloud-only provider and an unknown id never get a baseUrl key, whatever the environment says.
    expect(clients[CLOUD_ONLY]).toEqual({ clientId: undefined, clientSecret: undefined });
    expect(Object.hasOwn(clients[CLOUD_ONLY] ?? {}, 'baseUrl')).toBe(false);
    expect(Object.hasOwn(clients['acme'] ?? {}, 'baseUrl')).toBe(false);
  });

  it('treats a blank base URL as unset', () => {
    const [id = ''] = SELF_MANAGED;
    const clients = providerClientsFromEnv([id], { [providerEnvName(id, 'BASE_URL')]: '   ' });
    expect(Object.hasOwn(clients[id] ?? {}, 'baseUrl')).toBe(false);
  });
});

describe('loadProviderRegistry', () => {
  it('loads and registers each enabled provider with its client values', async () => {
    const f = fakeLoaders();
    const registry = await loadProviderRegistry({ ids: [FAKE_PROVIDER_ID], clients: { [FAKE_PROVIDER_ID]: { clientId: FAKE_CLIENT_ID } } }, { loaders: f.loaders });
    expect(registry.list().map((m) => m.id)).toEqual([FAKE_PROVIDER_ID]);
    expect(f.received).toEqual([{ clientId: FAKE_CLIENT_ID }]);
    expect(f.loads()).toBe(1);
  });

  it('passes empty client values when none are configured, and loads nothing for an empty list', async () => {
    const f = fakeLoaders();
    await loadProviderRegistry({ ids: [FAKE_PROVIDER_ID], clients: {} }, { loaders: f.loaders });
    expect(f.received).toEqual([{}]);
    const none = fakeLoaders();
    expect((await loadProviderRegistry({ ids: [], clients: {} }, { loaders: none.loaders })).list()).toEqual([]);
    expect(none.loads()).toBe(0);
  });

  it('refuses an unknown id', async () => {
    const f = fakeLoaders();
    await expect(loadProviderRegistry({ ids: ['nosuchforge'], clients: {} }, { loaders: f.loaders })).rejects.toBeInstanceOf(UnknownProviderError);
  });

  it('propagates a loader failure (a provider package that cannot be imported)', async () => {
    const loaders: ProviderLoaders = {
      [FAKE_PROVIDER_ID]: async () => {
        throw new Error('module not found');
      },
    };
    await expect(loadProviderRegistry({ ids: [FAKE_PROVIDER_ID], clients: {} }, { loaders })).rejects.toThrow('module not found');
  });
});

describe('loadProviders', () => {
  it('reads ODW_PROVIDERS and the client values from the environment', async () => {
    const f = fakeLoaders();
    const env = { ODW_PROVIDERS: FAKE_PROVIDER_ID, [providerEnvName(FAKE_PROVIDER_ID, 'CLIENT_ID')]: FAKE_CLIENT_ID };
    const registry = await loadProviders(env, { loaders: f.loaders });
    expect(registry.list().map((m) => m.id)).toEqual([FAKE_PROVIDER_ID]);
    expect(f.received).toEqual([{ clientId: FAKE_CLIENT_ID, clientSecret: undefined }]);
  });

  it('hands the base URL to the builder of a self-managed-capable provider', async () => {
    const [id = ''] = SELF_MANAGED;
    const received: ProviderClientConfig[] = [];
    const loaders: ProviderLoaders = {
      [id]: async () => (client) => {
        received.push(client);
        return createFakeProvider({});
      },
    };
    await loadProviders({ ODW_PROVIDERS: id, [providerEnvName(id, 'BASE_URL')]: 'https://forge.example.com' }, { loaders });
    expect(received).toEqual([{ clientId: undefined, clientSecret: undefined, baseUrl: 'https://forge.example.com' }]);
  });

  it('refuses an unknown provider in ODW_PROVIDERS', async () => {
    const f = fakeLoaders();
    await expect(loadProviders({ ODW_PROVIDERS: 'nosuchforge' }, { loaders: f.loaders })).rejects.toBeInstanceOf(UnknownProviderError);
  });
});

describe('pinConfiguredInstance', () => {
  const token = { reveal: () => 'synthetic-pin-token' };

  function depsFor(factory: ProviderFactory, baseUrl: string): TestDeps {
    const [method] = factory.manifest.authMethods;
    return createTestDeps({ manifest: factory.manifest, baseUrl, credentials: { kind: 'token', authMethodId: method?.id ?? '', token } });
  }

  function connFor(factory: ProviderFactory, instanceBaseUrl: string): ConnectionConfig {
    return { connectionId: asConnectionId('conn-pin-1'), instanceBaseUrl, authMethodId: factory.manifest.authMethods[0]?.id ?? '' };
  }

  function expectReauth(fn: () => unknown): void {
    let thrown: unknown;
    try {
      fn();
    } catch (e) {
      thrown = e;
    }
    expect(isProviderFailure(thrown)).toBe(true);
    if (isProviderFailure(thrown)) expect(thrown.error).toEqual({ kind: 'AuthExpired', refreshable: false });
  }

  it('refuses to build an adapter for a connection created against another instance, and logs no URL or token', () => {
    const inner = createFakeProvider({});
    let built = 0;
    const pinned = pinConfiguredInstance({ ...inner, create: (deps, conn) => ((built += 1), inner.create(deps, conn)) });
    const configured = inner.manifest.defaultBaseUrl ?? '';
    const deps = depsFor(inner, 'https://old-forge.example.com');
    expectReauth(() => pinned.create(deps, connFor(inner, 'https://old-forge.example.com')));
    expect(built).toBe(0);
    expect(deps.logs).toEqual([{ level: 'warn', fields: { event: 'connection.instance_changed', provider: FAKE_PROVIDER_ID }, msg: expect.any(String) }]);
    expect(JSON.stringify(deps.logs)).not.toContain('old-forge');
    expect(JSON.stringify(deps.logs)).not.toContain('synthetic-pin-token');
    expect(deps.requests).toEqual([]);
    // Same host, other path: still another instance.
    expectReauth(() => pinned.create(depsFor(inner, configured), connFor(inner, `${configured}/other`)));
    expect(built).toBe(0);
  });

  it('builds the adapter when the stored root matches the configured one, ignoring a trailing slash and host case', () => {
    const inner = createFakeProvider({});
    let built = 0;
    const pinned = pinConfiguredInstance({ ...inner, create: (deps, conn) => ((built += 1), inner.create(deps, conn)) });
    const configured = inner.manifest.defaultBaseUrl ?? '';
    const u = new URL(configured);
    for (const stored of [configured, `${configured}/`, `${u.protocol}//${u.host.toUpperCase()}${u.pathname}`]) {
      const deps = depsFor(inner, configured);
      expect(pinned.create(deps, connFor(inner, stored))).toBeDefined();
      expect(deps.logs).toEqual([]);
    }
    expect(built).toBe(3);
    expect(pinned.manifest).toBe(inner.manifest);
  });

  it('leaves a provider without a default instance unchanged', () => {
    const inner = createFakeProvider({});
    const { defaultBaseUrl: _omitted, ...manifest } = inner.manifest;
    const factory: ProviderFactory = { ...inner, manifest };
    expect(pinConfiguredInstance(factory)).toBe(factory);
  });

  it('is applied by loadProviderRegistry to the built-in self-managed providers', async () => {
    const clients = Object.fromEntries(SELF_MANAGED.map((id, i) => [id, { baseUrl: `https://forge-${i}.example.com` }]));
    const registry = await loadProviderRegistry({ ids: SELF_MANAGED, clients });
    SELF_MANAGED.forEach((id, i) => {
      const factory = registry.get(id);
      const root = factory.manifest.defaultBaseUrl ?? '';
      expect(root).toBe(`https://forge-${i}.example.com`);
      const deps = depsFor(factory, root);
      expect(factory.create(deps, connFor(factory, root))).toBeDefined();
      expectReauth(() => factory.create(depsFor(factory, root), connFor(factory, `https://forge-old-${i}.example.com`)));
      expect(deps.requests).toEqual([]);
    });
  });
});
