// Provider registry (report §9.2): adapters register a factory; the app looks them up by provider id.
import type { ProviderId } from '@odw/domain';
import { PROVIDER_CONTRACT_VERSION, type ProviderFactory, type ProviderManifest, type ProviderRegistry } from './contract.js';
import { isReadOnlyGraphqlDocument } from './http/graphql-document.js';

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(s: string): Semver | null {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(s);
  if (m === null) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function cmp(a: Semver, b: Semver): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * True when `version` satisfies `range`. Supported forms: `^X.Y.Z`, `~X.Y.Z`, `X.Y.Z` (exact) and a bare major `X`.
 * Ranges never cross a major version (0.x majors are treated like any other major).
 */
export function contractRangeSatisfied(range: string, version: string = PROVIDER_CONTRACT_VERSION): boolean {
  const v = parseSemver(version);
  if (v === null) return false;
  const r = range.trim();
  if (/^(0|[1-9]\d*)$/.test(r)) return Number(r) === v.major;
  const op = r[0] === '^' || r[0] === '~' ? r[0] : '';
  const base = parseSemver(r.slice(op.length));
  if (base === null) return false;
  if (op === '') return cmp(v, base) === 0;
  if (v.major !== base.major || cmp(v, base) < 0) return false;
  return op === '^' || v.minor === base.minor;
}

/**
 * Throws when a factory breaks the registry rules: an invalid id, an incompatible contract range, an authOrigin that is
 * not a plain https URL, an auth-origin route without one, a persisted GraphQL document that is missing or not
 * read-only, or a duplicate rate bucket. `register` applies it; a host that builds further factories it does not
 * register (the server's extra instances, P8-A33) applies it to each of them.
 */
export function validateProviderFactory(factory: ProviderFactory): void {
  const m: ProviderManifest = factory.manifest;
  if (typeof m.id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(m.id)) throw new Error('invalid provider id');
  if (!contractRangeSatisfied(m.contractVersion)) {
    throw new Error(
      `provider ${m.id}: contract range ${m.contractVersion} is incompatible with provider-sdk contract ${PROVIDER_CONTRACT_VERSION}`,
    );
  }
  if (m.authOrigin !== undefined) {
    const u = URL.parse(m.authOrigin);
    if (u === null || u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
      throw new Error(`provider ${m.id}: authOrigin must be a plain https URL`);
    }
  }
  const docs = factory.graphqlDocuments ?? {};
  for (const route of m.allowedRoutes) {
    if ((route.category === 'token' || route.category === 'revoke') && route.origin === 'auth' && m.authOrigin === undefined) {
      throw new Error(`provider ${m.id}: route ${route.method} ${route.pathPattern} uses origin 'auth' without authOrigin`);
    }
    if (route.category === 'graphql_read') {
      for (const id of route.persistedQueryIds) {
        const doc = Object.hasOwn(docs, id) ? docs[id] : undefined;
        if (doc === undefined) throw new Error(`provider ${m.id}: persisted GraphQL document ${id} is missing`);
        if (!isReadOnlyGraphqlDocument(doc)) throw new Error(`provider ${m.id}: GraphQL document ${id} is not read-only`);
      }
    }
  }
  const buckets = new Set<string>();
  for (const seed of m.rateBuckets) {
    if (buckets.has(seed.bucket)) throw new Error(`provider ${m.id}: duplicate rate bucket ${seed.bucket}`);
    buckets.add(seed.bucket);
  }
}

/**
 * In-memory registry. `register` validates the manifest (contract range, auth-origin routes, persisted GraphQL
 * documents, rate buckets) and throws on a duplicate id; `get` throws for an unknown id; `list` is sorted by id.
 */
export function createProviderRegistry(): ProviderRegistry {
  const factories = new Map<ProviderId, ProviderFactory>();
  return {
    register(factory) {
      validateProviderFactory(factory);
      if (factories.has(factory.manifest.id)) throw new Error(`provider ${factory.manifest.id} is already registered`);
      factories.set(factory.manifest.id, factory);
    },
    get(id) {
      const f = factories.get(id);
      if (f === undefined) throw new Error(`unknown provider: ${id}`);
      return f;
    },
    list() {
      return [...factories.values()].map((f) => f.manifest).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
  };
}
