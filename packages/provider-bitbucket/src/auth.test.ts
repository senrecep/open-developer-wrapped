// Bitbucket auth: API-token Basic signing, validation, the OAuth authorization-code flow with client authentication,
// rotating refresh, missing consumer configuration, and secrets never reaching logs or recorded requests.
import { toInstantUtc } from '@odw/domain';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BitbucketAdapter } from './adapter.js';
import type { BitbucketOAuthOptions } from './auth.js';
import { createBitbucketProvider } from './index.js';
import { AUTH_METHOD } from './manifest.js';
import { isProviderFailure, makeSecret, type Credentials, type HttpRequest, type ProviderError } from './sdk-seam.js';
import {
  API,
  SYNTHETIC,
  conn,
  makeDeps,
  oauthCredentials,
  oauthTokens,
  lifecycle,
  server,
  signal,
  tokenCredentials,
  useFixtures,
} from './test-support/bitbucket.js';
import type { TestDeps } from '@odw/provider-sdk/testkit';

const CONSUMER: BitbucketOAuthOptions = { oauthClientId: SYNTHETIC.clientId, oauthClientSecret: SYNTHETIC.clientSecret };
const TOKEN_URL = 'https://bitbucket.org/site/oauth2/access_token';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

function setup(creds: Credentials = tokenCredentials(), oauth: BitbucketOAuthOptions = CONSUMER) {
  const deps = makeDeps(creds);
  const adapter = new BitbucketAdapter(deps, conn(creds.authMethodId), { oauth });
  return { deps, adapter, auth: adapter.auth };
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

function sync(f: () => unknown): ProviderError {
  try {
    f();
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

const basic = (user: string, secret: string): string => `Basic ${Buffer.from(`${user}:${secret}`, 'utf8').toString('base64')}`;
const req = (url: string): HttpRequest => ({ method: 'GET', url: new URL(url), headers: { accept: 'application/json' } });

/**
 * No secret value appears in the logs, nor in any recorded request URL or header. (A refresh grant necessarily carries
 * the refresh token in its POST body, which the testkit records verbatim; bodies are therefore not checked here.)
 */
function expectNoSecrets(deps: TestDeps): void {
  const text = JSON.stringify({ logs: deps.logs, requests: deps.requests.map((r) => ({ url: r.url.href, headers: r.headers })) });
  for (const s of [SYNTHETIC.apiToken, SYNTHETIC.clientSecret, SYNTHETIC.access, SYNTHETIC.refresh, SYNTHETIC.rotatedAccess, SYNTHETIC.rotatedRefresh]) {
    expect(text).not.toContain(s);
    expect(text).not.toContain(Buffer.from(s).toString('base64'));
  }
  expect(text).not.toContain(Buffer.from(`${SYNTHETIC.username}:${SYNTHETIC.apiToken}`).toString('base64'));
  expect(text).not.toContain(Buffer.from(`${SYNTHETIC.clientId}:${SYNTHETIC.clientSecret}`).toString('base64'));
}

describe('request signing', () => {
  it('signs API requests with Basic username:token for API tokens', () => {
    const { auth } = setup();
    const signed = auth.authorize(req(`${API}/2.0/user`), tokenCredentials());
    expect(signed.headers['authorization']).toBe(basic('octocat', SYNTHETIC.apiToken));
    expect(signed.headers['accept']).toBe('application/json');
  });

  it('signs with Bearer for OAuth and never signs other origins', () => {
    const { auth } = setup(oauthCredentials());
    expect(auth.authorize(req(`${API}/2.0/user`), oauthCredentials()).headers['authorization']).toBe(`Bearer ${SYNTHETIC.access}`);
    for (const other of ['https://bitbucket.org/site/oauth2/access_token', 'https://example.com/2.0/user', 'http://api.bitbucket.org/2.0/user']) {
      expect(auth.authorize(req(other), oauthCredentials()).headers['authorization']).toBeUndefined();
      expect(auth.authorize(req(other), tokenCredentials()).headers['authorization']).toBeUndefined();
    }
  });

  it('the Basic header reaches the server on the wire', async () => {
    const seen: Array<string | null> = [];
    server.resetHandlers(
      http.get(`${API}/2.0/repositories/octo-team/hello-world/refs/branches`, ({ request }) => {
        seen.push(request.headers.get('authorization'));
        return HttpResponse.json({ values: [] });
      }),
    );
    const { deps, adapter } = setup();
    for await (const _ of adapter.listBranches({ externalRepositoryId: '{x}', fullName: 'octo-team/hello-world' }, {}, signal())) {
      // drain
    }
    expect(seen).toEqual([basic('octocat', SYNTHETIC.apiToken)]);
    expect(deps.requests[0]?.headers['authorization']).toBe('[masked]');
    expectNoSecrets(deps);
  });

  it('a token credential without a username cannot be signed', () => {
    const { auth } = setup();
    const creds: Credentials = { kind: 'token', authMethodId: AUTH_METHOD.apiToken, token: makeSecret(SYNTHETIC.apiToken), username: '' };
    expect(sync(() => auth.authorize(req(`${API}/2.0/user`), creds))).toEqual({ kind: 'AuthExpired', refreshable: false });
  });

  it('rejects credentials of another provider method', () => {
    const { auth } = setup();
    const foreign: Credentials = { kind: 'token', authMethodId: 'bitbucket_app_password', token: makeSecret(SYNTHETIC.apiToken), username: 'octocat' };
    expect(sync(() => auth.authorize(req(`${API}/2.0/user`), foreign))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
  });
});

describe('validation', () => {
  it('API token: account, scope key, scopes header and expiry', async () => {
    useFixtures('auth-validate');
    const creds: Credentials = {
      kind: 'token',
      authMethodId: AUTH_METHOD.apiToken,
      token: makeSecret(SYNTHETIC.apiToken),
      username: SYNTHETIC.username,
      expiresAt: toInstantUtc(Date.parse('2027-01-01T00:00:00.000Z')),
    };
    const { deps, auth, adapter } = setup(creds);
    const v = await auth.validate(creds, signal());
    expect(v).toEqual({
      account: { externalAccountId: '557058:00000000-0000-4000-8000-000000000001', username: 'octocat', instanceBaseUrl: 'https://bitbucket.org', displayName: 'Octo Cat' },
      credentialScopeKey: 'api_token:557058:00000000-0000-4000-8000-000000000001',
      scopes: ['read:user:bitbucket', 'read:workspace:bitbucket', 'read:repository:bitbucket', 'read:pullrequest:bitbucket'],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    useFixtures('auth-validate');
    expect(await adapter.validateConnection(signal())).toMatchObject({ ok: true, account: { username: 'octocat' } });
    expect(deps.requests.map((r) => `${r.method} ${r.url.pathname}${r.url.search}`)).toEqual([
      'GET /2.0/user',
      'GET /2.0/user/workspaces?pagelen=1',
      'GET /2.0/user',
      'GET /2.0/user/workspaces?pagelen=1',
    ]);
    expectNoSecrets(deps);
  });

  it('maps 401 to auth_expired and a workspace 403 to missing_scope', async () => {
    useFixtures('auth-validate-401');
    expect(await setup().adapter.validateConnection(signal())).toEqual({ ok: false, code: 'auth_expired' });
    useFixtures('auth-validate-403');
    expect(await setup().adapter.validateConnection(signal())).toEqual({ ok: false, code: 'missing_scope' });
  });

  it('OAuth validation without consumer configuration is an unsupported method', async () => {
    const { adapter } = setup(oauthCredentials(), {});
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'unsupported_auth_method' });
  });

  it('OAuth validation keys the credential scope by the consumer', async () => {
    useFixtures('auth-validate');
    const creds = oauthCredentials();
    const { auth } = setup(creds);
    const v = await auth.validate(creds, signal());
    expect(v.credentialScopeKey).toBe(`oauth:${SYNTHETIC.clientId}`);
  });
});

describe('OAuth consumer flow', () => {
  it('builds the authorization URL without PKCE', () => {
    const { auth } = setup(oauthCredentials());
    const u = auth.beginAuthorization({ redirectUri: 'https://odw.example.com/callback', state: 'state-123', codeChallenge: 'ignored' });
    expect(u.origin + u.pathname).toBe('https://bitbucket.org/site/oauth2/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: SYNTHETIC.clientId, response_type: 'code', state: 'state-123' });
  });

  it('exchanges the code with HTTP Basic client authentication and a form body', async () => {
    const captured: Array<{ method: string; auth: string | null; type: string | null; body: string }> = [];
    server.resetHandlers(
      http.post(TOKEN_URL, async ({ request }) => {
        captured.push({
          method: request.method,
          auth: request.headers.get('authorization'),
          type: request.headers.get('content-type'),
          body: await request.text(),
        });
        return HttpResponse.json({ access_token: SYNTHETIC.access, refresh_token: SYNTHETIC.refresh, token_type: 'bearer', expires_in: 7200, scopes: 'account email repository pullrequest' });
      }),
    );
    const { deps, auth } = setup(oauthCredentials());
    const startedAt = deps.clock.now().getTime();
    const set = await auth.completeAuthorization({ code: 'synthetic-code-1', redirectUri: 'https://odw.example.com/callback' });
    expect(captured).toEqual([
      {
        method: 'POST',
        auth: basic(SYNTHETIC.clientId, SYNTHETIC.clientSecret),
        type: 'application/x-www-form-urlencoded',
        body: 'grant_type=authorization_code&code=synthetic-code-1',
      },
    ]);
    expect(set.accessToken.reveal()).toBe(SYNTHETIC.access);
    expect(set.refreshToken?.reveal()).toBe(SYNTHETIC.refresh);
    expect(set.tokenType).toBe('bearer');
    expect(set.scopes).toEqual(['account', 'email', 'repository', 'pullrequest']);
    // expires_in is relative to the (fake, auto-advancing) clock at exchange time.
    const expiry = Date.parse(set.expiresAt ?? '');
    expect(expiry).toBeGreaterThanOrEqual(startedAt + 7200 * 1000);
    expect(expiry).toBeLessThanOrEqual(deps.clock.now().getTime() + 7200 * 1000);
    expect(deps.requests.map((r) => `${r.method} ${r.url.href}`)).toEqual([`POST ${TOKEN_URL}`]);
    expect(deps.requests[0]?.headers['authorization']).toBe('[masked]');
    expectNoSecrets(deps);
  });

  it('serves the recorded code exchange fixture', async () => {
    useFixtures('oauth-code');
    const { auth } = setup(oauthCredentials());
    const set = await auth.completeAuthorization({ code: 'synthetic-code-1', redirectUri: 'https://odw.example.com/callback' });
    expect(set.accessToken.reveal()).toBe(SYNTHETIC.access);
  });

  it('refresh rotates both tokens', async () => {
    useFixtures('oauth-refresh');
    const { deps, auth } = setup(oauthCredentials());
    const next = await auth.refresh(oauthTokens(), signal());
    expect(next.accessToken.reveal()).toBe(SYNTHETIC.rotatedAccess);
    expect(next.refreshToken?.reveal()).toBe(SYNTHETIC.rotatedRefresh);
    expect(deps.requests.every((r) => r.method === 'POST' && r.url.href === TOKEN_URL)).toBe(true);
    expectNoSecrets(deps);
  });

  it('keeps the previous refresh token when none is returned', async () => {
    server.resetHandlers(http.post(TOKEN_URL, () => HttpResponse.json({ access_token: SYNTHETIC.rotatedAccess, token_type: 'bearer' })));
    const { auth } = setup(oauthCredentials());
    const next = await auth.refresh(oauthTokens(), signal());
    expect(next.accessToken.reveal()).toBe(SYNTHETIC.rotatedAccess);
    expect(next.refreshToken?.reveal()).toBe(SYNTHETIC.refresh);
    expect(next.expiresAt).toBeUndefined();
  });

  it('a revoked refresh token is not refreshable again', async () => {
    useFixtures('oauth-invalid-grant');
    const { auth } = setup(oauthCredentials());
    expect(await failure(auth.refresh(oauthTokens(), signal()))).toEqual({ kind: 'AuthExpired', refreshable: false, grantRevoked: true });
  });

  it('a client error on refresh is AuthExpired without grantRevoked, so the stored tokens survive (SC-3)', async () => {
    const answers: Array<() => Response> = [
      () => HttpResponse.json({ error: 'invalid_client', error_description: 'Invalid OAuth client credentials' }, { status: 401 }),
      () => HttpResponse.json({ error: 'unauthorized_client' }, { status: 400 }),
      // A proxy in front of the token endpoint: no OAuth error body.
      () => new HttpResponse('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } }),
    ];
    for (const answer of answers) {
      server.resetHandlers(http.post(TOKEN_URL, answer));
      expect(await failure(setup(oauthCredentials()).auth.refresh(oauthTokens(), signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
    }
  });

  it('maps token endpoint 429 and 5xx', async () => {
    server.resetHandlers(http.post(TOKEN_URL, () => new HttpResponse('slow down', { status: 429, headers: { 'content-type': 'text/plain' } })));
    expect(await failure(setup(oauthCredentials()).auth.refresh(oauthTokens(), signal()))).toEqual({ kind: 'RateLimited', scope: 'unknown' });
    server.resetHandlers(http.post(TOKEN_URL, () => new HttpResponse('oops', { status: 503 })));
    expect(await failure(setup(oauthCredentials()).auth.refresh(oauthTokens(), signal()))).toEqual({ kind: 'Transient', status: 503, retryable: true });
  });

  it('is unavailable without both the client id and the client secret', async () => {
    for (const oauth of [{}, { oauthClientId: SYNTHETIC.clientId }, { oauthClientSecret: SYNTHETIC.clientSecret }, { oauthClientId: '', oauthClientSecret: '' }]) {
      const { auth, deps } = setup(oauthCredentials(), oauth);
      expect(auth.oauthAvailable).toBe(false);
      expect(sync(() => auth.beginAuthorization({ redirectUri: 'https://odw.example.com/callback', state: 's' }))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
      expect(await failure(auth.completeAuthorization({ code: 'c', redirectUri: 'https://odw.example.com/callback' }))).toEqual({
        kind: 'Unsupported',
        capability: 'auth_method',
      });
      expect(await failure(auth.refresh(oauthTokens(), signal()))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
      expect(deps.requests).toEqual([]);
    }
    expect(setup(oauthCredentials()).auth.oauthAvailable).toBe(true);
  });

  it('revocation is not supported by Bitbucket', async () => {
    const { auth, deps } = setup(oauthCredentials());
    expect(await auth.revoke(oauthCredentials(), signal())).toBe('not_supported');
    expect(deps.requests).toEqual([]);
  });
});

describe('factory', () => {
  it('passes the consumer configuration to the adapter', () => {
    const deps = makeDeps(oauthCredentials());
    const withConsumer = createBitbucketProvider(CONSUMER).create(deps, conn(AUTH_METHOD.oauth)) as BitbucketAdapter;
    const without = createBitbucketProvider().create(deps, conn(AUTH_METHOD.oauth)) as BitbucketAdapter;
    expect(withConsumer.auth.oauthAvailable).toBe(true);
    expect(without.auth.oauthAvailable).toBe(false);
  });
});
