// Time helpers in the developer's time zone (§12.4 rangeStart, §12.6 calendar windows).
import { toInstantUtc, toLocalDate, type CivilDate, type InstantUtc } from '@odw/domain';

export const MS_PER_DAY = 86_400_000;

/** Canonical instant string of an epoch-ms value. */
export function iso(ms: number): InstantUtc {
  return toInstantUtc(ms);
}

/**
 * The first instant whose civil date in `timeZone` is `date` or later: local midnight, or the first existing local
 * time of that day when a transition skips midnight. Binary search over a ±15 h window around UTC midnight.
 */
export function localMidnightUtc(date: CivilDate | string, timeZone: string): InstantUtc {
  const base = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(base)) throw new RangeError(`invalid civil date: ${JSON.stringify(date)}`);
  let lo = base - 15 * 3_600_000; // civil date here is < date
  let hi = base + 15 * 3_600_000; // civil date here is >= date
  if (toLocalDate(lo, timeZone) >= date || toLocalDate(hi, timeZone) < date) {
    throw new RangeError('time zone offset outside ±15 h');
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (toLocalDate(mid, timeZone) >= date) hi = mid;
    else lo = mid;
  }
  return toInstantUtc(hi);
}

/** The developer's local calendar year of an instant. */
export function localYear(instant: Date | number, timeZone: string): number {
  return Number(toLocalDate(instant, timeZone).slice(0, 4));
}

/** Initial rangeStart: local midnight of January 1 of the previous year (§12.4). */
export function initialRangeStart(now: Date, timeZone: string): InstantUtc {
  const year = localYear(now, timeZone) - 1;
  return localMidnightUtc(`${String(year).padStart(4, '0')}-01-01`, timeZone);
}

/** Start (inclusive) and end (exclusive) of a local calendar year. */
export function localYearWindow(year: number, timeZone: string): { from: InstantUtc; to: InstantUtc } {
  return {
    from: localMidnightUtc(`${String(year).padStart(4, '0')}-01-01`, timeZone),
    to: localMidnightUtc(`${String(year + 1).padStart(4, '0')}-01-01`, timeZone),
  };
}

export function addMs(instant: string, ms: number): InstantUtc {
  return toInstantUtc(Date.parse(instant) + ms);
}
