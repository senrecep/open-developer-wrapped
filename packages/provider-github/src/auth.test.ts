// AuthStrategy: validation per method, device flow mapping, refresh (with and without a client secret), revoke.
import { isProviderFailure, type ProviderError } from '@odw/provider-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GithubAdapter } from './adapter.js';
import { parseScopesHeader, parseTokenExpiration, type GithubAppOptions } from './auth.js';
import { AUTH_METHOD } from './manifest.js';
import { makeSecret, type Credentials } from './sdk-seam.js';
import {
  API,
  SYNTHETIC,
  conn,
  makeDeps,
  oauthCredentials,
  oauthTokens,
  lifecycle,
  signal,
  tokenCredentials,
  useExchanges,
  useFixtures,
} from './test-support/github.js';

const APP: GithubAppOptions = { appClientId: 'Iv1.synthetic0001', appClientSecret: 'synthetic-client-secret' };
const DEVICE_ONLY_APP: GithubAppOptions = { appClientId: 'Iv1.synthetic0001' };

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

function setup(creds: Credentials = tokenCredentials(), app: GithubAppOptions = APP, method = creds.authMethodId) {
  const deps = makeDeps(creds);
  const adapter = new GithubAdapter(deps, conn(method), { app });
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

function formOf(body: string | undefined): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body ?? ''));
}

describe('header parsing', () => {
  it('parses x-oauth-scopes and the token expiration header', () => {
    expect(parseScopesHeader(undefined)).toBeNull();
    expect(parseScopesHeader('')).toEqual([]);
    expect(parseScopesHeader('repo, read:user ,user:email')).toEqual(['repo', 'read:user', 'user:email']);
    expect(parseTokenExpiration('2026-12-31 00:00:00 UTC')).toBe('2026-12-31T00:00:00.000Z');
    expect(parseTokenExpiration('2026-12-31 03:00:00 +0300')).toBe('2026-12-31T00:00:00.000Z');
    expect(parseTokenExpiration('next tuesday')).toBeUndefined();
  });
});

describe('validate', () => {
  it('fine-grained PAT: account, scope key and expiry from the expiration header', async () => {
    useFixtures('validate-fine-grained');
    const { auth } = setup();
    const v = await auth.validate(tokenCredentials(), signal());
    expect(v).toEqual({
      account: { externalAccountId: 'U_kgDOAAAnEQ', username: 'octocat-1', instanceBaseUrl: 'https://github.com', displayName: 'User One' },
      credentialScopeKey: 'fg:octocat-1',
      expiresAt: '2026-12-31T00:00:00.000Z',
    });
  });

  describe('fine-grained resource owner', () => {
    const viewer = { login: 'octocat-1', id: 10001, node_id: 'U_kgDOAAAnEQ', type: 'User', name: null };
    const userEx = { request: { method: 'GET', url: `${API}/user` }, response: { status: 200, body: viewer } } as const;
    const withOwner = (resourceOwner: string): Credentials => ({ ...(tokenCredentials() as Extract<Credentials, { kind: 'token' }>), resourceOwner });

    it('the viewer as owner: key carries the canonical login, no extra request', async () => {
      useExchanges([userEx]);
      const { auth, deps } = setup();
      const v = await auth.validate(withOwner(' OCTOCAT-1 '), signal());
      expect(v.credentialScopeKey).toBe('fg:octocat-1:octocat-1');
      expect(v.legacyCredentialScopeKey).toBe('fg:octocat-1');
      expect(v.resourceOwner).toBe('octocat-1');
      expect(deps.requests).toHaveLength(1);
    });

    it('an organization owner is confirmed with GET /users/{login} and keyed in lower case', async () => {
      useExchanges([
        userEx,
        { request: { method: 'GET', url: `${API}/users/Example-Org` }, response: { status: 200, body: { login: 'Example-Org', id: 20001, node_id: 'O_kgDOAABOIQ', type: 'Organization' } } },
      ]);
      const { auth } = setup();
      const v = await auth.validate(withOwner('Example-Org'), signal());
      expect(v.credentialScopeKey).toBe('fg:octocat-1:example-org');
      expect(v.resourceOwner).toBe('Example-Org');
    });

    it('an unknown owner (404) or a malformed one fails with unknown_resource_owner', async () => {
      useExchanges([userEx, { request: { method: 'GET', url: `${API}/users/nobody-here` }, response: { status: 404, body: { message: 'Not Found' } } }]);
      const { auth } = setup();
      const unknown = { kind: 'Forbidden', cause: 'unknown', detail: 'unknown_resource_owner' };
      expect(await failure(auth.validate(withOwner('nobody-here'), signal()))).toEqual(unknown);
      useExchanges([userEx]);
      for (const bad of ['-x', 'a--b', 'x-', 'a/b', 'a'.repeat(40), '../user']) {
        expect(await failure(auth.validate(withOwner(bad), signal()))).toEqual(unknown);
      }
    });

    it('another user (not the viewer) or a 403 lookup fails with unknown_resource_owner', async () => {
      const unknown = { kind: 'Forbidden', cause: 'unknown', detail: 'unknown_resource_owner' };
      useExchanges([
        userEx,
        { request: { method: 'GET', url: `${API}/users/octocat-2` }, response: { status: 200, body: { login: 'octocat-2', id: 10002, node_id: 'U_kgDOAAAnEg', type: 'User' } } },
      ]);
      expect(await failure(setup().auth.validate(withOwner('octocat-2'), signal()))).toEqual(unknown);
      useExchanges([userEx, { request: { method: 'GET', url: `${API}/users/example-org` }, response: { status: 403, body: { message: 'Forbidden' } } }]);
      expect(await failure(setup().auth.validate(withOwner('example-org'), signal()))).toEqual(unknown);
    });

    it('validateConnection reports unknown_resource_owner as a check code', async () => {
      useExchanges([userEx, { request: { method: 'GET', url: `${API}/users/nobody-here` }, response: { status: 404, body: { message: 'Not Found' } } }]);
      const { adapter } = setup(withOwner('nobody-here'));
      expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'unknown_resource_owner' });
    });
  });

  it('a classic token entered as a fine-grained PAT is rejected (x-oauth-scopes present)', async () => {
    useFixtures('validate-classic-on-fine-grained');
    const { auth, adapter } = setup(tokenCredentials(AUTH_METHOD.fineGrained, SYNTHETIC.classic));
    expect(await failure(auth.validate(tokenCredentials(AUTH_METHOD.fineGrained, SYNTHETIC.classic), signal()))).toEqual({
      kind: 'Forbidden',
      cause: 'unknown',
      detail: 'forbidden_scope_present',
    });
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'forbidden_scope_present' });
  });

  it('classic PAT with repo: scopes are reported', async () => {
    useFixtures('validate-classic');
    const creds = tokenCredentials(AUTH_METHOD.classic, SYNTHETIC.classic);
    const { adapter } = setup(creds);
    expect(await adapter.validateConnection(signal())).toEqual({
      ok: true,
      account: { externalAccountId: 'U_kgDOAAAnEQ', username: 'octocat-1', instanceBaseUrl: 'https://github.com', displayName: 'User One' },
      scopes: ['repo', 'read:user', 'user:email'],
    });
  });

  it('classic PAT without repo is missing_scope', async () => {
    useFixtures('validate-classic-missing-repo');
    const { adapter } = setup(tokenCredentials(AUTH_METHOD.classic, SYNTHETIC.classic));
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'missing_scope' });
  });

  it('pending organization approval (403) is pending_approval', async () => {
    useFixtures('pending-approval-403');
    const { adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'pending_approval' });
  });

  it('SAML SSO enforcement (403 + x-github-sso) is sso_required', async () => {
    useFixtures('sso-required');
    const { adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'sso_required' });
  });

  it('401 on a token is auth_expired without a refresh', async () => {
    useExchanges([{ request: { method: 'GET', url: `${API}/user` }, response: { status: 401, body: { message: 'Bad credentials' } } }]);
    const { adapter, deps } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'auth_expired' });
    expect(deps.requests).toHaveLength(1);
  });

  it('GitHub App user token: refreshable 401 is retried once after a refresh', async () => {
    useExchanges([
      { request: { method: 'GET', url: `${API}/user` }, response: { status: 401, body: { message: 'Bad credentials' } } },
      { request: { method: 'GET', url: `${API}/user` }, response: { status: 200, body: { login: 'octocat-1', id: 10001, node_id: 'U_kgDOAAAnEQ', type: 'User', name: null } } },
    ]);
    const { adapter, deps } = setup(oauthCredentials());
    expect(await adapter.validateConnection(signal())).toEqual({
      ok: true,
      account: { externalAccountId: 'U_kgDOAAAnEQ', username: 'octocat-1', instanceBaseUrl: 'https://github.com' },
    });
    expect(deps.requests).toHaveLength(2);
  });

  it('GitHub App method: scope key per App; without a client id the method is unsupported', async () => {
    useFixtures('validate-fine-grained');
    const { auth } = setup(oauthCredentials());
    expect((await auth.validate(oauthCredentials(), signal())).credentialScopeKey).toBe('app:Iv1.synthetic0001');
    const bare = setup(oauthCredentials(), {});
    expect(await bare.adapter.validateConnection(signal())).toEqual({ ok: false, code: 'unsupported_auth_method' });
  });

  it('rejects a credential kind that does not fit the method, and unknown methods', async () => {
    const { auth } = setup();
    expect(await failure(auth.validate({ kind: 'token', authMethodId: AUTH_METHOD.app, token: makeSecret('x') }, signal()))).toMatchObject({ kind: 'Unsupported' });
    expect(await failure(auth.validate({ kind: 'oauth', authMethodId: AUTH_METHOD.classic, tokens: oauthTokens() }, signal()))).toMatchObject({ kind: 'Unsupported' });
    expect(await failure(auth.validate(tokenCredentials('basic'), signal()))).toMatchObject({ kind: 'Unsupported' });
  });
});

describe('authorize', () => {
  it('adds the bearer token and the pinned API version, keeping other headers', () => {
    const { auth } = setup();
    const req = auth.authorize({ method: 'GET', url: new URL(`${API}/user`), headers: { accept: 'application/json' } }, tokenCredentials());
    expect(req.headers).toEqual({ accept: 'application/json', authorization: `Bearer ${SYNTHETIC.fineGrained}`, 'x-github-api-version': '2022-11-28' });
    const o = auth.authorize({ method: 'GET', url: new URL(`${API}/user`), headers: {} }, oauthCredentials());
    expect(o.headers['authorization']).toBe(`Bearer ${SYNTHETIC.access}`);
  });
});

describe('web flow', () => {
  it('builds the authorize URL with PKCE and needs a client secret', () => {
    const { auth } = setup(oauthCredentials());
    const u = auth.beginAuthorization!({ redirectUri: 'https://odw.example.com/callback', state: 'st', codeChallenge: 'cc' });
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'Iv1.synthetic0001',
      redirect_uri: 'https://odw.example.com/callback',
      state: 'st',
      code_challenge: 'cc',
      code_challenge_method: 'S256',
    });
    const deviceOnly = setup(oauthCredentials(), DEVICE_ONLY_APP);
    expect(() => deviceOnly.auth.beginAuthorization!({ redirectUri: 'https://odw.example.com/callback', state: 'st' })).toThrow();
  });

  it('exchanges the code for a token set', async () => {
    useFixtures('refresh-success');
    const { auth, deps } = setup(oauthCredentials());
    const t = await auth.completeAuthorization!({ code: 'synthetic-code', redirectUri: 'https://odw.example.com/callback', codeVerifier: 'cv' });
    expect(t.accessToken.reveal()).toBe('synthetic-access-2');
    expect(formOf(deps.requests[0]?.body)).toEqual({
      client_id: 'Iv1.synthetic0001',
      client_secret: 'synthetic-client-secret',
      code: 'synthetic-code',
      redirect_uri: 'https://odw.example.com/callback',
      code_verifier: 'cv',
    });
  });
});

describe('device flow', () => {
  it('maps pending -> slow_down -> complete', async () => {
    useFixtures('device-flow');
    const { auth, deps } = setup(oauthCredentials(), DEVICE_ONLY_APP);
    const d = await auth.beginDeviceAuthorization!(signal());
    expect(d).toMatchObject({ userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresInSec: 900, intervalSec: 5 });
    expect(String(d.deviceCode)).not.toContain('synthetic-device-code');
    expect(await auth.pollDeviceAuthorization!(d.deviceCode, signal())).toEqual({ status: 'pending' });
    expect(await auth.pollDeviceAuthorization!(d.deviceCode, signal())).toEqual({ status: 'slow_down', intervalSec: 10 });
    const done = await auth.pollDeviceAuthorization!(d.deviceCode, signal());
    expect(done.status).toBe('complete');
    if (done.status !== 'complete') return;
    expect(done.tokens.accessToken.reveal()).toBe('synthetic-access-1');
    expect(done.tokens.refreshToken?.reveal()).toBe('synthetic-refresh-1');
    expect(done.tokens.expiresAt).toBe('2026-06-01T08:00:00.000Z');
    expect(done.tokens.tokenType).toBe('bearer');
    // No client secret in the device flow.
    expect(formOf(deps.requests[1]?.body)).toEqual({ client_id: 'Iv1.synthetic0001', device_code: 'synthetic-device-code', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    expect(deps.requests.map((r) => `${r.method} ${r.url.origin}${r.url.pathname}`)).toEqual([
      'POST https://github.com/login/device/code',
      ...Array(3).fill('POST https://github.com/login/oauth/access_token'),
    ]);
  });

  it.each([
    ['expired_token', { status: 'expired' }],
    ['incorrect_device_code', { status: 'expired' }],
    ['access_denied', { status: 'denied' }],
  ] as const)('%s -> %j', async (error, expected) => {
    useExchanges([{ request: { method: 'POST', url: 'https://github.com/login/oauth/access_token' }, response: { status: 200, body: { error } } }]);
    const { auth } = setup(oauthCredentials(), DEVICE_ONLY_APP);
    expect(await auth.pollDeviceAuthorization!(makeSecret('synthetic-device-code'), signal())).toEqual(expected);
  });

  it('slow_down without an interval adds five seconds to the default', async () => {
    useExchanges([{ request: { method: 'POST', url: 'https://github.com/login/oauth/access_token' }, response: { status: 200, body: { error: 'slow_down' } } }]);
    const { auth } = setup(oauthCredentials(), DEVICE_ONLY_APP);
    expect(await auth.pollDeviceAuthorization!(makeSecret('synthetic-device-code'), signal())).toEqual({ status: 'slow_down', intervalSec: 10 });
  });

  it('without a client id the device flow is unsupported', async () => {
    const { auth } = setup(oauthCredentials(), {});
    expect(await failure(auth.beginDeviceAuthorization!(signal()))).toMatchObject({ kind: 'Unsupported' });
  });
});

describe('refresh', () => {
  it('sends the client secret when configured and returns the rotated token set', async () => {
    useFixtures('refresh-success');
    const { auth, deps } = setup(oauthCredentials());
    const t = await auth.refresh!(oauthTokens(), signal());
    expect(t.accessToken.reveal()).toBe('synthetic-access-2');
    expect(t.refreshToken?.reveal()).toBe('synthetic-refresh-2');
    expect(t.refreshTokenExpiresAt).toBe('2026-12-02T00:00:00.000Z');
    expect(formOf(deps.requests[0]?.body)).toEqual({
      client_id: 'Iv1.synthetic0001',
      client_secret: 'synthetic-client-secret',
      grant_type: 'refresh_token',
      refresh_token: SYNTHETIC.refresh,
    });
  });

  it('omits client_secret for a device-flow-only App', async () => {
    useFixtures('refresh-success');
    const { auth, deps } = setup(oauthCredentials(), DEVICE_ONLY_APP);
    await auth.refresh!(oauthTokens(), signal());
    expect(formOf(deps.requests[0]?.body)).toEqual({ client_id: 'Iv1.synthetic0001', grant_type: 'refresh_token', refresh_token: SYNTHETIC.refresh });
  });

  it('invalid_grant is AuthExpired, not refreshable, and flags the grant as revoked', async () => {
    useFixtures('refresh-invalid-grant');
    const { auth } = setup(oauthCredentials());
    expect(await failure(auth.refresh!(oauthTokens(), signal()))).toEqual({ kind: 'AuthExpired', refreshable: false, grantRevoked: true });
  });

  it('unauthorized_client is AuthExpired without grantRevoked: a configuration error keeps the stored tokens (SC-3)', async () => {
    useFixtures('refresh-unauthorized-client');
    const { auth } = setup(oauthCredentials());
    expect(await failure(auth.refresh!(oauthTokens(), signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
  });

  it('a token set without a refresh token cannot be refreshed (no request)', async () => {
    const { auth, deps } = setup(oauthCredentials());
    expect(await failure(auth.refresh!({ accessToken: makeSecret(SYNTHETIC.access), tokenType: 'bearer' }, signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
    expect(deps.requests).toHaveLength(0);
  });

  it('never puts token values in logs', async () => {
    useFixtures('refresh-success');
    const { auth, deps } = setup(oauthCredentials());
    await auth.refresh!(oauthTokens(), signal());
    const logs = JSON.stringify(deps.logs);
    for (const s of [SYNTHETIC.refresh, 'synthetic-access-2', 'synthetic-refresh-2', 'synthetic-client-secret']) expect(logs).not.toContain(s);
  });
});

describe('revoke', () => {
  it('is not_supported for personal access tokens and without App credentials', async () => {
    const { auth, deps } = setup();
    expect(await auth.revoke!(tokenCredentials(), signal())).toBe('not_supported');
    expect(await auth.revoke!(tokenCredentials(AUTH_METHOD.classic, SYNTHETIC.classic), signal())).toBe('not_supported');
    const deviceOnly = setup(oauthCredentials(), DEVICE_ONLY_APP);
    expect(await deviceOnly.auth.revoke!(oauthCredentials(), signal())).toBe('not_supported');
    expect(deps.requests).toHaveLength(0);
    expect(deviceOnly.deps.requests).toHaveLength(0);
  });

  it('deletes the App grant with basic auth when the App is configured', async () => {
    const grant = `${API}/applications/Iv1.synthetic0001/grant`;
    useExchanges([{ request: { method: 'DELETE', url: grant }, response: { status: 204 } }]);
    const { auth, deps } = setup(oauthCredentials());
    expect(await auth.revoke!(oauthCredentials(), signal())).toBe('revoked');
    expect(deps.requests).toHaveLength(1);
    expect(deps.requests[0]?.headers['authorization']).toBe('[masked]');
    useExchanges([{ request: { method: 'DELETE', url: grant }, response: { status: 422, body: { message: 'Invalid' } } }]);
    expect(await setup(oauthCredentials()).auth.revoke!(oauthCredentials(), signal())).toBe('failed');
  });

  it('reports a 404 as failed, not revoked: GitHub could not resolve the token, so the grant may still be live', async () => {
    const grant = `${API}/applications/Iv1.synthetic0001/grant`;
    useExchanges([{ request: { method: 'DELETE', url: grant }, response: { status: 404, body: { message: 'Not Found' } } }]);
    expect(await setup(oauthCredentials()).auth.revoke!(oauthCredentials(), signal())).toBe('failed');
  });
});
