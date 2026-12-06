// The adapter of the synthetic provider in ./fixtures/provider.ts: validation, the device and web flows, refresh and
// revoke, all over ProviderDeps (so the server's guarded clients and governor are exercised). No real network.
import type { InstantUtc } from '@odw/domain';
import {
  isProviderFailure,
  ProviderFailure,
  tokenRequestRefused,
  type AuthStrategy,
  type ConnectionCheck,
  type ConnectionConfig,
  type Credentials,
  type DevicePoll,
  type HttpRequest,
  type HttpResponse as SdkResponse,
  type ProviderAccount,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderFactory,
  type TokenSet,
} from '@odw/provider-sdk';
import { createSecret } from '../connections/secret.js';
import { AUTH_BASE, fakeManifest, METHOD } from './fixtures/provider.js';

// ---------------------------------------------------------------------------------------------------------------
// the adapter
// ---------------------------------------------------------------------------------------------------------------

export interface FakeAppOptions {
  clientId?: string;
  clientSecret?: string;
}

const authExpired = () => new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
const transient = (status: number) => new ProviderFailure({ kind: 'Transient', status, retryable: true });

function str(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'expected a string field' });
  return v;
}

function parseJson(res: SdkResponse): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(res.bodyText);
    if (typeof v === 'object' && v !== null) return v as Record<string, unknown>;
  } catch {
    // falls through
  }
  throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'expected a JSON object' });
}

function createFakeAdapter(deps: ProviderDeps, conn: ConnectionConfig, app: FakeAppOptions): ProviderAdapter {
  const iso = (offsetSec: number) => new Date(deps.clock.now().getTime() + offsetSec * 1000).toISOString() as InstantUtc;
  const bearer = (c: Credentials) => (c.kind === 'token' ? c.token.reveal() : c.tokens.accessToken.reveal());

  function clientId(): string {
    if (app.clientId === undefined) throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown' });
    return app.clientId;
  }

  async function postForm(path: string, params: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const req: HttpRequest = {
      method: 'POST',
      url: new URL(path, AUTH_BASE),
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    };
    const res = await deps.authHttp.send(req, signal);
    if (res.status !== 200) throw transient(res.status);
    return parseJson(res);
  }

  function tokensFrom(body: Record<string, unknown>): TokenSet {
    const expiresIn = typeof body['expires_in'] === 'number' ? body['expires_in'] : undefined;
    const refreshIn = typeof body['refresh_token_expires_in'] === 'number' ? body['refresh_token_expires_in'] : undefined;
    return {
      accessToken: createSecret(str(body['access_token'])),
      tokenType: 'bearer',
      scopes: [],
      ...(typeof body['refresh_token'] === 'string' ? { refreshToken: createSecret(body['refresh_token']) } : {}),
      ...(expiresIn !== undefined ? { expiresAt: iso(expiresIn) } : {}),
      ...(refreshIn !== undefined ? { refreshTokenExpiresAt: iso(refreshIn) } : {}),
    };
  }

  const auth: AuthStrategy = {
    authorize(req, creds) {
      if (creds.kind === 'token' && creds.username !== undefined) {
        const basic = Buffer.from(`${creds.username}:${creds.token.reveal()}`).toString('base64');
        return { ...req, headers: { ...req.headers, authorization: `Basic ${basic}` } };
      }
      return { ...req, headers: { ...req.headers, authorization: `Bearer ${bearer(creds)}` } };
    },

    async validate(creds, signal) {
      const res = await getUser(creds, signal);
      if (res.status === 401) throw authExpired();
      if (res.status !== 200) throw transient(res.status);
      const account = accountOf(res);
      const scopes = scopesOf(res);
      const credentialScopeKey =
        conn.authMethodId === METHOD.fineGrained
          ? `fg:${account.username}`
          : conn.authMethodId === METHOD.classic
            ? 'classic'
            : conn.authMethodId === METHOD.userToken
              ? 'user-token'
              : `app:${clientId()}`;
      return { account, credentialScopeKey, ...(scopes !== undefined ? { scopes } : {}) };
    },

    async beginDeviceAuthorization(signal) {
      const body = await postForm('/login/device/code', { client_id: clientId(), scope: '' }, signal);
      return {
        deviceCode: createSecret(str(body['device_code'])),
        userCode: str(body['user_code']),
        verificationUri: str(body['verification_uri']),
        expiresInSec: typeof body['expires_in'] === 'number' ? body['expires_in'] : 900,
        intervalSec: typeof body['interval'] === 'number' ? body['interval'] : 5,
      };
    },

    async pollDeviceAuthorization(deviceCode, signal): Promise<DevicePoll> {
      const body = await postForm(
        '/login/oauth/access_token',
        { client_id: clientId(), device_code: deviceCode.reveal(), grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
        signal,
      );
      switch (body['error']) {
        case undefined:
          return { status: 'complete', tokens: tokensFrom(body) };
        case 'authorization_pending':
          return { status: 'pending' };
        case 'slow_down':
          return { status: 'slow_down', intervalSec: typeof body['interval'] === 'number' ? body['interval'] : 10 };
        case 'expired_token':
          return { status: 'expired' };
        case 'access_denied':
          return { status: 'denied' };
        default:
          throw authExpired();
      }
    },

    beginAuthorization(p) {
      const url = new URL('/login/oauth/authorize', AUTH_BASE);
      url.searchParams.set('client_id', clientId());
      url.searchParams.set('redirect_uri', p.redirectUri);
      url.searchParams.set('state', p.state);
      if (p.codeChallenge !== undefined) {
        url.searchParams.set('code_challenge', p.codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
      }
      return url;
    },

    async completeAuthorization(p) {
      if (app.clientSecret === undefined) throw authExpired();
      const body = await postForm(
        '/login/oauth/access_token',
        {
          client_id: clientId(),
          client_secret: app.clientSecret,
          code: p.code,
          redirect_uri: p.redirectUri,
          ...(p.codeVerifier !== undefined ? { code_verifier: p.codeVerifier } : {}),
        },
        AbortSignal.timeout(30_000),
      );
      if (body['error'] !== undefined) throw authExpired();
      return tokensFrom(body);
    },

    async refresh(t, signal) {
      if (t.refreshToken === undefined || app.clientSecret === undefined) throw authExpired();
      const body = await postForm(
        '/login/oauth/access_token',
        { client_id: clientId(), client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: t.refreshToken.reveal() },
        signal,
      );
      // Like the real providers: only a refused grant is flagged grantRevoked, a client error is not.
      if (body['error'] !== undefined) throw tokenRequestRefused(typeof body['error'] === 'string' ? body['error'] : null);
      return tokensFrom(body);
    },

    async revoke(creds, signal) {
      if (creds.kind !== 'oauth' || app.clientId === undefined || app.clientSecret === undefined) return 'not_supported';
      const res = await deps.authHttp.send(
        {
          method: 'DELETE',
          url: new URL(`/applications/${encodeURIComponent(app.clientId)}/grant`, deps.baseUrl),
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`,
          },
          body: JSON.stringify({ access_token: creds.tokens.accessToken.reveal() }),
        },
        signal,
      );
      return res.status === 204 ? 'revoked' : 'failed';
    },
  };

  function getUser(creds: Credentials, signal: AbortSignal): Promise<SdkResponse> {
    return deps.http.send(auth.authorize({ method: 'GET', url: new URL('/user', deps.baseUrl), headers: { accept: 'application/json' } }, creds), signal);
  }

  function accountOf(res: SdkResponse): ProviderAccount {
    const body = parseJson(res);
    return { externalAccountId: String(body['id']), username: str(body['login']), instanceBaseUrl: conn.instanceBaseUrl };
  }

  function scopesOf(res: SdkResponse): string[] | undefined {
    const raw = res.headers['x-oauth-scopes'];
    return raw === undefined ? undefined : raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  }

  /** GET /user with the connection's credentials; one refresh and retry on 401. */
  async function userWithRetry(signal: AbortSignal): Promise<SdkResponse> {
    const res = await getUser(await deps.credentials.get(signal), signal);
    if (res.status !== 401) return res;
    const retried = await getUser(await deps.credentials.refresh(signal), signal);
    if (retried.status === 401) throw authExpired();
    return retried;
  }

  return {
    manifest: fakeManifest,
    auth,

    async validateConnection(signal): Promise<ConnectionCheck> {
      let res: SdkResponse;
      try {
        res = await userWithRetry(signal);
      } catch (err) {
        if (isProviderFailure(err) && err.error.kind === 'AuthExpired') return { ok: false, code: 'auth_expired' };
        throw err;
      }
      if (res.status === 403) return { ok: false, code: 'pending_approval' };
      if (res.status !== 200) throw transient(res.status);
      const scopes = scopesOf(res);
      // A classic token announces its scopes; a fine-grained or app token never does.
      if (conn.authMethodId === METHOD.fineGrained && scopes !== undefined) return { ok: false, code: 'forbidden_scope_present' };
      if (conn.authMethodId === METHOD.classic && !(scopes ?? []).includes('repo')) return { ok: false, code: 'missing_scope' };
      return { ok: true, account: accountOf(res), ...(scopes !== undefined ? { scopes } : {}) };
    },

    async resolveCapabilities() {
      return {
        manifestVersion: fakeManifest.adapterVersion,
        resolvedAt: iso(0),
        states: fakeManifest.staticCapabilities,
        semantics: { commitDateKind: 'author', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'bytes' },
      };
    },

    async getViewer(signal) {
      const res = await userWithRetry(signal);
      if (res.status !== 200) throw transient(res.status);
      return { ...accountOf(res), emails: { status: 'unavailable', reason: 'insufficient_permission' } };
    },

    async *listRepositories() {
      yield { items: [] };
    },

    async *listCommits() {
      yield { items: [] };
    },

    async *listPullRequests() {
      yield { items: [] };
    },
  };
}

/** The fake provider factory (client values as the server's OAuth app configuration would pass them). */
export function createFakeProvider(app: FakeAppOptions = {}): ProviderFactory {
  const options = { ...app };
  return { manifest: fakeManifest, create: (deps, conn) => createFakeAdapter(deps, conn, options) };
}
