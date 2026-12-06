// GitLab auth: Bearer signing on the API origin only, the OAuth authorization-code + PKCE flow under the instance's
// relative root, rotating refresh, revoke, credential inspection (scope allow-list, PAT expiry), validateConnection
// error mapping, and secrets never reaching logs or recorded request URLs and headers.
import type { TestDeps } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GitlabAdapter } from './adapter.js';
import { checkScopes, patExpiry } from './auth.js';
import { AUTH_METHOD } from './manifest.js';
import { isProviderFailure, makeSecret, type Credentials, type HttpRequest, type ProviderError } from './sdk-seam.js';
import {
  ROOT,
  SYNTHETIC,
  conn,
  factory,
  get,
  json,
  lifecycle,
  makeDeps,
  oauthCredentials,
  oauthTokens,
  patCredentials,
  post,
  signal,
  useExchanges,
  type Edition,
} from './test-support/gitlab.js';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

const CE = ROOT.ce;
const TOKEN_URL = `${CE}/oauth/token`;
const REVOKE_URL = `${CE}/oauth/revoke`;
const REDIRECT = 'https://wrapped.example.org/api/connections/oauth/callback';

function setup(edition: Edition = 'ce', creds: Credentials = patCredentials(), oauth = true): { deps: TestDeps; adapter: GitlabAdapter } {
  const f = factory(edition, oauth);
  const deps = makeDeps(edition, creds, f);
  const adapter = f.create(deps, conn(edition, creds.authMethodId)) as GitlabAdapter;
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

function syncFailure(f: () => unknown): ProviderError {
  try {
    f();
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

const req = (url: string): HttpRequest => ({ method: 'GET', url: new URL(url), headers: { accept: 'application/json' } });

/** No secret appears in the logs or in any recorded request URL or header (token POST bodies carry them by design). */
function expectNoSecrets(deps: TestDeps): void {
  const text = JSON.stringify({ logs: deps.logs, requests: deps.requests.map((r) => ({ url: r.url.href, headers: r.headers })) });
  for (const s of Object.values(SYNTHETIC)) {
    if (s === SYNTHETIC.clientId) continue;
    expect(text).not.toContain(s);
  }
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const tokenBody = { access_token: SYNTHETIC.rotatedAccess, refresh_token: SYNTHETIC.rotatedRefresh, token_type: 'Bearer', expires_in: 7200, scope: 'read_api read_user', created_at: 1780272000 };
const PAT_SELF = '/api/v4/personal_access_tokens/self';
const patSelf = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 77,
  name: 'Open Developer Wrapped',
  revoked: false,
  created_at: '2026-01-01T00:00:00.000Z',
  scopes: ['read_api', 'read_user'],
  user_id: 4001,
  active: true,
  expires_at: '2026-12-31',
  ...o,
});
const USER = { id: 4001, username: 'octocat', name: 'Octo Cat', email: 'octocat@example.com' };
const metadata = (version: string, enterprise = false): ReturnType<typeof json> => json({ version, revision: 'abc', kas: { enabled: false }, enterprise });

describe('request signing', () => {
  it('signs API requests with a Bearer token, PAT or OAuth', () => {
    const { adapter } = setup();
    expect(adapter.auth.authorize(req(`${CE}/api/v4/user`), patCredentials()).headers['authorization']).toBe(`Bearer ${SYNTHETIC.pat}`);
    expect(adapter.auth.authorize(req(`${CE}/api/v4/user`), oauthCredentials()).headers['authorization']).toBe(`Bearer ${SYNTHETIC.access}`);
  });

  it('never sends a credential to another origin', () => {
    const { adapter } = setup();
    expect(adapter.auth.authorize(req('https://gitlab.com/api/v4/user'), patCredentials()).headers['authorization']).toBeUndefined();
    expect(adapter.auth.authorize(req('https://evil.example.org/api/v4/user'), oauthCredentials()).headers['authorization']).toBeUndefined();
  });

  it('refuses credentials of another auth method', () => {
    const { adapter } = setup();
    const foreign: Credentials = { kind: 'token', authMethodId: AUTH_METHOD.oauth, token: makeSecret(SYNTHETIC.pat) };
    expect(syncFailure(() => adapter.auth.authorize(req(`${CE}/api/v4/user`), foreign))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
  });
});

describe('OAuth authorization code + PKCE', () => {
  it('builds the authorize URL under the relative root with read-only scopes and S256', () => {
    const { adapter } = setup();
    const u = adapter.auth.beginAuthorization!({ redirectUri: REDIRECT, state: 'state-1', codeChallenge: 'challenge-1' });
    expect(`${u.origin}${u.pathname}`).toBe(`${CE}/oauth/authorize`);
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: SYNTHETIC.clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      state: 'state-1',
      scope: 'read_api read_user',
      code_challenge: 'challenge-1',
      code_challenge_method: 'S256',
    });
    expect(u.searchParams.get('scope')).not.toMatch(/\bapi\b(?!_)/);
  });

  it('requires PKCE and a configured application', () => {
    expect(syncFailure(() => setup().adapter.auth.beginAuthorization!({ redirectUri: REDIRECT, state: 's' }))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
    expect(syncFailure(() => setup('ce', patCredentials(), false).adapter.auth.beginAuthorization!({ redirectUri: REDIRECT, state: 's', codeChallenge: 'c' }))).toEqual({
      kind: 'Unsupported',
      capability: 'auth_method',
    });
  });

  it('exchanges the code at the root-prefixed token route with the verifier and client credentials in the body', async () => {
    const body = form({ grant_type: 'authorization_code', code: 'code-1', redirect_uri: REDIRECT, code_verifier: 'verifier-1', client_id: SYNTHETIC.clientId, client_secret: SYNTHETIC.clientSecret });
    useExchanges([post(TOKEN_URL, body, json(tokenBody))]);
    const { deps, adapter } = setup();
    const t = await adapter.auth.completeAuthorization!({ code: 'code-1', redirectUri: REDIRECT, codeVerifier: 'verifier-1' });
    expect(t.accessToken.reveal()).toBe(SYNTHETIC.rotatedAccess);
    expect(t.refreshToken?.reveal()).toBe(SYNTHETIC.rotatedRefresh);
    expect(t.tokenType).toBe('bearer');
    expect(t.scopes).toEqual(['read_api', 'read_user']);
    expect(t.expiresAt).toBe('2026-06-01T02:00:00.000Z');
    expect(deps.requests.map((r) => `${r.method} ${r.url.href}`)).toEqual([`POST ${TOKEN_URL}`]);
    expect(deps.requests[0]?.headers['authorization']).toBeUndefined();
    expectNoSecrets(deps);
  });

  it('refuses a code exchange without a verifier', async () => {
    const { adapter } = setup();
    expect(await failure(adapter.auth.completeAuthorization!({ code: 'c', redirectUri: REDIRECT }))).toEqual({ kind: 'Unsupported', capability: 'auth_method' });
  });

  it('maps token endpoint errors', async () => {
    const { adapter } = setup();
    const exchange = (status: number, headers: Record<string, string> = {}): void =>
      useExchanges([post(TOKEN_URL, form({ grant_type: 'authorization_code', code: 'c', redirect_uri: REDIRECT, code_verifier: 'v', client_id: SYNTHETIC.clientId, client_secret: SYNTHETIC.clientSecret }), json({ error: 'invalid_grant' }, headers, status))]);
    const run = (): Promise<unknown> => adapter.auth.completeAuthorization!({ code: 'c', redirectUri: REDIRECT, codeVerifier: 'v' });
    exchange(400);
    expect(await failure(run())).toEqual({ kind: 'AuthExpired', refreshable: false, grantRevoked: true });
    exchange(401);
    expect(await failure(run())).toEqual({ kind: 'AuthExpired', refreshable: false, grantRevoked: true });
    exchange(503);
    expect(await failure(run())).toEqual({ kind: 'Transient', status: 503, retryable: true });
    exchange(429, { 'retry-after': '5' });
    expect(await failure(run())).toEqual({ kind: 'RateLimited', scope: 'primary', retryAfterMs: 5000 });
    exchange(302);
    expect(await failure(run())).toMatchObject({ kind: 'InvalidResponse' });
  });

  it('rotates the refresh token and keeps the old one when none comes back', async () => {
    const body = form({ grant_type: 'refresh_token', refresh_token: SYNTHETIC.refresh, client_id: SYNTHETIC.clientId, client_secret: SYNTHETIC.clientSecret });
    useExchanges([post(TOKEN_URL, body, json(tokenBody)), post(TOKEN_URL, body, json({ access_token: SYNTHETIC.rotatedAccess, token_type: 'bearer' }))]);
    const { deps, adapter } = setup();
    const rotated = await adapter.auth.refresh!(oauthTokens(), signal());
    expect(rotated.refreshToken?.reveal()).toBe(SYNTHETIC.rotatedRefresh);
    const kept = await adapter.auth.refresh!({ ...oauthTokens(), scopes: ['read_api', 'read_user'] }, signal());
    expect(kept.accessToken.reveal()).toBe(SYNTHETIC.rotatedAccess);
    expect(kept.refreshToken?.reveal()).toBe(SYNTHETIC.refresh);
    expect(kept.scopes).toEqual(['read_api', 'read_user']);
    expectNoSecrets(deps);
  });

  it('flags only invalid_grant on refresh as a revoked grant; client errors keep the stored tokens (SC-3)', async () => {
    const { adapter } = setup();
    const body = form({ grant_type: 'refresh_token', refresh_token: SYNTHETIC.refresh, client_id: SYNTHETIC.clientId, client_secret: SYNTHETIC.clientSecret });
    const refreshWith = async (answer: Parameters<typeof post>[2]): Promise<unknown> => {
      useExchanges([post(TOKEN_URL, body, answer)]);
      return failure(adapter.auth.refresh!(oauthTokens(), signal()));
    };
    expect(await refreshWith(json({ error: 'invalid_grant' }, {}, 400))).toEqual({ kind: 'AuthExpired', refreshable: false, grantRevoked: true });
    expect(await refreshWith(json({ error: 'invalid_client' }, {}, 401))).toEqual({ kind: 'AuthExpired', refreshable: false });
    expect(await refreshWith(json({ message: '403 Forbidden' }, {}, 403))).toEqual({ kind: 'AuthExpired', refreshable: false });
  });

  it('cannot refresh without a refresh token', async () => {
    const { adapter } = setup();
    expect(await failure(adapter.auth.refresh!(oauthTokens(SYNTHETIC.access, null), signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
  });
});

describe('revoke', () => {
  const body = form({ client_id: SYNTHETIC.clientId, client_secret: SYNTHETIC.clientSecret, token: SYNTHETIC.access });

  it('revokes an OAuth access token at the root-prefixed revoke route', async () => {
    useExchanges([post(REVOKE_URL, body, json({}))]);
    const { deps, adapter } = setup('ce', oauthCredentials());
    expect(await adapter.auth.revoke!(oauthCredentials(), signal())).toBe('revoked');
    expect(deps.requests.map((r) => r.url.href)).toEqual([REVOKE_URL]);
    expectNoSecrets(deps);
  });

  it('reports failure on an error status and not_supported for PATs or without an application', async () => {
    useExchanges([post(REVOKE_URL, body, json({ error: 'server_error' }, {}, 500))]);
    expect(await setup('ce', oauthCredentials()).adapter.auth.revoke!(oauthCredentials(), signal())).toBe('failed');
    expect(await setup().adapter.auth.revoke!(patCredentials(), signal())).toBe('not_supported');
    expect(await setup('ce', oauthCredentials(), false).adapter.auth.revoke!(oauthCredentials(), signal())).toBe('not_supported');
  });

  it('rethrows an abort', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(setup('ce', oauthCredentials()).adapter.auth.revoke!(oauthCredentials(), ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('scope checks and PAT expiry', () => {
  it('refuses scopes outside the read-only allow-list before missing ones', () => {
    expect(() => checkScopes(['read_api', 'read_user', 'read_repository'])).not.toThrow();
    expect(syncFailure(() => checkScopes(['api', 'read_user']))).toEqual({ kind: 'Forbidden', cause: 'unknown', detail: 'forbidden_scope_present' });
    expect(syncFailure(() => checkScopes(['write_repository']))).toEqual({ kind: 'Forbidden', cause: 'unknown', detail: 'forbidden_scope_present' });
    expect(syncFailure(() => checkScopes(['read_user']))).toEqual({ kind: 'Forbidden', cause: 'missing_scope' });
  });

  it('treats a PAT as expired from the start of its expiry date (UTC)', () => {
    expect(patExpiry('2026-07-01')).toBe('2026-07-01T00:00:00.000Z');
    expect(patExpiry(null)).toBeUndefined();
    expect(syncFailure(() => patExpiry('soon'))).toMatchObject({ kind: 'InvalidResponse' });
  });
});

describe('validate (AuthStrategy)', () => {
  it('returns the account, scopes, PAT scope key and expiry', async () => {
    useExchanges([get('ce', PAT_SELF, json(patSelf())), get('ce', '/api/v4/user', json(USER))]);
    const { deps, adapter } = setup();
    expect(await adapter.auth.validate(patCredentials(), signal())).toEqual({
      account: { externalAccountId: '4001', username: 'octocat', displayName: 'Octo Cat', instanceBaseUrl: CE },
      credentialScopeKey: 'pat:77',
      scopes: ['read_api', 'read_user'],
      expiresAt: '2026-12-31T00:00:00.000Z',
    });
    expectNoSecrets(deps);
  });

  it('inspects an OAuth token with /oauth/token/info (scope or scopes)', async () => {
    useExchanges([get('ce', '/oauth/token/info', json({ resource_owner_id: 4001, scopes: ['read_api', 'read_user'], expires_in: 3600 })), get('ce', '/api/v4/user', json(USER))]);
    const { adapter } = setup('ce', oauthCredentials());
    expect(await adapter.auth.validate(oauthCredentials(), signal())).toMatchObject({ credentialScopeKey: `oauth:${SYNTHETIC.clientId}`, scopes: ['read_api', 'read_user'] });
  });
});

describe('validateConnection', () => {
  it('checks the credential, the instance version and the account', async () => {
    useExchanges([get('ce', PAT_SELF, json(patSelf())), get('ce', '/api/v4/metadata', metadata('17.6.1')), get('ce', '/api/v4/user', json(USER))]);
    const { deps, adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({
      ok: true,
      account: { externalAccountId: '4001', username: 'octocat', displayName: 'Octo Cat', instanceBaseUrl: CE },
      scopes: ['read_api', 'read_user'],
    });
    expect(deps.requests.map((r) => r.url.pathname)).toEqual(['/gitlab/api/v4/personal_access_tokens/self', '/gitlab/api/v4/metadata', '/gitlab/api/v4/user']);
    expectNoSecrets(deps);
  });

  it('refuses an instance older than 16.0 before reading the account', async () => {
    useExchanges([get('ce', PAT_SELF, json(patSelf())), get('ce', '/api/v4/metadata', json({ message: '404 Not Found' }, {}, 404)), get('ce', '/api/v4/version', json({ version: '15.11.13', revision: 'abc' }))]);
    const { deps, adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'instance_version_too_old', detail: 'GitLab 16.0 or newer is required' });
    expect(deps.requests.some((r) => r.url.pathname.endsWith('/api/v4/user'))).toBe(false);
  });

  it('reports a pre-15.5 instance without /personal_access_tokens/self as too old, not as a missing resource', async () => {
    useExchanges([
      get('ce', PAT_SELF, json({ message: '404 Not Found' }, {}, 404)),
      get('ce', '/api/v4/metadata', json({ message: '404 Not Found' }, {}, 404)),
      get('ce', '/api/v4/version', json({ version: '15.0.5', revision: 'abc' })),
    ]);
    const { deps, adapter } = setup();
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'instance_version_too_old', detail: 'GitLab 16.0 or newer is required' });
    expect(deps.requests.some((r) => r.url.pathname.endsWith('/api/v4/user'))).toBe(false);
    // The same with /metadata present (15.2 .. 15.4).
    useExchanges([get('ce', PAT_SELF, json({ message: '404 Not Found' }, {}, 404)), get('ce', '/api/v4/metadata', metadata('15.4.6'))]);
    expect(await setup().adapter.validateConnection(signal())).toEqual({ ok: false, code: 'instance_version_too_old', detail: 'GitLab 16.0 or newer is required' });
  });

  it('keeps a 404 on /personal_access_tokens/self from a supported instance a NotFound failure', async () => {
    useExchanges([get('ce', PAT_SELF, json({ message: '404 Not Found' }, {}, 404)), get('ce', '/api/v4/metadata', metadata('17.6.1'))]);
    expect(await failure(setup().adapter.validateConnection(signal()))).toMatchObject({ kind: 'NotFound' });
  });

  it('maps credential problems to check codes', async () => {
    const check = async (exchanges: Parameters<typeof useExchanges>[0], creds: Credentials = patCredentials()): Promise<unknown> => {
      useExchanges(exchanges);
      return setup('ce', creds).adapter.validateConnection(signal());
    };
    expect(await check([get('ce', PAT_SELF, json(patSelf({ scopes: ['api'] })))])).toEqual({ ok: false, code: 'forbidden_scope_present' });
    expect(await check([get('ce', PAT_SELF, json(patSelf({ scopes: ['read_user'] })))])).toEqual({ ok: false, code: 'missing_scope' });
    expect(await check([get('ce', PAT_SELF, json({ error: 'insufficient_scope' }, {}, 403))])).toEqual({ ok: false, code: 'missing_scope' });
    expect(await check([get('ce', PAT_SELF, json({ message: '401 Unauthorized' }, {}, 401))])).toEqual({ ok: false, code: 'auth_expired' });
    expect(await check([get('ce', PAT_SELF, json(patSelf({ revoked: true })))])).toEqual({ ok: false, code: 'auth_expired' });
    expect(await check([get('ce', PAT_SELF, json(patSelf({ active: false })))])).toEqual({ ok: false, code: 'auth_expired' });
    expect(await check([get('ce', PAT_SELF, json(patSelf({ expires_at: '2026-06-01' })))])).toEqual({ ok: false, code: 'auth_expired' });
    expect(
      await check([get('ce', PAT_SELF, json(patSelf())), get('ce', '/api/v4/metadata', metadata('17.6.1')), get('ce', '/api/v4/user', json({ message: '403 Forbidden' }, {}, 403))]),
    ).toEqual({ ok: false, code: 'missing_scope' });
    expect(await check([], { kind: 'token', authMethodId: 'gitlab_deploy_token', token: makeSecret(SYNTHETIC.pat) })).toEqual({ ok: false, code: 'unsupported_auth_method' });
  });

  it('refreshes a refreshable OAuth credential once and retries the inspection', async () => {
    useExchanges([
      get('ce', '/oauth/token/info', json({ error: 'invalid_token' }, {}, 401)),
      get('ce', '/oauth/token/info', json({ resource_owner_id: 4001, scope: ['read_api', 'read_user'] })),
      get('ce', '/api/v4/metadata', metadata('17.6.1')),
      get('ce', '/api/v4/user', json(USER)),
    ]);
    const { deps, adapter } = setup('ce', oauthCredentials());
    expect(await adapter.validateConnection(signal())).toMatchObject({ ok: true, scopes: ['read_api', 'read_user'] });
    expect(deps.requests.filter((r) => r.url.pathname.endsWith('/oauth/token/info'))).toHaveLength(2);
    expectNoSecrets(deps);
  });

  it('does not refresh an OAuth credential without a refresh token', async () => {
    useExchanges([get('ce', '/oauth/token/info', json({ error: 'invalid_token' }, {}, 401))]);
    const creds = oauthCredentials(oauthTokens(SYNTHETIC.access, null));
    const { deps, adapter } = setup('ce', creds);
    expect(await adapter.validateConnection(signal())).toEqual({ ok: false, code: 'auth_expired' });
    expect(deps.requests).toHaveLength(1);
  });
});
