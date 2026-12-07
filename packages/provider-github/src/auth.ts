// AuthStrategy for the three GitHub credential kinds (report §9.6, ADR-006):
//   github_app_user  - GitHub App user token via device or web flow (rotating refresh tokens)
//   fine_grained_pat - read-only fine-grained personal access token (rejected when it carries classic scopes)
//   classic_pat_full - opt-in classic token, must include `repo`
// Token values are revealed in authorize() and in the two places that must send them to GitHub's OAuth endpoints
// (refresh and revoke); they are never logged or put into errors.
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import { AUTH_METHOD, API_VERSION, BUCKET } from './manifest.js';
import { deviceCode, oauthError, oauthToken, parseJson, parseOrThrow, restUser } from './schemas.js';
import {
  ProviderFailure,
  makeSecret,
  tokenRequestRefused,
  type AuthStrategy,
  type AuthValidation,
  type BucketKey,
  type Credentials,
  type DeviceAuthorization,
  type DevicePoll,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type ProviderDeps,
  type RevokeResult,
  type Secret,
  type TokenSet,
} from './sdk-seam.js';
import { JSON_ACCEPT, REST_ACCEPT, throwIfAborted } from './transport.js';

export interface GithubAppOptions {
  appClientId?: string;
  appClientSecret?: string;
  /**
   * GitHub Enterprise Server instance (e.g. `https://ghe.example.com`, with or without `/api/v3`); unset, or a
   * github.com URL, targets github.com. See `normalizeGhesBaseUrl`.
   */
  baseUrl?: string;
}

/** ConnectionCheck codes carried as `Forbidden.detail` by validate(). */
export const VALIDATION_CODE = {
  forbiddenScopePresent: 'forbidden_scope_present',
  missingScope: 'missing_scope',
  pendingApproval: 'pending_approval',
  unknownResourceOwner: 'unknown_resource_owner',
} as const;

/** GitHub login syntax (users and organizations): letters, digits and single inner hyphens, at most 39 characters. */
export const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** Natural-key part of a fine-grained token: the viewer's login and, when given, the resource owner (lower case). */
export function fineGrainedScopeKey(login: string, resourceOwner?: string): string {
  return resourceOwner === undefined ? `fg:${login}` : `fg:${login}:${resourceOwner.toLowerCase()}`;
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const DEFAULT_DEVICE_INTERVAL_SEC = 5;
const SLOW_DOWN_STEP_SEC = 5;

function unsupported(): ProviderFailure {
  return new ProviderFailure({ kind: 'Unsupported', capability: 'auth_method' });
}

function form(fields: Record<string, string | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) p.set(k, v);
  return p.toString();
}

/** `x-oauth-scopes: repo, read:user` -> ['repo', 'read:user']; null when the header is absent. */
export function parseScopesHeader(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** `github-authentication-token-expiration: 2026-12-31 00:00:00 UTC` (or +0000 offsets) -> InstantUtc. */
export function parseTokenExpiration(value: string | undefined): InstantUtc | undefined {
  if (value === undefined) return undefined;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/.exec(value.trim());
  if (!m) return undefined;
  const zone = m[3] === 'UTC' ? 'Z' : `${m[3]?.slice(0, 3)}:${m[3]?.slice(3)}`;
  const ms = Date.parse(`${m[1]}T${m[2]}${zone}`);
  if (Number.isNaN(ms)) return undefined;
  try {
    return toInstantUtc(ms);
  } catch {
    return undefined;
  }
}

function tokenOf(creds: Credentials): Secret {
  return creds.kind === 'token' ? creds.token : creds.tokens.accessToken;
}

export interface GithubAuthContext {
  deps: ProviderDeps;
  app: GithubAppOptions;
  /** API base URL of the connection (revoke route lives there). */
  apiUrl(path: string): URL;
  /** ConnectionConfig.instanceBaseUrl, reported back in ProviderAccount. */
  instanceBaseUrl: string;
  /** Origin of the OAuth endpoints (`https://github.com`, or the GHES instance root). */
  authOrigin: string;
}

export class GithubAuth implements AuthStrategy {
  constructor(private readonly ctx: GithubAuthContext) {}

  private get app(): GithubAppOptions {
    return this.ctx.app;
  }

  private requireClientId(): string {
    const id = this.app.appClientId;
    if (id === undefined || id.length === 0) throw unsupported();
    return id;
  }

  private requireClientSecret(): string {
    const secret = this.app.appClientSecret;
    if (secret === undefined || secret.length === 0) throw unsupported();
    return secret;
  }

  /** Token and revoke routes go through the auth-capable guarded client. */
  private get authHttp(): HttpClient {
    return this.ctx.deps.authHttp;
  }

  private tokenBucket(clientId: string): BucketKey {
    return { host: new URL(this.ctx.authOrigin).host, providerUserId: `app:${clientId}`, bucket: BUCKET.oauthToken };
  }

  private async postToken(path: string, fields: Record<string, string | undefined>, signal: AbortSignal): Promise<unknown> {
    throwIfAborted(signal);
    const clientId = this.requireClientId();
    const key = this.tokenBucket(clientId);
    await this.ctx.deps.governor.acquire(key, 1, signal);
    let res: HttpResponse;
    try {
      res = await this.authHttp.send(
        {
          method: 'POST',
          url: new URL(path, this.ctx.authOrigin),
          headers: { accept: JSON_ACCEPT, 'content-type': 'application/x-www-form-urlencoded' },
          body: form(fields),
        },
        signal,
      );
    } catch (e) {
      this.ctx.deps.governor.release?.(key);
      throw e;
    }
    this.ctx.deps.governor.observe(key, res.status === 429 ? { status: res.status, limited: 'unknown' } : { status: res.status });
    if (res.status === 429) throw new ProviderFailure({ kind: 'RateLimited', scope: 'unknown', retryAfterMs: 60_000 });
    if (res.status >= 500) throw new ProviderFailure({ kind: 'Transient', status: res.status, retryable: true });
    // GitHub answers OAuth errors with 200 + {error}; 4xx bodies use the same shape.
    if (res.status !== 200 && !(res.status >= 400 && res.status < 500)) {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: `http_${res.status}` });
    }
    return parseJson(res.bodyText, 'oauth');
  }

  private now(): number {
    return this.ctx.deps.clock.now().getTime();
  }

  private toTokenSet(body: unknown, what: string): TokenSet {
    const t = parseOrThrow(oauthToken, body, what);
    const set: TokenSet = { accessToken: makeSecret(t.access_token), tokenType: (t.token_type ?? 'bearer').toLowerCase() };
    if (t.refresh_token !== undefined) set.refreshToken = makeSecret(t.refresh_token);
    if (t.expires_in !== undefined) set.expiresAt = toInstantUtc(this.now() + t.expires_in * 1000);
    if (t.refresh_token_expires_in !== undefined) set.refreshTokenExpiresAt = toInstantUtc(this.now() + t.refresh_token_expires_in * 1000);
    const scopes = parseScopesHeader(t.scope);
    if (scopes !== null && scopes.length > 0) set.scopes = scopes;
    return set;
  }

  private oauthErrorCode(body: unknown): string | null {
    const e = oauthError.safeParse(body);
    return e.success ? e.data.error : null;
  }

  // ---------- web flow ----------

  beginAuthorization(p: { redirectUri: string; state: string; codeChallenge?: string }): URL {
    const clientId = this.requireClientId();
    this.requireClientSecret();
    const u = new URL('/login/oauth/authorize', this.ctx.authOrigin);
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('state', p.state);
    if (p.codeChallenge !== undefined) {
      u.searchParams.set('code_challenge', p.codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
    }
    return u;
  }

  async completeAuthorization(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet> {
    const clientId = this.requireClientId();
    const clientSecret = this.requireClientSecret();
    const signal = new AbortController().signal;
    const body = await this.postToken(
      '/login/oauth/access_token',
      { client_id: clientId, client_secret: clientSecret, code: p.code, redirect_uri: p.redirectUri, code_verifier: p.codeVerifier },
      signal,
    );
    const code = this.oauthErrorCode(body);
    if (code !== null) {
      if (code === 'bad_verification_code' || code === 'invalid_grant') throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: safeCode(code) });
    }
    return this.toTokenSet(body, 'oauth_token');
  }

  // ---------- device flow ----------

  async beginDeviceAuthorization(signal: AbortSignal): Promise<DeviceAuthorization> {
    const clientId = this.requireClientId();
    const body = await this.postToken('/login/device/code', { client_id: clientId }, signal);
    const code = this.oauthErrorCode(body);
    if (code !== null) throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: safeCode(code) });
    const d = parseOrThrow(deviceCode, body, 'device_code');
    return {
      deviceCode: makeSecret(d.device_code),
      userCode: d.user_code,
      verificationUri: d.verification_uri,
      expiresInSec: d.expires_in,
      intervalSec: d.interval ?? DEFAULT_DEVICE_INTERVAL_SEC,
    };
  }

  async pollDeviceAuthorization(deviceCodeSecret: Secret, signal: AbortSignal): Promise<DevicePoll> {
    const clientId = this.requireClientId();
    const body = await this.postToken(
      '/login/oauth/access_token',
      { client_id: clientId, device_code: deviceCodeSecret.reveal(), grant_type: DEVICE_GRANT },
      signal,
    );
    const err = oauthError.safeParse(body);
    if (err.success) {
      switch (err.data.error) {
        case 'authorization_pending':
          return { status: 'pending' };
        case 'slow_down':
          // GitHub's slow_down answer carries the already-increased interval; without it, add 5 s to the default.
          return { status: 'slow_down', intervalSec: err.data.interval ?? DEFAULT_DEVICE_INTERVAL_SEC + SLOW_DOWN_STEP_SEC };
        case 'expired_token':
        case 'incorrect_device_code':
          return { status: 'expired' };
        case 'access_denied':
          return { status: 'denied' };
        default:
          throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: safeCode(err.data.error) });
      }
    }
    return { status: 'complete', tokens: this.toTokenSet(body, 'device_token') };
  }

  // ---------- refresh & revoke ----------

  async refresh(t: TokenSet, signal: AbortSignal): Promise<TokenSet> {
    const clientId = this.requireClientId();
    if (t.refreshToken === undefined) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    const body = await this.postToken(
      '/login/oauth/access_token',
      {
        client_id: clientId,
        // Only sent when the self-hoster configured one; device-flow-only Apps refresh without it.
        client_secret: this.app.appClientSecret === '' ? undefined : this.app.appClientSecret,
        grant_type: 'refresh_token',
        refresh_token: t.refreshToken.reveal(),
      },
      signal,
    );
    const code = this.oauthErrorCode(body);
    if (code !== null) {
      // bad_refresh_token / invalid_grant: the refresh grant is dead (grantRevoked). unauthorized_client may be this
      // server's App configuration, so the stored tokens must survive it.
      if (code === 'bad_refresh_token' || code === 'invalid_grant' || code === 'unauthorized_client') throw tokenRequestRefused(code);
      throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: safeCode(code) });
    }
    return this.toTokenSet(body, 'refresh_token');
  }

  async revoke(creds: Credentials, signal: AbortSignal): Promise<RevokeResult> {
    if (creds.kind !== 'oauth' || creds.authMethodId !== AUTH_METHOD.app) return 'not_supported';
    const clientId = this.app.appClientId;
    const clientSecret = this.app.appClientSecret;
    if (clientId === undefined || clientId === '' || clientSecret === undefined || clientSecret === '') return 'not_supported';
    throwIfAborted(signal);
    let res: HttpResponse;
    try {
      res = await this.authHttp.send(
        {
          method: 'DELETE',
          url: this.ctx.apiUrl(`/applications/${encodeURIComponent(clientId)}/grant`),
          headers: {
            accept: REST_ACCEPT,
            'content-type': 'application/json',
            'x-github-api-version': API_VERSION,
            authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`,
          },
          body: JSON.stringify({ access_token: creds.tokens.accessToken.reveal() }),
        },
        signal,
      );
    } catch (e) {
      if (signal.aborted) throw e;
      return 'failed';
    }
    // 204: revoked. Anything else, 404 included (GitHub could not resolve the token, for example an expired one), is
    // not proof that the grant is gone: the admin is told to check and revoke it manually.
    return res.status === 204 ? 'revoked' : 'failed';
  }

  // ---------- validation ----------

  async validate(creds: Credentials, signal: AbortSignal): Promise<AuthValidation> {
    const method = creds.authMethodId;
    if (method === AUTH_METHOD.app) {
      if (creds.kind !== 'oauth') throw unsupported();
      this.requireClientId();
    } else if (method === AUTH_METHOD.fineGrained || method === AUTH_METHOD.classic) {
      if (creds.kind !== 'token') throw unsupported();
    } else {
      throw unsupported();
    }
    throwIfAborted(signal);
    const res = await this.ctx.deps.http.send(
      this.authorize({ method: 'GET', url: this.ctx.apiUrl('/user'), headers: {} }, creds),
      signal,
    );
    if (res.status === 401) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: creds.kind === 'oauth' });
    if (res.status === 403) {
      const message = messageOf(res.bodyText);
      if (res.headers['x-github-sso'] !== undefined) throw new ProviderFailure({ kind: 'Forbidden', cause: 'sso_required' });
      if (/approv|pending|organization/i.test(message)) {
        throw new ProviderFailure({ kind: 'Forbidden', cause: 'pending_approval', detail: VALIDATION_CODE.pendingApproval });
      }
      throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown' });
    }
    if (res.status === 429 || res.status >= 500) {
      throw new ProviderFailure(res.status === 429 ? { kind: 'RateLimited', scope: 'unknown', retryAfterMs: 60_000 } : { kind: 'Transient', status: res.status, retryable: true });
    }
    if (res.status !== 200) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `http_${res.status}` });
    const user = parseOrThrow(restUser, parseJson(res.bodyText, 'user'), 'user');
    const scopes = parseScopesHeader(res.headers['x-oauth-scopes']);

    const out: AuthValidation = {
      account: {
        externalAccountId: user.node_id,
        username: user.login,
        instanceBaseUrl: this.ctx.instanceBaseUrl,
        ...(user.name ? { displayName: user.name } : {}),
      },
      credentialScopeKey: '',
    };
    if (method === AUTH_METHOD.fineGrained) {
      // Fine-grained tokens never return x-oauth-scopes; its presence (even empty) means a classic token or OAuth app.
      if (scopes !== null) {
        throw new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: VALIDATION_CODE.forbiddenScopePresent });
      }
      out.credentialScopeKey = fineGrainedScopeKey(user.login);
      // Connect names the token's resource owner; sync-time validation (stored credentials) carries none.
      if (creds.kind === 'token' && creds.resourceOwner !== undefined) {
        const owner = await this.resourceOwner(creds, user.login, creds.resourceOwner, signal);
        out.credentialScopeKey = fineGrainedScopeKey(user.login, owner);
        out.legacyCredentialScopeKey = fineGrainedScopeKey(user.login);
        out.resourceOwner = owner;
      }
    } else if (method === AUTH_METHOD.classic) {
      if (scopes === null || !scopes.includes('repo')) {
        throw new ProviderFailure({ kind: 'Forbidden', cause: 'missing_scope', detail: VALIDATION_CODE.missingScope });
      }
      out.credentialScopeKey = 'classic';
      out.scopes = scopes;
    } else {
      out.credentialScopeKey = `app:${this.requireClientId()}`;
    }
    const expiresAt =
      creds.kind === 'oauth' ? creds.tokens.expiresAt : (parseTokenExpiration(res.headers['github-authentication-token-expiration']) ?? creds.expiresAt);
    if (expiresAt !== undefined) out.expiresAt = expiresAt;
    return out;
  }

  /**
   * The canonical login of a fine-grained token's resource owner: the viewer itself, or an organization that exists
   * (GET /users/{login}; another user's login is refused). A malformed or unknown owner fails with `unknown_resource_owner`; the owner is never
   * logged.
   */
  private async resourceOwner(creds: Credentials, viewer: string, raw: string, signal: AbortSignal): Promise<string> {
    const owner = raw.trim();
    const unknown = () => new ProviderFailure({ kind: 'Forbidden', cause: 'unknown', detail: VALIDATION_CODE.unknownResourceOwner });
    if (!GITHUB_LOGIN_RE.test(owner) || owner.includes('--') || owner.endsWith('-')) throw unknown();
    if (owner.toLowerCase() === viewer.toLowerCase()) return viewer;
    throwIfAborted(signal);
    const res = await this.ctx.deps.http.send(
      this.authorize({ method: 'GET', url: this.ctx.apiUrl(`/users/${encodeURIComponent(owner)}`), headers: {} }, creds),
      signal,
    );
    // 403: the token may not look the owner up (or the instance hides it): still about the owner the user typed.
    if (res.status === 404 || res.status === 403) throw unknown();
    if (res.status === 401) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    if (res.status === 429 || res.status >= 500) {
      throw new ProviderFailure(res.status === 429 ? { kind: 'RateLimited', scope: 'unknown', retryAfterMs: 60_000 } : { kind: 'Transient', status: res.status, retryable: true });
    }
    if (res.status !== 200) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `http_${res.status}` });
    const found = parseOrThrow(restUser, parseJson(res.bodyText, 'user'), 'user');
    // A fine-grained token's resource owner is its own user or an organization, never another user.
    if (found.type !== 'Organization') throw unknown();
    return found.login;
  }

  authorize(req: HttpRequest, creds: Credentials): HttpRequest {
    const headers: Record<string, string> = { ...req.headers };
    headers['authorization'] = `Bearer ${tokenOf(creds).reveal()}`;
    if (headers['accept'] === undefined) headers['accept'] = REST_ACCEPT;
    headers['x-github-api-version'] = API_VERSION;
    const out: HttpRequest = { method: req.method, url: req.url, headers };
    if (req.body !== undefined) out.body = req.body;
    return out;
  }
}

function messageOf(text: string): string {
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v === 'object' && v !== null && typeof (v as { message?: unknown }).message === 'string') {
      return (v as { message: string }).message;
    }
  } catch {
    return '';
  }
  return '';
}

/** OAuth error codes are short snake_case words; anything else is not echoed. */
function safeCode(code: string): string {
  return /^[a-z_]{1,64}$/.test(code) ? code : 'oauth_error';
}
