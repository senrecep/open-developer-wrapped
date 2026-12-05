// Civil-calendar helpers used by the metrics. Day arithmetic stays on civil dates (epoch days, ADR-011);
// the only instant → local conversion besides @odw/domain's toLocalDate is the local hour, via Intl.
import { addDays, epochDay, fromEpochDay, isInstantUtc, toLocalDate, type CivilDate, type InstantUtc } from '@odw/domain';

const hourFormatters = new Map<string, Intl.DateTimeFormat>();

function hourFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = hourFormatters.get(timeZone);
  if (cached !== undefined) return cached;
  // hourCycle h23: midnight is 0, never 24.
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23', numberingSystem: 'latn' });
  hourFormatters.set(timeZone, fmt);
  return fmt;
}

/** Hour of day (0..23) of an instant in an IANA time zone. */
export function localHour(instant: InstantUtc, timeZone: string): number {
  for (const part of hourFormatter(timeZone).formatToParts(Date.parse(instant))) {
    if (part.type === 'hour') {
      const h = Number(part.value);
      if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
    }
  }
  throw new RangeError('unexpected Intl hour output');
}

/** Civil date of an instant, or null when the instant is not a canonical InstantUtc. */
export function localDateOrNull(instant: string, timeZone: string): CivilDate | null {
  if (!isInstantUtc(instant)) return null;
  return toLocalDate(instant, timeZone);
}

/** 0 = Sunday … 6 = Saturday. 1970-01-01 (epoch day 0) was a Thursday. */
export function weekdayOf(date: CivilDate): number {
  return (((epochDay(date) + 4) % 7) + 7) % 7;
}

/** `YYYY-MM` of a civil date. */
export function monthOf(date: CivilDate): string {
  return date.slice(0, 7);
}

export function firstOfMonth(month: string): CivilDate {
  return `${month}-01` as CivilDate;
}

/** First day of the month after `month`. */
export function nextMonthStart(month: string): CivilDate {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return (m === 12 ? `${String(y + 1).padStart(4, '0')}-01-01` : `${month.slice(0, 4)}-${String(m + 1).padStart(2, '0')}-01`) as CivilDate;
}

/** Months (YYYY-MM) touched by [start, endExclusive), in order. */
export function monthsIn(start: CivilDate, endExclusive: CivilDate): string[] {
  const out: string[] = [];
  if (endExclusive <= start) return out;
  let m = monthOf(start);
  const last = monthOf(addDays(endExclusive, -1));
  for (;;) {
    out.push(m);
    if (m === last) break;
    m = monthOf(nextMonthStart(m));
  }
  return out;
}

export function minDate(a: CivilDate, b: CivilDate): CivilDate {
  return a <= b ? a : b;
}

export function maxDate(a: CivilDate, b: CivilDate): CivilDate {
  return a >= b ? a : b;
}

export function inRange(d: CivilDate, start: CivilDate, endExclusive: CivilDate): boolean {
  return d >= start && d < endExclusive;
}

/** Number of occurrences of each weekday (index 0 = Sunday) in [start, endExclusive). */
export function weekdayOccurrences(start: CivilDate, endExclusive: CivilDate): number[] {
  const out = [0, 0, 0, 0, 0, 0, 0];
  const n = Math.max(0, epochDay(endExclusive) - epochDay(start));
  const first = weekdayOf(start);
  for (let i = 0; i < 7; i += 1) {
    // Days i, i+7, ... of the range fall on weekday (first + i) % 7.
    const count = n > i ? Math.floor((n - 1 - i) / 7) + 1 : 0;
    const wd = (first + i) % 7;
    out[wd] = (out[wd] ?? 0) + count;
  }
  return out;
}

/** Start (in weekStartsOn alignment) of the week containing `d`. */
export function weekStart(d: CivilDate, weekStartsOn: 0 | 1): CivilDate {
  const offset = (weekdayOf(d) - weekStartsOn + 7) % 7;
  return addDays(d, -offset);
}

/** weekStartsOn-aligned weeks touched by [start, endExclusive); partial weeks count. */
export function elapsedWeeks(start: CivilDate, endExclusive: CivilDate, weekStartsOn: 0 | 1): number {
  if (endExclusive <= start) return 0;
  const first = epochDay(weekStart(start, weekStartsOn));
  const last = epochDay(weekStart(addDays(endExclusive, -1), weekStartsOn));
  return (last - first) / 7 + 1;
}

/** Shift a civil date by whole months, clamping the day (2024-02-29 − 12 months = 2023-02-28). */
export function addMonths(d: CivilDate, months: number): CivilDate {
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7));
  const day = Number(d.slice(8, 10));
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const firstNext = epochDay(nextMonthStart(`${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}`));
  const firstThis = epochDay(`${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-01` as CivilDate);
  const dim = firstNext - firstThis;
  return fromEpochDay(firstThis + Math.min(day, dim) - 1);
}
