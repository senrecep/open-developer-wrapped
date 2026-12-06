// GitLab manifest: instance root normalisation, the request allow-list for gitlab.com and a relative-root instance
// (read-only, auth routes only with an OAuth application), scopes and the factory.
import { RouteDeniedError, assertRequestAllowed, createProviderRegistry, type AllowedRouteCategory, type HttpRequest } from '@odw/provider-sdk';
import { describe, expect, it } from 'vitest';
import { createGitlabProvider, gitlabProvider } from './index.js';
import { ALLOWED_SCOPES, AUTH_METHOD, CLOUD_BASE_URL, REQUIRED_SCOPES, STATIC_CAPABILITIES, buildGitlabManifest, instanceKindOf, normalizeGitlabBaseUrl } from './manifest.js';

const CE_ROOT = 'https://gitlab.example.com/gitlab';
const ALL: readonly AllowedRouteCategory[] = ['read', 'graphql_read', 'token', 'revoke'];

function request(method: HttpRequest['method'], url: string, body?: string): HttpRequest {
  const r: HttpRequest = { method, url: new URL(url), headers: {} };
  if (body !== undefined) r.body = body;
  return r;
}

function allowed(root: string, oauth: boolean, req: HttpRequest): boolean {
  const manifest = buildGitlabManifest(root, oauth);
  try {
    assertRequestAllowed({ manifest, baseUrl: new URL(root), categories: ALL }, req);
    return true;
  } catch (e) {
    if (e instanceof RouteDeniedError) return false;
    throw e;
  }
}

describe('normalizeGitlabBaseUrl', () => {
  it('keeps the origin and a relative root, dropping trailing slashes', () => {
    expect(normalizeGitlabBaseUrl('https://gitlab.com')).toBe('https://gitlab.com');
    expect(normalizeGitlabBaseUrl('https://gitlab.com/')).toBe('https://gitlab.com');
    expect(normalizeGitlabBaseUrl('https://GitLab.Example.com/gitlab/')).toBe(CE_ROOT);
    expect(normalizeGitlabBaseUrl('https://gitlab.example.com:8443/tools/gitlab')).toBe('https://gitlab.example.com:8443/tools/gitlab');
  });

  it.each([
    ['not a url', 'gitlab.example.com'],
    ['plain http', 'http://gitlab.example.com'],
    ['credentials', 'https://user:pw@gitlab.example.com'],
    ['a query', 'https://gitlab.example.com/?x=1'],
    ['an empty query', 'https://gitlab.example.com/?'],
    ['a fragment', 'https://gitlab.example.com/#top'],
    ['an empty fragment', 'https://gitlab.example.com/#'],
    ['an API path', 'https://gitlab.example.com/api/v4'],
    ['an OAuth path', 'https://gitlab.example.com/oauth'],
    ['a UI path', 'https://gitlab.example.com/-/profile'],
    ['an encoded segment', 'https://gitlab.example.com/a%2Fb'],
    ['an empty segment', 'https://gitlab.example.com/a//b'],
  ])('rejects %s', (_label, raw) => {
    expect(() => normalizeGitlabBaseUrl(raw)).toThrow(TypeError);
  });

  it('classifies gitlab.com as cloud and anything else as self-managed', () => {
    expect(instanceKindOf(CLOUD_BASE_URL)).toBe('cloud');
    expect(instanceKindOf(CE_ROOT)).toBe('self_managed');
  });
});

describe('scopes', () => {
  it('requests read_api and read_user only, never api', () => {
    expect([...REQUIRED_SCOPES]).toEqual(['read_api', 'read_user']);
    expect(ALLOWED_SCOPES.has('api')).toBe(false);
    expect(ALLOWED_SCOPES.has('write_repository')).toBe(false);
    const m = buildGitlabManifest(CE_ROOT, true);
    const oauth = m.authMethods.find((a) => a.id === AUTH_METHOD.oauth);
    const pat = m.authMethods.find((a) => a.id === AUTH_METHOD.pat);
    expect(oauth).toMatchObject({ kind: 'oauth', pkce: 'required', scopes: ['read_api', 'read_user'], access: 'read_only' });
    expect(pat).toMatchObject({ kind: 'token', requiredScopes: ['read_api', 'read_user'], access: 'read_only', expiry: 'mandatory' });
    expect(pat?.kind === 'token' ? pat.forbiddenScopes : []).toContain('api');
    expect(pat?.kind === 'token' ? pat.createUrl : '').toBe(`${CE_ROOT}/-/user_settings/personal_access_tokens?name=Open%20Developer%20Wrapped&scopes=read_api,read_user`);
  });
});

describe('allow-list', () => {
  it('contains only GET reads plus, with an OAuth application, the token and revoke POSTs on the auth origin', () => {
    for (const oauth of [false, true]) {
      const routes = buildGitlabManifest(CE_ROOT, oauth).allowedRoutes;
      for (const r of routes) {
        if (r.category === 'read') expect(r.method).toBe('GET');
        else expect([r.category, r.method, 'origin' in r ? r.origin : undefined]).toEqual([r.category === 'token' ? 'token' : 'revoke', 'POST', 'auth']);
      }
      expect(routes.some((r) => r.category === 'token')).toBe(oauth);
      expect(routes.some((r) => r.category === 'graphql_read')).toBe(false);
    }
  });

  it('allows the OAuth token route under the relative root and rejects it without the root', () => {
    expect(allowed(CE_ROOT, true, request('POST', 'https://gitlab.example.com/gitlab/oauth/token', 'grant_type=refresh_token'))).toBe(true);
    expect(allowed(CE_ROOT, true, request('POST', 'https://gitlab.example.com/gitlab/oauth/revoke', 'token=x'))).toBe(true);
    expect(allowed(CE_ROOT, true, request('POST', 'https://gitlab.example.com/oauth/token', 'grant_type=refresh_token'))).toBe(false);
    expect(allowed(CE_ROOT, false, request('POST', 'https://gitlab.example.com/gitlab/oauth/token', 'grant_type=refresh_token'))).toBe(false);
    expect(allowed(CLOUD_BASE_URL, true, request('POST', 'https://gitlab.com/oauth/token', 'grant_type=refresh_token'))).toBe(true);
  });

  it('allows API reads only under the relative root', () => {
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/user`))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/oauth/token/info`))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', 'https://gitlab.example.com/api/v4/user'))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', 'https://gitlab.com/gitlab/api/v4/user'))).toBe(false);
  });

  it('pins the keyset project listing and refuses other filters', () => {
    const base = `${CE_ROOT}/api/v4/projects?membership=true&simple=true&pagination=keyset&order_by=id&sort=asc&per_page=100`;
    expect(allowed(CE_ROOT, false, request('GET', base))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', `${base}&id_after=1002`))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', `${base}&id_after=abc`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${base}&statistics=true`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', base.replace('membership=true', 'membership=false')))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/projects?search=hello-world&search_namespaces=true&simple=true&per_page=100`))).toBe(true);
  });

  it('refuses writes, encoded namespace paths, file contents and credentials in the query', () => {
    expect(allowed(CE_ROOT, false, request('POST', `${CE_ROOT}/api/v4/projects/1/merge_requests`, '{}'))).toBe(false);
    expect(allowed(CE_ROOT, false, request('PUT' as HttpRequest['method'], `${CE_ROOT}/api/v4/projects/1/merge_requests/7`, '{}'))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/projects/octo-group%2Fhello-world`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/projects/1/repository/files/README.md/raw?ref=main`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/projects/1/repository/commits/${'a'.repeat(40)}/diff`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/user?private_token=x`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/user?access_token=x`))).toBe(false);
  });

  it('allows the merge request filters the adapter sends, including repeated approved_by_ids[]', () => {
    const q = 'scope=all&updated_after=2025-06-01T00:00:00.000Z&updated_before=2026-06-01T00:00:00.000Z&order_by=updated_at&sort=desc&per_page=100';
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/merge_requests?${q}&reviewer_id=4001`))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/merge_requests?${q}&approved_by_ids[]=4001&approved_by_ids[]=4002`))).toBe(true);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/merge_requests?${q}&reviewer_id=me`))).toBe(false);
    expect(allowed(CE_ROOT, false, request('GET', `${CE_ROOT}/api/v4/merge_requests?${q}&author_username=octocat`))).toBe(false);
  });
});

describe('factory', () => {
  it('builds the manifest for the configured instance and registers', () => {
    const f = createGitlabProvider({ baseUrl: `${CE_ROOT}/`, oauthClientId: 'id', oauthClientSecret: 'secret' });
    expect(f.manifest.defaultBaseUrl).toBe(CE_ROOT);
    expect(f.manifest.authOrigin).toBe('https://gitlab.example.com');
    expect(f.manifest.instanceKinds).toEqual(['cloud', 'self_managed']);
    expect(f.manifest.staticCapabilities).toEqual(STATIC_CAPABILITIES);
    expect(f.graphqlDocuments).toEqual({});
    expect(() => createProviderRegistry().register(f)).not.toThrow();
    expect(() => createProviderRegistry().register(gitlabProvider)).not.toThrow();
  });

  it('offers OAuth routes only with both the client id and the secret', () => {
    const hasToken = (o: Parameters<typeof createGitlabProvider>[0]): boolean => createGitlabProvider(o).manifest.allowedRoutes.some((r) => r.category === 'token');
    expect(hasToken({})).toBe(false);
    expect(hasToken({ oauthClientId: 'id' })).toBe(false);
    expect(hasToken({ oauthClientId: 'id', oauthClientSecret: '' })).toBe(false);
    expect(hasToken({ oauthClientId: 'id', oauthClientSecret: 'secret' })).toBe(true);
    expect(gitlabProvider.manifest.defaultBaseUrl).toBe(CLOUD_BASE_URL);
  });

  it('throws on an invalid base URL', () => {
    expect(() => createGitlabProvider({ baseUrl: 'http://gitlab.example.com' })).toThrow(TypeError);
  });
});
