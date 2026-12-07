import { describe, expect, it } from 'vitest';
import { classifyCommon, failureFromResponse, isSuccess, parseRetryAfterMs, readJson, serverDateOf } from './classify.js';
import { isProviderFailure, type ProviderError } from './errors.js';
import type { HttpResponse } from './infra.js';

const res = (status: number, headers: Record<string, string> = {}, bodyText = ''): HttpResponse => ({ status, headers, bodyText });
const NOW = new Date('2026-06-01T00:00:00.000Z');

describe('classifyCommon', () => {
  it.each<[number, ProviderError | null]>([
    [401, { kind: 'AuthExpired', refreshable: true }],
    [404, { kind: 'NotFound', resource: 'other' }],
    [500, { kind: 'Transient', status: 500, retryable: true }],
    [502, { kind: 'Transient', status: 502, retryable: true, halvePageSize: true }],
    [503, { kind: 'Transient', status: 503, retryable: true }],
    [504, { kind: 'Transient', status: 504, retryable: true, halvePageSize: true }],
    [200, null],
    [403, null],
    [409, null],
    [422, null],
    [429, null],
  ])('%i -> %j', (status, expected) => {
    expect(classifyCommon(res(status))).toEqual(expected);
  });
});

describe('failureFromResponse', () => {
  it.each<[HttpResponse, ProviderError]>([
    [res(403), { kind: 'Forbidden', cause: 'unknown' }],
    [res(429), { kind: 'RateLimited', scope: 'unknown' }],
    [res(429, { 'retry-after': '30' }), { kind: 'RateLimited', scope: 'unknown', retryAfterMs: 30_000 }],
    [res(507), { kind: 'Transient', status: 507, retryable: true }],
    [res(418, {}, 'secret body'), { kind: 'InvalidResponse', detail: 'unexpected HTTP status 418' }],
    [res(304), { kind: 'InvalidResponse', detail: 'unexpected HTTP status 304' }],
    [res(401), { kind: 'AuthExpired', refreshable: true }],
  ])('%j', (r, expected) => {
    const f = failureFromResponse(r, NOW);
    expect(isProviderFailure(f)).toBe(true);
    expect(f.error).toEqual(expected);
    expect(f.message).not.toContain('secret body');
  });

  it('asks the adapter classifier first and falls back when it returns null', () => {
    const classify = (r: HttpResponse): ProviderError | null =>
      r.status === 403 ? { kind: 'Forbidden', cause: 'sso_required' } : r.status === 404 ? { kind: 'NotFound', resource: 'repository' } : null;
    expect(failureFromResponse(res(403), NOW, classify).error).toEqual({ kind: 'Forbidden', cause: 'sso_required' });
    expect(failureFromResponse(res(404), NOW, classify).error).toEqual({ kind: 'NotFound', resource: 'repository' });
    expect(failureFromResponse(res(401), NOW, classify).error).toEqual({ kind: 'AuthExpired', refreshable: true });
    expect(failureFromResponse(res(429), NOW, classify).error).toEqual({ kind: 'RateLimited', scope: 'unknown' });
  });
});

describe('parseRetryAfterMs', () => {
  it.each<[string | undefined, number | undefined]>([
    [undefined, undefined],
    ['0', 0],
    [' 120 ', 120_000],
    ['Mon, 01 Jun 2026 00:01:00 GMT', 60_000],
    ['Sun, 31 May 2026 23:00:00 GMT', 0],
    ['Monday, 01-Jun-26 00:00:30 GMT', 30_000],
    ['Mon Jun  1 00:00:45 2026', 45_000],
    ['soon', undefined],
    ['-5', undefined],
    ['1.5', undefined],
    // Capped at two hours: a hostile server cannot ask for weeks.
    ['2000000', 7_200_000],
    ['99999999999999999999999', 7_200_000],
    ['Tue, 01 Jun 2027 00:00:00 GMT', 7_200_000],
  ])('%j -> %j', (value, expected) => {
    expect(parseRetryAfterMs(value, NOW)).toBe(expected);
  });
});

describe('serverDateOf', () => {
  it('reads a valid Date header as an InstantUtc', () => {
    expect(serverDateOf(res(200, { date: 'Mon, 01 Jun 2026 12:34:56 GMT' }))).toBe('2026-06-01T12:34:56.000Z');
  });
  it.each([{}, { date: 'garbage' }])('is undefined for %j', (headers) => {
    expect(serverDateOf(res(200, headers))).toBeUndefined();
  });
});

describe('isSuccess / readJson', () => {
  it.each<[number, boolean]>([
    [199, false],
    [200, true],
    [204, true],
    [299, true],
    [300, false],
    [404, false],
  ])('isSuccess(%i) = %s', (status, ok) => {
    expect(isSuccess(res(status))).toBe(ok);
  });

  it('parses JSON and reports a bad body without its content', () => {
    expect(readJson(res(200, {}, '{"a":[1]}'))).toEqual({ a: [1] });
    try {
      readJson(res(200, {}, '<html>private stuff</html>'));
      expect.unreachable();
    } catch (e) {
      expect(isProviderFailure(e) && e.error).toEqual({ kind: 'InvalidResponse', detail: 'response body is not valid JSON' });
      expect(String(e)).not.toContain('private stuff');
    }
  });
});
