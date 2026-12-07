// Personal records: facts from the developer's own activity metrics only (synthetic metrics).
import { describe, expect, it } from 'vitest';
import type { ActivityMetrics } from '@odw/analytics';
import type { Availability } from '@odw/domain';
import { buildRecords, recordsEmpty } from './dashboard-records.js';

const ok = <T>(value: T): Availability<T> => ({ status: 'available', value });

function activity(over: Partial<ActivityMetrics> = {}): ActivityMetrics {
  return {
    activeDays: ok(40),
    inactiveDays: ok(300),
    avgPerActiveDay: ok(2),
    avgPerWeek: ok(1),
    avgPerMonth: ok(5),
    daily: [],
    longestStreak: ok({
      length: 12,
      start: '2026-09-03',
      end: '2026-09-14',
      continuesFromPreviousPeriod: false,
      continuesIntoNextPeriod: false,
      previousPeriodDataAvailable: ok(true as const),
      crossBoundaryRuns: [],
    }),
    currentStreak: ok({ length: 3, start: '2026-12-03', end: '2026-12-05', unclippedLength: 3, stale: false, lastSyncAt: null }),
    busiestMonth: ok({ month: '2026-10', count: 61 }),
    busiestWeekday: ok(null),
    busiestHour: ok(null),
    busiestDay: ok({ date: '2026-10-17', count: 19 }),
    busiestWeek: ok({ start: '2026-10-12', end: '2026-10-18', count: 33 }),
    ...over,
  } as ActivityMetrics;
}

describe('buildRecords', () => {
  it('maps the busiest day, week, month and both streaks', () => {
    expect(buildRecords(activity())).toEqual({
      status: 'available',
      value: {
        busiestDay: { date: '2026-10-17', count: 19 },
        longestStreak: { days: 12, start: '2026-09-03', end: '2026-09-14' },
        busiestMonth: { month: '2026-10', count: 61 },
        busiestWeek: { start: '2026-10-12', count: 33 },
        currentStreak: { days: 3, start: '2026-12-03' },
      },
    });
  });

  it('drops records that do not exist: zero-length streaks, zero counts, unavailable metrics', () => {
    const r = buildRecords(
      activity({
        currentStreak: { status: 'not_collected', reason: 'out_of_range' },
        busiestMonth: ok(null),
        busiestWeek: ok({ start: '2026-01-01', end: '2026-01-07', count: 0 }) as ActivityMetrics['busiestWeek'],
      }),
    );
    if (r.status !== 'available') throw new Error('expected records');
    expect(r.value.currentStreak).toBeNull();
    expect(r.value.busiestMonth).toBeNull();
    expect(r.value.busiestWeek).toBeNull();
    expect(r.value.busiestDay).not.toBeNull();
    expect(recordsEmpty(r.value)).toBe(false);
  });

  it('follows the commit gate: unavailable busiest day makes the records unavailable', () => {
    expect(buildRecords(activity({ busiestDay: { status: 'unavailable', reason: 'identity_unresolved' } }))).toEqual({ status: 'unavailable', reason: 'identity_unresolved' });
  });

  it('is empty without any activity', () => {
    const r = buildRecords(
      activity({
        busiestDay: ok(null),
        busiestWeek: ok(null),
        busiestMonth: ok(null),
        currentStreak: ok({ length: 0, start: null, end: null, unclippedLength: 0, stale: false, lastSyncAt: null }),
        longestStreak: ok({ length: 0, start: null, end: null, continuesFromPreviousPeriod: false, continuesIntoNextPeriod: false, previousPeriodDataAvailable: ok(true as const), crossBoundaryRuns: [] }),
      }),
    );
    expect(r.status === 'available' && recordsEmpty(r.value)).toBe(true);
  });
});
