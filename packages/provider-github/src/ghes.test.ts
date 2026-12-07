// GitHub Enterprise Server: base URL normalization, the per-instance manifest, request layout (/api/v3, /api/graphql,
// OAuth on the instance origin), version gating, rate limiting disabled, GHES documents, and the github.com manifest
// staying exactly as reviewed.
import { readFileSync } from 'node:fs';
import type { Sha } from '@odw/domain';
import {
  assertRequestAllowed,
  createProviderRegistry,
  isProviderFailure,
  isReadOnlyGraphqlDocument,
  isRouteDeniedError,
  type HttpRequest,
  type ProviderError,
  type RequestPolicy,
} from '@odw/provider-sdk';
import type { FixtureExchange, TestDeps } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GithubAdapter } from './adapter.js';
import { meetsMinimumGhesVersion, parseGhesVersion } from './ghes.js';
import { GRAPHQL_DOCUMENT_IDS, GRAPHQL_DOCUMENTS, GRAPHQL_DOCUMENTS_GHES } from './graphql.js';
import { buildGhesManifest, createGithubProvider, githubProvider, normalizeGhesBaseUrl } from './index.js';
import { AUTH_METHOD, githubManifest } from './manifest.js';
import type { AllowedRoute, Credentials, ProviderFactory } from './sdk-seam.js';
import {
  HELLO,
  SHA1,
  TOOLS,
  YEAR_RANGE,
  conn,
  drain,
  lifecycle,
  makeDeps,
  oauthCredentials,
  signal,
  tokenCredentials,
  useExchanges,
} from './test-support/github.js';
import { GHES_APP, GHES_ROOT, ghesConn, ghesFactory, ghesProvider, makeGhesDeps, useGhesExchanges, useGhesFixtures } from './test-support/ghes.js';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

const HEADERS = { 'content-type': 'application/json; charset=utf-8', date: 'Mon, 01 Jun 2026 00:00:00 GMT' };

function setup(creds: Credentials = tokenCredentials(), factory: ProviderFactory = ghesProvider, method = creds.authMethodId) {
  const deps = makeGhesDeps(creds, factory);
  const adapter = factory.create(deps, ghesConn(method)) as GithubAdapter;
  return { deps, adapter };
}

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

const paths = (deps: TestDeps): string[] => deps.requests.map((r) => `${r.method} ${r.url.origin}${r.url.pathname}`);

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./test-support/${name}`, import.meta.url), 'utf8')) as unknown;
}

describe('normalizeGhesBaseUrl', () => {
  it.each([
    ['https://ghe.example.com', 'https://ghe.example.com'],
    ['https://ghe.example.com/', 'https://ghe.example.com'],
    ['https://ghe.example.com/api/v3', 'https://ghe.example.com'],
    ['https://ghe.example.com/api/v3/', 'https://ghe.example.com'],
    ['https://ghe.example.com/api/graphql', 'https://ghe.example.com'],
    ['https://GHE.Example.COM', 'https://ghe.example.com'],
    ['https://ghe.example.com:8443/api/v3', 'https://ghe.example.com:8443'],
    ['https://ghe.example.com:443', 'https://ghe.example.com'],
    ['  https://ghe.example.com  ', 'https://ghe.example.com'],
    ['https://192.0.2.10', 'https://192.0.2.10'],
  ])('%s -> %s', (raw, root) => {
    expect(normalizeGhesBaseUrl(raw)).toBe(root);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['http', 'http://ghe.example.com'],
    ['another scheme', 'ftp://ghe.example.com'],
    ['not a URL', 'ghe.example.com'],
    ['userinfo', 'https://user:pass@ghe.example.com'],
    ['username only', 'https://user@ghe.example.com'],
    ['query', 'https://ghe.example.com/?x=1'],
    ['bare query', 'https://ghe.example.com?'],
    ['fragment', 'https://ghe.example.com/#top'],
    ['bare fragment', 'https://ghe.example.com#'],
    ['sub-path', 'https://ghe.example.com/github'],
    ['sub-path before /api/v3', 'https://ghe.example.com/x/api/v3'],
    ['another API path', 'https://ghe.example.com/api/v4'],
    ['a REST path', 'https://ghe.example.com/api/v3/user'],
  ])('rejects %s with TypeError', (_name, raw) => {
    expect(() => normalizeGhesBaseUrl(raw)).toThrow(TypeError);
  });

  it('rejects a non-string value with TypeError', () => {
    expect(() => normalizeGhesBaseUrl(undefined as unknown as string)).toThrow(TypeError);
  });
});

describe('createGithubProvider', () => {
  it.each([undefined, 'https://api.github.com', 'https://api.github.com/', 'https://github.com', 'https://github.com/'])(
    'baseUrl %s gives the github.com factory',
    (baseUrl) => {
      const f = createGithubProvider(baseUrl === undefined ? {} : { baseUrl });
      expect(f.manifest).toBe(githubManifest);
      expect(f.graphqlDocuments).toBe(GRAPHQL_DOCUMENTS);
    },
  );

  it.each(['https://ghe.example.com', 'https://ghe.example.com/', 'https://ghe.example.com/api/v3', 'https://ghe.example.com/api/graphql/'])(
    'baseUrl %s gives the GHES factory for the instance root',
    (baseUrl) => {
      const f = createGithubProvider({ baseUrl });
      expect(f.manifest).toEqual(buildGhesManifest(GHES_ROOT));
      expect(f.graphqlDocuments).toBe(GRAPHQL_DOCUMENTS_GHES);
    },
  );

  it('throws TypeError for an invalid baseUrl instead of falling back to github.com', () => {
    expect(() => createGithubProvider({ baseUrl: '' })).toThrow(TypeError);
    expect(() => createGithubProvider({ baseUrl: 'http://ghe.example.com' })).toThrow(TypeError);
    expect(() => createGithubProvider({ baseUrl: 'https://ghe.example.com/sub' })).toThrow(TypeError);
  });

  it('buildGhesManifest refuses github.com', () => {
    expect(() => buildGhesManifest('https://github.com')).toThrow(TypeError);
    expect(() => buildGhesManifest('https://api.github.com')).toThrow(TypeError);
  });

  it('the GHES factory registers (registry validation) next to nothing else', () => {
    expect(() => createProviderRegistry().register(ghesProvider)).not.toThrow();
    expect(() => createProviderRegistry().register(ghesFactory(GHES_APP))).not.toThrow();
  });
});

/**
 * The P8 (contract 1.2.0) delta on top of the b758eaa snapshots, spelled out so every other byte stays pinned: the
 * manifest's contract range, and `authors(first: 5)` (co-authors) selected unconditionally in `refHistory`.
 */
const P8_REF_HISTORY_AUTHORS = `
              authors(first: 5) {
                nodes {
                  email
                  user {
                    id
                  }
                }
              }`;
const P8_REF_HISTORY_ANCHOR = `
              committer @include(if: $full) {`;

/**
 * The multi fine-grained token delta: the fine-grained method asks for its resource owner, and `GET /users/{username}`
 * (connect-time owner check) follows `/user/installations` in the allow-list.
 */
function withResourceOwnerDelta(m: Record<string, unknown>): Record<string, unknown> {
  const methods = (m['authMethods'] as Array<Record<string, unknown>>).map((d) => {
    if (d['id'] !== 'fine_grained_pat') return d;
    const { tokenLabel, ...rest } = d;
    return { ...rest, tokenLabel, extraFields: ['resourceOwner'] };
  });
  const routes = [...(m['allowedRoutes'] as Array<Record<string, unknown>>)];
  const at = routes.findIndex((r) => r['pathPattern'] === '/user/installations');
  routes.splice(at + 1, 0, { category: 'read', method: 'GET', pathPattern: '/users/{username}' });
  return { ...m, authMethods: methods, allowedRoutes: routes };
}

describe('the github.com manifest is unchanged', () => {
  it('deep-equals the b758eaa snapshot after GHES factories were built (plus the P8 contract range)', () => {
    // Build GHES manifests first: a route mapper that mutated the shared cloud objects would show up here.
    buildGhesManifest(GHES_ROOT);
    createGithubProvider({ baseUrl: 'https://ghe2.example.com/api/v3' });
    const snapshot = readJson('cloud-manifest-b758eaa.json') as Record<string, unknown>;
    expect(snapshot['contractVersion']).toBe('^1.0.0');
    expect(JSON.parse(JSON.stringify(githubManifest))).toEqual(withResourceOwnerDelta({ ...snapshot, contractVersion: '^1.2.0' }));
    expect(githubProvider.manifest).toBe(githubManifest);
    expect(githubManifest.defaultBaseUrl).toBe('https://api.github.com');
    expect(githubManifest.authOrigin).toBe('https://github.com');
    expect(githubManifest.instanceKinds).toEqual(['cloud']);
  });

  it('the github.com documents deep-equal the b758eaa snapshot (plus the P8 co-author selection)', () => {
    const snapshot = readJson('cloud-graphql-documents-b758eaa.json') as Record<string, string>;
    const refHistory = snapshot['refHistory'] ?? '';
    expect(refHistory.split(P8_REF_HISTORY_ANCHOR)).toHaveLength(2);
    expect(refHistory).not.toContain('authors(');
    expect({ ...GRAPHQL_DOCUMENTS }).toEqual({ ...snapshot, refHistory: refHistory.replace(P8_REF_HISTORY_ANCHOR, P8_REF_HISTORY_AUTHORS + P8_REF_HISTORY_ANCHOR) });
    expect(githubProvider.graphqlDocuments).toBe(GRAPHQL_DOCUMENTS);
  });
});

describe('GHES manifest', () => {
  const m = buildGhesManifest(GHES_ROOT);

  it('is a self-managed GitHub manifest rooted at the instance', () => {
    expect(m).toMatchObject({ id: 'github', instanceKinds: ['self_managed'], defaultBaseUrl: GHES_ROOT, authOrigin: GHES_ROOT });
    expect(m.rateBuckets).toEqual(githubManifest.rateBuckets);
    expect(m.staticCapabilities).toEqual(githubManifest.staticCapabilities);
    expect(m.apiVersions).toEqual(githubManifest.apiVersions);
  });

  it('maps every github.com route: REST under /api/v3, GraphQL at /api/graphql, token routes on the auth origin, plus /api/v3/meta', () => {
    const line = (r: (typeof m.allowedRoutes)[number]) =>
      `${r.method} ${r.category} ${'origin' in r && r.origin !== undefined ? r.origin : 'api'} ${r.pathPattern}`;
    const expected = githubManifest.allowedRoutes.flatMap((r): AllowedRoute[] => {
      if (r.category === 'read') {
        const mapped = { ...r, pathPattern: `/api/v3${r.pathPattern}` };
        return r.pathPattern === '/rate_limit' ? [mapped, { category: 'read', method: 'GET', pathPattern: '/api/v3/meta' }] : [mapped];
      }
      if (r.category === 'graphql_read') return [{ ...r, pathPattern: '/api/graphql' }];
      if (r.category === 'revoke') return [{ ...r, pathPattern: `/api/v3${r.pathPattern}` }];
      return [r];
    });
    expect(m.allowedRoutes).toEqual(expected);
    expect(m.allowedRoutes.map(line)).toContain('POST token auth /login/device/code');
    expect(m.allowedRoutes.map(line)).toContain('POST token auth /login/oauth/access_token');
    expect(m.allowedRoutes.map(line)).toContain('DELETE revoke api /api/v3/applications/{client_id}/grant');
    expect(m.allowedRoutes.map(line)).toContain('POST graphql_read api /api/graphql');
    expect(m.allowedRoutes.map(line)).toContain('GET read api /api/v3/meta');
    for (const r of m.allowedRoutes) expect(r.pathPattern).not.toMatch(/contents|git\/|blobs|archive|tarball|zipball|compare/);
  });

  it('points token creation at the instance', () => {
    const urls = Object.fromEntries(m.authMethods.map((a) => [a.id, a.kind === 'token' ? a.createUrl : undefined]));
    expect(urls).toEqual({
      [AUTH_METHOD.app]: undefined,
      [AUTH_METHOD.fineGrained]: `${GHES_ROOT}/settings/personal-access-tokens/new`,
      [AUTH_METHOD.classic]: `${GHES_ROOT}/settings/tokens/new`,
    });
  });

  describe('request guard', () => {
    const policy: RequestPolicy = {
      manifest: m,
      baseUrl: new URL(GHES_ROOT),
      categories: ['read', 'graphql_read', 'token', 'revoke'],
      graphqlDocuments: GRAPHQL_DOCUMENTS_GHES,
    };
    const denied = (req: HttpRequest): boolean => {
      try {
        assertRequestAllowed(policy, req);
        return false;
      } catch (e) {
        if (isRouteDeniedError(e)) return true;
        throw e;
      }
    };
    const get = (url: string): HttpRequest => ({ method: 'GET', url: new URL(url), headers: {} });

    it('allows the instance routes and nothing on github.com or outside /api/v3', () => {
      expect(denied(get(`${GHES_ROOT}/api/v3/user`))).toBe(false);
      expect(denied(get(`${GHES_ROOT}/api/v3/meta`))).toBe(false);
      expect(denied(get(`${GHES_ROOT}/api/v3/rate_limit`))).toBe(false);
      expect(denied(get(`${GHES_ROOT}/user`))).toBe(true);
      expect(denied(get('https://api.github.com/user'))).toBe(true);
      expect(denied(get(`${GHES_ROOT}/api/v3/repos/o/r/contents/README.md`))).toBe(true);
      expect(denied(get(`${GHES_ROOT}/api/v3/repos/o/r/tarball/main`))).toBe(true);
      const body = JSON.stringify({ query: GRAPHQL_DOCUMENTS_GHES.viewer, variables: {} });
      expect(denied({ method: 'POST', url: new URL(`${GHES_ROOT}/api/graphql`), headers: {}, body })).toBe(false);
      expect(denied({ method: 'POST', url: new URL(`${GHES_ROOT}/graphql`), headers: {}, body })).toBe(true);
      // The github.com refHistory text is not a persisted GHES document.
      const cloudHistory = JSON.stringify({ query: GRAPHQL_DOCUMENTS.refHistory, variables: {} });
      expect(denied({ method: 'POST', url: new URL(`${GHES_ROOT}/api/graphql`), headers: {}, body: cloudHistory })).toBe(true);
    });
  });
});

describe('GHES GraphQL documents', () => {
  it('have the github.com ids; only refHistory differs, by changedFiles', () => {
    expect(Object.keys(GRAPHQL_DOCUMENTS_GHES)).toEqual([...GRAPHQL_DOCUMENT_IDS]);
    const differing = GRAPHQL_DOCUMENT_IDS.filter((id) => GRAPHQL_DOCUMENTS_GHES[id] !== GRAPHQL_DOCUMENTS[id]);
    expect(differing).toEqual(['refHistory']);
    expect(GRAPHQL_DOCUMENTS_GHES.refHistory).toBe(GRAPHQL_DOCUMENTS.refHistory.replace('changedFilesIfAvailable', 'changedFiles'));
    for (const doc of Object.values(GRAPHQL_DOCUMENTS_GHES)) expect(doc).not.toContain('changedFilesIfAvailable');
    expect(GRAPHQL_DOCUMENTS_GHES.refHistory).toMatch(/\bchangedFiles @include\(if: \$full\)/);
  });

  it.each(GRAPHQL_DOCUMENT_IDS)('%s is a read-only query', (id) => {
    const doc = GRAPHQL_DOCUMENTS_GHES[id];
    expect(doc.trimStart()).toMatch(/^query\b/);
    expect(isReadOnlyGraphqlDocument(doc)).toBe(true);
  });
});

describe('GHES requests', () => {
  it('REST goes to /api/v3/..., GraphQL to /api/graphql, all on the instance host', async () => {
    useGhesFixtures('happy');
    const { adapter, deps } = setup();
    const repos = await drain(adapter.listRepositories({}, signal()));
    expect(repos).toHaveLength(2);
    const viewer = await adapter.getViewer(signal());
    const commits = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    expect(commits.flatMap((p) => p.items).length).toBeGreaterThan(0);
    expect(viewer.instanceBaseUrl).toBe(GHES_ROOT);
    expect(deps.requests.length).toBeGreaterThan(4);
    for (const r of deps.requests) {
      expect(r.url.origin).toBe(GHES_ROOT);
      if (r.method === 'GET') expect(r.url.pathname).toMatch(/^\/api\/v3\//);
      else expect(r).toMatchObject({ method: 'POST', url: new URL(`${GHES_ROOT}/api/graphql`) });
    }
    expect(paths(deps).slice(0, 2)).toEqual([`GET ${GHES_ROOT}/api/v3/user/repos`, `GET ${GHES_ROOT}/api/v3/user/repos`]);
    // The second page came from the GHES Link header.
    expect(deps.requests[1]?.url.searchParams.get('page')).toBe('2');
  });

  it('sends changedFiles (not changedFilesIfAvailable) and maps it to the commit stats', async () => {
    useGhesFixtures('happy');
    const { adapter, deps } = setup();
    const [c1, c2] = (await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()))).flatMap((p) => p.items);
    const bodies = deps.requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body ?? '{}') as { query: string });
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) {
      expect(b.query).toBe(GRAPHQL_DOCUMENTS_GHES.refHistory);
      expect(b.query).toContain('changedFiles');
      expect(b.query).not.toContain('changedFilesIfAvailable');
    }
    expect(c1?.stats?.changedFiles).toEqual({ status: 'available', value: 3 });
    expect(c2?.stats?.changedFiles.status).toBe('unavailable');
  });

  it('selects authors(first: 5) on GHES too and maps the co-authors', async () => {
    useGhesFixtures('happy');
    const { adapter, deps } = setup();
    const [c1, c2] = (await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()))).flatMap((p) => p.items);
    expect(deps.requests.length).toBeGreaterThan(0);
    for (const r of deps.requests) expect(JSON.parse(r.body ?? '{}')).toMatchObject({ query: expect.stringContaining('authors(first: 5) {') });
    expect(c1?.coAuthors).toEqual([
      { email: 'user2@example.com', externalUserId: 'U_kgDOAAAnEg' },
      { email: 'co.author@example.com', externalUserId: null },
    ]);
    expect(c2?.coAuthors).toEqual([]);
  });

  it('adds the instance noreply aliases and keeps instanceBaseUrl from the connection', async () => {
    useGhesFixtures('happy');
    const { adapter } = setup();
    const v = await adapter.getViewer(signal());
    expect(v.instanceBaseUrl).toBe(GHES_ROOT);
    expect(v.emails).toEqual({
      status: 'available',
      value: [
        { email: 'user1@example.invalid', verified: true },
        { email: 'user1-old@example.invalid', verified: false },
        { email: '10001+octocat-1@users.noreply.ghe.example.com', verified: true },
        { email: 'octocat-1@users.noreply.ghe.example.com', verified: true },
      ],
    });
    expect(JSON.stringify(v)).not.toContain('users.noreply.github.com');
  });

  it('classifies a repository 404 under /api/v3 as NotFound repository', async () => {
    useGhesFixtures('repo-404-fine-grained');
    const { adapter } = setup();
    expect(await failure(drain(adapter.getCommitStats!(TOOLS, [SHA1 as Sha], signal())))).toEqual({ kind: 'NotFound', resource: 'repository' });
    expect(await failure(adapter.getLanguages!(TOOLS, signal()))).toEqual({ kind: 'NotFound', resource: 'repository' });
  });

  it('maps instance data without any github.com reference', async () => {
    useGhesFixtures('happy');
    const { adapter } = setup();
    const out = {
      repos: await drain(adapter.listRepositories({}, signal())),
      commits: await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal())),
      prs: await drain(adapter.listPullRequests({ scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'updated_desc' }, signal())),
      viewer: await adapter.getViewer(signal()),
    };
    expect(out.prs.flatMap((p) => p.items).length).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toContain('github.com');
  });

  it('reports no budget when the instance sends no rate-limit headers (rate limiting disabled)', async () => {
    const url = `${GHES_ROOT}/api/v3/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&visibility=all&sort=pushed&per_page=100`;
    useGhesExchanges([{ request: { method: 'GET', url }, response: { status: 200, headers: HEADERS, body: [] } }]);
    const pages = await drain(setup().adapter.listRepositories({}, signal()));
    expect(pages).toHaveLength(1);
    expect(pages[0]?.budget).toBeUndefined();
  });

  it('rejects a next link outside /api/v3', async () => {
    const url = `${GHES_ROOT}/api/v3/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&visibility=all&sort=pushed&per_page=100`;
    useGhesExchanges([
      {
        request: { method: 'GET', url },
        response: { status: 200, headers: { ...HEADERS, link: `<${GHES_ROOT}/user/repos?page=2>; rel="next"` }, body: [] },
      },
    ]);
    const { adapter } = setup();
    expect(await failure(drain(adapter.listRepositories({}, signal())))).toEqual({ kind: 'InvalidResponse', detail: 'next_link' });
  });
});

describe('GHES OAuth', () => {
  const app = ghesFactory(GHES_APP);
  const appSetup = () => setup(oauthCredentials(), app, AUTH_METHOD.app);

  it('builds the authorize URL on the instance origin', () => {
    const { adapter } = appSetup();
    const u = adapter.auth.beginAuthorization!({ redirectUri: 'https://odw.example.com/callback', state: 'st', codeChallenge: 'cc' });
    expect(u.origin + u.pathname).toBe(`${GHES_ROOT}/login/oauth/authorize`);
    expect(u.searchParams.get('client_id')).toBe(GHES_APP.appClientId);
  });

  it('runs the device flow and the code exchange against the instance origin', async () => {
    useGhesFixtures('device-flow');
    const { adapter, deps } = appSetup();
    const d = await adapter.auth.beginDeviceAuthorization!(signal());
    expect(d.verificationUri).toBe(`${GHES_ROOT}/login/device`);
    for (let i = 0; i < 3; i++) await adapter.auth.pollDeviceAuthorization!(d.deviceCode, signal());
    expect(paths(deps)).toEqual([`POST ${GHES_ROOT}/login/device/code`, ...Array<string>(3).fill(`POST ${GHES_ROOT}/login/oauth/access_token`)]);

    useGhesFixtures('refresh-success');
    const web = appSetup();
    const t = await web.adapter.auth.completeAuthorization!({ code: 'synthetic-code', redirectUri: 'https://odw.example.com/callback' });
    expect(t.tokenType).toBe('bearer');
    expect(paths(web.deps)).toEqual([`POST ${GHES_ROOT}/login/oauth/access_token`]);
  });

  it('revokes the App grant under /api/v3', async () => {
    useGhesExchanges([{ request: { method: 'DELETE', url: `${GHES_ROOT}/api/v3/applications/${GHES_APP.appClientId}/grant` }, response: { status: 204 } }]);
    const { adapter, deps } = appSetup();
    expect(await adapter.auth.revoke!(oauthCredentials(), signal())).toBe('revoked');
    expect(paths(deps)).toEqual([`DELETE ${GHES_ROOT}/api/v3/applications/${GHES_APP.appClientId}/grant`]);
  });
});

describe('GHES version gating', () => {
  it.each([
    ['3.22.0', { major: 3, minor: 22, patch: 0 }, true],
    ['3.10.1', { major: 3, minor: 10, patch: 1 }, true],
    ['3.9.0', { major: 3, minor: 9, patch: 0 }, true],
    ['3.9', { major: 3, minor: 9 }, true],
    ['3.8.9', { major: 3, minor: 8, patch: 9 }, false],
    ['2.22.0', { major: 2, minor: 22, patch: 0 }, false],
    ['4.0.0', { major: 4, minor: 0, patch: 0 }, true],
    ['3.12.0.rc1', { major: 3, minor: 12, patch: 0 }, true],
  ])('%s parses and compares numerically', (raw, parsed, ok) => {
    const v = parseGhesVersion(raw);
    expect(v).toEqual(parsed);
    expect(meetsMinimumGhesVersion(v!)).toBe(ok);
  });

  it.each([undefined, null, '', 'unknown', 'three.nine', '3'])('%s does not parse', (raw) => {
    expect(parseGhesVersion(raw)).toBeNull();
  });

  it('validateConnection: 3.22.0 is ok (auth check, then /api/v3/meta)', async () => {
    useGhesFixtures('validate-fine-grained', 'meta-3.22.0');
    const { adapter, deps } = setup();
    const check = await adapter.validateConnection(signal());
    expect(check.ok).toBe(true);
    expect(paths(deps)).toEqual([`GET ${GHES_ROOT}/api/v3/user`, `GET ${GHES_ROOT}/api/v3/meta`]);
  });

  it.each(['meta-3.8.0', 'meta-header-3.8.0'])('validateConnection: %s is instance_version_too_old', async (meta) => {
    useGhesFixtures('validate-fine-grained', meta);
    const { adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({
      ok: false,
      code: 'instance_version_too_old',
      detail: 'GitHub Enterprise Server 3.9 or newer is required',
    });
  });

  it('validateConnection proceeds when the version is unparsable or /api/v3/meta is missing', async () => {
    useGhesFixtures('validate-fine-grained', 'meta-unparsable');
    expect((await setup().adapter.validateConnection(signal())).ok).toBe(true);
    useGhesExchanges([
      ...(JSON.parse(readFileSync(new URL('../fixtures/ghes/validate-fine-grained.json', import.meta.url), 'utf8')) as { exchanges: FixtureExchange[] }).exchanges,
      { request: { method: 'GET', url: `${GHES_ROOT}/api/v3/meta` }, response: { status: 404, headers: HEADERS, body: { message: 'Not Found' } } },
    ]);
    expect((await setup().adapter.validateConnection(signal())).ok).toBe(true);
  });

  it('validateConnection reports an expired token before the version', async () => {
    useGhesExchanges([{ request: { method: 'GET', url: `${GHES_ROOT}/api/v3/user` }, response: { status: 401, headers: HEADERS, body: { message: 'Bad credentials' } } }]);
    const { adapter, deps } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'auth_expired' });
    expect(paths(deps)).toEqual([`GET ${GHES_ROOT}/api/v3/user`]);
  });

  it('resolveCapabilities: 3.22.0 with rate limiting disabled (404) succeeds with every capability', async () => {
    useGhesFixtures('meta-3.22.0', 'rate-limit-404');
    const { adapter, deps } = setup();
    const caps = await adapter.resolveCapabilities(signal());
    expect(Object.values(caps.states).every((s) => s.support !== 'unavailable')).toBe(true);
    expect(caps.semantics.authorFilteredWalk).toBe(true);
    expect(paths(deps)).toEqual([`GET ${GHES_ROOT}/api/v3/meta`, `GET ${GHES_ROOT}/api/v3/rate_limit`]);
    expect(deps.logs.some((l) => l.level === 'info' && /rate limiting is disabled/.test(JSON.stringify(l)))).toBe(true);
  });

  it('resolveCapabilities with rate limits enabled reads /api/v3/rate_limit and reports nothing unavailable', async () => {
    useGhesExchanges([
      ...(JSON.parse(readFileSync(new URL('../fixtures/ghes/meta-3.22.0.json', import.meta.url), 'utf8')) as { exchanges: FixtureExchange[] }).exchanges,
      {
        request: { method: 'GET', url: `${GHES_ROOT}/api/v3/rate_limit` },
        response: {
          status: 200,
          headers: { ...HEADERS, 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1780275600' },
          body: { resources: { core: { limit: 5000, remaining: 4999, reset: 1780275600, used: 1 } } },
        },
      },
    ]);
    const caps = await setup().adapter.resolveCapabilities(signal());
    expect(caps.states['contributionCalendar']?.support).toBe('native');
  });

  it('resolveCapabilities rethrows a rate_limit failure other than 404', async () => {
    useGhesExchanges([
      ...(JSON.parse(readFileSync(new URL('../fixtures/ghes/meta-3.22.0.json', import.meta.url), 'utf8')) as { exchanges: FixtureExchange[] }).exchanges,
      { request: { method: 'GET', url: `${GHES_ROOT}/api/v3/rate_limit` }, response: { status: 503, headers: HEADERS, body: { message: 'Unavailable' } } },
    ]);
    expect(await failure(setup().adapter.resolveCapabilities(signal()))).toMatchObject({ kind: 'Transient', status: 503 });
  });

  it('a rate_limit 404 does not fail the discover sequence (viewer, capabilities, repositories)', async () => {
    useGhesFixtures('happy', 'meta-3.22.0', 'rate-limit-404');
    const { adapter } = setup();
    await adapter.getViewer(signal());
    await adapter.resolveCapabilities(signal());
    const repos = (await drain(adapter.listRepositories({}, signal()))).flatMap((p) => p.items);
    expect(repos.map((r) => r.fullName)).toEqual(['octocat-1/hello-world', 'octo-org/private-tools', 'octocat-2/forked-lib']);
  });

  it('resolveCapabilities: 3.8.0 makes the calendar unavailable (instance_version_too_old); the calendar call agrees without a request', async () => {
    useGhesFixtures('unsupported');
    const { adapter, deps } = setup();
    const caps = await adapter.resolveCapabilities(signal());
    expect(caps.states['contributionCalendar']).toMatchObject({ support: 'unavailable', reason: 'instance_version_too_old' });
    const before = deps.requests.length;
    expect(await adapter.getContributionCalendar(YEAR_RANGE, signal())).toEqual({ status: 'unavailable', reason: 'instance_version_too_old' });
    expect(deps.requests).toHaveLength(before);
    // The release is fetched once per adapter: validateConnection reuses it.
    useGhesFixtures('validate-fine-grained');
    expect(await adapter.validateConnection(signal())).toMatchObject({ ok: false, code: 'instance_version_too_old' });
    expect(deps.requests.filter((r) => r.url.pathname === '/api/v3/meta')).toHaveLength(1);
  });

  it('getContributionCalendar: GraphQL errors from contributionsCollection give instance_version_too_old', async () => {
    useGhesFixtures('contributions-error');
    const { adapter, deps } = setup();
    expect(await adapter.getContributionCalendar(YEAR_RANGE, signal())).toEqual({ status: 'unavailable', reason: 'instance_version_too_old' });
    expect(paths(deps)).toEqual([`POST ${GHES_ROOT}/api/graphql`]);
  });

  it('github.com keeps its behaviour: no capability requests, GraphQL errors stay InvalidResponse', async () => {
    const deps = makeDeps();
    const cloud = new GithubAdapter(deps, conn(), { app: {} });
    await cloud.resolveCapabilities(signal());
    expect(deps.requests).toHaveLength(0);
    useExchanges([
      {
        request: { method: 'POST', url: 'https://api.github.com/graphql', graphql: { documentId: 'contributionsYear' } },
        response: { status: 200, headers: HEADERS, body: { errors: [{ message: 'Something went wrong' }] } },
      },
    ]);
    expect((await failure(cloud.getContributionCalendar(YEAR_RANGE, signal()))).kind).toBe('InvalidResponse');
  });
});
