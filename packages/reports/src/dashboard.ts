// Dashboard view model builder (§10.9, §13.5): maps the analytics result onto tiles, sections and heatmaps.
// Pure: time comes from params.now; strings are English and never name a provider.
import { addDays, epochDay, type Availability, type CapabilityKey, type CivilDate, type ConnectionId, type InstantUtc, type Measured, type NotCollectedReason, type ProviderId } from '@odw/domain';
import {
  computeAnalytics,
  selectedConnections,
  weekStart,
  type AnalyticsInput,
  type AnalyticsParams,
  type AnalyticsResult,
  type ConnectionInfo,
  OTHER_NONE,
  monthsIn,
  type StorySignals,
  type StreakResult,
} from '@odw/analytics';
import { buildRecords, recordsEmpty } from './dashboard-records.js';
import type {
  CoAuthoredTile,
  DashboardKpiId,
  DashboardViewModel,
  HeatmapModel,
  KpiId,
  LanguageRow,
  LanguagesModel,
  MonthlyModel,
  ProviderBandModel,
  Section,
  TileModel,
  TileState,
} from './types.js';

export const KPI_ORDER: readonly KpiId[] = ['commits', 'active_days', 'current_streak', 'longest_streak', 'active_repos', 'prs_merged', 'reviews_given', 'lines_changed'];

export const KPI_LABELS: Readonly<Record<KpiId, string>> = {
  commits: 'Commits',
  active_days: 'Active days',
  current_streak: 'Current streak',
  longest_streak: 'Longest streak',
  active_repos: 'Active repositories',
  prs_merged: 'Pull requests merged',
  reviews_given: 'Reviews given',
  lines_changed: 'Lines changed',
};

/** Capability whose support decides a KPI's availability (used for the unavailable tile's provider list and caveat). */
export const KPI_CAPABILITY: Readonly<Record<KpiId, CapabilityKey>> = {
  commits: 'commits',
  active_days: 'commits',
  current_streak: 'commits',
  longest_streak: 'commits',
  active_repos: 'commits',
  prs_merged: 'pullRequests',
  reviews_given: 'reviews',
  lines_changed: 'commitStats',
};

/** Dashboard readings: KPI_ORDER plus `prs_opened` (Wrapped and the share card keep KPI_ORDER). */
export const DASHBOARD_KPI_ORDER: readonly DashboardKpiId[] = [
  'commits',
  'active_days',
  'current_streak',
  'longest_streak',
  'active_repos',
  'prs_opened',
  'prs_merged',
  'reviews_given',
  'lines_changed',
];
/** The six readings of the headline row. */
export const HEADLINE_KPIS: readonly DashboardKpiId[] = ['commits', 'active_days', 'longest_streak', 'prs_opened', 'prs_merged', 'reviews_given'];
export const DASHBOARD_KPI_LABELS: Readonly<Record<DashboardKpiId, string>> = { ...KPI_LABELS, prs_opened: 'Pull requests opened' };
const DASHBOARD_KPI_CAPABILITY: Readonly<Record<DashboardKpiId, CapabilityKey>> = { ...KPI_CAPABILITY, prs_opened: 'pullRequests' };
const KPI_UNITS: Readonly<Record<DashboardKpiId, string | null>> = {
  commits: null,
  active_days: 'days',
  current_streak: 'days',
  longest_streak: 'days',
  active_repos: null,
  prs_opened: null,
  prs_merged: null,
  reviews_given: 'PRs reviewed',
  lines_changed: null,
};

/** KPIs that are lower bounds when sync coverage has gaps. */
export const PARTIAL_KPIS: ReadonlySet<KpiId> = new Set<KpiId>(['commits', 'active_days', 'active_repos', 'lines_changed']);

/**
 * Whether a Wrapped or share KPI reads as a lower bound ("≥ N", "at least N"): the longest streak when the story says
 * it may be longer (an uncollected month touches the run, or it starts at the period start with the earlier days
 * unknown), whether or not coverage has gaps elsewhere; a PARTIAL_KPIS count while coverage has gaps. The current
 * streak has no such signal and stays plain. One rule for the Wrapped glance tiles, the streak_keeper line and the
 * share card; the dashboard's longest-streak detail keeps its own rule.
 */
export function kpiIsLowerBound(id: string, signals: Pick<StorySignals, 'streakMayBeLonger'>, gap: boolean): boolean {
  if (id === 'longest_streak') return signals.streakMayBeLonger;
  return gap && PARTIAL_KPIS.has(id as KpiId);
}

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const STALE_MS = 24 * 3_600_000;

export const IDENTITY_CTA = { label: 'Confirm your emails', href: '/identity' } as const;
export const LONGEST_STREAK_MAY_BE_LONGER = 'may be longer';

export function aboutHref(anchor: string): string {
  return `/about-data#${anchor.replace(/_/g, '-')}`;
}

/** Call to action for a not-collected value. `out_of_range` and `out_of_scope` have no destination (label only). */
export function notCollectedCta(reason: NotCollectedReason): { label: string; href: string } {
  switch (reason) {
    case 'not_synced_yet':
      return { label: 'Run a sync', href: '/sync' };
    case 'disabled_by_user':
      return { label: 'Enable in connections', href: '/connections' };
    case 'expensive_opt_in':
      return { label: 'Enable line stats in Connections', href: '/connections' };
    case 'out_of_range':
      return { label: 'Outside the selected period', href: '' };
    case 'out_of_scope':
      return { label: 'Outside what this account can see', href: '' };
  }
}

/** Integer with en-US thousands separators (non-integers keep at most one decimal). */
export function formatNumber(n: number): string {
  const negative = n < 0;
  const abs = Math.abs(n);
  const rounded = Number.isInteger(abs) ? abs : Math.round(abs * 10) / 10;
  const [int = '0', frac] = String(rounded).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${frac === undefined ? '' : `.${frac}`}`;
}

export function periodLabel(period: AnalyticsParams['period']): string {
  if (period.kind === 'year') return period.start.slice(0, 4);
  if (period.kind === 'month') return `${MONTH_NAMES[Number(period.start.slice(5, 7)) - 1] ?? period.start.slice(5, 7)} ${period.start.slice(0, 4)}`;
  return `${period.start} – ${addDays(period.endExclusive, -1)}`;
}

type Failure = Extract<Availability<never>, { status: 'unavailable' | 'not_collected' }>;

interface Ctx {
  input: AnalyticsInput;
  selected: ConnectionInfo[];
}

function unsupportedBy(ctx: Ctx, cap: CapabilityKey): { providerIds: string[]; caveat: string | null } {
  const providerIds: string[] = [];
  let caveat: string | null = null;
  for (const c of ctx.selected) {
    const state = ctx.input.capabilities[c.connectionId]?.states[cap];
    if (state !== undefined && state.support !== 'unavailable') continue;
    if (!providerIds.includes(c.providerId)) providerIds.push(c.providerId);
    if (caveat === null) caveat = state?.display.caveat ?? null;
  }
  return { providerIds, caveat };
}

function failureTile(ctx: Ctx, id: DashboardKpiId, f: Failure): TileState {
  if (f.status === 'not_collected') {
    const reason = f.reason ?? 'not_synced_yet';
    return { kind: 'not_collected', reason, cta: notCollectedCta(reason) };
  }
  if (f.reason === 'identity_unresolved') return { kind: 'identity_unresolved', cta: { ...IDENTITY_CTA } };
  if (f.reason === 'zero_denominator') return { kind: 'value', value: 0, display: '0' };
  const { providerIds, caveat } = unsupportedBy(ctx, DASHBOARD_KPI_CAPABILITY[id]);
  return { kind: 'unavailable', reason: f.reason, providerIds, caveat, aboutHref: aboutHref(id) };
}

function tileState(ctx: Ctx, id: DashboardKpiId, a: Availability<number>, r: AnalyticsResult): TileState {
  if (a.status !== 'available') return failureTile(ctx, id, a);
  if (a.value === 0) return { kind: 'zero' };
  const ratio = r.coverage.ratio.status === 'available' ? r.coverage.ratio.value : null;
  const gap = r.coverage.blocking || (ratio !== null && ratio < 1);
  if (id !== 'prs_opened' && PARTIAL_KPIS.has(id) && gap) {
    return {
      kind: 'partial',
      lowerBound: a.value,
      display: `≥ ${formatNumber(a.value)}`,
      missingRepos: r.coverage.failingRepos.map((f) => ({ fullName: f.fullName, reason: f.reason })),
    };
  }
  return { kind: 'value', value: a.value, display: formatNumber(a.value) };
}

function map<T, U>(a: Availability<T>, fn: (v: T) => U): Availability<U> {
  return a.status === 'available' ? { status: 'available', value: fn(a.value) } : a;
}

function sumLines(added: Availability<Measured<number>>, deleted: Availability<Measured<number>>): Availability<number> {
  if (added.status !== 'available') return added;
  if (deleted.status !== 'available') return deleted;
  return { status: 'available', value: added.value.value + deleted.value.value };
}

/** "may be longer" when the run may extend before the period or the previous period was not collected. */
export function longestStreakDetail(a: Availability<StreakResult>): string | null {
  if (a.status !== 'available') return null;
  const s = a.value;
  return s.continuesFromPreviousPeriod || s.previousPeriodDataAvailable.status !== 'available' ? LONGEST_STREAK_MAY_BE_LONGER : null;
}

/** Detail for a current streak whose data is more than 24 h old: 'stale: last sync 2026-12-01 08:30 UTC'. */
export function staleDetail(lastSyncAt: InstantUtc | null): string {
  return lastSyncAt === null ? 'stale: never synced' : `stale: last sync ${lastSyncAt.slice(0, 10)} ${lastSyncAt.slice(11, 16)} UTC`;
}

/**
 * Detail for a lines total measured on fewer commits than the commits reading: 'Line stats for 8,375 of 8,398
 * commits'. `available` = commits with line stats, `eligible` = commits with a parent to diff against (root commits
 * have none), `commitsTotal` = the commits reading. Null when every counted commit has stats.
 */
export function linesCoverageDetail(available: number, eligible: number, commitsTotal: number): string | null {
  if (commitsTotal === 0 || available >= commitsTotal) return null;
  void eligible;
  return `Line stats for ${formatNumber(available)} of ${formatNumber(commitsTotal)} commits`;
}

/** Why the lines total covers fewer commits than the commits reading; null when nothing is missing. */
export function linesCoverageFootnote(available: number, eligible: number, commitsTotal: number): string | null {
  const parts: string[] = [];
  const roots = commitsTotal - eligible;
  const withoutStats = eligible - available;
  if (roots > 0) parts.push(`${formatNumber(roots)} initial ${roots === 1 ? 'commit has' : 'commits have'} no parent to diff`);
  if (withoutStats > 0) parts.push(`${formatNumber(withoutStats)} ${withoutStats === 1 ? 'commit' : 'commits'} without stats`);
  return parts.length === 0 ? null : `${parts.join('; ')}.`;
}

function linesCoverage(r: AnalyticsResult): { available: number; eligible: number; commitsTotal: number } | null {
  const a = r.lines.added;
  const t = r.commits.total;
  if (a.status !== 'available' || t.status !== 'available') return null;
  return { available: a.value.coverage.available, eligible: a.value.coverage.total, commitsTotal: t.value.value };
}

function kpis(ctx: Ctx, r: AnalyticsResult): TileModel[] {
  const values: Record<DashboardKpiId, Availability<number>> = {
    commits: map(r.commits.total, (m) => m.value),
    active_days: r.activity.activeDays,
    current_streak: map(r.activity.currentStreak, (s) => s.length),
    longest_streak: map(r.activity.longestStreak, (s) => s.length),
    active_repos: r.repos.active,
    prs_opened: r.pullRequests.authored,
    prs_merged: r.pullRequests.merged,
    reviews_given: r.reviews.prsReviewed,
    lines_changed: sumLines(r.lines.added, r.lines.deleted),
  };
  const current = r.activity.currentStreak;
  const lines = linesCoverage(r);
  const events = r.reviews.reviewEvents;
  const details: Record<DashboardKpiId, string | null> = {
    commits: null,
    active_days: r.activity.activeDays.status === 'available' ? `of ${formatNumber(r.period.elapsedDays)} days` : null,
    current_streak: current.status === 'available' && current.value.stale ? staleDetail(current.value.lastSyncAt) : null,
    longest_streak: longestStreakDetail(r.activity.longestStreak),
    active_repos: null,
    prs_opened: null,
    prs_merged: null,
    reviews_given: events.status === 'available' ? `${formatNumber(events.value)} review ${events.value === 1 ? 'submission' : 'submissions'}` : null,
    lines_changed: lines === null ? null : linesCoverageDetail(lines.available, lines.eligible, lines.commitsTotal),
  };
  const linesFootnote = lines === null ? null : linesCoverageFootnote(lines.available, lines.eligible, lines.commitsTotal);
  return DASHBOARD_KPI_ORDER.map((id) => ({
    id,
    label: DASHBOARD_KPI_LABELS[id],
    state: tileState(ctx, id, values[id], r),
    detail: details[id],
    aboutHref: aboutHref(id),
    unit: KPI_UNITS[id],
    footnote: id === 'lines_changed' ? linesFootnote : null,
  }));
}

export const CO_AUTHORED_LABEL = 'Co-authored commits';
export const CO_AUTHORED_NOTE = 'not included in totals';

/** 'trailers read in 3 of 4 repositories' when some in-scope repositories' trailers were not read, else null. */
export function coAuthoredCoverageDetail(a: Availability<Measured<number>>): string | null {
  if (a.status !== 'available') return null;
  const { available: n, total } = a.value.coverage;
  if (total === 0 || n >= total) return null;
  return `trailers read in ${formatNumber(n)} of ${formatNumber(total)} ${total === 1 ? 'repository' : 'repositories'}`;
}

/**
 * The co-authored tile (§10.2, P8). Its value is a plain count, never a lower bound tied to sync coverage (it is not a
 * total); trailer coverage goes to `detail`.
 */
function coAuthoredTile(ctx: Ctx, r: AnalyticsResult): CoAuthoredTile {
  const a = r.coAuthored;
  let state: CoAuthoredTile['state'];
  if (a.status === 'available') state = a.value.value === 0 ? { kind: 'zero' } : { kind: 'value', value: a.value.value, display: formatNumber(a.value.value) };
  else if (a.status === 'not_collected') {
    const reason = a.reason ?? 'not_synced_yet';
    state = { kind: 'not_collected', reason, cta: notCollectedCta(reason) };
  } else if (a.reason === 'identity_unresolved') state = { kind: 'identity_unresolved', cta: { ...IDENTITY_CTA } };
  else {
    const { providerIds, caveat } = unsupportedBy(ctx, 'commits');
    state = { kind: 'unavailable', reason: a.reason, providerIds, caveat, aboutHref: aboutHref('co_authored') };
  }
  return { id: 'co_authored', label: CO_AUTHORED_LABEL, note: CO_AUTHORED_NOTE, state, detail: coAuthoredCoverageDetail(a), aboutHref: aboutHref('co_authored') };
}

function failureSection<T>(ctx: Ctx, cap: CapabilityKey, f: Failure): Section<T> {
  if (f.status === 'not_collected') {
    const reason = f.reason ?? 'not_synced_yet';
    return { state: 'not_collected', reason, cta: notCollectedCta(reason) };
  }
  if (f.reason === 'identity_unresolved') return { state: 'unavailable', reason: f.reason, caveat: null };
  return { state: 'unavailable', reason: f.reason, caveat: unsupportedBy(ctx, cap).caveat };
}

function section<T, U>(ctx: Ctx, cap: CapabilityKey, a: Availability<T>, isEmpty: (v: T) => boolean, message: string, fn: (v: T) => U): Section<U> {
  if (a.status !== 'available') return failureSection(ctx, cap, a);
  if (isEmpty(a.value)) return { state: 'empty', message };
  return { state: 'ready', data: fn(a.value) };
}

/**
 * Quartile levels over the non-zero days: 0 for no activity, otherwise the quartile (1..4) of the day's count in the
 * empirical distribution of non-zero days, ceil(4 · |{x ≤ n}| / N). The busiest day is always level 4.
 */
export function levelFn(counts: readonly number[]): (n: number) => 0 | 1 | 2 | 3 | 4 {
  const nz = counts.filter((n) => n > 0).sort((a, b) => a - b);
  return (n) => {
    if (n <= 0 || nz.length === 0) return 0;
    let atOrBelow = 0;
    while (atOrBelow < nz.length && (nz[atOrBelow] ?? Infinity) <= n) atOrBelow += 1;
    return Math.min(4, Math.max(1, Math.ceil((4 * atOrBelow) / nz.length))) as 1 | 2 | 3 | 4;
  };
}

/** Week columns over [start, endExclusive) aligned to weekStartsOn; days outside [start, periodEnd) are null. */
function heatmapWeeks(r: AnalyticsResult, weekStartsOn: 0 | 1, daily: ReadonlyMap<string, number>): HeatmapModel['weeks'] {
  const { start, endExclusive, periodEnd } = r.period;
  const level = levelFn([...daily].filter(([d]) => d >= start && d < periodEnd).map(([, n]) => n));
  const weeks: HeatmapModel['weeks'] = [];
  const last = epochDay(endExclusive);
  for (let ws = weekStart(start, weekStartsOn); epochDay(ws) < last; ws = addDays(ws, 7)) {
    const week: HeatmapModel['weeks'][number] = [];
    for (let i = 0; i < 7; i += 1) {
      const date: CivilDate = addDays(ws, i);
      if (date < start || date >= periodEnd) week.push(null);
      else {
        const count = daily.get(date) ?? 0;
        week.push({ date, count, level: level(count) });
      }
    }
    weeks.push(week);
  }
  return weeks;
}

function activityHeatmap(r: AnalyticsResult, params: AnalyticsParams): HeatmapModel {
  const daily = new Map(r.activity.daily.map((d) => [d.date as string, d.events]));
  return {
    source: 'activity',
    calendarLabel: params.activeDayBasis === 'all_events' ? 'Commits, pull requests and reviews' : 'Commits',
    caveat: null,
    weeks: heatmapWeeks(r, params.weekStartsOn, daily),
  };
}

function contributionsHeatmap(ctx: Ctx, r: AnalyticsResult, params: AnalyticsParams): HeatmapModel | null {
  const supported = ctx.selected.some((c) => {
    const s = ctx.input.capabilities[c.connectionId]?.states.contributionCalendar;
    return s !== undefined && s.support !== 'unavailable';
  });
  if (!supported) return null;
  const c = r.contributions;
  if (c.status !== 'available') {
    const caveat = c.status === 'not_collected' ? 'Contribution data has not been collected yet.' : `Contribution data is unavailable (${c.reason}).`;
    return { source: 'contributions', calendarLabel: 'Contributions', caveat, weeks: heatmapWeeks(r, params.weekStartsOn, new Map()) };
  }
  const daily = new Map<string, number>();
  for (const d of c.value.daily) daily.set(d.date, (daily.get(d.date) ?? 0) + d.count);
  return { source: 'contributions', calendarLabel: c.value.calendarLabel ?? 'Contributions', caveat: c.value.caveat, weeks: heatmapWeeks(r, params.weekStartsOn, daily) };
}

/** Shown when commits have a date of unknown kind and no selected connection supplies its own caveat. */
export const GENERIC_DATE_KIND_CAVEAT = 'Some commits come from a provider that does not say which date it reports; their times may be off.';

/** Non-null exactly when some counted commits have a date of unknown kind (author vs committer). */
function dateKindCaveat(ctx: Ctx, r: AnalyticsResult): DashboardViewModel['dateKindCaveat'] {
  const count = r.commits.unknownDateKindCount;
  if (!(count > 0)) return null;
  const providerIds: ProviderId[] = [];
  let text: string | null = null;
  for (const c of ctx.selected) {
    const semantics = ctx.input.capabilities[c.connectionId]?.semantics;
    if (semantics?.commitDateKind !== 'unknown') continue;
    if (!providerIds.includes(c.providerId)) providerIds.push(c.providerId);
    const own = semantics.dateCaveat?.trim();
    if (text === null && own !== undefined && own !== '') text = own;
  }
  return { count, text: text ?? GENERIC_DATE_KIND_CAVEAT, providerIds };
}

/** A section that is unavailable without its own caveat takes `caveat`. */
function withCaveat<T>(s: Section<T>, caveat: string | null): Section<T> {
  return caveat !== null && s.state === 'unavailable' && s.caveat === null ? { ...s, caveat } : s;
}

function value<T>(a: Availability<T>, fallback: T): T {
  return a.status === 'available' ? a.value : fallback;
}

function orNull(a: Availability<number>): number | null {
  return a.status === 'available' ? a.value : null;
}

export function hasData(input: AnalyticsInput): boolean {
  return (
    input.observations.length > 0 ||
    input.manualAttributions.length > 0 ||
    input.pullRequests.length > 0 ||
    input.reviews.length > 0 ||
    input.reviewComments.length > 0 ||
    input.calendar.length > 0
  );
}

function scopeOf(params: AnalyticsParams): DashboardViewModel['header']['scope'] {
  return Object.values(params.repoScopeOverrides).some((s) => s !== params.scope) ? 'mixed' : params.scope;
}

function lastSync(selected: readonly ConnectionInfo[]): InstantUtc | null {
  let best: InstantUtc | null = null;
  for (const c of selected) {
    const at = c.lastSuccessfulSyncAt;
    if (at !== null && (best === null || Date.parse(at) > Date.parse(best))) best = at;
  }
  return best;
}

const MONTH_SHORT = MONTH_NAMES.map((m) => m.slice(0, 3));

/**
 * Every calendar month of the period (a year always has 12). Months starting on or after the period end are not
 * elapsed and carry 0. normal = total / elapsed months; the record is the largest elapsed month (ties: earliest),
 * only when the total is above 0.
 */
export function monthlyModel(byMonth: ReadonlyArray<{ month: string; count: number }>, start: CivilDate, endExclusive: CivilDate, periodEnd: CivilDate): MonthlyModel {
  const counts = new Map(byMonth.map((m) => [m.month, m.count]));
  const months = monthsIn(start, endExclusive);
  const points = months.map((month) => {
    const elapsed = `${month}-01` < periodEnd;
    return { month, label: MONTH_SHORT[Number(month.slice(5, 7)) - 1] ?? month, value: elapsed ? (counts.get(month) ?? 0) : 0, elapsed, record: false };
  });
  const total = points.reduce((s, p) => s + p.value, 0);
  const elapsedMonths = points.filter((p) => p.elapsed).length;
  if (total > 0) {
    let best = -1;
    points.forEach((p, i) => {
      if (p.elapsed && (best < 0 || p.value > (points[best]?.value ?? 0))) best = i;
    });
    const rec = points[best];
    if (rec !== undefined) rec.record = true;
  }
  return { points, total, normal: elapsedMonths === 0 ? 0 : total / elapsedMonths, normalLabel: 'mean of observed months', elapsedMonths };
}

/**
 * Largest-remainder rounding of non-negative weights to integer parts summing to exactly `units` (ties: the earlier
 * index). Returns all zeros when the weights sum to 0.
 */
export function largestRemainder(weights: readonly number[], units: number): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!(sum > 0)) return weights.map(() => 0);
  const exact = weights.map((w) => (w / sum) * units);
  const out = exact.map((x) => Math.floor(x));
  let left = units - out.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ i, rem: x - Math.floor(x) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    left -= 1;
  }
  return out;
}

export const LANGUAGE_TOP_N = 6;
export const OTHER_LANGUAGES = 'Other';
/**
 * A share as a whole percent, rounded through permille the way the share card prints a band (permille, then
 * Math.round(permille / 10)): the Wrapped top_provider sentence uses it so it reads the same percent as the card.
 */
export function percentViaPermille(share: number): number {
  return Math.round(Math.round(share * 1000) / 10);
}

/** Why a repository has no language data: shared by NOT_DETECTED_REASON and the Wrapped unknown-language note. */
export const NO_LANGUAGE_DATA_WHY = '(some providers only report a language the owner set, and none was set)';
export const NOT_DETECTED_REASON = `These repositories carry no language data ${NO_LANGUAGE_DATA_WHY}.`;
export const ALL_NOT_DETECTED_MESSAGE = `No language detected for this period. ${NOT_DETECTED_REASON}`;

/**
 * Detected languages, top six plus 'Other', as shares of detected activity whose whole percents sum to exactly 100
 * (largest remainder); zero rows dropped. Activity in repositories without language data is reported apart.
 */
export function languagesModel(shares: ReadonlyArray<{ language: string; share: number }>, meta: { approximate: boolean; caption: string; noneRepoCount: number }): LanguagesModel {
  const none = shares.find((s) => s.language === OTHER_NONE)?.share ?? 0;
  const detected = shares.filter((s) => s.language !== OTHER_NONE && s.share > 0).sort((a, b) => b.share - a.share || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));
  const detectedSum = detected.reduce((s, x) => s + x.share, 0);
  const top = detected.slice(0, LANGUAGE_TOP_N);
  const rest = detected.slice(LANGUAGE_TOP_N).reduce((s, x) => s + x.share, 0);
  const rows = [...top.map((x) => ({ language: x.language, w: x.share })), ...(rest > 0 ? [{ language: OTHER_LANGUAGES, w: rest }] : [])];
  const pct = largestRemainder(rows.map((x) => x.w), 100);
  const out: LanguageRow[] = rows
    .map((x, i) => ({ language: x.language, share: detectedSum > 0 ? x.w / detectedSum : 0, percent: pct[i] ?? 0 }))
    .filter((x) => x.percent > 0);
  return {
    shares: out,
    approximate: meta.approximate,
    caption: meta.caption,
    notDetected: none > 0 ? { share: none, percent: Math.round(none * 1000) / 10, repoCount: meta.noneRepoCount, reason: NOT_DETECTED_REASON } : null,
  };
}

/** Commits partitioned by the providers that saw them; segments sum to the commits reading. */
export function providerBand(r: AnalyticsResult): ProviderBandModel | null {
  const v = r.commits.venn;
  if (v.status !== 'available') return null;
  const segments = v.value.filter((c) => c.count > 0).map((c) => ({ providerIds: [...c.providers], commits: c.count }));
  return { segments, total: segments.reduce((s, x) => s + x.commits, 0) };
}

export function buildDashboard(
  input: AnalyticsInput,
  params: AnalyticsParams,
  ctx: { syncIssues: DashboardViewModel['syncIssues']; availableYears: number[] },
): DashboardViewModel {
  const r = computeAnalytics(input, params);
  const selected = selectedConnections(input, params);
  const c: Ctx = { input, selected };
  const selectedIds = new Set<ConnectionId>(selected.map((s) => s.connectionId));
  const syncAt = lastSync(selected);
  const pr = r.pullRequests;
  const dateCaveat = dateKindCaveat(c, r);
  const caveatText = dateCaveat?.text ?? null;
  const activity = activityHeatmap(r, params);
  if (activity.caveat === null && caveatText !== null) activity.caveat = caveatText;

  return {
    schemaVersion: 1,
    configHash: r.configHash,
    state: input.connections.length === 0 || !hasData(input) ? 'empty' : 'ready',
    header: {
      period: { kind: params.period.kind, start: params.period.start, endExclusive: params.period.endExclusive, label: periodLabel(params.period) },
      availableYears: [...ctx.availableYears],
      scope: scopeOf(params),
      providers: input.connections.map((x) => ({ connectionId: x.connectionId, providerId: x.providerId, selected: selectedIds.has(x.connectionId) })),
      lastSyncAt: syncAt,
      stale: syncAt === null || Date.parse(params.now) - Date.parse(syncAt) > STALE_MS,
    },
    kpis: kpis(c, r),
    headline: [...HEADLINE_KPIS],
    // The provider's own contribution calendar is not built from commit dates, so only the activity heatmap gets the
    // date-kind caveat.
    heatmap: { activity, contributions: contributionsHeatmap(c, r, params) },
    monthly: section(
      c,
      'commits',
      r.commits.byMonth,
      (ms) => ms.every((m) => m.count === 0),
      'No commits in this period.',
      (ms) => monthlyModel(ms, r.period.start, r.period.endExclusive, r.period.periodEnd),
    ),
    punchCard: withCaveat(section(
      c,
      'commits',
      r.commits.punchCard,
      (rows) => rows.every((row) => row.every((n) => n === 0)),
      'No commits in this period.',
      (rows) => {
        const order = [0, 1, 2, 3, 4, 5, 6].map((i) => (i + params.weekStartsOn) % 7);
        const cells = order.map((d) => [...(rows[d] ?? [])]);
        return { weekdays: order.map((d) => WEEKDAY_NAMES[d] ?? String(d)), cells, max: Math.max(0, ...cells.flat()) };
      },
    ), caveatText),
    topRepos: section(
      c,
      'commits',
      r.repos.top,
      (ls) => ls.length === 0,
      'No repository activity in this period.',
      (ls) => {
        const details = new Map(value(r.repos.details ?? { status: 'available', value: [] }, []).map((d) => [d.lineageId, d]));
        const commitsTotal = r.commits.total.status === 'available' ? r.commits.total.value.value : 0;
        return {
          rows: ls.map((l) => ({
            label: l.label,
            fullNames: [...l.fullNames],
            commits: l.commits,
            prs: l.prs,
            share: commitsTotal > 0 ? l.commits / commitsTotal : 0,
            primaryLanguage: details.get(l.lineageId)?.primaryLanguage ?? null,
            activeDays: details.get(l.lineageId)?.activeDays ?? 0,
          })),
          totalRepos: value(r.repos.active, ls.length),
        };
      },
    ),
    languages: languagesSection(c, r),
    records: section(c, 'commits', buildRecords(r.activity), recordsEmpty, 'No records yet for this period.', (x) => x),
    prFunnel: section(
      c,
      'pullRequests',
      pr.authored,
      (opened) => opened === 0 && value(pr.merged, 0) === 0 && value(pr.closed, 0) === 0 && value(pr.open, 0) === 0 && value(pr.mergedDateUnknown, 0) === 0,
      'No pull requests in this period.',
      (opened) => ({
        opened,
        merged: value(pr.merged, 0),
        closed: value(pr.closed, 0),
        open: value(pr.open, 0),
        draft: value(pr.draft, 0),
        mergedDateUnknown: value(pr.mergedDateUnknown, 0),
      }),
    ),
    prLifetime:
      pr.lifetimeMedianHours.status === 'unavailable' && pr.lifetimeMedianHours.reason === 'zero_denominator'
        ? { state: 'empty', message: 'No merged pull requests in this period.' }
        : section(
            c,
            'pullRequests',
            pr.lifetimeMedianHours,
            () => false,
            '',
            (medianHours) => ({ medianHours, p90Hours: value(pr.lifetimeP90Hours, medianHours) }),
          ),
    reviewDonut: section(
      c,
      'reviews',
      r.reviews.byState,
      (xs) => xs.length === 0,
      'No reviews in this period.',
      (xs) => ({
        byState: xs.map((x) => ({ state: x.state, count: x.count })),
        total: value(r.reviews.reviewEvents, xs.reduce((s, x) => s + x.count, 0)),
        prsReviewed: orNull(r.reviews.prsReviewed),
      }),
    ),
    providerBand: providerBand(r),
    providerSplit: r.perConnection.map((p) => ({
      connectionId: p.connectionId,
      providerId: p.providerId,
      commits: orNull(p.commits),
      prsMerged: orNull(p.prsMerged),
      reviewsGiven: orNull(p.reviewsGiven),
    })),
    coverage: {
      ratio: r.coverage.ratio.status === 'available' ? r.coverage.ratio.value : null,
      blocking: r.coverage.blocking,
      failingRepos: r.coverage.failingRepos.map((f) => ({ fullName: f.fullName, reason: f.reason })),
      ...(r.coverage.caveatRepos.length > 0 ? { caveatRepos: r.coverage.caveatRepos.map((x) => ({ fullName: x.fullName, caveat: x.caveat })) } : {}),
    },
    syncIssues: ctx.syncIssues.map((s) => ({ code: s.code, fullName: s.fullName, count: s.count })),
    dateKindCaveat: dateCaveat,
    coAuthored: coAuthoredTile(c, r),
  };
}

function languagesSection(c: Ctx, r: AnalyticsResult): Section<LanguagesModel> {
  const a = r.languages;
  if (a.status !== 'available') return failureSection(c, 'languages', a);
  const m = a.value.value;
  if (m.shares.length === 0) return { state: 'empty', message: 'No language data for this period.' };
  const model = languagesModel(m.shares, { approximate: m.approximate, caption: m.caption, noneRepoCount: m.noneRepoCount ?? 0 });
  if (model.shares.length === 0) return { state: 'empty', message: ALL_NOT_DETECTED_MESSAGE };
  return { state: 'ready', data: model };
}
