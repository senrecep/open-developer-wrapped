// Allow-list snapshot and read-only rules of the GitHub manifest (report §9.5).
import { assertRequestAllowed, createProviderRegistry, isReadOnlyGraphqlDocument, isRouteDeniedError, type HttpRequest, type RequestPolicy } from '@odw/provider-sdk';
import { describe, expect, it } from 'vitest';
import { GRAPHQL_DOCUMENT_IDS, GRAPHQL_DOCUMENTS } from './graphql.js';
import { githubProvider } from './index.js';
import { AUTH_METHOD, BUCKET, DEFAULT_BASE_URL, githubManifest } from './manifest.js';

const routes = githubManifest.allowedRoutes;

describe('allowed routes', () => {
  it('match the reviewed snapshot', () => {
    expect(routes.map((r) => `${r.method} ${r.category} ${'origin' in r && r.origin !== undefined ? r.origin : 'api'} ${r.pathPattern}`)).toEqual([
      'GET read api /user',
      'GET read api /user/emails',
      'GET read api /user/repos',
      'GET read api /user/installations',
      'GET read api /users/{username}',
      'GET read api /user/installations/{installation_id}/repositories',
      'GET read api /repos/{owner}/{repo}',
      'GET read api /repos/{owner}/{repo}/branches',
      'GET read api /repositories/{repository_id}/branches',
      'GET read api /repos/{owner}/{repo}/commits',
      'GET read api /repositories/{repository_id}/commits',
      'GET read api /repos/{owner}/{repo}/commits/{sha}',
      'GET read api /repos/{owner}/{repo}/languages',
      'GET read api /repos/{owner}/{repo}/pulls/{number}/reviews',
      'GET read api /repositories/{repository_id}/pulls/{number}/reviews',
      'GET read api /repos/{owner}/{repo}/pulls/{number}/comments',
      'GET read api /repositories/{repository_id}/pulls/{number}/comments',
      'GET read api /repos/{owner}/{repo}/pulls/{number}/commits',
      'GET read api /repositories/{repository_id}/pulls/{number}/commits',
      'GET read api /search/issues',
      'GET read api /rate_limit',
      'POST graphql_read api /graphql',
      'POST token auth /login/device/code',
      'POST token auth /login/oauth/access_token',
      'DELETE revoke api /applications/{client_id}/grant',
    ]);
  });

  it('never reach source code: no contents, git objects, blobs, archives or compare routes', () => {
    for (const r of routes) expect(r.pathPattern).not.toMatch(/contents|git\/|blobs|archive|tarball|zipball|compare/);
  });

  it('use GET/HEAD only, except the GraphQL read endpoint, the token routes and revoke', () => {
    for (const r of routes) {
      if (r.category === 'read') expect(['GET', 'HEAD']).toContain(r.method);
      else if (r.category === 'graphql_read') expect(r).toMatchObject({ method: 'POST', pathPattern: '/graphql' });
      else if (r.category === 'token') expect(r).toMatchObject({ method: 'POST', origin: 'auth' });
      else expect(r).toMatchObject({ category: 'revoke', method: 'DELETE', pathPattern: '/applications/{client_id}/grant' });
    }
  });

  it('allow GraphQL only for the persisted documents', () => {
    const gql = routes.filter((r) => r.category === 'graphql_read');
    expect(gql).toHaveLength(1);
    expect(gql[0]?.persistedQueryIds).toEqual([...GRAPHQL_DOCUMENT_IDS]);
  });
});

describe('GraphQL documents', () => {
  it.each(GRAPHQL_DOCUMENT_IDS)('%s is a read-only query (no mutation, no subscription)', (id) => {
    const doc = GRAPHQL_DOCUMENTS[id];
    expect(doc).not.toMatch(/mutation/i);
    expect(doc).not.toMatch(/subscription/i);
    expect(doc.trimStart()).toMatch(/^query\b/);
    expect(isReadOnlyGraphqlDocument(doc)).toBe(true);
  });

  it('never select file contents, patches or blob text', () => {
    for (const doc of Object.values(GRAPHQL_DOCUMENTS)) expect(doc).not.toMatch(/\b(text|patch|blob|Blob|contents|diff)\b/);
  });
});

describe('the request guard with this manifest', () => {
  const policy: RequestPolicy = {
    manifest: githubManifest,
    baseUrl: new URL(DEFAULT_BASE_URL),
    categories: ['read', 'graphql_read', 'token', 'revoke'],
    graphqlDocuments: GRAPHQL_DOCUMENTS,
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
  const get = (path: string): HttpRequest => ({ method: 'GET', url: new URL(DEFAULT_BASE_URL + path), headers: {} });

  it('denies source-code routes', () => {
    expect(denied(get('/repos/o/r/contents/README.md'))).toBe(true);
    expect(denied(get('/repos/o/r/git/blobs/abc'))).toBe(true);
    expect(denied(get('/repos/o/r/tarball/main'))).toBe(true);
    expect(denied(get('/repos/o/r/compare/a...b'))).toBe(true);
  });

  it('denies archive downloads in every form (EC3)', () => {
    for (const path of [
      '/repos/o/r/zipball',
      '/repos/o/r/zipball/main',
      '/repos/o/r/tarball',
      '/repos/o/r/archive/refs/heads/main.zip',
      '/repos/o/r/archive/main.tar.gz',
      '/repositories/1/zipball/main',
      '/repositories/1/tarball/main',
      '/repos/o/r/git/trees/main?recursive=1',
      '/repos/o/r/readme',
    ]) {
      expect(denied(get(path)), path).toBe(true);
      expect(denied({ ...get(path), method: 'HEAD' }), `HEAD ${path}`).toBe(true);
    }
  });

  it('denies writes and ad-hoc GraphQL', () => {
    expect(denied({ method: 'POST', url: new URL(`${DEFAULT_BASE_URL}/repos/o/r/issues`), headers: {}, body: '{}' })).toBe(true);
    const mutation = JSON.stringify({ query: 'mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }' });
    expect(denied({ method: 'POST', url: new URL(`${DEFAULT_BASE_URL}/graphql`), headers: {}, body: mutation })).toBe(true);
  });

  it('allows the persisted documents and the list routes the adapter uses', () => {
    const body = JSON.stringify({ query: GRAPHQL_DOCUMENTS.viewer, variables: {} });
    expect(denied({ method: 'POST', url: new URL(`${DEFAULT_BASE_URL}/graphql`), headers: {}, body })).toBe(false);
    expect(denied(get('/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&visibility=all&sort=pushed&per_page=100&page=2'))).toBe(false);
    expect(denied(get('/search/issues?q=is%3Apr+author%3Aoctocat-1+created%3A2025-06-01T00%3A00%3A00Z..2026-06-01T00%3A00%3A00Z&per_page=100'))).toBe(false);
    expect(denied(get('/search/issues?q=repo%3Ao%2Fr+secret&per_page=100'))).toBe(true);
  });
});

describe('manifest', () => {
  it('registers and names the three auth methods', () => {
    expect(() => createProviderRegistry().register(githubProvider)).not.toThrow();
    expect(githubManifest.authMethods.map((m) => m.id).sort()).toEqual([AUTH_METHOD.classic, AUTH_METHOD.fineGrained, AUTH_METHOD.app].sort());
  });

  it('seeds every bucket the adapter uses', () => {
    const seeded = githubManifest.rateBuckets.map((b) => b.bucket).sort();
    expect(seeded).toEqual(Object.values(BUCKET).sort());
  });
});
