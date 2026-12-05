import type { InstantUtc } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { MAX_CONNECTION_FILTER, MAX_RANGE_DAYS, parseDashboardQuery, periodKind } from './query.js';

const CTX = { timezone: 'UTC', now: '2026-12-05T12:00:00.000Z' as InstantUtc };

function parse(qs: string, ctx = CTX) {
  return parseDashboardQuery(new URLSearchParams(qs), ctx);
}

function ok(qs: string, ctx = CTX) {
  const r = parse(qs, ctx);
  if (!r.ok) throw new Error(`expected ${qs} to parse`);
  return r.query;
}

describe('parseDashboardQuery', () => {
  it('defaults to the current calendar year, every connection, author dates and all activity', () => {
    expect(ok('')).toEqual({ period: { kind: 'year', start: '2026-01-01', endExclusive: '2027-01-01' }, dateBasis: 'author', activity: 'all' });
  });

  it('takes the current year in the developer time zone', () => {
    const ctx = { timezone: 'Pacific/Kiritimati', now: '2026-12-31T11:00:00.000Z' as InstantUtc };
    expect(ok('', ctx).period.start).toBe('2027-01-01');
    expect(ok('', { ...CTX, now: '2026-12-31T11:00:00.000Z' as InstantUtc }).period.start).toBe('2026-01-01');
  });

  it('parses an explicit year', () => {
    expect(ok('year=2025').period).toEqual({ kind: 'year', start: '2025-01-01', endExclusive: '2026-01-01' });
    expect(ok('year=0001').period.start).toBe('0001-01-01');
    expect(ok('year=9998').period.endExclusive).toBe('9999-01-01');
  });

  it.each(['year=26', 'year=20266', 'year=abcd', 'year=0000', 'year=9999', 'year=', 'year=2026&year=2025', 'year=2026&from=2026-01-01&to=2026-02-01', 'year=2026&to=2026-02-01'])('rejects %s', (qs) => {
    expect(parse(qs)).toEqual({ ok: false });
  });

  it('parses an inclusive custom range and classifies it', () => {
    expect(ok('from=2025-03-01&to=2025-03-31').period).toEqual({ kind: 'month', start: '2025-03-01', endExclusive: '2025-04-01' });
    expect(ok('from=2025-12-01&to=2025-12-31').period).toEqual({ kind: 'month', start: '2025-12-01', endExclusive: '2026-01-01' });
    expect(ok('from=2025-01-01&to=2025-12-31').period).toEqual({ kind: 'year', start: '2025-01-01', endExclusive: '2026-01-01' });
    expect(ok('from=2025-02-10&to=2025-02-10').period).toEqual({ kind: 'custom', start: '2025-02-10', endExclusive: '2025-02-11' });
    expect(ok('from=2025-01-01&to=2025-02-28').period.kind).toBe('custom');
  });

  it.each(['from=2025-01-01', 'to=2025-01-01', 'from=2025-02-30&to=2025-03-01', 'from=2025-1-1&to=2025-02-01', 'from=2025-03-02&to=2025-03-01', 'from=2025-01-01&to=2025-01-01&to=2025-01-02', 'from=9999-12-31&to=9999-12-31'])('rejects range %s', (qs) => {
    expect(parse(qs)).toEqual({ ok: false });
  });

  it(`caps a custom range at ${MAX_RANGE_DAYS} days`, () => {
    expect(ok('from=2016-01-01&to=2025-12-31').period.kind).toBe('custom');
    expect(parse('from=2016-01-01&to=2026-01-08')).toEqual({ ok: false });
  });

  it('parses scope, basis and activity choices', () => {
    expect(ok('scope=default_branch').scope).toBe('default_branch');
    expect(ok('scope=all_branches').scope).toBe('all_branches');
    expect(ok('scope=per_repo').scope).toBe('per_repo');
    expect(ok('basis=committer&activity=commits')).toMatchObject({ dateBasis: 'committer', activity: 'commits' });
  });

  it.each(['scope=mine', 'scope=', 'basis=push', 'activity=prs', 'scope=per_repo&scope=default_branch'])('rejects %s', (qs) => {
    expect(parse(qs)).toEqual({ ok: false });
  });

  it('parses a de-duplicated connection filter and rejects malformed ids', () => {
    expect(ok('connections=conn-a,conn-b,conn-a').connectionIds).toEqual(['conn-a', 'conn-b']);
    expect(parse('connections=')).toEqual({ ok: false });
    expect(parse('connections=a,,b')).toEqual({ ok: false });
    expect(parse('connections=a%20b')).toEqual({ ok: false });
    expect(parse(`connections=${'x'.repeat(129)}`)).toEqual({ ok: false });
    const many = Array.from({ length: MAX_CONNECTION_FILTER + 1 }, (_, i) => `c${i}`).join(',');
    expect(parse(`connections=${many}`)).toEqual({ ok: false });
  });

  it('ignores unknown parameters', () => {
    expect(ok('utm_source=mail&year=2025&tab=1').period.start).toBe('2025-01-01');
  });
});

describe('periodKind', () => {
  it.each([
    ['2026-01-01', '2027-01-01', 'year'],
    ['2026-02-01', '2026-03-01', 'month'],
    ['2026-12-01', '2027-01-01', 'month'],
    ['2026-01-01', '2026-03-01', 'custom'],
    ['2026-01-02', '2027-01-01', 'custom'],
    ['2026-01-01', '2028-01-01', 'custom'],
  ] as const)('%s..%s is %s', (start, end, kind) => {
    expect(periodKind(start as never, end as never)).toBe(kind);
  });
});
