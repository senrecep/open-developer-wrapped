// Server-side read of a user's OAuth sign-in token (P1.5-e). The only place a sealed `account` token is opened; the
// plaintext goes to the caller's outbound provider request and is never logged, returned over HTTP or set in a cookie.
// Each read stamps `token_last_used_at`, which the 90-day unused-token sweep reads. The callers are the own-token
// reads of a public user's report (bootstrap.ts `readOwnToken`, only with the public lookup and OAuth sign-in on);
// a user who never refreshes keeps `token_last_used_at` unset, and the sweep then measures from the last write
// (`updated_at`, which each sign-in rewrites).
//
// GitLab and Bitbucket access tokens expire after about two hours. `createLoginTokenSource` hands out a token that
// stays valid for the caller's window, refreshing it first with the stored refresh token (F2). Better Auth's own
// refresh (`/get-access-token`) cannot be used: it would send ODW's sealed envelope as the refresh token, takes no lock,
// refreshes only 5 s before expiry, collapses every failure into one error and sends with the global fetch. Its
// request builder (`refreshAccessTokenRequest`: grant, client authentication) is used, sent through the provider
// HTTP client.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  clearUnusedOAuthToken,
  listUnusedOAuthTokens,
  pageOAuthTokenRows,
  readOAuthAccountTokens,
  readOAuthAccountTokensById,
  releaseDbLock,
  replaceOAuthTokens,
  storeRefreshedOAuthTokens,
  touchOAuthTokenUse,
  tryAcquireDbLock,
  type DatabaseHandle,
  type OAuthAccountTokens,
} from '@odw/db';
import type { HttpClient, HttpResponse } from '@odw/provider-sdk';
import { refreshAccessTokenRequest } from 'better-auth/oauth2';
import { AuditUnavailableError, type AuditEntry, type AuditLog } from '../audit/audit-log.js';
import type { Logger } from '../logger.js';
import { openOAuthToken, rotateOAuthTokens, sealOAuthToken, type Keyring } from '../secrets/index.js';

export interface LoginTokens {
  accessToken: string;
  refreshToken: string | null;
}

export interface LoginTokenReader {
  /** The user's tokens for sign-in provider `providerId`, or null when none is stored (never signed in, or swept). */
  read(userId: string, providerId: string): LoginTokens | null;
}

export function createLoginTokenReader(o: { sqlite: DatabaseHandle['sqlite']; keyring: Keyring; now: () => Date }): LoginTokenReader {
  const select = o.sqlite.prepare(
    'SELECT id, access_token AS accessToken, refresh_token AS refreshToken FROM account WHERE user_id = ? AND provider_id = ? AND access_token IS NOT NULL',
  );
  return {
    read(userId, providerId) {
      const row = select.get(userId, providerId) as { id: string; accessToken: string; refreshToken: string | null } | undefined;
      if (row === undefined) return null;
      // Fails closed (DecryptError) on a value no loaded key opens, plaintext included.
      const tokens: LoginTokens = {
        accessToken: openOAuthToken(o.keyring, 'access_token', row.accessToken),
        refreshToken: row.refreshToken === null ? null : openOAuthToken(o.keyring, 'refresh_token', row.refreshToken),
      };
      touchOAuthTokenUse(o.sqlite, row.id, o.now());
      return tokens;
    },
  };
}

/** What an own-token caller gets: a usable access token, or why there is none. */
export type OwnTokenResult =
  /** Valid for at least the provider's minimum validity (or without a recorded expiry). */
  | { kind: 'ok'; token: string }
  /** Nothing stored, or the stored grant is dead (refused refresh, expired refresh token): the user signs in again. */
  | { kind: 'sign_in_again' }
  /** The token endpoint could not be used right now (network, 5xx, 429, a refused client, a held lock): tokens kept. */
  | { kind: 'unavailable' };

/** How the sign-in tokens of one provider are refreshed (providers.ts `loginTokenRefreshClients`). */
export interface LoginTokenRefreshClient {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** Client authentication at the token endpoint: HTTP Basic, or client_id and client_secret in the form body. */
  authentication: 'basic' | 'post';
  /** How much longer than {@link REFRESH_MIN_VALIDITY_MS} a handed-out token must stay valid (a long job); default 0. */
  extraValidityMs?: number;
  /** When the token endpoint reports scopes, any scope outside this list refuses the new token (it is not stored). */
  allowedScopes?: readonly string[];
}

export interface LoginTokenSource {
  /** `userId`'s access token for sign-in provider `providerId`, refreshed first when it is about to expire. */
  get(userId: string, providerId: string): Promise<OwnTokenResult>;
}

/** Access tokens expiring within this window are refreshed before use. */
export const REFRESH_MIN_VALIDITY_MS = 60_000;
/** Upper bound of one token-endpoint exchange. */
export const REFRESH_EXCHANGE_TIMEOUT_MS = 15_000;
/** Lifetime of the per-account refresh lock row (one exchange plus margin); also the longest a waiter waits for it. */
export const REFRESH_LOCK_TTL_MS = REFRESH_EXCHANGE_TIMEOUT_MS + 15_000;
const REFRESH_LOCK_POLL_MS = 100;
const ENDPOINT_FIELD = /^[\x20-\x7e]{1,4096}$/;

type Exchange =
  | { kind: 'tokens'; accessToken: string; refreshToken: string | null; expiresInS: number | null; refreshExpiresInS: number | null; scopes: string[] | null }
  | { kind: 'refused' }
  | { kind: 'unavailable'; status: number | null };

/** Classifies a token-endpoint answer. Only a refused grant (`invalid_grant`) means the stored refresh token is dead. */
export function classifyRefreshResponse(res: HttpResponse): Exchange {
  let body: unknown;
  try {
    body = JSON.parse(res.bodyText) as unknown;
  } catch {
    body = undefined;
  }
  const o = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (res.status === 200) {
    const access = o['access_token'];
    if (typeof access !== 'string' || !ENDPOINT_FIELD.test(access)) return { kind: 'unavailable', status: res.status };
    const refresh = o['refresh_token'];
    const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) && Number(v) > 0 ? Number(v) : null);
    const rawScopes = o['scopes'] ?? o['scope'];
    const scopes = typeof rawScopes === 'string' ? rawScopes.split(/[\s,]+/).filter((x) => x.length > 0) : Array.isArray(rawScopes) ? rawScopes.filter((x): x is string => typeof x === 'string') : null;
    return {
      kind: 'tokens',
      accessToken: access,
      refreshToken: typeof refresh === 'string' && ENDPOINT_FIELD.test(refresh) ? refresh : null,
      expiresInS: seconds(o['expires_in']),
      refreshExpiresInS: seconds(o['refresh_token_expires_in']),
      scopes: scopes !== null && scopes.length > 0 ? scopes : null,
    };
  }
  // RFC 6749 §5.2: a refused grant is 400 invalid_grant (some servers answer 401). invalid_client and the rest may be
  // this server's own client configuration, which the operator can fix: the stored tokens are kept.
  if ((res.status === 400 || res.status === 401) && o['error'] === 'invalid_grant') return { kind: 'refused' };
  return { kind: 'unavailable', status: res.status };
}

/**
 * Own-token reads with refresh (F2). Per sign-in account row one refresh at a time: callers in this process share one
 * exchange, and a database lock row serializes processes (roles web and worker over one file). Under the lock the row
 * is read again, so a waiter that finds a token another refresh stored uses it without a second exchange; a rotating
 * provider would refuse a refresh token spent twice. The new tokens are sealed and stored only while the row still
 * holds the refresh token that was spent (compared opened: a key rotation's re-seal is not a change; a new sign-in,
 * the unused-token sweep or a delete is). A refused grant clears the dead tokens the same way, so the next read is
 * `sign_in_again` without another provider call. Nothing here logs a token, the client secret or the endpoint's body.
 */
export function createLoginTokenSource(o: {
  sqlite: DatabaseHandle['sqlite'];
  keyring: Keyring;
  now: () => Date;
  /** Provider HTTP client for the token endpoint (no retries; the global fetch is never used). */
  http: HttpClient;
  /** Refresh clients by sign-in provider id; a provider without one (GitHub: no expiry) is only read. */
  clients: Readonly<Record<string, LoginTokenRefreshClient>>;
  logger: Logger;
  /** Opaque id of this process for the lock row; random by default. */
  lockOwner?: string;
  lockTtlMs?: number;
  lockPollMs?: number;
}): LoginTokenSource {
  const inflight = new Map<string, Promise<OwnTokenResult>>();
  const processOwner = o.lockOwner ?? randomUUID();
  const lockTtlMs = o.lockTtlMs ?? REFRESH_LOCK_TTL_MS;
  const minValidity = (client: LoginTokenRefreshClient | undefined) => REFRESH_MIN_VALIDITY_MS + (client?.extraValidityMs ?? 0);
  const fresh = (row: OAuthAccountTokens, client: LoginTokenRefreshClient | undefined) =>
    row.accessTokenExpiresAt === null || row.accessTokenExpiresAt - o.now().getTime() > minValidity(client);
  const expired = (at: number | null) => at !== null && at <= o.now().getTime();

  /** Hands out the stored access token of `row` (stamping its use). */
  function handOut(row: OAuthAccountTokens & { accessToken: string }): OwnTokenResult {
    // Fails closed (DecryptError) on a value no loaded key opens, plaintext included.
    const token = openOAuthToken(o.keyring, 'access_token', row.accessToken);
    touchOAuthTokenUse(o.sqlite, row.id, o.now());
    return { kind: 'ok', token };
  }

  async function lock(rowId: string): Promise<(() => void) | null> {
    const name = `oauth_token_refresh:${rowId}`;
    const owner = `${processOwner}:${randomUUID()}`;
    const deadline = Date.now() + lockTtlMs;
    for (;;) {
      let acquired = false;
      try {
        acquired = tryAcquireDbLock(o.sqlite, { name, holder: 'oauth_token_refresh', owner, ttlMs: lockTtlMs, now: o.now() });
      } catch {
        // The database is busy: look again after the poll interval.
      }
      if (acquired)
        return () => {
          try {
            releaseDbLock(o.sqlite, owner, name);
          } catch {
            // Busy: the row expires after the lock lifetime.
          }
        };
      if (Date.now() >= deadline) return null;
      await sleep(o.lockPollMs ?? REFRESH_LOCK_POLL_MS);
    }
  }

  async function refresh(rowId: string, providerId: string, client: LoginTokenRefreshClient): Promise<OwnTokenResult> {
    const release = await lock(rowId);
    if (release === null) {
      o.logger.warn({ event: 'oauth_token.refresh_failed', provider: providerId, reason: 'lock_timeout' }, 'a sign-in token refresh is still held by another process');
      return { kind: 'unavailable' };
    }
    try {
      const row = readOAuthAccountTokensById(o.sqlite, rowId);
      if (row === undefined || row.accessToken === null) return { kind: 'sign_in_again' };
      // Another refresh (this process or another) stored a token while this one waited: no second exchange.
      if (fresh(row, client)) return handOut({ ...row, accessToken: row.accessToken });
      const spent = row.refreshToken === null ? null : openOAuthToken(o.keyring, 'refresh_token', row.refreshToken);
      const stillSpent = (r: OAuthAccountTokens) => r.refreshToken !== null && spent !== null && openOAuthToken(o.keyring, 'refresh_token', r.refreshToken) === spent;
      if (spent === null) return expired(row.accessTokenExpiresAt) ? { kind: 'sign_in_again' } : handOut({ ...row, accessToken: row.accessToken });
      if (expired(row.refreshTokenExpiresAt)) {
        storeRefreshedOAuthTokens(o.sqlite, rowId, stillSpent, null);
        o.logger.warn({ event: 'oauth_token.refresh_refused', provider: providerId, reason: 'refresh_token_expired' }, 'a sign-in refresh token expired; the user must sign in again');
        return { kind: 'sign_in_again' };
      }
      const exchange = await send(client, spent);
      if (exchange.kind === 'unavailable') {
        o.logger.warn({ event: 'oauth_token.refresh_failed', provider: providerId, status: exchange.status }, 'a sign-in token could not be refreshed; the stored tokens are kept');
        return { kind: 'unavailable' };
      }
      const widened = exchange.kind === 'tokens' && client.allowedScopes !== undefined && exchange.scopes !== null && exchange.scopes.some((s) => !client.allowedScopes!.includes(s));
      if (exchange.kind === 'refused' || widened) {
        // The grant is dead (or now carries more than read access, which is never stored): the user signs in again.
        storeRefreshedOAuthTokens(o.sqlite, rowId, stillSpent, null);
        o.logger.warn(
          { event: 'oauth_token.refresh_refused', provider: providerId, reason: widened ? 'scope' : 'invalid_grant' },
          'a sign-in token refresh was refused; the user must sign in again',
        );
        return { kind: 'sign_in_again' };
      }
      const now = o.now().getTime();
      const stored = storeRefreshedOAuthTokens(o.sqlite, rowId, stillSpent, {
        accessToken: sealOAuthToken(o.keyring, 'access_token', exchange.accessToken),
        // Providers without rotation return no new refresh token: the spent one stays valid.
        refreshToken: sealOAuthToken(o.keyring, 'refresh_token', exchange.refreshToken ?? spent),
        accessTokenExpiresAt: exchange.expiresInS === null ? null : now + exchange.expiresInS * 1000,
        refreshTokenExpiresAt: exchange.refreshExpiresInS === null ? row.refreshTokenExpiresAt : now + exchange.refreshExpiresInS * 1000,
        usedAt: now,
      });
      if (!stored) {
        // A sign-in, the sweep or a delete replaced the row during the exchange: what is stored now wins.
        const current = readOAuthAccountTokensById(o.sqlite, rowId);
        if (current === undefined || current.accessToken === null || !fresh(current, client)) return { kind: 'sign_in_again' };
        return handOut({ ...current, accessToken: current.accessToken });
      }
      o.logger.info({ event: 'oauth_token.refreshed', provider: providerId }, 'sign-in access token refreshed');
      return { kind: 'ok', token: exchange.accessToken };
    } finally {
      release();
    }
  }

  async function send(client: LoginTokenRefreshClient, refreshToken: string): Promise<Exchange> {
    let res: HttpResponse;
    try {
      const req = await refreshAccessTokenRequest({
        refreshToken,
        options: { clientId: client.clientId, clientSecret: client.clientSecret },
        ...(client.authentication === 'basic' ? { authentication: 'basic' as const } : {}),
        tokenEndpoint: client.tokenUrl,
      });
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      res = await o.http.send({ method: 'POST', url: new URL(client.tokenUrl), headers, body: req.body.toString() }, AbortSignal.timeout(REFRESH_EXCHANGE_TIMEOUT_MS));
    } catch {
      // Network, timeout or an oversized body. The error is not logged: it may quote the request.
      return { kind: 'unavailable', status: null };
    }
    return classifyRefreshResponse(res);
  }

  return {
    async get(userId, providerId) {
      const row = readOAuthAccountTokens(o.sqlite, userId, providerId);
      if (row === undefined || row.accessToken === null) return { kind: 'sign_in_again' };
      const client = o.clients[providerId];
      if (fresh(row, client)) return handOut({ ...row, accessToken: row.accessToken });
      if (client === undefined) return expired(row.accessTokenExpiresAt) ? { kind: 'sign_in_again' } : handOut({ ...row, accessToken: row.accessToken });
      let shared = inflight.get(row.id);
      if (shared === undefined) {
        shared = refresh(row.id, providerId, client).finally(() => inflight.delete(row.id));
        inflight.set(row.id, shared);
      }
      return shared;
    },
  };
}

/** Maintenance steps for stored sign-in tokens (jobs/maintenance.ts `oauthTokens`). */
export function createOAuthTokenUpkeep(o: { sqlite: DatabaseHandle['sqlite']; keyring: Keyring; audit: AuditLog }) {
  return {
    rotate: () =>
      rotateOAuthTokens(o.keyring, {
        page: (after, limit) => pageOAuthTokenRows(o.sqlite, after, limit),
        replace: (changes) => replaceOAuthTokens(o.sqlite, changes),
      }),
    /**
     * Deletes public users' tokens unused since `cutoff`, one audited row each (`connection.token_revoked`). With the
     * audit log on and unavailable, the row is left for the next run rather than deleted unrecorded.
     */
    revokeUnused(cutoff: Date): number {
      let revoked = 0;
      for (;;) {
        const batch = listUnusedOAuthTokens(o.sqlite, cutoff, 100);
        let progressed = false;
        for (const row of batch) {
          let entry: AuditEntry;
          try {
            entry = o.audit.begin({ action: 'connection.token_revoked', target: { kind: 'user', id: row.userId }, detail: { provider: row.providerId } });
          } catch (err) {
            if (err instanceof AuditUnavailableError) return revoked;
            throw err;
          }
          try {
            const cleared = clearUnusedOAuthToken(o.sqlite, row.accountRowId, cutoff);
            entry.finish(cleared ? 'ok' : 'denied');
            if (cleared) {
              revoked += 1;
              progressed = true;
            }
          } catch (err) {
            entry.finish('error');
            throw err;
          }
        }
        if (batch.length < 100 || !progressed) return revoked;
      }
    },
  };
}
