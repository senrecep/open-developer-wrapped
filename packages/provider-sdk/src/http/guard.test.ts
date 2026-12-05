import { describe, expect, it } from 'vitest';
import type { AllowedRouteCategory, ProviderManifest } from '../contract.js';
import type { HttpClient, HttpRequest, HttpResponse } from '../infra.js';
import { GUARD_DOCS, GUARD_ROUTES, testManifest, VIEWER_DOC } from '../test-support/manifest.js';
import { assertRequestAllowed, createGuardedHttpClient } from './guard.js';
import { isRouteDeniedError, RouteDeniedError, type RouteDeniedCode } from './route-denied.js';

const manifest: ProviderManifest = testManifest({
  authOrigin: 'https://auth.example.com/login',
  allowedRoutes: GUARD_ROUTES,
});
const ALL: AllowedRouteCategory[] = ['read', 'graphql_read', 'token', 'revoke'];
const READ: AllowedRouteCategory[] = ['read', 'graphql_read'];
const AUTH: AllowedRouteCategory[] = ['token', 'revoke'];

function req(method: HttpRequest['method'], url: string, body?: string): HttpRequest {
  const r: HttpRequest = { method, url: new URL(url), headers: { accept: 'application/json' } };
  if (body !== undefined) r.body = body;
  return r;
}

const policy = (categories = ALL, baseUrl = 'https://api.example.com') => ({
  manifest,
  baseUrl: new URL(baseUrl),
  categories,
  graphqlDocuments: GUARD_DOCS,
});

function deniedCode(fn: () => void): RouteDeniedCode | 'allowed' {
  try {
    fn();
    return 'allowed';
  } catch (e) {
    if (isRouteDeniedError(e)) return e.code;
    throw e;
  }
}

const gql = (query: string, extra: Record<string, unknown> = {}) => JSON.stringify({ query, variables: {}, ...extra });

describe('assertRequestAllowed', () => {
  it.each<[string, HttpRequest, RouteDeniedCode | 'allowed']>([
    ['plain read', req('GET', 'https://api.example.com/user'), 'allowed'],
    ['HEAD read', req('HEAD', 'https://api.example.com/user'), 'allowed'],
    ['path params', req('GET', 'https://api.example.com/repos/octocat/hello-world'), 'allowed'],
    ['param inside a segment', req('GET', 'https://api.example.com/files/v2.json'), 'allowed'],
    ['required + optional query', req('GET', 'https://api.example.com/user/repos?visibility=all&per_page=100&page=2'), 'allowed'],
    ['repeatable query', req('GET', 'https://api.example.com/repos/o/r/commits?author=a&author=b'), 'allowed'],
    ['graphql persisted doc', req('POST', 'https://api.example.com/graphql', gql(VIEWER_DOC)), 'allowed'],
    ['graphql without variables', req('POST', 'https://api.example.com/graphql', JSON.stringify({ query: VIEWER_DOC })), 'allowed'],
    ['token on the auth origin', req('POST', 'https://auth.example.com/login/oauth/access_token', 'x=1'), 'allowed'],
    ['token on the api origin', req('POST', 'https://api.example.com/device/code?client_id=abc'), 'allowed'],
    ['revoke', req('DELETE', 'https://api.example.com/applications/abc/grant'), 'allowed'],

    ['other host', req('GET', 'https://evil.example.com/user'), 'host_mismatch'],
    ['plain http on the same host', req('GET', 'http://api.example.com/user'), 'host_mismatch'],
    ['other port', req('GET', 'https://api.example.com:8443/user'), 'host_mismatch'],
    ['userinfo', req('GET', 'https://someone:pw@api.example.com/user'), 'host_mismatch'],
    ['suffix host', req('GET', 'https://api.example.com.evil.example/user'), 'host_mismatch'],

    ['access_token param', req('GET', 'https://api.example.com/user?access_token=abc'), 'credential_in_query'],
    ['TOKEN param (case-insensitive)', req('GET', 'https://api.example.com/user?TOKEN=abc'), 'credential_in_query'],
    ['private_token on an unknown route', req('GET', 'https://api.example.com/nope?private_token=abc'), 'credential_in_query'],

    ['unknown path', req('GET', 'https://api.example.com/admin'), 'route_not_allowed'],
    ['wrong method', req('POST', 'https://api.example.com/user'), 'route_not_allowed'],
    ['DELETE on a read route', req('DELETE', 'https://api.example.com/user'), 'route_not_allowed'],
    ['extra segment', req('GET', 'https://api.example.com/user/extra'), 'route_not_allowed'],
    ['trailing slash', req('GET', 'https://api.example.com/user/'), 'route_not_allowed'],
    ['empty param', req('GET', 'https://api.example.com/repos//r'), 'route_not_allowed'],
    ['encoded slash in a param', req('GET', 'https://api.example.com/repos/a%2Fb/r'), 'route_not_allowed'],
    ['encoded backslash in a param', req('GET', 'https://api.example.com/repos/a%5cb/r'), 'route_not_allowed'],
    ['encoded NUL in a param', req('GET', 'https://api.example.com/repos/a%00/r'), 'route_not_allowed'],
    ['dot segments are normalised away first', req('GET', 'https://api.example.com/repos/%2e%2e/user'), 'allowed'],
    ['GET with a body', req('GET', 'https://api.example.com/user', '{}'), 'route_not_allowed'],
    ['token route on the api origin', req('POST', 'https://api.example.com/oauth/access_token'), 'route_not_allowed'],
    ['token route without the auth prefix', req('POST', 'https://auth.example.com/oauth/access_token'), 'route_not_allowed'],
    ['read route on the auth origin', req('GET', 'https://auth.example.com/login/user'), 'route_not_allowed'],

    ['unknown query param', req('GET', 'https://api.example.com/user?x=1'), 'query_not_allowed'],
    ['value fails the pattern', req('GET', 'https://api.example.com/user/repos?visibility=all&per_page=1000'), 'query_not_allowed'],
    ['pattern is anchored', req('GET', 'https://api.example.com/user/repos?visibility=allx'), 'query_not_allowed'],
    ['missing required param', req('GET', 'https://api.example.com/user/repos?per_page=10'), 'query_not_allowed'],
    ['repeated non-repeatable param', req('GET', 'https://api.example.com/user/repos?visibility=all&page=1&page=2'), 'query_not_allowed'],
    ['repeatable param with a bad value', req('GET', 'https://api.example.com/repos/o/r/commits?author=a&author=b%20c'), 'query_not_allowed'],
    ['fragment', req('GET', 'https://api.example.com/user#frag'), 'query_not_allowed'],
    ['query on graphql', req('POST', 'https://api.example.com/graphql?x=1', gql(VIEWER_DOC)), 'query_not_allowed'],

    ['graphql doc not byte-equal', req('POST', 'https://api.example.com/graphql', gql(`${VIEWER_DOC} `)), 'graphql_document_not_allowed'],
    ['graphql mutation even if persisted', req('POST', 'https://api.example.com/graphql', gql('mutation Danger { deleteEverything { ok } }')), 'graphql_document_not_allowed'],
    ['graphql extra body key', req('POST', 'https://api.example.com/graphql', gql(VIEWER_DOC, { operationName: 'Viewer' })), 'graphql_document_not_allowed'],
    ['graphql array variables', req('POST', 'https://api.example.com/graphql', JSON.stringify({ query: VIEWER_DOC, variables: [1] })), 'graphql_document_not_allowed'],
    ['graphql body not JSON', req('POST', 'https://api.example.com/graphql', 'query=x'), 'graphql_document_not_allowed'],
    ['graphql without a body', req('POST', 'https://api.example.com/graphql'), 'graphql_document_not_allowed'],
    ['graphql JSON array body', req('POST', 'https://api.example.com/graphql', '[]'), 'graphql_document_not_allowed'],
  ])('%s', (_name, r, expected) => {
    expect(deniedCode(() => assertRequestAllowed(policy(), r))).toBe(expected);
  });

  it('limits routes to the given categories', () => {
    expect(deniedCode(() => assertRequestAllowed(policy(READ), req('POST', 'https://api.example.com/device/code?client_id=a')))).toBe(
      'route_not_allowed',
    );
    expect(deniedCode(() => assertRequestAllowed(policy(AUTH), req('GET', 'https://api.example.com/user')))).toBe('route_not_allowed');
    expect(deniedCode(() => assertRequestAllowed(policy(READ), req('POST', 'https://auth.example.com/login/oauth/access_token')))).toBe(
      'route_not_allowed',
    );
  });

  it('matches routes below the base URL path prefix', () => {
    const p = policy(READ, 'https://git.example.com/api/v3');
    expect(deniedCode(() => assertRequestAllowed(p, req('GET', 'https://git.example.com/api/v3/user')))).toBe('allowed');
    expect(deniedCode(() => assertRequestAllowed(p, req('GET', 'https://git.example.com/user')))).toBe('route_not_allowed');
    expect(deniedCode(() => assertRequestAllowed(p, req('GET', 'https://git.example.com/api/v3x/user')))).toBe('route_not_allowed');
    const slash = policy(READ, 'https://git.example.com/api/v3/');
    expect(deniedCode(() => assertRequestAllowed(slash, req('GET', 'https://git.example.com/api/v3/user')))).toBe('allowed');
  });

  it('rejects graphql without persisted documents', () => {
    const p = { manifest, baseUrl: new URL('https://api.example.com'), categories: READ };
    expect(deniedCode(() => assertRequestAllowed(p, req('POST', 'https://api.example.com/graphql', gql(VIEWER_DOC))))).toBe(
      'graphql_document_not_allowed',
    );
  });

  it('refuses a manifest with an auth route but no authOrigin', () => {
    const bad = testManifest({ allowedRoutes: [{ category: 'token', method: 'POST', pathPattern: '/t', origin: 'auth' }] });
    expect(() => assertRequestAllowed({ manifest: bad, baseUrl: new URL('https://api.example.com'), categories: AUTH }, req('POST', 'https://api.example.com/t'))).toThrow(
      /authOrigin/,
    );
  });

  it('error messages carry the code only', () => {
    try {
      assertRequestAllowed(policy(), req('GET', 'https://api.example.com/user?access_token=sekrit-value'));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(RouteDeniedError);
      const err = e as RouteDeniedError;
      expect(err.message).toBe('request denied: credential_in_query');
      expect(err.message).not.toContain('sekrit');
      expect(err.message).not.toContain('example.com');
      expect(err.name).toBe('RouteDeniedError');
    }
    expect(isRouteDeniedError(new Error('x'))).toBe(false);
  });
});

type Responder = (r: HttpRequest) => HttpResponse;

function fakeTransport(responder: Responder): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(r) {
      sent.push(r);
      return responder(r);
    },
  };
}

const res = (status: number, headers: Record<string, string> = {}, bodyText = ''): HttpResponse => ({ status, headers, bodyText });
const signal = new AbortController().signal;

async function deniedAsync(p: Promise<unknown>): Promise<RouteDeniedCode | 'allowed'> {
  try {
    await p;
    return 'allowed';
  } catch (e) {
    if (isRouteDeniedError(e)) return e.code;
    throw e;
  }
}

describe('createGuardedHttpClient', () => {
  const guarded = (inner: HttpClient, categories = READ) =>
    createGuardedHttpClient({ manifest, baseUrl: new URL('https://api.example.com'), categories, graphqlDocuments: GUARD_DOCS, inner });

  it('passes allowed requests through unchanged', async () => {
    const inner = fakeTransport(() => res(200, {}, '{"ok":true}'));
    const r = req('GET', 'https://api.example.com/user');
    const out = await guarded(inner).send(r, signal);
    expect(out.bodyText).toBe('{"ok":true}');
    expect(inner.sent).toEqual([r]);
  });

  it('never sends a denied request', async () => {
    const inner = fakeTransport(() => res(200));
    expect(await deniedAsync(guarded(inner).send(req('GET', 'https://evil.example.com/user'), signal))).toBe('host_mismatch');
    expect(await deniedAsync(guarded(inner).send(req('POST', 'https://api.example.com/graphql', gql('{ x }')), signal))).toBe(
      'graphql_document_not_allowed',
    );
    expect(inner.sent).toHaveLength(0);
  });

  it('follows an allowed same-origin redirect', async () => {
    const inner = fakeTransport((r) =>
      r.url.pathname === '/repos/old/name' ? res(301, { location: '/repos/new/name' }) : res(200, {}, 'moved'),
    );
    const out = await guarded(inner).send(req('GET', 'https://api.example.com/repos/old/name'), signal);
    expect(out).toEqual(res(200, {}, 'moved'));
    expect(inner.sent.map((r) => r.url.href)).toEqual([
      'https://api.example.com/repos/old/name',
      'https://api.example.com/repos/new/name',
    ]);
    expect(inner.sent[1]?.method).toBe('GET');
    expect(inner.sent[1]?.headers).toEqual({ accept: 'application/json' });
  });

  it.each<[string, string]>([
    ['another host', 'https://evil.example.com/user'],
    ['a disallowed path', '/admin'],
    ['a credential query', '/user?token=abc'],
    ['plain http', 'http://api.example.com/user'],
    ['an unparsable location', 'https://[bad'],
  ])('denies a redirect to %s', async (_name, location) => {
    const inner = fakeTransport(() => res(302, { location }));
    expect(await deniedAsync(guarded(inner).send(req('GET', 'https://api.example.com/user'), signal))).toBe('redirect_denied');
    expect(inner.sent).toHaveLength(1);
  });

  it('stops after three redirects', async () => {
    let n = 0;
    const inner = fakeTransport(() => res(302, { location: `/repos/o/r${++n}` }));
    expect(await deniedAsync(guarded(inner).send(req('GET', 'https://api.example.com/repos/o/r0'), signal))).toBe('redirect_denied');
    expect(inner.sent).toHaveLength(4);
  });

  it('returns a 3xx without Location as-is', async () => {
    const inner = fakeTransport(() => res(304));
    expect((await guarded(inner).send(req('GET', 'https://api.example.com/user'), signal)).status).toBe(304);
    const noLoc = fakeTransport(() => res(302, { location: '' }));
    expect((await guarded(noLoc).send(req('GET', 'https://api.example.com/user'), signal)).status).toBe(302);
  });

  it('turns a POST into a GET on 303 and keeps it on 307/308', async () => {
    const body = gql(VIEWER_DOC);
    const see = fakeTransport((r) => (r.method === 'POST' ? res(303, { location: '/user' }) : res(200)));
    const r = req('POST', 'https://api.example.com/graphql', body);
    r.headers['content-type'] = 'application/json';
    await guarded(see).send(r, signal);
    expect(see.sent[1]).toEqual({ method: 'GET', url: new URL('https://api.example.com/user'), headers: { accept: 'application/json' } });

    const temp = fakeTransport((x) => (x.url.pathname === '/graphql' && x.url.search === '' && temp.sent.length === 1 ? res(307, { location: '/graphql' }) : res(200)));
    await guarded(temp).send(req('POST', 'https://api.example.com/graphql', body), signal);
    expect(temp.sent[1]?.method).toBe('POST');
    expect(temp.sent[1]?.body).toBe(body);
  });

  it('re-checks a redirected POST against the GraphQL rules', async () => {
    const inner = fakeTransport(() => res(308, { location: '/user' }));
    expect(await deniedAsync(guarded(inner).send(req('POST', 'https://api.example.com/graphql', gql(VIEWER_DOC)), signal))).toBe(
      'redirect_denied',
    );
  });

  it('auth client reaches the auth origin only for auth routes', async () => {
    const inner = fakeTransport(() => res(200));
    const auth = guarded(inner, AUTH);
    await auth.send(req('POST', 'https://auth.example.com/login/oauth/access_token', 'code=x'), signal);
    expect(await deniedAsync(auth.send(req('GET', 'https://api.example.com/user'), signal))).toBe('route_not_allowed');
    expect(inner.sent).toHaveLength(1);
  });
});
