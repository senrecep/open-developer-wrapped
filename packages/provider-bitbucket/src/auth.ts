// Bitbucket Cloud auth: Atlassian API tokens (HTTP Basic with the account username) and OAuth 2.0 consumers
// (authorization-code grant, client secret, rotating refresh tokens). App passwords are never offered. Tokens are
// never logged: they only appear inside the Authorization header built here.
import { toInstantUtc } from '@odw/domain';
import { classify } from './classify.js';
import { AUTH_METHOD, AUTH_ORIGIN, AUTHORIZE_PATH, BUCKET, DEFAULT_BASE_URL, INSTANCE_BASE_URL, TOKEN_PATH } from './manifest.js';
import { externalUserIdOf } from './mappers.js';
import { bbTokenResponse, bbUser, parseJson, parseOrThrow } from './schemas.js';
import {
  ProviderFailure,
  makeSecret,
  oauthErrorCodeOf,
  throwIfAborted,
  tokenRequestRefused,
  type AuthStrategy,
  type AuthValidation,
  type BucketKey,
  type Credentials,
  type HttpRequest,
  type HttpResponse,
  type ProviderDeps,
  type RevokeResult,
  type TokenSet,
} from './sdk-seam.js';

export interface BitbucketOAuthOptions {
  oauthClientId?: string;
  oauthClientSecret?: string;
}

export interface AuthContext {
  deps: ProviderDeps;
  oauth: BitbucketOAuthOptions;
}

function unsupported(): ProviderFailure {
  return new ProviderFailure({ kind: 'Unsupported', capability: 'auth_method' });
}

function basic(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`, 'utf8').toString('base64')}`;
}

function form(fields: Record<string, string>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) p.set(k, v);
  return p.toString();
}

function parseScopes(raw: string | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const list = raw.split(/[\s,]+/).filter((s) => s.length > 0);
  return list.length > 0 ? list : undefined;
}

export class BitbucketAuth implements AuthStrategy {
  private readonly apiOrigin: string;

  constructor(private readonly ctx: AuthContext) {
    this.apiOrigin = new URL(ctx.deps.baseUrl.length > 0 ? ctx.deps.baseUrl : DEFAULT_BASE_URL).origin;
  }

  /** Both the client id and the client secret: Bitbucket's token endpoint requires client authentication. */
  private client(): { id: string; secret: string } {
    const id = this.ctx.oauth.oauthClientId;
    const secret = this.ctx.oauth.oauthClientSecret;
    if (id === undefined || id === '' || secret === undefined || secret === '') throw unsupported();
    return { id, secret };
  }

  /** Whether the OAuth method can run (client id and secret configured). */
  get oauthAvailable(): boolean {
    const { oauthClientId: id, oauthClientSecret: secret } = this.ctx.oauth;
    return id !== undefined && id !== '' && secret !== undefined && secret !== '';
  }

  // ---------- request signing ----------

  authorize(req: HttpRequest, creds: Credentials): HttpRequest {
    // Credentials only ever go to the API origin.
    if (req.url.origin !== this.apiOrigin) return req;
    let authorization: string;
    if (creds.kind === 'token') {
      if (creds.authMethodId !== AUTH_METHOD.apiToken) throw unsupported();
      const username = creds.username ?? creds.email;
      if (username === undefined || username === '') throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      authorization = basic(username, creds.token.reveal());
    } else {
      if (creds.authMethodId !== AUTH_METHOD.oauth) throw unsupported();
      authorization = `Bearer ${creds.tokens.accessToken.reveal()}`;
    }
    return { ...req, headers: { ...req.headers, authorization } };
  }

  // ---------- OAuth 2.0 authorization code ----------

  beginAuthorization(p: { redirectUri: string; state: string; codeChallenge?: string }): URL {
    const { id } = this.client();
    // The callback URL is fixed on the OAuth consumer; Bitbucket documents no PKCE, so no code_challenge is sent.
    const u = new URL(AUTHORIZE_PATH, AUTH_ORIGIN);
    u.searchParams.set('client_id', id);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', p.state);
    return u;
  }

  async completeAuthorization(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet> {
    const body = await this.postToken({ grant_type: 'authorization_code', code: p.code }, new AbortController().signal);
    return this.toTokenSet(body, undefined);
  }

  async refresh(t: TokenSet, signal: AbortSignal): Promise<TokenSet> {
    const refreshToken = t.refreshToken;
    if (refreshToken === undefined) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    const body = await this.postToken({ grant_type: 'refresh_token', refresh_token: refreshToken.reveal() }, signal);
    return this.toTokenSet(body, t);
  }

  /** Bitbucket has no token revocation endpoint: the user revokes access in their Bitbucket settings. */
  async revoke(_creds: Credentials, _signal: AbortSignal): Promise<RevokeResult> {
    return 'not_supported';
  }

  private tokenBucket(clientId: string): BucketKey {
    return { host: new URL(AUTH_ORIGIN).host, providerUserId: `app:${clientId}`, bucket: BUCKET.oauthToken };
  }

  private async postToken(fields: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    throwIfAborted(signal);
    const client = this.client();
    const key = this.tokenBucket(client.id);
    await this.ctx.deps.governor.acquire(key, 1, signal);
    let res: HttpResponse;
    try {
      res = await this.ctx.deps.authHttp.send(
        {
          method: 'POST',
          url: new URL(TOKEN_PATH, AUTH_ORIGIN),
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
            authorization: basic(client.id, client.secret),
          },
          body: form(fields),
        },
        signal,
      );
    } catch (e) {
      this.ctx.deps.governor.release?.(key);
      throw e;
    }
    this.ctx.deps.governor.observe(key, res.status === 429 ? { status: res.status, limited: 'unknown' } : { status: res.status });
    if (res.status === 429) throw new ProviderFailure({ kind: 'RateLimited', scope: 'unknown' });
    if (res.status >= 500) throw new ProviderFailure({ kind: 'Transient', status: res.status, retryable: true });
    // invalid_grant: the grant cannot be used again (grantRevoked). invalid_client or a bare 401/403 (a proxy) may be
    // this server's own client configuration, so the stored tokens must survive it.
    if (res.status === 400 || res.status === 401 || res.status === 403) throw tokenRequestRefused(oauthErrorCodeOf(res.bodyText));
    if (res.status !== 200) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `http_${res.status}` });
    return parseJson(res.bodyText, 'oauth');
  }

  private toTokenSet(body: unknown, previous: TokenSet | undefined): TokenSet {
    const t = parseOrThrow(bbTokenResponse, body, 'oauth_token');
    const set: TokenSet = { accessToken: makeSecret(t.access_token), tokenType: (t.token_type ?? 'bearer').toLowerCase() };
    // Rotating refresh: keep the new refresh token; fall back to the old one only if none came back.
    if (typeof t.refresh_token === 'string' && t.refresh_token.length > 0) set.refreshToken = makeSecret(t.refresh_token);
    else if (previous?.refreshToken !== undefined) set.refreshToken = previous.refreshToken;
    if (typeof t.expires_in === 'number') set.expiresAt = toInstantUtc(this.ctx.deps.clock.now().getTime() + t.expires_in * 1000);
    const scopes = parseScopes(t.scopes ?? t.scope);
    if (scopes !== undefined) set.scopes = scopes;
    return set;
  }

  // ---------- validation ----------

  private async probe(creds: Credentials, path: string, signal: AbortSignal): Promise<HttpResponse> {
    throwIfAborted(signal);
    const res = await this.ctx.deps.http.send(
      this.authorize({ method: 'GET', url: new URL(path, this.apiOrigin), headers: { accept: 'application/json' } }, creds),
      signal,
    );
    if (res.status === 401) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: creds.kind === 'oauth' });
    if (res.status === 403) throw new ProviderFailure({ kind: 'Forbidden', cause: 'missing_scope' });
    const c = classify({ path: new URL(path, this.apiOrigin).pathname, status: res.status, headers: res.headers, bodyText: res.bodyText });
    if (c.kind === 'error') throw new ProviderFailure(c.error);
    return res;
  }

  async validate(creds: Credentials, signal: AbortSignal): Promise<AuthValidation> {
    if (creds.authMethodId === AUTH_METHOD.apiToken) {
      if (creds.kind !== 'token') throw unsupported();
    } else if (creds.authMethodId === AUTH_METHOD.oauth) {
      if (creds.kind !== 'oauth') throw unsupported();
      this.client();
    } else {
      throw unsupported();
    }
    const res = await this.probe(creds, '/2.0/user', signal);
    const user = parseOrThrow(bbUser, parseJson(res.bodyText, 'user'), 'user');
    // A token without workspace read scope fails here (403 -> missing_scope).
    await this.probe(creds, '/2.0/user/workspaces?pagelen=1', signal);
    const id = externalUserIdOf(user);
    if (id === undefined) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:user' });
    const username = user.nickname ?? user.display_name ?? user.username ?? id;
    const out: AuthValidation = {
      account: {
        externalAccountId: id,
        username,
        instanceBaseUrl: INSTANCE_BASE_URL,
        ...(typeof user.display_name === 'string' && user.display_name.length > 0 ? { displayName: user.display_name } : {}),
      },
      credentialScopeKey: creds.kind === 'token' ? `api_token:${id}` : `oauth:${this.client().id}`,
    };
    const scopes = parseScopes(res.headers['x-oauth-scopes']) ?? (creds.kind === 'oauth' ? creds.tokens.scopes : undefined);
    if (scopes !== undefined) out.scopes = scopes;
    const expiresAt = creds.kind === 'token' ? creds.expiresAt : creds.tokens.expiresAt;
    if (expiresAt !== undefined) out.expiresAt = expiresAt;
    return out;
  }
}
