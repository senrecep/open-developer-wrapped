// Civil-date wording for the Overview. Pure: dates are YYYY-MM-DD strings read as UTC so the day never shifts.

const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const dayMonthYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const monthYear = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const monthShort = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });

function utc(date: string): number | null {
  const t = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(t) ? null : t;
}

/** "9 Apr"; the input when malformed. */
export function shortDate(date: string): string {
  const t = utc(date);
  return t === null ? date : dayMonth.format(t);
}

/** "9 Apr 2026"; the input when malformed. */
export function longDate(date: string): string {
  const t = utc(date);
  return t === null ? date : dayMonthYear.format(t);
}

/** "June 2026" for a YYYY-MM month; the input when malformed. */
export function monthLong(month: string): string {
  const t = utc(`${month}-01`);
  return t === null ? month : monthYear.format(t);
}

/** Three-letter month for a YYYY-MM month ("Jun"); the input when malformed. */
export function monthAbbr(month: string): string {
  const t = utc(`${month}-01`);
  return t === null ? month : monthShort.format(t);
}

/** Days in the period [start, endExclusive). */
export function periodDays(start: string, endExclusive: string): number {
  const a = utc(start);
  const b = utc(endExclusive);
  if (a === null || b === null || b <= a) return 0;
  return Math.round((b - a) / 86_400_000);
}

/** "<start> – <end>" with the year only on the end. */
export function dateRange(start: string, end: string): string {
  return `${shortDate(start)} – ${longDate(end)}`;
}
