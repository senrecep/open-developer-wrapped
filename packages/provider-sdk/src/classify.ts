// Response classification shared by adapters (report §9.3). Provider-specific rows (403 causes, GraphQL errors,
// secondary limits) stay in each adapter's classifier; these are the rows every provider shares.
import { toInstantUtc } from '@odw/domain';
import type { InstantUtc } from '@odw/domain';
import { ProviderFailure, type ProviderError } from './errors.js';
import type { HttpResponse } from './infra.js';
import { MAX_RATE_BACKOFF_MS } from './governor.js';

/** Classifies a response by status into a ProviderError, or null when the adapter has to decide. */
export type ResponseClassifier = (res: HttpResponse) => ProviderError | null;

/**
 * The provider-independent rows: 401 => AuthExpired (refreshable), 404 => NotFound 'other', 502/504 => Transient with
 * `halvePageSize` (gateway timeouts on large pages), 500/503 => Transient. Anything else => null.
 */
export function classifyCommon(res: HttpResponse): ProviderError | null {
  switch (res.status) {
    case 401:
      return { kind: 'AuthExpired', refreshable: true };
    case 404:
      return { kind: 'NotFound', resource: 'other' };
    case 502:
    case 504:
      return { kind: 'Transient', status: res.status, retryable: true, halvePageSize: true };
    case 500:
    case 503:
      return { kind: 'Transient', status: res.status, retryable: true };
    default:
      return null;
  }
}

/**
 * Retry-After as milliseconds from `now`: delta-seconds or an HTTP-date; undefined when absent or unparsable. Capped
 * at {@link MAX_RATE_BACKOFF_MS} so a hostile or broken server cannot ask for a wait of days.
 */
export function parseRetryAfterMs(value: string | undefined, now: Date): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, MAX_RATE_BACKOFF_MS);
  // An HTTP-date always names the weekday and month; bare numbers like "-5" or "1.5" are not dates.
  if (!/^[A-Za-z]{3,9}[, ]/.test(v)) return undefined;
  // asctime() dates carry no zone but are GMT by definition (RFC 9110 §5.6.7).
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(v);
  const at = Date.parse(asctime ? `${v} GMT` : v);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(Math.max(0, at - now.getTime()), MAX_RATE_BACKOFF_MS);
}

/** The HTTP `Date` header as an InstantUtc, when present and valid. */
export function serverDateOf(res: HttpResponse): InstantUtc | undefined {
  const raw = res.headers['date'];
  if (raw === undefined) return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return undefined;
  try {
    return toInstantUtc(ms);
  } catch {
    return undefined;
  }
}

/**
 * The ProviderFailure for a non-2xx response: `classify` first (when given), then {@link classifyCommon}, then a
 * fallback (403 => Forbidden 'unknown', 429 => RateLimited 'unknown' with Retry-After, other 5xx => Transient,
 * anything else => InvalidResponse naming the status only).
 */
export function failureFromResponse(res: HttpResponse, now: Date, classify?: ResponseClassifier): ProviderFailure {
  const error = classify?.(res) ?? classifyCommon(res) ?? fallback(res, now);
  return new ProviderFailure(error);
}

function fallback(res: HttpResponse, now: Date): ProviderError {
  if (res.status === 403) return { kind: 'Forbidden', cause: 'unknown' };
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res.headers['retry-after'], now);
    return retryAfterMs === undefined ? { kind: 'RateLimited', scope: 'unknown' } : { kind: 'RateLimited', scope: 'unknown', retryAfterMs };
  }
  if (res.status >= 500 && res.status <= 599) return { kind: 'Transient', status: res.status, retryable: true };
  return { kind: 'InvalidResponse', detail: `unexpected HTTP status ${res.status}` };
}

/** True for 2xx. */
export function isSuccess(res: HttpResponse): boolean {
  return res.status >= 200 && res.status <= 299;
}

/** Parses a JSON body; a malformed body is InvalidResponse (the message never includes the body). */
export function readJson(res: HttpResponse): unknown {
  try {
    return JSON.parse(res.bodyText) as unknown;
  } catch {
    throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'response body is not valid JSON' });
  }
}
