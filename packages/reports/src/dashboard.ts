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
  type StreakResult,
} from '@odw/analytics';
import type { ChartPoint, CoAuthoredTile, DashboardViewModel, HeatmapModel, KpiId, Section, TileModel, TileState } from './types.js';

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

/** KPIs that are lower bounds when sync coverage has gaps. */
export const PARTIAL_KPIS: ReadonlySet<KpiId> = new Set<KpiId>(['commits', 'active_days', 'active_repos', 'lines_changed']);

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

function failureTile(ctx: Ctx, id: KpiId, f: Failure): TileState {
  if (f.status === 'not_collected') {
    const reason = f.reason ?? 'not_synced_yet';
    return { kind: 'not_collected', reason, cta: notCollectedCta(reason) };
  }
  if (f.reason === 'identity_unresolved') return { kind: 'identity_unresolved', cta: { ...IDENTITY_CTA } };
  if (f.reason === 'zero_denominator') return { kind: 'value', value: 0, display: '0' };
  const { providerIds, caveat } = unsupportedBy(ctx, KPI_CAPABILITY[id]);
  return { kind: 'unavailable', reason: f.reason, providerIds, caveat, aboutHref: aboutHref(id) };
}

function tileState(ctx: Ctx, id: KpiId, a: Availability<number>, r: AnalyticsResult): TileState {
  if (a.status !== 'available') return failureTile(ctx, id, a);
  if (a.value === 0) return { kind: 'zero' };
  const ratio = r.coverage.ratio.status === 'available' ? r.coverage.ratio.value : null;
  const gap = r.coverage.blocking || (ratio !== null && ratio < 1);
  if (PARTIAL_KPIS.has(id) && gap) {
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
 * Detail for a lines total that covers only some commits (for example a connection whose line stats are opt-in and
 * off): 'line stats for 120 of 150 commits'. Null when every eligible commit has stats or the value is unavailable.
 */
export function linesCoverageDetail(added: Availability<Measured<number>>): string | null {
  if (added.status !== 'available') return null;
  const { available: n, total } = added.value.coverage;
  if (total === 0 || n >= total) return null;
  return `line stats for ${formatNumber(n)} of ${formatNumber(total)} commits`;
}

function kpis(ctx: Ctx, r: AnalyticsResult): TileModel[] {
  const values: Record<KpiId, Availability<number>> = {
    commits: map(r.commits.total, (m) => m.value),
    active_days: r.activity.activeDays,
    current_streak: map(r.activity.currentStreak, (s) => s.length),
    longest_streak: map(r.activity.longestStreak, (s) => s.length),
    active_repos: r.repos.active,
    prs_merged: r.pullRequests.merged,
    reviews_given: r.reviews.prsReviewed,
    lines_changed: sumLines(r.lines.added, r.lines.deleted),
  };
  const current = r.activity.currentStreak;
  const details: Record<KpiId, string | null> = {
    commits: null,
    active_days: null,
    current_streak: current.status === 'available' && current.value.stale ? staleDetail(current.value.lastSyncAt) : null,
    longest_streak: longestStreakDetail(r.activity.longestStreak),
    active_repos: null,
    prs_merged: null,
    reviews_given: null,
    lines_changed: linesCoverageDetail(r.lines.added),
  };
  return KPI_ORDER.map((id) => ({ id, label: KPI_LABELS[id], state: tileState(ctx, id, values[id], r), detail: details[id], aboutHref: aboutHref(id) }));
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
    // The provider's own contribution calendar is not built from commit dates, so only the activity heatmap gets the
    // date-kind caveat.
    heatmap: { activity, contributions: contributionsHeatmap(c, r, params) },
    monthly: section(
      c,
      'commits',
      r.commits.byMonth,
      (ms) => ms.every((m) => m.count === 0),
      'No commits in this period.',
      (ms): ChartPoint[] => ms.map((m) => ({ key: m.month, label: (MONTH_NAMES[Number(m.month.slice(5, 7)) - 1] ?? m.month).slice(0, 3), value: m.count })),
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
      (ls) => ls.map((l) => ({ label: l.label, fullNames: [...l.fullNames], commits: l.commits, prs: l.prs })),
    ),
    languages: section(
      c,
      'languages',
      r.languages,
      (m) => m.value.shares.length === 0,
      'No language data for this period.',
      (m) => ({ shares: m.value.shares.map((s) => ({ language: s.language, share: s.share })), approximate: m.value.approximate, caption: m.value.caption }),
    ),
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
      (xs) => xs.map((x) => ({ state: x.state, count: x.count })),
    ),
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
