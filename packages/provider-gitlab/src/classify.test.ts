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
