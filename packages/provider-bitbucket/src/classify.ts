// Bitbucket response classifier. Rows are evaluated in order and the first match wins. The classifier never copies
// URLs, header values or response bodies into the error it returns.
import type { ProviderError } from './sdk-seam.js';

export interface ClassifyInput {
  /** Request path (e.g. `/2.0/repositories/ws/repo`), used for NotFound resource typing. */
  path: string;
  status: number;
  /** Lowercase names. */
  headers: Readonly<Record<string, string>>;
  bodyText: string;
}

export type Classified = { kind: 'ok' } | { kind: 'error'; error: ProviderError };

const SCOPE_RE = /scope|privilege/i;

function errorMessage(text: string): string {
  if (text.length === 0) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const err = (parsed as { error?: unknown }).error;
      if (typeof err === 'object' && err !== null) {
        const m = (err as { message?: unknown }).message;
        if (typeof m === 'string') return m;
      }
    }
    return '';
  } catch {
    return text.slice(0, 2000);
  }
}

function headerInt(headers: Readonly<Record<string, string>>, name: string): number | undefined {
  const raw = headers[name];
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return undefined;
  return Number(raw.trim());
}

function notFoundResource(path: string): 'repository' | 'pull_request' | 'commit' | 'other' {
  if (/\/pullrequests\//.test(path)) return 'pull_request';
  if (/\/(?:commit|diffstat)\//.test(path)) return 'commit';
  if (/^\/2\.0\/repositories\/[^/]+\/[^/]+/.test(path)) return 'repository';
  return 'other';
}

/** Classifies one Bitbucket response; `ok` for 2xx. */
export function classify(input: ClassifyInput): Classified {
  const { status, headers } = input;
  if (status >= 200 && status < 300) return { kind: 'ok' };
  // Bitbucket answers 429 with a text/plain body and no rate-limit headers: scope unknown, no reset instant. The
  // governor then blocks the key for its default back-off (at least a minute).
  if (status === 429) {
    const retryAfter = headerInt(headers, 'retry-after');
    return {
      kind: 'error',
      error: retryAfter === undefined ? { kind: 'RateLimited', scope: 'unknown' } : { kind: 'RateLimited', scope: 'unknown', retryAfterMs: retryAfter * 1000 },
    };
  }
  if (status === 401) return { kind: 'error', error: { kind: 'AuthExpired', refreshable: true } };
  if (status === 403) {
    const cause = SCOPE_RE.test(errorMessage(input.bodyText)) ? 'missing_scope' : 'unknown';
    return { kind: 'error', error: { kind: 'Forbidden', cause } };
  }
  if (status === 404) return { kind: 'error', error: { kind: 'NotFound', resource: notFoundResource(input.path) } };
  if (status === 502 || status === 504) {
    return { kind: 'error', error: { kind: 'Transient', status, retryable: true, halvePageSize: true } };
  }
  if (status >= 500) return { kind: 'error', error: { kind: 'Transient', status, retryable: true } };
  return { kind: 'error', error: { kind: 'InvalidResponse', detail: `http_${status}` } };
}
