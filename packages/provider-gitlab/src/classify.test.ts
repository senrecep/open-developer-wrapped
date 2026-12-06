// The response classifier: status mapping, NotFound typing by path, insufficient_scope and retry delays.
import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_AFTER_MS, classify, isInsufficientScope, retryAfterMs, type ClassifyInput } from './classify.js';

describe('classify', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');
  const input = (status: number, o: Partial<ClassifyInput> = {}): ClassifyInput => ({
    path: '/api/v4/projects',
    status,
    headers: {},
    bodyText: '',
    refreshable: false,
    now,
    ...o,
  });

  it('maps statuses to provider errors', () => {
    expect(classify(input(200))).toEqual({ kind: 'ok' });
    expect(classify(input(204))).toEqual({ kind: 'ok' });
    expect(classify(input(401, { refreshable: true }))).toEqual({ kind: 'error', error: { kind: 'AuthExpired', refreshable: true } });
    expect(classify(input(401))).toEqual({ kind: 'error', error: { kind: 'AuthExpired', refreshable: false } });
    expect(classify(input(403))).toEqual({ kind: 'error', error: { kind: 'Forbidden', cause: 'unknown' } });
    expect(classify(input(403, { bodyText: '{"error":"insufficient_scope"}' }))).toEqual({ kind: 'error', error: { kind: 'Forbidden', cause: 'missing_scope' } });
    expect(classify(input(502))).toEqual({ kind: 'error', error: { kind: 'Transient', status: 502, retryable: true, halvePageSize: true } });
    expect(classify(input(503))).toEqual({ kind: 'error', error: { kind: 'Transient', status: 503, retryable: true } });
    expect(classify(input(418))).toEqual({ kind: 'error', error: { kind: 'InvalidResponse', detail: 'http_418' } });
  });

  it('types NotFound by path', () => {
    const nf = (path: string): unknown => classify(input(404, { path }));
    expect(nf('/api/v4/projects/1')).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'repository' } });
    expect(nf('/api/v4/projects/1/merge_requests/7/approvals')).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'pull_request' } });
    expect(nf(`/api/v4/projects/1/repository/commits/${'a'.repeat(40)}`)).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'commit' } });
    expect(nf('/api/v4/user')).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'other' } });
  });

  it('reads the insufficient_scope challenge from the header as well', () => {
    expect(isInsufficientScope({ 'www-authenticate': 'Bearer realm="", error="insufficient_scope"' }, '')).toBe(true);
    expect(isInsufficientScope({}, 'not json')).toBe(false);
  });

  it('computes the retry delay from Retry-After, RateLimit-Reset or a default', () => {
    expect(classify(input(429, { headers: { 'retry-after': '7' } }))).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary', retryAfterMs: 7000 } });
    expect(retryAfterMs({ 'ratelimit-reset': String(now.getTime() / 1000 + 30) }, now)).toBe(30_000);
    expect(retryAfterMs({ 'ratelimit-resettime': 'Mon, 01 Jun 2026 00:01:00 GMT' }, now)).toBe(60_000);
    expect(retryAfterMs({}, now)).toBe(DEFAULT_RETRY_AFTER_MS);
  });
});

// P7-V4: the 429 delay precedence. Retry-After > RateLimit-Reset > RateLimit-ResetTime > DEFAULT_RETRY_AFTER_MS, each
// source used only when it parses; `now` is fixed, so every expected delay is exact.
describe('retryAfterMs precedence matrix (429)', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');
  const NOW_EPOCH_S = 1_780_272_000;
  const at = (seconds: number): string => new Date(now.getTime() + seconds * 1000).toUTCString();
  const resetIn = (seconds: number): string => String(NOW_EPOCH_S + seconds);

  it('pins the fixed clock the matrix is written against', () => {
    expect(now.getTime() / 1000).toBe(NOW_EPOCH_S);
    expect(at(60)).toBe('Mon, 01 Jun 2026 00:01:00 GMT');
    expect(DEFAULT_RETRY_AFTER_MS).toBe(60_000);
  });

  it.each<[string, Record<string, string>, number]>([
    ['all three headers: Retry-After (seconds) wins', { 'retry-after': '7', 'ratelimit-reset': resetIn(30), 'ratelimit-resettime': at(90) }, 7_000],
    ['all three headers: Retry-After (HTTP-date) wins', { 'retry-after': at(45), 'ratelimit-reset': resetIn(30), 'ratelimit-resettime': at(90) }, 45_000],
    ['Retry-After as an HTTP-date alone', { 'retry-after': 'Mon, 01 Jun 2026 00:00:45 GMT' }, 45_000],
    ['Retry-After 0 is honoured, not replaced by a fallback', { 'retry-after': '0', 'ratelimit-reset': resetIn(30) }, 0],
    ['RateLimit-Reset plus RateLimit-ResetTime: Reset wins', { 'ratelimit-reset': resetIn(30), 'ratelimit-resettime': at(90) }, 30_000],
    ['RateLimit-Reset alone, surrounding whitespace ignored', { 'ratelimit-reset': ` ${resetIn(30)} ` }, 30_000],
    ['RateLimit-ResetTime alone: the HTTP-date delta', { 'ratelimit-resettime': at(150) }, 150_000],
    ['unparsable Retry-After falls through to a valid Reset', { 'retry-after': 'soon', 'ratelimit-reset': resetIn(30), 'ratelimit-resettime': at(90) }, 30_000],
    ['negative Retry-After falls through to a valid Reset', { 'retry-after': '-5', 'ratelimit-reset': resetIn(30) }, 30_000],
    ['fractional Retry-After falls through to a valid Reset', { 'retry-after': '1.5', 'ratelimit-reset': resetIn(30) }, 30_000],
    ['unparsable Retry-After and Reset fall through to ResetTime', { 'retry-after': 'soon', 'ratelimit-reset': 'later', 'ratelimit-resettime': at(90) }, 90_000],
    ['a millisecond epoch in Reset (13 digits) is not seconds: ResetTime is used', { 'ratelimit-reset': String(now.getTime() + 30_000), 'ratelimit-resettime': at(90) }, 90_000],
    ['a fractional or signed Reset is not epoch seconds: ResetTime is used', { 'ratelimit-reset': `${resetIn(30)}.5`, 'ratelimit-resettime': at(90) }, 90_000],
    [
      'invalid values everywhere: the default',
      { 'retry-after': 'soon', 'ratelimit-reset': '-30', 'ratelimit-resettime': 'not a date' },
      DEFAULT_RETRY_AFTER_MS,
    ],
    ['empty values everywhere: the default', { 'retry-after': '', 'ratelimit-reset': '', 'ratelimit-resettime': '' }, DEFAULT_RETRY_AFTER_MS],
    ['no rate-limit headers at all: the default', { 'ratelimit-limit': '2000', 'ratelimit-remaining': '0' }, DEFAULT_RETRY_AFTER_MS],
    ['a past Retry-After HTTP-date gives 0', { 'retry-after': at(-120), 'ratelimit-reset': resetIn(30) }, 0],
    ['a past RateLimit-Reset gives 0', { 'ratelimit-reset': resetIn(-120), 'ratelimit-resettime': at(90) }, 0],
    ['a past RateLimit-ResetTime gives 0', { 'ratelimit-resettime': at(-120) }, 0],
    ['the current instant gives 0', { 'ratelimit-reset': resetIn(0) }, 0],
  ])('%s', (_case, headers, expected) => {
    expect(retryAfterMs(headers, now)).toBe(expected);
    // classify() reports the same delay on a 429.
    const out = classify({ path: '/api/v4/projects', status: 429, headers, bodyText: '', refreshable: false, now });
    expect(out).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary', retryAfterMs: expected } });
  });
});
