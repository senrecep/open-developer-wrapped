// Public lookup (ODW_PUBLIC_LOOKUP) in the browser: pure helpers. The server marks every page with
// `<meta name="odw-lookup" content="on" [data-turnstile-sitekey="...">]` only when the lookup is on; without the
// marker (the self-host default) the /lookup routes do not exist and nothing here runs.
import type { HeatmapModel, LookupUnavailableMetric } from "@odw/reports";

export interface LookupMarker {
  enabled: boolean;
  /** Cloudflare Turnstile site key (public by design), or null when the instance runs without the challenge. */
  siteKey: string | null;
}

/** The marker as the page carries it; `doc` is injectable for tests. */
export function readLookupMarker(doc: Pick<Document, "querySelector"> | undefined = typeof document === "undefined" ? undefined : document): LookupMarker {
  const meta = doc?.querySelector('meta[name="odw-lookup"]') ?? null;
  if (meta === null || meta.getAttribute("content") !== "on") return { enabled: false, siteKey: null };
  const key = meta.getAttribute("data-turnstile-sitekey");
  return { enabled: true, siteKey: key !== null && key.trim() !== "" ? key : null };
}

/**
 * The lookup lanes the server lists on the marker (`data-providers`, a JSON array of provider ids), only when it serves
 * more than one; null when absent or malformed (the page then offers its default provider).
 */
export function readLookupProviders(doc: Pick<Document, "querySelector"> | undefined = typeof document === "undefined" ? undefined : document): string[] | null {
  const meta = doc?.querySelector('meta[name="odw-lookup"]') ?? null;
  const raw = meta?.getAttribute("content") === "on" ? meta.getAttribute("data-providers") : null;
  if (raw === null || raw === undefined) return null;
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list) || list.length === 0 || list.length > 8) return null;
    return list.every((id): id is string => typeof id === "string" && /^[a-z0-9-]{1,32}$/.test(id)) ? list : null;
  } catch {
    return null;
  }
}

/** The operator's data-removal contact (ODW_OPERATOR_CONTACT): an email address or an http(s) page. */
export type OperatorContact = { kind: "email"; value: string; href: string } | { kind: "url"; value: string; href: string };

export interface LookupPrivacy {
  /** Null when the operator set none (the erasure page then shows a neutral text). */
  operatorContact: OperatorContact | null;
  /** The operator's published privacy policy (ODW_PRIVACY_URL), or null. */
  privacyUrl: string | null;
}

const CONTACT_EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** An absolute http(s) URL without credentials, normalized; null otherwise (never a javascript: or data: link). */
function safePageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * The erasure page's contact and privacy-policy link from the lookup marker (`data-operator-contact`, a JSON
 * `{kind, value}`, and `data-privacy-url`). The server validated both; they are checked again here so a link is only
 * ever `mailto:` or http(s). Anything absent or malformed reads as null.
 */
export function readLookupPrivacy(doc: Pick<Document, "querySelector"> | undefined = typeof document === "undefined" ? undefined : document): LookupPrivacy {
  const meta = doc?.querySelector('meta[name="odw-lookup"]') ?? null;
  if (meta === null || meta.getAttribute("content") !== "on") return { operatorContact: null, privacyUrl: null };
  let operatorContact: OperatorContact | null = null;
  const raw = meta.getAttribute("data-operator-contact");
  if (raw !== null) {
    try {
      const c = JSON.parse(raw) as { kind?: unknown; value?: unknown } | null;
      if (c !== null && c.kind === "email" && typeof c.value === "string" && c.value.length <= 254 && CONTACT_EMAIL.test(c.value)) {
        operatorContact = { kind: "email", value: c.value, href: `mailto:${c.value}` };
      } else if (c !== null && c.kind === "url") {
        const href = safePageUrl(c.value);
        if (href !== null) operatorContact = { kind: "url", value: href, href };
      }
    } catch {
      operatorContact = null;
    }
  }
  return { operatorContact, privacyUrl: safePageUrl(meta.getAttribute("data-privacy-url")) };
}

/** The provider's login shape (letters, digits, single inner hyphens, at most 39); the server checks it again. */
const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;

/**
 * The lower-case login, or null when `raw` (trimmed, one leading "@" allowed) is not a valid login. `isLogin` is the
 * provider's username rule (see lookupProviderRules); the default is the shape above.
 */
export function canonicalLookupLogin(raw: string, isLogin: (login: string) => boolean = (t) => LOGIN_PATTERN.test(t)): string | null {
  const t = raw.trim().replace(/^@/, "");
  return isLogin(t) ? t.toLowerCase() : null;
}

export const LOOKUP_MIN_YEAR = 2008;

/** Years the form offers, newest first: the current UTC year back to the provider's first. */
export function lookupYears(now: Date = new Date(), minYear: number = LOOKUP_MIN_YEAR): number[] {
  const out: number[] = [];
  for (let y = now.getUTCFullYear(); y >= minYear; y -= 1) out.push(y);
  return out;
}

/** /lookup/<provider>/<login>[?year=<year>] (the year is left out when it is the current one). */
export function lookupReportPath(provider: string, login: string, year: number, now: Date = new Date()): string {
  const base = `/lookup/${encodeURIComponent(provider)}/${encodeURIComponent(login)}`;
  return year === now.getUTCFullYear() ? base : `${base}?year=${year}`;
}

/** The year asked for in `?year=`, or the current year when absent; null when present but malformed or out of range. */
export function lookupYearParam(raw: string | null, now: Date = new Date(), minYear: number = LOOKUP_MIN_YEAR): number | null {
  if (raw === null) return now.getUTCFullYear();
  if (!/^\d{4}$/.test(raw)) return null;
  const y = Number(raw);
  return y >= minYear && y <= now.getUTCFullYear() ? y : null;
}

/** What the page says for each metric the aggregate cannot support (it lists them as not available, never as zero). */
export const UNAVAILABLE_METRIC_LABELS: Readonly<Record<LookupUnavailableMetric, string>> = Object.freeze({
  commit_streaks: "Commit streaks",
  lines_changed: "Lines added and removed",
  commit_times: "Commit times of day",
  languages_by_size: "Languages by code written",
  pull_request_lifetimes: "Pull request lifetimes",
  private_contributions: "Private contributions (the public event feed has no private count)",
  top_repositories: "Repositories with the most commits (the public event feed names none)",
  contribution_calendar: "Contribution calendar (the provider has none)",
  reviews: "Reviews",
  issues: "Issues",
});

export function unavailableMetricLabel(id: string): string {
  return (UNAVAILABLE_METRIC_LABELS as Record<string, string | undefined>)[id] ?? id.replace(/_/g, " ");
}

/** A wait in words: "1 minute", "45 seconds", "2 hours". */
export function waitText(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "a moment";
  if (seconds < 60) return `${Math.ceil(seconds)} second${Math.ceil(seconds) === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

const MONTH = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
const DAY = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** "2026-03" -> "March". */
export function monthText(yyyyMm: string): string {
  const d = new Date(`${yyyyMm}-01T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? yyyyMm : MONTH.format(d);
}

/** "2026-03-04" or an ISO instant -> "March 4, 2026" (UTC). */
export function dayText(iso: string): string {
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? iso : DAY.format(d);
}

/** The last day read, from an exclusive end date ("2026-06-02" -> "June 1, 2026"). */
export function lastDayText(endExclusive: string): string {
  const d = new Date(`${endExclusive}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return endExclusive;
  return DAY.format(new Date(d.getTime() - 86_400_000));
}

/**
 * The coverage badge every figure of a report counted repository by repository carries: "partial: 20/25 repos" when
 * the repository cap, the request ceiling or the time budget cut it short, else "20/20 repos".
 */
export function repoCoverageBadge(c: { partial: boolean; repositoriesRead: number; repositoriesTotal: number }): string {
  const ratio = `${c.repositoriesRead}/${c.repositoriesTotal} ${c.repositoriesTotal === 1 ? "repo" : "repos"}`;
  return c.partial ? `partial: ${ratio}` : ratio;
}

type Level = 0 | 1 | 2 | 3 | 4;
type HeatDay = HeatmapModel["weeks"][number][number];
const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Quartile level of a day among the non-zero days (same rule as the dashboard calendar); the busiest day is 4. */
function levels(counts: readonly number[]): (n: number) => Level {
  const nz = counts.filter((n) => n > 0).sort((a, b) => a - b);
  return (n) => {
    if (n <= 0 || nz.length === 0) return 0;
    const atOrBelow = nz.filter((x) => x <= n).length;
    return Math.min(4, Math.max(1, Math.ceil((4 * atOrBelow) / nz.length))) as Level;
  };
}

/**
 * The year as Sunday-first week columns for the calendar chart. Days before `dataStart` or from `endExclusive` on are
 * null (not read, never drawn as zero); a read day missing from `daily` counts 0.
 */
export function lookupCalendarWeeks(
  year: number,
  daily: ReadonlyArray<{ date: string; count: number }>,
  dataStart: string,
  endExclusive: string,
): HeatDay[][] {
  const counts = new Map(daily.map((d) => [d.date, d.count]));
  const level = levels([...counts].filter(([d]) => d >= dataStart && d < endExclusive).map(([, n]) => n));
  const jan1 = Date.UTC(year, 0, 1);
  const yearEnd = Date.UTC(year + 1, 0, 1);
  const weeks: HeatDay[][] = [];
  for (let ws = jan1 - new Date(jan1).getUTCDay() * DAY_MS; ws < yearEnd; ws += 7 * DAY_MS) {
    weeks.push(
      Array.from({ length: 7 }, (_, i) => {
        const ms = ws + i * DAY_MS;
        const date = isoDay(ms) as NonNullable<HeatDay>["date"];
        if (ms < jan1 || ms >= yearEnd || date < dataStart || date >= endExclusive) return null;
        const count = counts.get(date) ?? 0;
        return { date, count, level: level(count) };
      }),
    );
  }
  return weeks;
}

/** First and last day of the longest run of consecutive days with a count, earliest run on a tie; null if none. */
export function longestRun(daily: ReadonlyArray<{ date: string; count: number }>): { start: string; end: string; days: number } | null {
  const days = daily.filter((d) => d.count > 0).map((d) => Date.parse(`${d.date}T00:00:00Z`)).sort((a, b) => a - b);
  let best: { start: number; end: number } | null = null;
  let start = days[0] ?? 0;
  days.forEach((d, i) => {
    if (i > 0 && d - (days[i - 1] ?? 0) !== DAY_MS) start = d;
    if (best === null || d - start > best.end - best.start) best = { start, end: d };
  });
  if (best === null) return null;
  const b: { start: number; end: number } = best;
  return { start: isoDay(b.start), end: isoDay(b.end), days: Math.round((b.end - b.start) / DAY_MS) + 1 };
}

const SHORT_MONTH = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });

/**
 * Monthly bars from the month of `dataStart` (earlier months were never read, so they get no bar) to December:
 * a month is elapsed once it has started before `endExclusive`; the record is the busiest elapsed month (none
 * when all are zero); normal is the mean of elapsed months.
 */
export function lookupMonthlyPoints(
  year: number,
  byMonth: ReadonlyArray<{ month: string; count: number }>,
  dataStart: string,
  endExclusive: string,
) {
  const counts = new Map(byMonth.map((m) => [m.month, m.count]));
  const first = dataStart.slice(0, 4) === String(year) ? Number(dataStart.slice(5, 7)) - 1 : 0;
  const points = Array.from({ length: 12 - first }, (_, i) => {
    const m = first + i;
    const month = `${year}-${String(m + 1).padStart(2, "0")}`;
    return { month, label: SHORT_MONTH.format(Date.UTC(year, m, 1)), value: counts.get(month) ?? 0, elapsed: `${month}-01` < endExclusive, record: false };
  });
  const elapsed = points.filter((p) => p.elapsed);
  const total = elapsed.reduce((a, p) => a + p.value, 0);
  const top = elapsed.reduce<(typeof points)[number] | null>((b, p) => (b === null || p.value > b.value ? p : b), null);
  if (top !== null && top.value > 0) top.record = true;
  return { points, total, normal: elapsed.length > 0 ? total / elapsed.length : 0 };
}
