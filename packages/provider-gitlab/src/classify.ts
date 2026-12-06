// GitLab response classifier. Rows are evaluated in order and the first match wins. The classifier never copies
// URLs, header values or response bodies into the error it returns.
import { parseRetryAfterMs, type ProviderError } from './sdk-seam.js';

export interface ClassifyInput {
  /** Request path relative to the instance root (e.g. `/api/v4/projects/1`), used for NotFound resource typing. */
  path: string;
  status: number;
  /** Lowercase names. */
  headers: Readonly<Record<string, string>>;
  bodyText: string;
  /** Whether the credential could be refreshed (OAuth with a refresh token). */
  refreshable: boolean;
  now: Date;
}

export type Classified = { kind: 'ok' } | { kind: 'error'; error: ProviderError };

/** Retry-After default when GitLab names no reset instant (one minute). */
export const DEFAULT_RETRY_AFTER_MS = 60_000;

function bodyError(text: string): string {
  if (text.length === 0) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const err = (parsed as { error?: unknown }).error;
      if (typeof err === 'string') return err;
    }
  } catch {
    // Not JSON: no machine-readable error code.
  }
  return '';
}

/** `insufficient_scope` from the JSON body or the RFC 6750 `WWW-Authenticate` challenge. */
export function isInsufficientScope(headers: Readonly<Record<string, string>>, bodyText: string): boolean {
  if (bodyError(bodyText) === 'insufficient_scope') return true;
  const challenge = headers['www-authenticate'];
  return challenge !== undefined && /error\s*=\s*"?insufficient_scope"?/i.test(challenge);
}

/**
 * Milliseconds until a 429 may be retried: `Retry-After` (seconds or HTTP date), else `RateLimit-Reset` (epoch
 * seconds), else `RateLimit-ResetTime` (HTTP date), else {@link DEFAULT_RETRY_AFTER_MS}.
 */
export function retryAfterMs(headers: Readonly<Record<string, string>>, now: Date): number {
  const fromRetryAfter = parseRetryAfterMs(headers['retry-after'], now);
  if (fromRetryAfter !== undefined) return fromRetryAfter;
  const reset = headers['ratelimit-reset']?.trim();
  if (reset !== undefined && /^\d{1,12}$/.test(reset)) return Math.max(0, Number(reset) * 1000 - now.getTime());
  const resetTime = headers['ratelimit-resettime'];
  if (resetTime !== undefined) {
    const at = Date.parse(resetTime);
    if (Number.isFinite(at)) return Math.max(0, at - now.getTime());
  }
  return DEFAULT_RETRY_AFTER_MS;
}

function notFoundResource(path: string): 'repository' | 'pull_request' | 'commit' | 'other' {
  if (/\/merge_requests\/\d+/.test(path)) return 'pull_request';
  if (/\/repository\/commits\/[0-9a-f]+/.test(path)) return 'commit';
  if (/\/api\/v4\/projects\/\d+/.test(path)) return 'repository';
  return 'other';
}

/** Classifies one GitLab response; `ok` for 2xx. */
export function classify(input: ClassifyInput): Classified {
  const { status, headers } = input;
  if (status >= 200 && status < 300) return { kind: 'ok' };
  if (status === 401) return { kind: 'error', error: { kind: 'AuthExpired', refreshable: input.refreshable } };
  if (status === 403) {
    const cause = isInsufficientScope(headers, input.bodyText) ? 'missing_scope' : 'unknown';
    return { kind: 'error', error: { kind: 'Forbidden', cause } };
  }
  if (status === 404) return { kind: 'error', error: { kind: 'NotFound', resource: notFoundResource(input.path) } };
  if (status === 429) return { kind: 'error', error: { kind: 'RateLimited', scope: 'primary', retryAfterMs: retryAfterMs(headers, input.now) } };
  if (status === 502 || status === 504) {
    return { kind: 'error', error: { kind: 'Transient', status, retryable: true, halvePageSize: true } };
  }
  if (status >= 500) return { kind: 'error', error: { kind: 'Transient', status, retryable: true } };
  return { kind: 'error', error: { kind: 'InvalidResponse', detail: `http_${status}` } };
}
