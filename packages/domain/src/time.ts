// Civil-date and timezone helpers (ADR-011): Intl.DateTimeFormat#formatToParts only, no dependency.
// Day arithmetic works on civil dates (epoch days), never on instants, so DST and leap days behave.
import type { CivilDate, InstantUtc } from './types.js';

const MS_PER_DAY = 86_400_000;
/** Supported civil years. Keeps every date in the 4-digit `YYYY-MM-DD` form. */
export const MIN_CIVIL_YEAR = 1;
export const MAX_CIVIL_YEAR = 9999;
/** 0001-01-02T00:00:00Z .. 9999-12-30T23:59:59.999Z: any zone maps these into the supported civil range. */
const MIN_INSTANT_MS = daysFromCivil(MIN_CIVIL_YEAR, 1, 2) * MS_PER_DAY;
const MAX_INSTANT_MS = daysFromCivil(MAX_CIVIL_YEAR, 12, 31) * MS_PER_DAY - 1;

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** The one canonical stored form: fixed width, so string order equals time order. */
const CANONICAL_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** ISO-8601 instants with an explicit zone that parseInstantUtc accepts (0-9 fraction digits, `Z` or `±HH:MM`). */
const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

/** Days since 1970-01-01 for a proleptic Gregorian date (H. Hinnant's days_from_civil). */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** Inverse of daysFromCivil. */
function civilFromDays(days: number): { y: number; m: number; d: number } {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return { y, m, d };
}

function formatCivil(y: number, m: number, d: number): CivilDate {
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}` as CivilDate;
}

function parseCivilParts(s: string): { y: number; m: number; d: number } | null {
  const match = CIVIL_DATE_RE.exec(s);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < MIN_CIVIL_YEAR || y > MAX_CIVIL_YEAR || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return { y, m, d };
}

/** True for a real `YYYY-MM-DD` Gregorian date in years 0001..9999 (rejects e.g. 2026-02-29). */
export function isCivilDate(s: string): s is CivilDate {
  return parseCivilParts(s) !== null;
}

/** Validates and brands a civil date; throws RangeError otherwise. */
export function parseCivilDate(s: string): CivilDate {
  if (!isCivilDate(s)) throw new RangeError(`invalid civil date: ${JSON.stringify(s)}`);
  return s;
}

/** Days since 1970-01-01 (may be negative). Adjacent civil days differ by exactly 1. */
export function epochDay(date: CivilDate): number {
  const p = parseCivilParts(date);
  if (!p) throw new RangeError(`invalid civil date: ${JSON.stringify(date)}`);
  return daysFromCivil(p.y, p.m, p.d);
}

export const MIN_EPOCH_DAY = daysFromCivil(MIN_CIVIL_YEAR, 1, 1);
export const MAX_EPOCH_DAY = daysFromCivil(MAX_CIVIL_YEAR, 12, 31);

/** Inverse of epochDay. */
export function fromEpochDay(day: number): CivilDate {
  if (!Number.isSafeInteger(day) || day < MIN_EPOCH_DAY || day > MAX_EPOCH_DAY) {
    throw new RangeError(`epoch day out of range: ${day}`);
  }
  const { y, m, d } = civilFromDays(day);
  return formatCivil(y, m, d);
}

/** Civil-date arithmetic: `addDays('2028-02-28', 1) === '2028-02-29'`. */
export function addDays(date: CivilDate, days: number): CivilDate {
  return fromEpochDay(epochDay(date) + days);
}

/** `epochDay(b) - epochDay(a)`. */
export function daysBetween(a: CivilDate, b: CivilDate): number {
  return epochDay(b) - epochDay(a);
}

/** Smallest and largest epoch milliseconds an `InstantUtc` can hold (0001-01-01T00:00:00.000Z .. 9999-12-31T23:59:59.999Z). */
export const MIN_INSTANT_UTC_MS = daysFromCivil(MIN_CIVIL_YEAR, 1, 1) * MS_PER_DAY;
export const MAX_INSTANT_UTC_MS = daysFromCivil(MAX_CIVIL_YEAR, 12, 31) * MS_PER_DAY + MS_PER_DAY - 1;

/** Epoch ms of a validated ISO instant, or null. Hour 24, minute 60 and second 60 are rejected (no aliases). */
function isoToMs(s: string): number | null {
  const m = ISO_INSTANT_RE.exec(s);
  if (!m) return null;
  const date = parseCivilParts(`${m[1]}-${m[2]}-${m[3]}`);
  if (!date) return null;
  const hh = Number(m[4]);
  const mi = Number(m[5]);
  const ss = Number(m[6]);
  if (hh > 23 || mi > 59 || ss > 59) return null;
  // Sub-millisecond digits are truncated, never rounded, so a value never moves into the next millisecond.
  const millis = Number((m[7] ?? '').padEnd(3, '0').slice(0, 3));
  let offsetMin = 0;
  if (m[8] === undefined) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return null;
    offsetMin = (m[9] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const ms =
    daysFromCivil(date.y, date.m, date.d) * MS_PER_DAY + ((hh * 60 + mi - offsetMin) * 60 + ss) * 1000 + millis;
  return ms >= MIN_INSTANT_UTC_MS && ms <= MAX_INSTANT_UTC_MS ? ms : null;
}

/**
 * True only for the canonical form `YYYY-MM-DDTHH:MM:SS.sssZ` (exactly 3 fraction digits, years 0001..9999).
 * Every stored `InstantUtc` has this form, so SQL TEXT order is time order. Use {@link parseInstantUtc} for
 * provider strings in other ISO-8601 spellings.
 */
export function isInstantUtc(s: string): s is InstantUtc {
  if (!CANONICAL_INSTANT_RE.test(s)) return false;
  const ms = isoToMs(s);
  return ms !== null && new Date(ms).toISOString() === s;
}

/**
 * Parses an ISO-8601 instant with an explicit zone (`Z`/`z` or `±HH:MM`, 0-9 fraction digits) and returns the
 * canonical `YYYY-MM-DDTHH:MM:SS.sssZ` form. Digits below a millisecond are truncated. Throws RangeError for strings
 * without a zone, out-of-range fields (hour 24, second 60, ...) and instants outside years 0001..9999.
 */
export function parseInstantUtc(s: string): InstantUtc {
  const ms = isoToMs(s);
  if (ms === null) throw new RangeError(`invalid UTC instant: ${JSON.stringify(s)}`);
  return new Date(ms).toISOString() as InstantUtc;
}

/** Brands a Date or epoch milliseconds as a canonical `InstantUtc`; throws RangeError outside years 0001..9999. */
export function toInstantUtc(instant: Date | number): InstantUtc {
  const ms = typeof instant === 'number' ? instant : instant.getTime();
  if (!Number.isFinite(ms)) throw new RangeError('invalid instant');
  const iso = new Date(ms).toISOString();
  if (ms < MIN_INSTANT_UTC_MS || ms > MAX_INSTANT_UTC_MS || !CANONICAL_INSTANT_RE.test(iso)) {
    throw new RangeError(`instant out of range: ${iso}`);
  }
  return iso as InstantUtc;
}

const zoneCache = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  const cached = zoneCache.get(timeZone);
  if (cached !== undefined) return cached;
  let fmt: Intl.DateTimeFormat | null = null;
  // Offset strings ("+01:00") are accepted by Intl but are not IANA zone names: rejected on purpose.
  if (timeZone.length > 0 && !/^[+\-−]/.test(timeZone)) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone,
        calendar: 'gregory',
        numberingSystem: 'latn',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
      });
    } catch {
      fmt = null;
    }
  }
  zoneCache.set(timeZone, fmt);
  return fmt;
}

/** True for a time zone name Intl accepts (IANA names, links such as `UTC`); false for offsets and unknown names. */
export function isValidTimeZone(timeZone: string): boolean {
  return formatterFor(timeZone) !== null;
}

function instantToMs(instant: InstantUtc | Date | number): number {
  if (typeof instant === 'number') return instant;
  if (instant instanceof Date) return instant.getTime();
  if (!isInstantUtc(instant)) throw new RangeError(`invalid UTC instant: ${JSON.stringify(instant)}`);
  return Date.parse(instant);
}

/** The civil date (`YYYY-MM-DD`) of an instant in an IANA time zone. Throws RangeError on invalid input. */
export function toLocalDate(instant: InstantUtc | Date | number, timeZone: string): CivilDate {
  const fmt = formatterFor(timeZone);
  if (!fmt) throw new RangeError(`invalid time zone: ${JSON.stringify(timeZone)}`);
  const ms = instantToMs(instant);
  if (!Number.isFinite(ms) || ms < MIN_INSTANT_MS || ms > MAX_INSTANT_MS) {
    throw new RangeError('instant out of supported range');
  }
  let y = NaN;
  let m = NaN;
  let d = NaN;
  for (const part of fmt.formatToParts(ms)) {
    if (part.type === 'year') y = Number(part.value);
    else if (part.type === 'month') m = Number(part.value);
    else if (part.type === 'day') d = Number(part.value);
  }
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    throw new RangeError('unexpected Intl output');
  }
  return formatCivil(y, m, d);
}
