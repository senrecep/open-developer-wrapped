const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const timeOnly = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "in 10 minutes", "3 hours ago", "now"; empty string for a missing or invalid instant. */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  const d = parse(iso);
  if (!d) return "";
  const diffSec = Math.round((d.getTime() - now) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 45) return relative.format(0, "second");
  if (abs < 45 * 60) return relative.format(Math.round(diffSec / 60), "minute");
  if (abs < 22 * 3600) return relative.format(Math.round(diffSec / 3600), "hour");
  if (abs < 26 * 86400) return relative.format(Math.round(diffSec / 86400), "day");
  if (abs < 320 * 86400) return relative.format(Math.round(diffSec / (30 * 86400)), "month");
  return relative.format(Math.round(diffSec / (365 * 86400)), "year");
}

export function formatDateTime(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? dateTime.format(d) : "";
}

export function formatTime(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? timeOnly.format(d) : "";
}

export function formatDate(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? dateOnly.format(d) : "";
}

/** True when `iso` is a valid instant in the future. */
export function isFuture(iso: string | null | undefined, now: number = Date.now()): boolean {
  const d = parse(iso);
  return d !== null && d.getTime() > now;
}

/** True when `iso` is a valid instant at or before `now`. */
export function isPast(iso: string | null | undefined, now: number = Date.now()): boolean {
  const d = parse(iso);
  return d !== null && d.getTime() <= now;
}
