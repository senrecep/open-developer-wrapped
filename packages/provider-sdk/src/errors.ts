// Error taxonomy (report §9.3). Adapters classify every failure into one ProviderError; classify() per provider is P2.
import type { CapabilityKey, InstantUtc } from '@odw/domain';

export type ForbiddenCause = 'missing_scope' | 'org_policy' | 'sso_required' | 'ip_allowlist' | 'pending_approval' | 'unknown';
export type NotFoundResource = 'repository' | 'pull_request' | 'commit' | 'other';
export type RateLimitScope = 'primary' | 'secondary' | 'unknown';

export type ProviderError =
  /**
   * 401 / invalid_grant / expired token. `grantRevoked`: a refresh was refused because the refresh grant itself is
   * dead (OAuth `invalid_grant`, GitHub `bad_refresh_token`), so the stored tokens can be discarded. Absent when the
   * cause may be this server's own configuration (`invalid_client`, `unauthorized_client`, a 401/403 without an
   * OAuth error), which fixing the configuration recovers from (report §12.7 "Refresh revoked").
   */
  | { kind: 'AuthExpired'; refreshable: boolean; grantRevoked?: true }
  | { kind: 'Forbidden'; cause: ForbiddenCause; detail?: string }
  /** Includes "no access" on providers that 404 private resources. */
  | { kind: 'NotFound'; resource: NotFoundResource }
  | { kind: 'RateLimited'; resetAt?: InstantUtc; retryAfterMs?: number; scope: RateLimitScope }
  /** 5xx, gateway timeouts, ECONNRESET, DNS, TLS handshake timeout. `halvePageSize`: retry with half the page size (502/504). */
  | { kind: 'Transient'; status?: number; retryable: true; halvePageSize?: true }
  | { kind: 'PartialFailure'; succeeded: number; failed: Array<{ item: string; error: ProviderError }> }
  /** Schema mismatch => mapper/contract bug, not retryable. */
  | { kind: 'InvalidResponse'; detail: string }
  /** Called a method the resolved capabilities say is unavailable. */
  | { kind: 'Unsupported'; capability: CapabilityKey };

export type ProviderErrorKind = ProviderError['kind'];

/** True for errors a caller may retry after waiting (rate limits, transient failures, refreshable auth). */
export function isRetryableProviderError(e: ProviderError): boolean {
  switch (e.kind) {
    case 'RateLimited':
    case 'Transient':
      return true;
    case 'AuthExpired':
      return e.refreshable;
    default:
      return false;
  }
}

/**
 * Throwable carrier for a ProviderError. The message holds only the kind and enum fields: never URLs, headers,
 * response bodies or credentials. `detail` strings stay on `.error` and are the adapter's responsibility to keep
 * free of secrets.
 */
export class ProviderFailure extends Error {
  override readonly name = 'ProviderFailure';
  readonly error: ProviderError;

  constructor(error: ProviderError) {
    super(describe(error));
    this.error = error;
  }
}

/** OAuth error codes meaning the refresh grant is dead, not that the client is misconfigured (RFC 6749 §5.2). */
const REVOKED_GRANT_CODES: ReadonlySet<string> = new Set(['invalid_grant', 'bad_refresh_token']);

/** True when an OAuth error code says the grant itself was refused (expired, revoked or already used). */
export function isRevokedGrantCode(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && REVOKED_GRANT_CODES.has(code);
}

/** The `error` field of an OAuth token endpoint error body (RFC 6749 §5.2), or null when there is none. */
export function oauthErrorCodeOf(bodyText: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(bodyText) as unknown;
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || !('error' in body)) return null;
  const code = (body as { error: unknown }).error;
  return typeof code === 'string' ? code : null;
}

/** AuthExpired for a refused token request, flagged `grantRevoked` only when the OAuth error code says so. */
export function tokenRequestRefused(code: string | null | undefined): ProviderFailure {
  return new ProviderFailure(isRevokedGrantCode(code) ? { kind: 'AuthExpired', refreshable: false, grantRevoked: true } : { kind: 'AuthExpired', refreshable: false });
}

export function isProviderFailure(e: unknown): e is ProviderFailure {
  return e instanceof ProviderFailure;
}

function describe(e: ProviderError): string {
  switch (e.kind) {
    case 'AuthExpired':
      return `AuthExpired (refreshable=${e.refreshable})`;
    case 'Forbidden':
      return `Forbidden (${e.cause})`;
    case 'NotFound':
      return `NotFound (${e.resource})`;
    case 'RateLimited':
      return `RateLimited (${e.scope})`;
    case 'Transient':
      return e.status === undefined ? 'Transient' : `Transient (status ${e.status})`;
    case 'PartialFailure':
      return `PartialFailure (${e.succeeded} ok, ${e.failed.length} failed)`;
    case 'InvalidResponse':
      return 'InvalidResponse';
    case 'Unsupported':
      return `Unsupported (${e.capability})`;
  }
}
