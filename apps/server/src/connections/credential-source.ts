// CredentialSource backed by provider_credential (report §9.4, §11.3, rule R11): the only place that decrypts or
// encrypts provider credentials. Refresh is lazy and single-flight per connection; with separate web and worker
// processes (crossProcess) it is also serialized across processes by a database lock row per connection, and the
// rotated tokens are written with a compare-and-swap. A refresh that finishes within the lock row's lifetime
// (REFRESH_LOCK_TTL_MS) is never overwritten by another process's refresh; one that outlives it may race a second
// refresh that started from the same refresh token, and with a rotating provider the loser ends up needs_reauth.
import { randomUUID } from 'node:crypto';
import { releaseDbLock, tryAcquireDbLock, type CredentialField, type DatabaseHandle, type EncryptedCredential } from '@odw/db';
import type { ConnectionId, InstantUtc } from '@odw/domain';
import {
  isProviderFailure,
  ProviderFailure,
  type AuthStrategy,
  type Clock,
  type CredentialHandle,
  type Credentials,
  type CredentialSource,
  type RedactingLogger,
  type TokenSet,
} from '@odw/provider-sdk';
import { AuditUnavailableError, type AuditEntry, type AuditLog } from '../audit/audit-log.js';
import { isSqliteBusy } from '../db-busy.js';
import { openCredential, sealCredential, type Keyring } from '../secrets/index.js';
import { credentialVersion, type ConnectionRecord, type ConnectionStore, type CredentialRowStore } from './ports.js';
import { createSecret } from './secret.js';

/** Access tokens expiring within this window are refreshed before use. */
export const REFRESH_SKEW_MS = 5 * 60 * 1000;
/** Upper bound for one refresh exchange, independent of the callers' signals. */
const REFRESH_TIMEOUT_MS = 60 * 1000;
/**
 * Lifetime of a cross-process refresh lock row: one exchange plus margin, so a killed process frees it. It is also the
 * longest a request waiting for another process's refresh of the same connection is delayed (it polls every
 * REFRESH_LOCK_POLL_MS): past it, the waiter gives up with a retryable Transient failure instead of refreshing.
 */
export const REFRESH_LOCK_TTL_MS = REFRESH_TIMEOUT_MS + 30 * 1000;
/** How often a process waiting for another process's refresh of the same connection looks again. */
const REFRESH_LOCK_POLL_MS = 200;

/** Cross-process refresh serialization (process roles web and worker over one database file). */
export interface CrossProcessRefresh {
  sqlite: DatabaseHandle['sqlite'];
  /** Opaque id of this process (newLockOwnerId); each refresh adds its own suffix. */
  owner: string;
  lockTtlMs?: number;
  pollMs?: number;
}

export interface CredentialSourceOptions {
  keyring: Keyring;
  rows: CredentialRowStore;
  connections: Pick<ConnectionStore, 'get' | 'setStatus'>;
  /** The provider auth strategy for a stored connection (used for refresh only). */
  authFor(conn: ConnectionRecord, signal: AbortSignal): Promise<AuthStrategy>;
  clock: Clock;
  logger: RedactingLogger;
  refreshSkewMs?: number;
  /**
   * Set when another process may refresh the same credentials (roles web and worker). Requires the row store's
   * `upsertAllIfVersion` and `deleteForConnectionIfVersion`. Unset (role all): in-process single-flight only.
   */
  crossProcess?: CrossProcessRefresh;
  /**
   * Audit log (plan §11): the move to needs_reauth is recorded first; when the row cannot be written the status is
   * left alone and the caller gets a retryable Transient failure. Absent: not recorded (unit tests).
   */
  audit?: AuditLog;
}

/** CredentialSource plus the write and read paths the connections service needs. */
export interface ConnectionCredentials extends CredentialSource {
  /** Encrypts and stores `creds` for the connection (replacing earlier rows of the same fields). */
  store(conn: Pick<ConnectionRecord, 'id' | 'provider'>, creds: Credentials): void;
  /** Decrypts the stored credentials without refreshing; undefined when none are stored. */
  read(conn: Pick<ConnectionRecord, 'id' | 'provider' | 'authMethodId' | 'scopes'>): Credentials | undefined;
  /** Expiry of the stored access or API token (metadata only, nothing is decrypted). */
  tokenExpiresAt(connectionId: ConnectionId): string | null;
  /**
   * Aborts an in-flight refresh for the connection and waits until it settled. Disconnect calls it first, so a
   * refresh cannot write tokens back after the credentials were deleted.
   */
  invalidate(connectionId: ConnectionId): Promise<void>;
}

const authExpired = () => new ProviderFailure({ kind: 'AuthExpired', refreshable: false });

/** Rows to store for `creds` (field, plaintext, expiry). */
function toRows(creds: Credentials): Array<{ field: CredentialField; value: string; expiresAt: string | null; refreshExpiresAt: string | null }> {
  if (creds.kind === 'token') {
    const rows: Array<{ field: CredentialField; value: string; expiresAt: string | null; refreshExpiresAt: string | null }> = [
      { field: 'api_token', value: creds.token.reveal(), expiresAt: creds.expiresAt ?? null, refreshExpiresAt: null },
    ];
    if (creds.username !== undefined) rows.push({ field: 'basic_username', value: creds.username, expiresAt: null, refreshExpiresAt: null });
    return rows;
  }
  const t = creds.tokens;
  const rows: Array<{ field: CredentialField; value: string; expiresAt: string | null; refreshExpiresAt: string | null }> = [
    { field: 'access_token', value: t.accessToken.reveal(), expiresAt: t.expiresAt ?? null, refreshExpiresAt: t.refreshTokenExpiresAt ?? null },
  ];
  if (t.refreshToken !== undefined) {
    rows.push({ field: 'refresh_token', value: t.refreshToken.reveal(), expiresAt: t.refreshTokenExpiresAt ?? null, refreshExpiresAt: null });
  }
  return rows;
}

/** Waits for `p`, rejecting early when `signal` aborts (the shared promise itself keeps running). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

export function createCredentialSource(o: CredentialSourceOptions): ConnectionCredentials {
  const skew = o.refreshSkewMs ?? REFRESH_SKEW_MS;
  const inflight = new Map<ConnectionId, { promise: Promise<Credentials>; controller: AbortController }>();

  const target = (conn: Pick<ConnectionRecord, 'id' | 'provider'>, field: CredentialField) => ({ connectionId: conn.id, provider: conn.provider, field });

  function sealRows(conn: Pick<ConnectionRecord, 'id' | 'provider'>, creds: Credentials): EncryptedCredential[] {
    return toRows(creds).map((r) =>
      sealCredential(o.keyring, target(conn, r.field), r.value, { expiresAt: r.expiresAt, refreshExpiresAt: r.refreshExpiresAt }),
    );
  }

  function store(conn: Pick<ConnectionRecord, 'id' | 'provider'>, creds: Credentials): void {
    o.rows.upsertAll(sealRows(conn, creds));
  }

  function read(conn: Pick<ConnectionRecord, 'id' | 'provider' | 'authMethodId' | 'scopes'>): Credentials | undefined {
    const byField = new Map(o.rows.listForConnection(conn.id).map((r) => [r.field, r] as const));
    const open = (field: CredentialField) => {
      const row = byField.get(field);
      return row === undefined ? undefined : { row, value: openCredential(o.keyring, row, target(conn, field)) };
    };
    const api = open('api_token');
    if (api !== undefined) {
      const username = open('basic_username');
      return {
        kind: 'token',
        authMethodId: conn.authMethodId,
        token: createSecret(api.value),
        ...(api.row.expiresAt !== null ? { expiresAt: api.row.expiresAt as InstantUtc } : {}),
        ...(username !== undefined ? { username: username.value } : {}),
      };
    }
    const access = open('access_token');
    if (access === undefined) return undefined;
    const refresh = open('refresh_token');
    const refreshExpiresAt = refresh?.row.expiresAt ?? access.row.refreshExpiresAt;
    const tokens: TokenSet = {
      accessToken: createSecret(access.value),
      tokenType: 'bearer',
      scopes: [...conn.scopes],
      ...(refresh !== undefined ? { refreshToken: createSecret(refresh.value) } : {}),
      ...(access.row.expiresAt !== null ? { expiresAt: access.row.expiresAt as InstantUtc } : {}),
      ...(refreshExpiresAt !== null ? { refreshTokenExpiresAt: refreshExpiresAt as InstantUtc } : {}),
    };
    return { kind: 'oauth', authMethodId: conn.authMethodId, tokens };
  }

  function tokenExpiresAt(connectionId: ConnectionId): string | null {
    const rows = o.rows.listForConnection(connectionId);
    const row = rows.find((r) => r.field === 'access_token') ?? rows.find((r) => r.field === 'api_token');
    return row?.expiresAt ?? null;
  }

  const expiresSoon = (iso: string | undefined) => iso !== undefined && Date.parse(iso) < o.clock.now().getTime() + skew;

  /**
   * A disconnected (disabled) or deleted connection keeps its status: a late refresh failure must not revive it.
   * `refreshRevoked`: the refresh token expired or the provider refused the grant (`grantRevoked`), so the stored
   * tokens are dead and their rows are deleted (§12.7 "Refresh revoked: needs_reauth; credential rows cleared"). Other
   * causes (no refresh token, a token credential, a 401, a refused client) keep the rows (§12.7 "401: needs_reauth").
   */
  function needsReauth(conn: ConnectionRecord, refreshRevoked = false, expectedVersion?: string): ProviderFailure {
    const current = o.connections.get(conn.id);
    if (current === undefined || current.status === 'disabled') return authExpired();
    let entry: AuditEntry | undefined;
    try {
      entry = o.audit?.begin({
        action: 'credential.needs_reauth',
        target: { kind: 'connection', id: conn.id },
        detail: { reason: refreshRevoked ? 'refresh_revoked' : 'refresh_failed' },
      });
    } catch (err) {
      // No audit row (unavailable, or another process holds the write lock): the status is not changed and the
      // caller retries later, like any transient failure.
      if (err instanceof AuditUnavailableError || isSqliteBusy(err)) return new ProviderFailure({ kind: 'Transient', retryable: true });
      throw err;
    }
    let changed: boolean;
    try {
      changed = markNeedsReauth(conn, refreshRevoked, expectedVersion);
    } catch (err) {
      entry?.finish('error');
      throw err;
    }
    // `denied`: another process stored fresh credentials first, so the connection was left as it is.
    entry?.finish(changed ? 'ok' : 'denied');
    return authExpired();
  }

  /** The status change itself; false when another process rotated the rows in meanwhile (nothing changed). */
  function markNeedsReauth(conn: ConnectionRecord, refreshRevoked: boolean, expectedVersion: string | undefined): boolean {
    if (refreshRevoked) {
      if (expectedVersion === undefined) o.rows.deleteForConnection(conn.id);
      // Cross-process: only the rows this refresh used are dead; rows another process rotated in meanwhile stay.
      else if (o.rows.deleteForConnectionIfVersion?.(conn.id, expectedVersion) === false) return false;
    }
    o.connections.setStatus(conn.id, 'needs_reauth');
    o.logger.warn({ event: 'credential.needs_reauth', connectionId: conn.id }, 'credentials can no longer be refreshed; reconnect required');
    return true;
  }

  /** True while the connection is live and still holds credentials (disconnect deletes them and disables it). */
  function stillConnected(connectionId: ConnectionId): boolean {
    const conn = o.connections.get(connectionId);
    return conn !== undefined && conn.status !== 'disabled' && o.rows.listForConnection(connectionId).length > 0;
  }

  const versionOf = (connectionId: ConnectionId) => credentialVersion(o.rows.listForConnection(connectionId));

  /** Takes the connection's refresh lock row, waiting while another process holds it; returns its release. */
  async function acquireRefreshLock(cp: CrossProcessRefresh, connectionId: ConnectionId, cancel: AbortSignal): Promise<() => void> {
    const name = `credential_refresh:${connectionId}`;
    // A distinct owner per refresh: the lock is never re-entered by an unrelated refresh of this process.
    const owner = `${cp.owner}:${randomUUID()}`;
    const ttlMs = cp.lockTtlMs ?? REFRESH_LOCK_TTL_MS;
    const deadline = o.clock.now().getTime() + ttlMs;
    for (;;) {
      cancel.throwIfAborted();
      let acquired = false;
      try {
        acquired = tryAcquireDbLock(cp.sqlite, { name, holder: 'credential_refresh', owner, ttlMs, now: o.clock.now() });
      } catch {
        // The database is busy: look again after the poll interval.
      }
      if (acquired)
        return () => {
          try {
            releaseDbLock(cp.sqlite, owner, name);
          } catch {
            // Busy: the row expires after ttlMs.
          }
        };
      if (o.clock.now().getTime() >= deadline) throw new ProviderFailure({ kind: 'Transient', retryable: true });
      await o.clock.sleep(cp.pollMs ?? REFRESH_LOCK_POLL_MS, cancel);
    }
  }

  async function doRefresh(connectionId: ConnectionId, cancel: AbortSignal): Promise<Credentials> {
    const cp = o.crossProcess;
    if (cp === undefined) return refreshOnce(connectionId, cancel, undefined);
    // The version the caller's decision to refresh was based on (an expiring or refused access token).
    const before = versionOf(connectionId);
    const release = await acquireRefreshLock(cp, connectionId, cancel);
    try {
      const version = versionOf(connectionId);
      if (version !== before) {
        // The stored credentials changed while this one waited: usually another process's refresh, but also a
        // reconnect, a disconnect or a refused refresh that deleted them. Use whatever is stored now; nothing stored
        // means the connection must be re-authorized. No second refresh is attempted here.
        const conn = o.connections.get(connectionId);
        const stored = conn === undefined ? undefined : read(conn);
        if (conn === undefined || stored === undefined) throw authExpired();
        return stored;
      }
      return await refreshOnce(connectionId, cancel, version);
    } finally {
      release();
    }
  }

  /**
   * One refresh exchange. `version` (cross-process only) is the stored version read under the refresh lock: the new
   * tokens are written, and dead tokens deleted, only while the rows still have it.
   */
  async function refreshOnce(connectionId: ConnectionId, cancel: AbortSignal, version: string | undefined): Promise<Credentials> {
    const conn = o.connections.get(connectionId);
    if (conn === undefined) throw authExpired();
    const current = read(conn);
    if (current === undefined || current.kind !== 'oauth' || current.tokens.refreshToken === undefined) throw needsReauth(conn);
    if (current.tokens.refreshTokenExpiresAt !== undefined && Date.parse(current.tokens.refreshTokenExpiresAt) <= o.clock.now().getTime()) {
      throw needsReauth(conn, true, version);
    }
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
    const auth = await o.authFor(conn, signal);
    if (auth.refresh === undefined) throw needsReauth(conn);
    let fresh: TokenSet;
    try {
      fresh = await auth.refresh(current.tokens, signal);
    } catch (err) {
      // Only a refused grant (invalid_grant / bad_refresh_token) kills the stored tokens. invalid_client,
      // unauthorized_client or a bare 401/403 may be this server's own client configuration (a rotated client
      // secret, a proxy), which the operator can fix: the rows stay so a later sync recovers without reconnecting.
      if (!cancel.aborted && isProviderFailure(err) && err.error.kind === 'AuthExpired') throw needsReauth(conn, err.error.grantRevoked === true, version);
      throw err;
    }
    const tokens: TokenSet = {
      ...fresh,
      // Providers without refresh-token rotation return no new refresh token: the old one stays valid.
      ...(fresh.refreshToken === undefined && current.tokens.refreshToken !== undefined ? { refreshToken: current.tokens.refreshToken } : {}),
      ...(fresh.scopes === undefined && current.tokens.scopes !== undefined ? { scopes: current.tokens.scopes } : {}),
    };
    const creds: Credentials = { kind: 'oauth', authMethodId: conn.authMethodId, tokens };
    // Checked and written synchronously (no await in between): a disconnect that ran while the provider answered
    // has deleted the rows and disabled the connection, and the fresh tokens must not be stored again.
    if (cancel.aborted || !stillConnected(conn.id)) throw authExpired();
    if (version === undefined || o.rows.upsertAllIfVersion === undefined) store(conn, creds);
    else if (!o.rows.upsertAllIfVersion(conn.id, version, sealRows(conn, creds))) {
      // Only reachable when this refresh outlived its lock row: the rows another process wrote win.
      o.logger.warn({ event: 'credential.refresh_superseded', connectionId: conn.id }, 'credentials were replaced during the refresh; the stored ones are kept');
      const stored = read(conn);
      if (stored === undefined) throw authExpired();
      return stored;
    }
    o.logger.info({ event: 'credential.refreshed', connectionId: conn.id }, 'access token refreshed');
    return creds;
  }

  /** One refresh per connection at a time; concurrent callers share it. */
  function refreshShared(connectionId: ConnectionId, signal: AbortSignal): Promise<Credentials> {
    let entry = inflight.get(connectionId);
    if (entry === undefined) {
      const controller = new AbortController();
      const promise = doRefresh(connectionId, controller.signal).finally(() => {
        if (inflight.get(connectionId)?.promise === promise) inflight.delete(connectionId);
      });
      // A caller that aborts must not leave an unhandled rejection behind.
      promise.catch(() => undefined);
      entry = { promise, controller };
      inflight.set(connectionId, entry);
    }
    return raceAbort(entry.promise, signal);
  }

  function handle(connectionId: ConnectionId): CredentialHandle {
    return {
      connectionId,
      async get(signal) {
        signal.throwIfAborted();
        const pending = inflight.get(connectionId);
        if (pending !== undefined) return raceAbort(pending.promise, signal);
        const conn = o.connections.get(connectionId);
        if (conn === undefined) throw authExpired();
        const creds = read(conn);
        if (creds === undefined) throw needsReauth(conn);
        if (creds.kind === 'oauth' && expiresSoon(creds.tokens.expiresAt)) return refreshShared(connectionId, signal);
        return creds;
      },
      refresh(signal) {
        return refreshShared(connectionId, signal);
      },
    };
  }

  return {
    async forConnection(connectionId, signal) {
      signal.throwIfAborted();
      if (o.connections.get(connectionId) === undefined) throw authExpired();
      return handle(connectionId);
    },
    store,
    read,
    tokenExpiresAt,
    async invalidate(connectionId) {
      const entry = inflight.get(connectionId);
      if (entry === undefined) return;
      entry.controller.abort();
      await entry.promise.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}

/** A handle over credentials that exist only in memory (connect-time validation, before anything is stored). */
export function inMemoryCredentials(connectionId: ConnectionId, creds: Credentials): CredentialHandle {
  return {
    connectionId,
    get(signal) {
      signal.throwIfAborted();
      return Promise.resolve(creds);
    },
    refresh() {
      return Promise.reject(authExpired());
    },
  };
}

/** A handle for auth-only adapters (device/web flows, refresh, revoke): those receive credentials as arguments. */
export function noCredentials(connectionId: ConnectionId): CredentialHandle {
  return {
    connectionId,
    get() {
      return Promise.reject(authExpired());
    },
    refresh() {
      return Promise.reject(authExpired());
    },
  };
}
