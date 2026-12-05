// Provider loading. Loaders are replaced with the fake provider; the real provider packages are covered by the
// integration test.
import { describe, expect, it } from 'vitest';
import { createFakeProvider } from './test-support/fake-provider.js';
import { FAKE_CLIENT_ID, FAKE_PROVIDER_ID } from './test-support/fixtures/provider.js';
import {
  DEFAULT_PROVIDER_IDS,
  loadProviderRegistry,
  loadProviders,
  parseProviderIds,
  PROVIDER_LOADERS,
  providerClientsFromEnv,
  providerEnvName,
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

  it('refuses an unknown provider in ODW_PROVIDERS', async () => {
    const f = fakeLoaders();
    await expect(loadProviders({ ODW_PROVIDERS: 'nosuchforge' }, { loaders: f.loaders })).rejects.toBeInstanceOf(UnknownProviderError);
  });
});
