import { describe, expect, it } from 'vitest';
import type { ProviderAdapter, ProviderFactory, ProviderManifest } from './contract.js';
import { PROVIDER_CONTRACT_VERSION } from './contract.js';
import { contractRangeSatisfied, createProviderRegistry, validateProviderFactory } from './registry.js';
import { testManifest } from './test-support/manifest.js';

function factory(over: Partial<ProviderManifest> = {}, graphqlDocuments?: Record<string, string>): ProviderFactory {
  const f: ProviderFactory = {
    manifest: testManifest(over),
    create: () => {
      throw new Error('not used in registry tests');
    },
  };
  if (graphqlDocuments !== undefined) f.graphqlDocuments = graphqlDocuments;
  return f;
}

describe('contractRangeSatisfied', () => {
  it.each<[string, string, boolean]>([
    ['^1.0.0', '1.0.0', true],
    ['^1.0.0', '1.4.2', true],
    ['^1.2.0', '1.1.9', false],
    ['^1.0.0', '2.0.0', false],
    ['^0.3.0', '0.4.0', true],
    ['^0.3.0', '1.0.0', false],
    ['~1.2.0', '1.2.9', true],
    ['~1.2.0', '1.3.0', false],
    ['~1.2.3', '1.2.2', false],
    ['1.0.0', '1.0.0', true],
    ['1.0.0', '1.0.1', false],
    ['1', '1.9.9', true],
    ['2', '1.9.9', false],
    [' ^1.0.0 ', '1.0.0', true],
    ['>=1.0.0', '1.0.0', false],
    ['^1.0', '1.0.0', false],
    ['^01.0.0', '1.0.0', false],
    ['', '1.0.0', false],
    ['^1.0.0', 'not-a-version', false],
  ])('%j satisfied by %s: %s', (range, version, expected) => {
    expect(contractRangeSatisfied(range, version)).toBe(expected);
  });

  it('defaults to the SDK contract version', () => {
    expect(PROVIDER_CONTRACT_VERSION).toBe('1.2.0');
    expect(contractRangeSatisfied('^1.0.0')).toBe(true);
    expect(contractRangeSatisfied('^1.1.0')).toBe(true);
    expect(contractRangeSatisfied('^1.2.0')).toBe(true);
    expect(contractRangeSatisfied('^1.3.0')).toBe(false);
    expect(contractRangeSatisfied('1.1.0')).toBe(false);
    expect(contractRangeSatisfied('~1.0.0')).toBe(false);
    expect(contractRangeSatisfied('~1.2.0')).toBe(true);
    expect(contractRangeSatisfied('^2.0.0')).toBe(false);
  });
});

describe('createProviderRegistry', () => {
  it('registers, gets and lists factories sorted by id', () => {
    const reg = createProviderRegistry();
    const b = factory({ id: 'zeta' });
    const a = factory({ id: 'alpha' });
    const c = factory({ id: 'mid-1' });
    reg.register(b);
    reg.register(a);
    reg.register(c);
    expect(reg.get('alpha')).toBe(a);
    expect(reg.list().map((m) => m.id)).toEqual(['alpha', 'mid-1', 'zeta']);
    expect(reg.list()[0]).toBe(a.manifest);
  });

  it('throws on a duplicate id', () => {
    const reg = createProviderRegistry();
    reg.register(factory({ id: 'one' }));
    expect(() => reg.register(factory({ id: 'one' }))).toThrow('provider one is already registered');
    expect(reg.list()).toHaveLength(1);
  });

  it('throws on an unknown id', () => {
    expect(() => createProviderRegistry().get('missing')).toThrow('unknown provider: missing');
  });

  it.each(['^1.0.0', '^1.1.0', '^1.2.0', '~1.2.0', '1.2.0', '1'])('accepts contract range %s (contract 1.2.0)', (contractVersion) => {
    const reg = createProviderRegistry();
    expect(() => reg.register(factory({ contractVersion }))).not.toThrow();
    expect(reg.list()).toHaveLength(1);
  });

  it.each(['^2.0.0', '^0.9.0', '2', '1.0.1', '1.1.0', '^1.3.0', 'latest'])('rejects contract range %s', (contractVersion) => {
    const reg = createProviderRegistry();
    expect(() => reg.register(factory({ contractVersion }))).toThrow(/incompatible/);
    expect(reg.list()).toEqual([]);
  });

  it.each(['', 'Upper', '1abc', 'with space', 'a/b'])('rejects provider id %j', (id) => {
    expect(() => createProviderRegistry().register(factory({ id }))).toThrow('invalid provider id');
  });

  it.each(['not a url', 'http://auth.example.com', 'https://u:p@auth.example.com', 'https://auth.example.com/?x=1', 'https://auth.example.com/#f'])(
    'rejects authOrigin %s',
    (authOrigin) => {
      expect(() => createProviderRegistry().register(factory({ authOrigin }))).toThrow(/authOrigin must be a plain https URL/);
    },
  );

  it('rejects an auth-origin route without authOrigin', () => {
    const f = factory({ allowedRoutes: [{ category: 'token', method: 'POST', pathPattern: '/oauth/token', origin: 'auth' }] });
    expect(() => createProviderRegistry().register(f)).toThrow(/without authOrigin/);
    const ok = factory({
      authOrigin: 'https://auth.example.com',
      allowedRoutes: [{ category: 'token', method: 'POST', pathPattern: '/oauth/token', origin: 'auth' }],
    });
    expect(() => createProviderRegistry().register(ok)).not.toThrow();
  });

  it('requires every persisted GraphQL document to exist and be read-only', () => {
    const routes: ProviderManifest['allowedRoutes'] = [{ category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: ['Q'] }];
    expect(() => createProviderRegistry().register(factory({ allowedRoutes: routes }))).toThrow('persisted GraphQL document Q is missing');
    expect(() => createProviderRegistry().register(factory({ allowedRoutes: routes }, { Q: 'mutation Q { x }' }))).toThrow(/not read-only/);
    expect(() => createProviderRegistry().register(factory({ allowedRoutes: routes }, { Q: 'query Q { x }' }))).not.toThrow();
    // Object prototype keys are not documents.
    const proto: ProviderManifest['allowedRoutes'] = [{ category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: ['toString'] }];
    expect(() => createProviderRegistry().register(factory({ allowedRoutes: proto }, {}))).toThrow(/is missing/);
  });

  it('rejects duplicate rate buckets', () => {
    const seed = { bucket: 'core', capacity: 10, windowMs: 1000, keyedBy: 'user' as const, accounting: 'client' as const };
    expect(() => createProviderRegistry().register(factory({ rateBuckets: [seed, seed] }))).toThrow('duplicate rate bucket core');
  });

  it('does not call create', () => {
    let created = false;
    const f: ProviderFactory = {
      manifest: testManifest(),
      create: () => {
        created = true;
        return {} as ProviderAdapter;
      },
    };
    createProviderRegistry().register(f);
    expect(created).toBe(false);
  });
});

describe('validateProviderFactory', () => {
  it('applies the register checks to a factory without registering it (extra instances, P8-A33)', () => {
    const routes: ProviderManifest['allowedRoutes'] = [{ category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: ['Q'] }];
    const seed = { bucket: 'core', capacity: 10, windowMs: 1000, keyedBy: 'user' as const, accounting: 'client' as const };
    expect(() => validateProviderFactory(factory())).not.toThrow();
    expect(() => validateProviderFactory(factory({ authOrigin: 'http://auth.example.com' }))).toThrow(/authOrigin must be a plain https URL/);
    expect(() => validateProviderFactory(factory({ allowedRoutes: routes }, { Q: 'mutation Q { x }' }))).toThrow(/not read-only/);
    expect(() => validateProviderFactory(factory({ rateBuckets: [seed, seed] }))).toThrow('duplicate rate bucket core');
    expect(() => validateProviderFactory(factory({ contractVersion: '^2.0.0' }))).toThrow(/incompatible/);
  });
});
