// Error taxonomy (report §9.3). Adapters classify every failure into one ProviderError; classify() per provider is P2.
import type { CapabilityKey, InstantUtc } from '@odw/domain';

export type ForbiddenCause = 'missing_scope' | 'org_policy' | 'sso_required' | 'ip_allowlist' | 'pending_approval' | 'unknown';
export type NotFoundResource = 'repository' | 'pull_request' | 'commit' | 'other';
export type RateLimitScope = 'primary' | 'secondary' | 'unknown';

export type ProviderError =
  /** 401 / invalid_grant / expired token. */
  | { kind: 'AuthExpired'; refreshable: boolean }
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
