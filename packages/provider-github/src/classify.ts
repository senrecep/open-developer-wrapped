// GitHub response classifier (report §9.3 table). Rows are evaluated in order and the first match wins; every row has
// its own unit test. The classifier never copies URLs, header values or response bodies into the error it returns.
import { toInstantUtc } from '@odw/domain';
import type { ProviderError } from './sdk-seam.js';

export type GithubApi = 'rest' | 'graphql';

export interface ClassifyInput {
  api: GithubApi;
  /** Request path relative to the API base (e.g. `/repos/o/r`), used for NotFound resource typing. */
  path: string;
  status: number;
  /** Lowercase names. */
  headers: Readonly<Record<string, string>>;
  bodyText: string;
  now: Date;
}

export type Classified =
  | { kind: 'ok' }
  /** GraphQL returned data and errors: keep the data, report the affected paths. */
  | { kind: 'partial'; reason: string; affected: string[] }
  | { kind: 'error'; error: ProviderError };

/** Minimum wait for a secondary rate limit that came without `retry-after` (GitHub: "at least one minute"). */
export const SECONDARY_DEFAULT_WAIT_MS = 60_000;

const SECONDARY_RE = /secondary rate limit/i;
const PENDING_APPROVAL_RE = /approv|pending/i;
const IP_ALLOWLIST_RE = /IP allow list/i;
const ORG_POLICY_RE = /OAuth App access restrictions|organization has enabled|has an organization policy|forbids access via a fine-grained|lifetime is greater than|personal access tokens? (?:are|is) (?:not )?(?:allowed|forbidden)/i;

interface GraphqlErrorLike {
  type?: unknown;
  message?: unknown;
  path?: unknown;
}

interface ParsedBody {
  message: string;
  data: unknown;
  hasData: boolean;
  errors: GraphqlErrorLike[];
}

function parseBody(text: string): ParsedBody {
  const out: ParsedBody = { message: '', data: undefined, hasData: false, errors: [] };
  if (text.length === 0) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Non-JSON bodies (HTML error pages): only the raw text is searched for messages.
    out.message = text.slice(0, 2000);
    return out;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj['message'] === 'string') out.message = obj['message'];
  if ('data' in obj) {
    out.data = obj['data'];
    out.hasData = obj['data'] !== null && obj['data'] !== undefined;
  }
  if (Array.isArray(obj['errors'])) {
    out.errors = obj['errors'].filter((e): e is GraphqlErrorLike => typeof e === 'object' && e !== null);
  }
  return out;
}

function headerInt(headers: Readonly<Record<string, string>>, name: string): number | undefined {
  const raw = headers[name];
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return undefined;
  return Number(raw.trim());
}

function primary(headers: Readonly<Record<string, string>>, now: Date): ProviderError {
  const reset = headerInt(headers, 'x-ratelimit-reset');
  if (reset === undefined) return { kind: 'RateLimited', scope: 'primary' };
  const resetMs = reset * 1000;
  let resetAt;
  try {
    resetAt = toInstantUtc(resetMs);
  } catch {
    return { kind: 'RateLimited', scope: 'primary' };
  }
  return { kind: 'RateLimited', scope: 'primary', resetAt, retryAfterMs: Math.max(0, resetMs - now.getTime()) };
}

function secondary(retryAfterMs: number): ProviderError {
  return { kind: 'RateLimited', scope: 'secondary', retryAfterMs };
}

function forbiddenByMessage(message: string): ProviderError {
  if (IP_ALLOWLIST_RE.test(message)) return { kind: 'Forbidden', cause: 'ip_allowlist' };
  if (ORG_POLICY_RE.test(message)) return { kind: 'Forbidden', cause: 'org_policy' };
  if (PENDING_APPROVAL_RE.test(message)) return { kind: 'Forbidden', cause: 'pending_approval' };
  return { kind: 'Forbidden', cause: 'unknown' };
}

function isRepoPath(path: string): boolean {
  return path.startsWith('/repos/') || path.startsWith('/repositories/');
}

function errorText(e: GraphqlErrorLike): string {
  return typeof e.message === 'string' ? e.message : '';
}

function errorType(e: GraphqlErrorLike): string {
  return typeof e.type === 'string' ? e.type : '';
}

function errorPath(e: GraphqlErrorLike): string {
  return Array.isArray(e.path) ? e.path.map((p) => String(p)).join('.') : '';
}

/** Classifies one GitHub response. `ok` for 2xx REST and clean GraphQL responses. */
export function classify(input: ClassifyInput): Classified {
  const { status, headers, now } = input;
  const body = parseBody(input.bodyText);
  const limitStatus = status === 403 || status === 429;

  // Row 1: primary limit exhausted.
  if (limitStatus && headerInt(headers, 'x-ratelimit-remaining') === 0) {
    return { kind: 'error', error: primary(headers, now) };
  }
  // Row 2: secondary limit with retry-after.
  const retryAfter = headerInt(headers, 'retry-after');
  if (limitStatus && retryAfter !== undefined) {
    return { kind: 'error', error: secondary(retryAfter * 1000) };
  }
  // Row 3: secondary limit named in the body, no retry-after: wait at least a minute.
  if (limitStatus && (SECONDARY_RE.test(body.message) || body.errors.some((e) => SECONDARY_RE.test(errorText(e))))) {
    return { kind: 'error', error: secondary(SECONDARY_DEFAULT_WAIT_MS) };
  }
  // Row 4: SAML SSO enforcement (the header value is a URL with a token-bound session: never copied).
  if (status === 403 && headers['x-github-sso'] !== undefined) {
    return { kind: 'error', error: { kind: 'Forbidden', cause: 'sso_required' } };
  }
  // Row 5: any other 403, typed by message.
  if (status === 403) {
    return { kind: 'error', error: forbiddenByMessage(body.message) };
  }
  // A 429 without any limit header: unknown limit, back off a minute.
  if (status === 429) {
    return { kind: 'error', error: { kind: 'RateLimited', scope: 'unknown', retryAfterMs: SECONDARY_DEFAULT_WAIT_MS } };
  }

  if (input.api === 'graphql' && status === 200) {
    // Row 6: GraphQL primary limit (HTTP 200 with RATE_LIMITED, or a budget of 0 that came back with errors).
    const rateLimited = body.errors.some((e) => errorType(e) === 'RATE_LIMITED');
    if (rateLimited || (body.errors.length > 0 && headerInt(headers, 'x-ratelimit-remaining') === 0)) {
      if (rateLimited && body.errors.some((e) => SECONDARY_RE.test(errorText(e)))) {
        return { kind: 'error', error: secondary(retryAfter !== undefined ? retryAfter * 1000 : SECONDARY_DEFAULT_WAIT_MS) };
      }
      return { kind: 'error', error: primary(headers, now) };
    }
    // Row 7: GraphQL secondary limit reported in errors[].
    if (body.errors.some((e) => SECONDARY_RE.test(errorText(e)))) {
      return { kind: 'error', error: secondary(retryAfter !== undefined ? retryAfter * 1000 : SECONDARY_DEFAULT_WAIT_MS) };
    }
    if (body.errors.length > 0) {
      // Row 8: data and errors: a partial page.
      if (body.hasData) {
        const affected = [...new Set(body.errors.map(errorPath).filter((p) => p.length > 0))];
        const types = [...new Set(body.errors.map(errorType).filter((t) => /^[A-Z_]{1,40}$/.test(t)))];
        return { kind: 'partial', reason: `graphql_errors${types.length > 0 ? `:${types.join(',')}` : ''}`, affected };
      }
      // Errors without data: typed when GitHub says what happened.
      const types = body.errors.map(errorType);
      if (types.includes('NOT_FOUND')) {
        const onRepo = body.errors.some((e) => errorPath(e).startsWith('repository'));
        return { kind: 'error', error: { kind: 'NotFound', resource: onRepo ? 'repository' : 'other' } };
      }
      if (types.includes('FORBIDDEN')) {
        return { kind: 'error', error: forbiddenByMessage(body.errors.map(errorText).join(' ')) };
      }
      const known = types.find((t) => /^[A-Z_]{1,40}$/.test(t));
      return { kind: 'error', error: { kind: 'InvalidResponse', detail: `graphql_error${known ? `:${known}` : ''}` } };
    }
    return { kind: 'ok' };
  }

  // Row 9: gateway errors: retry with half the page size.
  if (status === 502 || status === 504) {
    return { kind: 'error', error: { kind: 'Transient', status, retryable: true, halvePageSize: true } };
  }
  // Row 10: token rejected.
  if (status === 401) {
    return { kind: 'error', error: { kind: 'AuthExpired', refreshable: true } };
  }
  // Row 11: missing repository (GitHub answers 404 for private repos the token cannot see).
  if (status === 404) {
    return { kind: 'error', error: { kind: 'NotFound', resource: isRepoPath(input.path) ? 'repository' : 'other' } };
  }
  if (status >= 500) {
    return { kind: 'error', error: { kind: 'Transient', status, retryable: true } };
  }
  if (status >= 200 && status < 300) return { kind: 'ok' };
  return { kind: 'error', error: { kind: 'InvalidResponse', detail: `http_${status}` } };
}
