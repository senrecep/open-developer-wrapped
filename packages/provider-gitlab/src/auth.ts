// GitLab auth: personal access tokens and OAuth 2.0 applications (authorization-code grant with PKCE S256, client
// secret, rotating refresh tokens), both sent as `Authorization: Bearer`. Only read scopes are ever requested; a
// credential carrying any write or admin scope is refused. Tokens are never logged: they only appear inside the
// Authorization header and the token-endpoint form bodies built here.
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import { classify, retryAfterMs } from './classify.js';
import { ALLOWED_SCOPES, AUTH_METHOD, AUTHORIZE_PATH, BUCKET, REQUIRED_SCOPES, REVOKE_PATH, TOKEN_PATH } from './manifest.js';
import { glCurrentUser, glPersonalAccessToken, glTokenInfo, glTokenResponse, parseJson, parseOrThrow } from './schemas.js';
import {
  ProviderFailure,
  isAbortError,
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
  type ProviderAccount,
  type ProviderDeps,
  type RevokeResult,
  type TokenSet,
} from './sdk-seam.js';

export interface GitlabOAuthOptions {
  oauthClientId?: string;
  oauthClientSecret?: string;
}

export interface AuthContext {
  deps: ProviderDeps;
  /** The configured instance root (origin + relative root): OAuth authorize, token and revoke live under it. */
  instanceRoot: string;
  /** The connection's instance root: every API read goes under it. */
  apiRoot: string;
  oauth: GitlabOAuthOptions;
}

/** What a credential is allowed to do, from the token itself (no account lookup). */
export interface CredentialInspection {
  scopes: string[];
  credentialScopeKey: string;
  expiresAt?: InstantUtc;
}

export const OAUTH_SCOPE_PARAM = REQUIRED_SCOPES.join(' ');

function unsupported(): ProviderFailure {
  return new ProviderFailure({ kind: 'Unsupported', capability: 'auth_method' });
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

/**
 * Refuses a credential with any scope outside the read-only allow-list (`forbidden_scope_present`), then one missing
 * `read_api` or `read_user` (`missing_scope`).
 */
export function checkScopes(scopes: readonly string[]): void {
  if (scopes.some((s) => !ALLOWED_SCOPES.has(s))) {
    throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: 'forbidden_scope_present' });
  }
  if (REQUIRED_SCOPES.some((s) => !scopes.includes(s))) throw new ProviderFailure({ kind: 'Forbidden', cause: 'missing_scope' });
}

/** GitLab PATs expire at the start (00:00 UTC) of their `expires_at` date. */
export function patExpiry(expiresAt: string | null | undefined): InstantUtc | undefined {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return undefined;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(expiresAt) ? Date.parse(`${expiresAt}T00:00:00Z`) : Date.parse(expiresAt);
  if (Number.isNaN(ms)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:personal_access_token' });
  return toInstantUtc(ms);
}

export class GitlabAuth implements AuthStrategy {
  private readonly apiOrigin: string;

  constructor(private readonly ctx: AuthContext) {
    this.apiOrigin = new URL(ctx.apiRoot).origin;
  }

  /** Both the client id and the client secret: GitLab's token endpoint authenticates confidential applications. */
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
    let token: string;
    if (creds.kind === 'token') {
      if (creds.authMethodId !== AUTH_METHOD.pat) throw unsupported();
      token = creds.token.reveal();
    } else {
      if (creds.authMethodId !== AUTH_METHOD.oauth) throw unsupported();
      token = creds.tokens.accessToken.reveal();
    }
    return { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } };
  }

  // ---------- OAuth 2.0 authorization code + PKCE ----------

  beginAuthorization(p: { redirectUri: string; state: string; codeChallenge?: string }): URL {
    const { id } = this.client();
    if (p.codeChallenge === undefined || p.codeChallenge === '') throw unsupported();
    const u = new URL(this.ctx.instanceRoot + AUTHORIZE_PATH);
    u.searchParams.set('client_id', id);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', p.state);
    u.searchParams.set('scope', OAUTH_SCOPE_PARAM);
    u.searchParams.set('code_challenge', p.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    return u;
  }

  async completeAuthorization(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet> {
    if (p.codeVerifier === undefined || p.codeVerifier === '') throw unsupported();
    const client = this.client();
    const body = await this.postToken(
      TOKEN_PATH,
      {
        grant_type: 'authorization_code',
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.codeVerifier,
        client_id: client.id,
        client_secret: client.secret,
      },
      new AbortController().signal,
    );
    return this.toTokenSet(body, undefined);
  }

  async refresh(t: TokenSet, signal: AbortSignal): Promise<TokenSet> {
    const refreshToken = t.refreshToken;
    if (refreshToken === undefined) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    const client = this.client();
    const body = await this.postToken(
      TOKEN_PATH,
      { grant_type: 'refresh_token', refresh_token: refreshToken.reveal(), client_id: client.id, client_secret: client.secret },
      signal,
    );
    return this.toTokenSet(body, t);
  }

  /**
   * OAuth: revokes the access token (Doorkeeper revokes its refresh token with it). PATs cannot be revoked with a read
   * scope: the user revokes them in their GitLab settings.
   */
  async revoke(creds: Credentials, signal: AbortSignal): Promise<RevokeResult> {
    if (creds.kind !== 'oauth' || creds.authMethodId !== AUTH_METHOD.oauth || !this.oauthAvailable) return 'not_supported';
    const client = this.client();
    try {
      const res = await this.sendToken(
        REVOKE_PATH,
        { client_id: client.id, client_secret: client.secret, token: creds.tokens.accessToken.reveal() },
        signal,
      );
      return res.status === 200 ? 'revoked' : 'failed';
    } catch (e) {
      if (isAbortError(e)) throw e;
      return 'failed';
    }
  }

  private tokenBucket(clientId: string): BucketKey {
    return { host: new URL(this.ctx.instanceRoot).host, providerUserId: `app:${clientId}`, bucket: BUCKET.oauthToken };
  }

  /** One governed POST to a token or revoke route under the configured instance root. */
  private async sendToken(path: string, fields: Record<string, string>, signal: AbortSignal): Promise<HttpResponse> {
    throwIfAborted(signal);
    const key = this.tokenBucket(this.client().id);
    await this.ctx.deps.governor.acquire(key, 1, signal);
    let res: HttpResponse;
    try {
      res = await this.ctx.deps.authHttp.send(
        {
          method: 'POST',
          url: new URL(this.ctx.instanceRoot + path),
          headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
          body: form(fields),
        },
        signal,
      );
    } catch (e) {
      this.ctx.deps.governor.release?.(key);
      throw e;
    }
    this.ctx.deps.governor.observe(key, res.status === 429 ? { status: res.status, limited: 'primary' } : { status: res.status });
    return res;
  }

  private async postToken(path: string, fields: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const res = await this.sendToken(path, fields, signal);
    if (res.status === 429) {
      throw new ProviderFailure({ kind: 'RateLimited', scope: 'primary', retryAfterMs: retryAfterMs(res.headers, this.ctx.deps.clock.now()) });
    }
    if (res.status >= 500) throw new ProviderFailure({ kind: 'Transient', status: res.status, retryable: true });
    // invalid_grant: the grant cannot be used again (grantRevoked). invalid_client or a bare 401/403 (a proxy) may be
    // this server's own client configuration, so the stored tokens must survive it.
    if (res.status === 400 || res.status === 401 || res.status === 403) throw tokenRequestRefused(oauthErrorCodeOf(res.bodyText));
    if (res.status !== 200) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `http_${res.status}` });
    return parseJson(res.bodyText, 'oauth');
  }

  private toTokenSet(body: unknown, previous: TokenSet | undefined): TokenSet {
    const t = parseOrThrow(glTokenResponse, body, 'oauth_token');
    const set: TokenSet = { accessToken: makeSecret(t.access_token), tokenType: (t.token_type ?? 'bearer').toLowerCase() };
    // Rotating refresh: keep the new refresh token; fall back to the old one only if none came back.
    if (typeof t.refresh_token === 'string' && t.refresh_token.length > 0) set.refreshToken = makeSecret(t.refresh_token);
    else if (previous?.refreshToken !== undefined) set.refreshToken = previous.refreshToken;
    if (typeof t.expires_in === 'number') set.expiresAt = toInstantUtc(this.ctx.deps.clock.now().getTime() + t.expires_in * 1000);
    const scopes = parseScopes(t.scope);
    if (scopes !== undefined) set.scopes = scopes;
    else if (previous?.scopes !== undefined) set.scopes = previous.scopes;
    return set;
  }

  // ---------- validation ----------

  /** One authorized GET under the connection's instance root, classified like any read (no refresh, no retry). */
  private async probe(creds: Credentials, path: string, signal: AbortSignal): Promise<unknown> {
    throwIfAborted(signal);
    const url = new URL(this.ctx.apiRoot + path);
    const res = await this.ctx.deps.http.send(this.authorize({ method: 'GET', url, headers: { accept: 'application/json' } }, creds), signal);
    const refreshable = creds.kind === 'oauth' && creds.tokens.refreshToken !== undefined;
    const c = classify({ path, status: res.status, headers: res.headers, bodyText: res.bodyText, refreshable, now: this.ctx.deps.clock.now() });
    if (c.kind === 'error') {
      // A 403 on a token self-description is a scope problem (e.g. a token without `read_api`).
      if (c.error.kind === 'Forbidden' && c.error.cause === 'unknown') throw new ProviderFailure({ kind: 'Forbidden', cause: 'missing_scope' });
      throw new ProviderFailure(c.error);
    }
    return parseJson(res.bodyText, 'auth');
  }

  private checkMethod(creds: Credentials): void {
    if (creds.authMethodId === AUTH_METHOD.pat) {
      if (creds.kind !== 'token') throw unsupported();
    } else if (creds.authMethodId === AUTH_METHOD.oauth) {
      if (creds.kind !== 'oauth') throw unsupported();
      this.client();
    } else {
      throw unsupported();
    }
  }

  /**
   * Reads what the credential itself may do: a PAT from `GET /personal_access_tokens/self` (inactive, revoked or past
   * its expiry date -> AuthExpired), an OAuth token from `GET /oauth/token/info`. Then the scope allow-list.
   */
  async inspectCredential(creds: Credentials, signal: AbortSignal): Promise<CredentialInspection> {
    this.checkMethod(creds);
    if (creds.kind === 'token') {
      const pat = parseOrThrow(glPersonalAccessToken, await this.probe(creds, '/api/v4/personal_access_tokens/self', signal), 'personal_access_token');
      const expiresAt = patExpiry(pat.expires_at);
      const expired = expiresAt !== undefined && Date.parse(expiresAt) <= this.ctx.deps.clock.now().getTime();
      if (pat.active === false || pat.revoked === true || expired) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      checkScopes(pat.scopes);
      const out: CredentialInspection = { scopes: [...pat.scopes], credentialScopeKey: `pat:${pat.id}` };
      if (expiresAt !== undefined) out.expiresAt = expiresAt;
      else if (creds.expiresAt !== undefined) out.expiresAt = creds.expiresAt;
      return out;
    }
    const info = parseOrThrow(glTokenInfo, await this.probe(creds, '/oauth/token/info', signal), 'token_info');
    const scopes = info.scope ?? info.scopes ?? [];
    checkScopes(scopes);
    const out: CredentialInspection = { scopes: [...scopes], credentialScopeKey: `oauth:${this.client().id}` };
    if (creds.tokens.expiresAt !== undefined) out.expiresAt = creds.tokens.expiresAt;
    return out;
  }

  /** The account a credential belongs to (`GET /user`). */
  async fetchAccount(creds: Credentials, signal: AbortSignal): Promise<ProviderAccount> {
    const user = parseOrThrow(glCurrentUser, await this.probe(creds, '/api/v4/user', signal), 'user');
    const account: ProviderAccount = {
      externalAccountId: String(user.id),
      username: typeof user.username === 'string' && user.username.length > 0 ? user.username : String(user.id),
      instanceBaseUrl: this.ctx.apiRoot,
    };
    if (typeof user.name === 'string' && user.name.length > 0) account.displayName = user.name;
    return account;
  }

  async validate(creds: Credentials, signal: AbortSignal): Promise<AuthValidation> {
    const inspection = await this.inspectCredential(creds, signal);
    const account = await this.fetchAccount(creds, signal);
    const out: AuthValidation = { account, credentialScopeKey: inspection.credentialScopeKey, scopes: inspection.scopes };
    if (inspection.expiresAt !== undefined) out.expiresAt = inspection.expiresAt;
    return out;
  }
}
