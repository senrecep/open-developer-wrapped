// Streaks (§10.2, issue 52): runs of civil-date adjacency over ALL active days, clipped to the period.
import { addDays, epochDay, fromEpochDay, type Availability, type CivilDate } from '@odw/domain';
import type { StreakResult } from './types.js';

export interface Run {
  /** Epoch days, inclusive. */
  first: number;
  last: number;
}

/** Maximal runs of consecutive civil days, ascending. */
export function runsOf(days: Iterable<CivilDate>): Run[] {
  const sorted = [...new Set([...days].map((d) => epochDay(d)))].sort((a, b) => a - b);
  const runs: Run[] = [];
  for (const d of sorted) {
    const last = runs[runs.length - 1];
    if (last !== undefined && d === last.last + 1) last.last = d;
    else runs.push({ first: d, last: d });
  }
  return runs;
}

/**
 * Longest run clipped to [start, periodEnd). Ties go to the earliest run. Flags describe the reported run;
 * crossBoundaryRuns lists every run that the period boundary clips (on either side).
 */
export function longestStreak(
  runs: readonly Run[],
  start: CivilDate,
  periodEnd: CivilDate,
  previousPeriodDataAvailable: Availability<true>,
): StreakResult {
  const s = epochDay(start);
  const e = epochDay(periodEnd) - 1;
  let best: { run: Run; first: number; last: number } | null = null;
  const crossBoundaryRuns: StreakResult['crossBoundaryRuns'] = [];
  for (const run of runs) {
    const first = Math.max(run.first, s);
    const last = Math.min(run.last, e);
    if (first > last) continue;
    const clippedLength = last - first + 1;
    const unclippedLength = run.last - run.first + 1;
    if (run.first < s) crossBoundaryRuns.push({ side: 'start', clippedLength, unclippedLength });
    if (run.last > e) crossBoundaryRuns.push({ side: 'end', clippedLength, unclippedLength });
    if (best === null || clippedLength > best.last - best.first + 1) best = { run, first, last };
  }
  if (best === null) {
    return {
      length: 0,
      start: null,
      end: null,
      continuesFromPreviousPeriod: false,
      continuesIntoNextPeriod: false,
      previousPeriodDataAvailable,
      crossBoundaryRuns,
    };
  }
  return {
    length: best.last - best.first + 1,
    start: fromEpochDay(best.first),
    end: fromEpochDay(best.last),
    continuesFromPreviousPeriod: best.run.first < s,
    continuesIntoNextPeriod: best.run.last > e,
    previousPeriodDataAvailable,
    crossBoundaryRuns,
  };
}

/** The run ending at todayTz, else at todayTz − 1 (today is "still possible"); clipped to the period start. */
export function currentRun(
  runs: readonly Run[],
  todayTz: CivilDate,
  start: CivilDate,
): { length: number; unclippedLength: number; start: CivilDate | null; end: CivilDate | null } {
  const t = epochDay(todayTz);
  const yesterday = epochDay(addDays(todayTz, -1));
  const contains = (r: Run, d: number): boolean => r.first <= d && d <= r.last;
  const found = runs.find((r) => contains(r, t)) ?? runs.find((r) => contains(r, yesterday));
  if (found === undefined) return { length: 0, unclippedLength: 0, start: null, end: null };
  // Days after today (clock skew between providers) never extend the current streak.
  const last = Math.min(found.last, t);
  const s = epochDay(start);
  const first = Math.max(found.first, s);
  const unclippedLength = last - found.first + 1;
  if (first > last) return { length: 0, unclippedLength, start: null, end: null };
  return { length: last - first + 1, unclippedLength, start: fromEpochDay(first), end: fromEpochDay(last) };
}
