// The monthly report over a real database with an injected, recording builder: the month period in the developer's
// time zone, the 'monthly' kind, query validation, and no write at all.
import type { AnalyticsInput, AnalyticsParams } from '@odw/analytics';
import { setupState } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATASET, seedDataset, tempDatabase } from '../test-support/seed.js';
import { monthPeriod, readMonthly } from './monthly.js';
import type { WrappedBuildContext, WrappedViewModel } from './wrapped.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');

function fakeBuilder() {
  const calls: Array<{ params: AnalyticsParams; ctx: WrappedBuildContext }> = [];
  const build = (_input: AnalyticsInput, params: AnalyticsParams, ctx: WrappedBuildContext): WrappedViewModel => {
    calls.push({ params, ctx });
    return { schemaVersion: 2, kind: ctx.kind, period: { start: params.period.start, end: params.period.endExclusive, label: 'm', kind: params.period.kind } } as unknown as WrappedViewModel;
  };
  return { calls, build };
}

let h: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  h = tempDatabase();
  seedDataset(h);
});
afterEach(() => h.dispose());

const changes = () => (h.sqlite.prepare('select total_changes() as n').get() as { n: number }).n;
const rows = () => (h.sqlite.prepare('select count(*) as n from report_snapshot').get() as { n: number }).n;

describe('monthPeriod', () => {
  it('maps YYYY-MM to the first and the exclusive last day', () => {
    expect(monthPeriod('2026-02')).toEqual({ start: '2026-02-01', endExclusive: '2026-03-01' });
    expect(monthPeriod('2026-12')).toEqual({ start: '2026-12-01', endExclusive: '2027-01-01' });
    expect(monthPeriod('0001-01')).toEqual({ start: '0001-01-01', endExclusive: '0001-02-01' });
  });
  it.each(['2026-13', '2026-00', '2026-1', '26-01', '2026-01-01', '0000-01', '9999-12', ' 2026-01', ''])('rejects %j', (m) => {
    expect(monthPeriod(m)).toBeUndefined();
  });
});

describe('readMonthly', () => {
  it("builds the month with period kind 'month' and kind 'monthly', and writes nothing", () => {
    const f = fakeBuilder();
    const before = changes();
    const r = readMonthly(h.db, '2026-03', new URLSearchParams(), { now: NOW, build: f.build });
    expect(r.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.params.period).toEqual({ kind: 'month', start: '2026-03-01', endExclusive: '2026-04-01' });
    expect(f.calls[0]?.ctx).toMatchObject({ kind: 'monthly', scopeLabel: 'All branches' });
    expect(changes()).toBe(before);
    expect(rows()).toBe(0);
  });

  it('applies scope, connections, basis and activity from the query', () => {
    const f = fakeBuilder();
    const q = new URLSearchParams({ scope: 'default_branch', connections: DATASET.connectionId, basis: 'committer', activity: 'commits' });
    expect(readMonthly(h.db, '2026-03', q, { now: NOW, build: f.build }).ok).toBe(true);
    expect(f.calls[0]?.params).toMatchObject({ scope: 'default_branch', connectionIds: [DATASET.connectionId], dateBasis: 'committer', activeDayBasis: 'commits_only' });
    expect(f.calls[0]?.ctx.scopeLabel).toBe('Default branch only · 1 of 1 connection');
  });

  it('refuses a month after the current one, and allows the current one', () => {
    const f = fakeBuilder();
    expect(readMonthly(h.db, '2027-01', new URLSearchParams(), { now: NOW, build: f.build })).toEqual({ ok: false, error: 'future_period' });
    expect(readMonthly(h.db, '2026-12', new URLSearchParams(), { now: NOW, build: f.build }).ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it("decides 'future' in the developer's time zone", () => {
    const f = fakeBuilder();
    const lateUtc = new Date('2026-12-31T20:00:00.000Z');
    expect(readMonthly(h.db, '2027-01', new URLSearchParams(), { now: lateUtc, build: f.build })).toEqual({ ok: false, error: 'future_period' });
    setupState.complete(h.db, 'Pacific/Kiritimati');
    expect(readMonthly(h.db, '2027-01', new URLSearchParams(), { now: lateUtc, build: f.build }).ok).toBe(true);
  });

  it.each(['year=2026', 'from=2026-03-01', 'to=2026-03-31', 'scope=everything', 'basis=push', 'connections=bad%20id'])('rejects the query %s', (qs) => {
    const f = fakeBuilder();
    expect(readMonthly(h.db, '2026-03', new URLSearchParams(qs), { now: NOW, build: f.build })).toEqual({ ok: false, error: 'invalid_query' });
    expect(f.calls).toEqual([]);
  });

  it('rejects a malformed month before reading anything', () => {
    const f = fakeBuilder();
    expect(readMonthly(h.db, '2026-3', new URLSearchParams(), { now: NOW, build: f.build })).toEqual({ ok: false, error: 'invalid_period' });
    expect(f.calls).toEqual([]);
  });

  it('works on a database without a developer profile, and creates none', () => {
    const fresh = tempDatabase();
    try {
      const f = fakeBuilder();
      const before = (fresh.sqlite.prepare('select total_changes() as n').get() as { n: number }).n;
      expect(readMonthly(fresh.db, '2026-11', new URLSearchParams(), { now: NOW, build: f.build }).ok).toBe(true);
      expect(f.calls[0]?.ctx.kind).toBe('monthly');
      expect((fresh.sqlite.prepare('select total_changes() as n').get() as { n: number }).n).toBe(before);
      expect(fresh.sqlite.prepare('select count(*) as n from developer').get()).toEqual({ n: 0 });
    } finally {
      fresh.dispose();
    }
  });
});
