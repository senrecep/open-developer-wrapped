import { readFixture, stamp } from "../mock-api";

// The Overview as a climate record (synthetic data only; the provider ids come from the providers fixture). Shared by
// the climate spec and by local screenshot tooling so both draw the same, internally consistent year.

interface ProviderRow { id: string; displayName: string }
interface Cell { date: string; count: number; level: number }
interface Point { month: string; label: string; value: number; elapsed: boolean; record: boolean }
export interface ClimateOverview {
  kpis: Array<{ id: string; state: Record<string, unknown>; detail: string | null }>;
  header: { providers: Array<{ connectionId: string; providerId: string; selected: boolean }> };
  heatmap: { activity: { weeks: Array<Array<Cell | null>> }; contributions: unknown };
  monthly: { state: string; data: { points: Point[]; total: number; normal: number; elapsedMonths: number } };
  records: { state: string; data: { busiestDay: { date: string; count: number } | null; longestStreak: { days: number; start: string; end: string } | null; busiestMonth: { month: string; count: number } | null; busiestWeek: { start: string; count: number } | null; currentStreak: null } };
  coverage: { ratio: number | null; blocking: boolean; failingRepos: Array<{ fullName: string; reason: string }> };
  languages: unknown;
  reviewDonut: unknown;
  providerBand: unknown;
  providerSplit: Array<{ connectionId: string; providerId: string; commits: number | null; prsMerged: number | null; reviewsGiven: number | null }>;
}

export const CLIMATE_COMMITS = 1234;

const NUMBER = new Intl.NumberFormat("en-US");
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * Two hosts (with an overlap), eight language rows (six, other and unknown), a month still to come, ready reviews and both calendars. December
 * has not happened yet: its commits move to November, day for day, in the monthly series and the calendar alike, and
 * the records, active days and levels are recounted from that calendar so every figure on the page agrees. Coverage
 * is 86%, so the commit-derived readings are lower bounds, as the server would send them.
 */
export function climate(): ClimateOverview {
  const d = stamp(readFixture<ClimateOverview>("dashboard-mixed"));
  const { providers } = readFixture<{ providers: ProviderRow[] }>("providers");
  const [a, b] = providers;
  if (!a || !b) throw new Error("providers fixture needs two providers");
  d.header.providers = [
    { connectionId: "conn-active", providerId: a.id, selected: true },
    { connectionId: "conn-idle", providerId: b.id, selected: true },
  ];
  d.providerSplit = [
    { connectionId: "conn-active", providerId: a.id, commits: 800, prsMerged: 0, reviewsGiven: 50 },
    { connectionId: "conn-idle", providerId: b.id, commits: 534, prsMerged: 0, reviewsGiven: 0 },
  ];
  d.providerBand = { segments: [{ providerIds: [a.id], commits: 700 }, { providerIds: [b.id], commits: 434 }, { providerIds: [a.id, b.id], commits: 100 }], total: CLIMATE_COMMITS };

  // The calendar: each December day's commits move to the same day of November (the 31st to the 30th).
  const cells = d.heatmap.activity.weeks.flat().filter((c): c is Cell => c !== null);
  const byDate = new Map(cells.map((c) => [c.date, c] as const));
  for (const c of cells) {
    if (!c.date.slice(5).startsWith("12-")) continue;
    const day = Math.min(30, Number(c.date.slice(8)));
    const target = byDate.get(`${c.date.slice(0, 4)}-11-${String(day).padStart(2, "0")}`);
    if (target) target.count += c.count;
    c.count = 0;
  }
  const peak = Math.max(...cells.map((c) => c.count));
  for (const c of cells) c.level = c.count === 0 ? 0 : Math.min(4, Math.ceil((4 * c.count) / peak));

  // The monthly series from the same calendar.
  const pts = d.monthly.data.points;
  const perMonth = new Map<string, number>();
  for (const c of cells) perMonth.set(c.date.slice(0, 7), (perMonth.get(c.date.slice(0, 7)) ?? 0) + c.count);
  for (const p of pts) {
    p.value = perMonth.get(p.month) ?? 0;
    p.elapsed = !p.month.endsWith("-12");
  }
  const total = pts.reduce((s, p) => s + p.value, 0);
  if (total !== CLIMATE_COMMITS) throw new Error(`climate calendar sums to ${total}, not ${CLIMATE_COMMITS}`);
  const busiestMonth = pts.reduce((best, p) => (p.value > best.value ? p : best));
  for (const p of pts) p.record = p === busiestMonth;
  d.monthly.data = { ...d.monthly.data, points: pts, total, elapsedMonths: 11, normal: Math.round(total / 11) };

  // Records and active days, recounted from the calendar.
  const sorted = [...cells].sort((x, y) => x.date.localeCompare(y.date));
  const busiestDay = sorted.reduce((best, c) => (c.count > best.count ? c : best));
  const weeks = d.heatmap.activity.weeks
    .map((w) => ({ start: w.find((c) => c !== null)?.date ?? "", count: w.reduce((s, c) => s + (c?.count ?? 0), 0) }))
    .filter((w) => w.start !== "");
  const busiestWeek = weeks.reduce((best, w) => (w.count > best.count ? w : best));
  let streak = { days: 0, start: "", end: "" };
  let run = { days: 0, start: "", end: "" };
  for (const c of sorted) {
    if (c.count === 0) { run = { days: 0, start: "", end: "" }; continue; }
    run = run.days > 0 && nextDay(run.end) === c.date ? { ...run, days: run.days + 1, end: c.date } : { days: 1, start: c.date, end: c.date };
    if (run.days > streak.days) streak = run;
  }
  const activeDays = sorted.filter((c) => c.count > 0).length;
  d.records = {
    state: "ready",
    data: {
      busiestDay: { date: busiestDay.date, count: busiestDay.count },
      longestStreak: streak,
      busiestMonth: { month: busiestMonth.month, count: busiestMonth.value },
      busiestWeek: { start: busiestWeek.start, count: busiestWeek.count },
      currentStreak: null,
    },
  };

  // 86% coverage: commits and active days are lower bounds, like the active repositories already are.
  const missingRepos = d.coverage.failingRepos;
  const partial = (lowerBound: number) => ({ kind: "partial", lowerBound, display: `≥ ${NUMBER.format(lowerBound)}`, missingRepos });
  for (const k of d.kpis) {
    if (k.id === "commits") k.state = partial(CLIMATE_COMMITS);
    if (k.id === "active_days") k.state = partial(activeDays);
    if (k.id === "longest_streak") k.state = { kind: "value", value: streak.days, display: `${streak.days} days` };
  }

  // The Wrapped basis: shares of all activity, the unknown-language part inside the band (last), 100% over every row.
  const langs: Array<[string, number, "language" | "other" | "unknown"]> = [
    ["TypeScript", 36, "language"],
    ["Go", 20, "language"],
    ["Rust", 14, "language"],
    ["Shell", 9, "language"],
    ["Python", 7, "language"],
    ["CSS", 5, "language"],
    ["Other languages", 5, "other"],
    ["Unknown language", 4, "unknown"],
  ];
  d.languages = {
    state: "ready",
    data: {
      shares: langs.map(([language, percent, kind]) => ({ language, share: percent / 100, percent, kind })),
      approximate: true,
      caption: "Estimated from the file extensions of changed files.",
      notDetected: { share: 0.04, percent: 4, repoCount: 2, reason: "no_language_data" },
    },
  };

  d.reviewDonut = { state: "ready", data: { byState: [{ state: "approved", count: 30 }, { state: "changes_requested", count: 8 }, { state: "commented", count: 12 }], total: 50, prsReviewed: 37 } };
  const reviews = d.kpis.find((k) => k.id === "reviews_given");
  if (reviews) reviews.state = { kind: "value", value: 50, display: "50" };
  d.heatmap.contributions = readFixture("dashboard-contributions");
  return d;
}
