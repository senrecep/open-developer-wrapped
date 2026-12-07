// Personal records (dashboard): facts drawn only from the developer's own activity metrics. No rankings, no
// comparison with anyone else.
import type { Availability } from '@odw/domain';
import type { ActivityMetrics } from '@odw/analytics';
import type { RecordsModel } from './types.js';

function val<T>(a: Availability<T>): T | null {
  return a.status === 'available' ? a.value : null;
}

/**
 * Records for the period. Unavailable/not collected when the busiest-day metric (the commit gate) is; each record is
 * null when it does not exist (no commits, a zero-length streak, a single-month period).
 */
export function buildRecords(activity: ActivityMetrics): Availability<RecordsModel> {
  const gate = activity.busiestDay;
  if (gate.status !== 'available') return gate;
  const day = gate.value;
  const longest = val(activity.longestStreak);
  const month = val(activity.busiestMonth);
  const week = val(activity.busiestWeek);
  const current = val(activity.currentStreak);
  return {
    status: 'available',
    value: {
      busiestDay: day !== null && day.count > 0 ? { date: day.date, count: day.count } : null,
      longestStreak: longest !== null && longest.length > 0 && longest.start !== null && longest.end !== null ? { days: longest.length, start: longest.start, end: longest.end } : null,
      busiestMonth: month !== null && month.count > 0 ? { month: month.month, count: month.count } : null,
      busiestWeek: week !== null && week.count > 0 ? { start: week.start, count: week.count } : null,
      currentStreak: current !== null && current.length > 0 && current.start !== null ? { days: current.length, start: current.start } : null,
    },
  };
}

export function recordsEmpty(r: RecordsModel): boolean {
  return r.busiestDay === null && r.longestStreak === null && r.busiestMonth === null && r.busiestWeek === null && r.currentStreak === null;
}
