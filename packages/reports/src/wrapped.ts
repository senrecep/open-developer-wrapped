// Wrapped view model builder (§13.3, P5 contract K2): the 11-screen story built from one analytics pass
// (computeStory). Pure: time comes from params.now. English strings only; no string names a provider (providers
// travel as providerIds, and the top_provider insight carries the literal token '{provider}').
import { addDays, type Availability, type CapabilityKey, type CivilDate, type ProviderId } from '@odw/domain';
import {
  OTHER_NONE,
  computeStory,
  monthsIn,
  selectedConnections,
  type AnalyticsInput,
  type AnalyticsParams,
  type AnalyticsResult,
  type ArchetypeChoice,
  type ArchetypeResult,
  type ConnectionInfo,
  type Insight,
  type RuleEvaluation,
  type StorySignals,
} from '@odw/analytics';
import { KPI_CAPABILITY, KPI_LABELS, KPI_ORDER, LANGUAGE_TOP_N, MONTH_NAMES, NO_LANGUAGE_DATA_WHY, percentViaPermille, WEEKDAY_NAMES, aboutHref, formatNumber, hasData, kpiIsLowerBound, largestRemainder, levelFn, notCollectedCta, periodLabel } from './dashboard.js';
import { ARCHETYPE_NAMES } from './archetype-names.js';
import type { KpiId } from './types.js';
import type {
  AboutLink,
  ArchetypeCard,
  ArchetypeId,
  InsightId,
  InsightText,
  WrappedFigure,
  WrappedScreen,
  WrappedScreenId,
  WrappedScreenSlot,
  WrappedSkipReason,
  WrappedViewModel,
} from './wrapped-types.js';

export interface WrappedBuildContext {
  displayName: string;
  scopeLabel: string;
  kind: 'wrapped' | 'monthly';
}

export const WRAPPED_SCREEN_ORDER: readonly WrappedScreenId[] = [
  'welcome',
  'total_activity',
  'busiest_month',
  'busiest_day',
  'longest_streak',
  'top_repos',
  'languages',
  'pull_requests',
  'providers',
  'archetype',
  'summary',
];

/** [Recommendation] quietYear and the superlative-screen minimums (P5 plan). */
export const WRAPPED_THRESHOLDS = {
  quietMinEvents: 20,
  quietMinActiveDays: 10,
  busiestMonthMinTotal: 20,
  busiestMonthMinActiveMonths: 3,
  busiestDayMinActiveDays: 10,
  streakMinDays: 3,
  languagesMinCoverage: 0.3,
  hiddenShare: 0.5,
  maxTopRepos: 5,
  maxSummaryTiles: 6,
} as const;

export { ARCHETYPE_NAMES };

const SKIP_DETAIL: Readonly<Record<WrappedSkipReason, string>> = {
  no_activity: 'No activity in this period.',
  period_too_short: 'The period is too short to compare months.',
  coverage_blocking: 'Some repositories could not be read, so this screen could be wrong.',
  below_threshold: 'Not enough activity for this screen.',
  capability_unavailable: 'The connected accounts do not provide this data.',
  single_provider: 'All activity came from one account type.',
  no_pull_requests: 'No pull requests in this period.',
};

const ABOUT: Readonly<Record<WrappedScreenId, string>> = {
  welcome: 'scope',
  total_activity: 'commits',
  busiest_month: 'commits',
  busiest_day: 'timezone',
  longest_streak: 'streaks',
  top_repos: 'repos',
  languages: 'languages',
  pull_requests: 'pull-requests',
  providers: 'identity',
  archetype: 'commits',
  summary: 'coverage',
};

const LOWER_BOUND_NOTE = 'At least this many: some repositories could not be fully read.';
const IDENTITY_CAVEAT = 'Some of your emails are not confirmed yet, so this cannot be counted.';
const COVERAGE_NOTE = 'Some data could not be collected';
const HOURS_HIDDEN = 'Most commit times come from a source that does not say which date it reports, so hours are not shown.';
const LIFETIME_HIDDEN = 'Most merged pull requests have no usable merge date, so the time to merge is not shown.';
const STREAK_MAY_BE_LONGER = 'This streak may be longer: some days around it could not be collected.';
const VENN_SCOPED = 'In the data that could be collected: these counts can change, and commits can move between groups, once the missing data is collected.';
const APPROXIMATE_NOTE = 'Some repositories report only a primary language, so these shares are approximate.';
export const OTHER_LANGUAGES_LABEL = 'Other languages';
export const UNKNOWN_LANGUAGE_LABEL = 'Unknown language';
/** The note under the languages band when some activity is in repositories without language data (the same why as NOT_DETECTED_REASON). */
const UNKNOWN_LANGUAGE_NOTE = `${UNKNOWN_LANGUAGE_LABEL}: activity in repositories with no language data ${NO_LANGUAGE_DATA_WHY}.`;

/** Insights whose wording implies a record or a ranking: never shown in a quiet year. */
const QUIET_DROPPED: ReadonlySet<InsightId> = new Set<InsightId>(['peak_month', 'busiest_week', 'streak', 'top_provider']);
/** Insights about commit volume per time window: never shown when the coverage blocking rule fires. */
const BLOCKING_DROPPED: ReadonlySet<InsightId> = new Set<InsightId>(['peak_month', 'busiest_week']);
/**
 * Insights built on commit data whose sentence carries a share, a ratio, a ranking or a date range: under coverage gaps
 * they are scoped to the collected data (a lower bound would be wrong for them). `polyglot` counts languages over a 5%
 * share threshold, which a gap could both raise and lower, so it is scoped like the Polyglot archetype line it matches.
 * `review_balance` and `fast_merges` quote pull-request and review counts, which commit coverage does not limit (they
 * are not PARTIAL_KPIS), so they match the pull-request screen's exact figures.
 */
const SCOPED_INSIGHTS: ReadonlySet<InsightId> = new Set<InsightId>(['peak_month', 'busiest_week', 'weekend_share', 'night_work', 'streak', 'polyglot', 'top_language', 'top_repo', 'top_provider', 'new_repos', 'yoy']);
/** Insights whose sentence opens with a month, language or repository name, which keeps its case once scoped. */
const PROPER_NOUN_START: ReadonlySet<InsightId> = new Set<InsightId>(['peak_month', 'top_language', 'top_repo']);
const VOLUME_CAPTION: ReadonlySet<InsightId> = new Set<InsightId>(['peak_month', 'busiest_week', 'streak', 'review_balance', 'fast_merges', 'new_repos', 'yoy']);

const YOY_LABELS: Readonly<Record<string, string>> = { commits: 'Commits', active_days: 'Active days', prs_merged: 'Merged pull requests', reviews_given: 'Reviews given' };

interface Ctx {
  input: AnalyticsInput;
  params: AnalyticsParams;
  build: WrappedBuildContext;
  r: AnalyticsResult;
  s: StorySignals;
  selected: ConnectionInfo[];
  gap: boolean;
  quiet: boolean;
  insights: Map<InsightId, InsightText>;
  periodWord: string;
}

// ---------- formatting ----------

/** Whether commit hours are withheld (most commit times are of unknown date kind); the busiest-day screen and the night_work insight share this one predicate. */
export function hoursHidden(s: StorySignals): boolean {
  return s.unknownDateKindShare > WRAPPED_THRESHOLDS.hiddenShare;
}

function pct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

function ratio(x: number): string {
  return `${formatNumber(Math.round(x * 10) / 10)}×`;
}

function monthName(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month;
}

function monthLabel(month: string): string {
  return `${monthName(month)} ${month.slice(0, 4)}`;
}

function dateLabel(date: string): string {
  return `${monthName(date)} ${Number(date.slice(8, 10))}, ${date.slice(0, 4)}`;
}

function duration(hours: number): string {
  if (hours < 1) {
    const m = Math.max(1, Math.round(hours * 60));
    return `${m} minute${m === 1 ? '' : 's'}`;
  }
  if (hours < 48) {
    const h = Math.round(hours * 10) / 10;
    return `${formatNumber(h)} hour${h === 1 ? '' : 's'}`;
  }
  const d = Math.round((hours / 24) * 10) / 10;
  return `${formatNumber(d)} days`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatNumber(n)} ${n === 1 ? one : many}`;
}

/** "N commits" for a value, "at least N commits" for a lower bound; null when the figure carries no number. */
function countText(f: WrappedFigure, one: string, many = `${one}s`): string | null {
  if (f.kind === 'value') return plural(f.value, one, many);
  if (f.kind === 'lower_bound') return `at least ${plural(f.value, one, many)}`;
  return null;
}

/** A count for a sentence that must always say something: the number, "at least N", or why there is none. */
function countClause(f: WrappedFigure, one: string, many = `${one}s`): string {
  return countText(f, one, many) ?? `${many} ${f.kind === 'not_collected' ? 'not collected yet' : 'not available'}`;
}

/** "a, b and c". */
function listText(parts: readonly string[]): string {
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function sentenceCase(t: string): string {
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter((p) => p !== '');
  const letters = parts.slice(0, 2).map((p) => [...p][0]?.toUpperCase() ?? '');
  return letters.join('') || '?';
}

function epochToDate(n: number): string {
  return new Date(n * 86_400_000).toISOString().slice(0, 10);
}

// ---------- figures ----------

function availableOr<T>(a: Availability<T>, fallback: T): T {
  return a.status === 'available' ? a.value : fallback;
}

function map<T, U>(a: Availability<T>, fn: (v: T) => U): Availability<U> {
  return a.status === 'available' ? { status: 'available', value: fn(a.value) } : a;
}

function unsupportedBy(c: Ctx, cap: CapabilityKey, connections?: readonly string[]): { providerIds: string[]; caveat: string } {
  const providerIds: string[] = [];
  let caveat: string | null = null;
  for (const conn of c.selected) {
    if (connections !== undefined && !connections.includes(conn.connectionId)) continue;
    const state = c.input.capabilities[conn.connectionId]?.states[cap];
    if (state !== undefined && state.support !== 'unavailable') continue;
    if (!providerIds.includes(conn.providerId)) providerIds.push(conn.providerId);
    if (caveat === null) caveat = state?.display.caveat ?? null;
  }
  return { providerIds: providerIds.sort(), caveat: caveat ?? 'The connected accounts do not provide this data.' };
}

/**
 * A count as a figure; `lowerBound` marks a count that is a lower bound (callers decide: a partial count while coverage
 * has gaps, or a streak that may be longer), and `note` says why.
 */
function figure(c: Ctx, a: Availability<number>, cap: CapabilityKey, lowerBound: boolean, connections?: readonly string[], note: string = LOWER_BOUND_NOTE): WrappedFigure {
  if (a.status === 'available') {
    if (lowerBound && a.value > 0) return { kind: 'lower_bound', value: a.value, display: `≥ ${formatNumber(a.value)}`, note };
    return { kind: 'value', value: a.value, display: formatNumber(a.value) };
  }
  if (a.status === 'not_collected') {
    const reason = a.reason ?? 'not_synced_yet';
    const cta = notCollectedCta(reason);
    return { kind: 'not_collected', display: cta.label, reason, cta };
  }
  if (a.reason === 'zero_denominator') return { kind: 'value', value: 0, display: '0' };
  if (a.reason === 'identity_unresolved') return { kind: 'unavailable', display: 'Not available', caveat: IDENTITY_CAVEAT, providerIds: [] };
  const { providerIds, caveat } = unsupportedBy(c, cap, connections);
  return { kind: 'unavailable', display: 'Not available', caveat, providerIds };
}

function kpiFigure(c: Ctx, id: KpiId): WrappedFigure {
  const r = c.r;
  const values: Record<KpiId, Availability<number>> = {
    commits: map(r.commits.total, (m) => m.value),
    active_days: r.activity.activeDays,
    current_streak: map(r.activity.currentStreak, (x) => x.length),
    longest_streak: map(r.activity.longestStreak, (x) => x.length),
    active_repos: r.repos.active,
    prs_merged: r.pullRequests.merged,
    reviews_given: r.reviews.prsReviewed,
    lines_changed: linesChanged(r),
  };
  // One rule with the streak screen and the share card: the longest streak follows streakMayBeLonger, not the gap.
  return figure(c, values[id], KPI_CAPABILITY[id], kpiIsLowerBound(id, c.s, c.gap), undefined, id === 'longest_streak' ? STREAK_MAY_BE_LONGER : LOWER_BOUND_NOTE);
}

function linesChanged(r: AnalyticsResult): Availability<number> {
  const a = r.lines.added;
  const d = r.lines.deleted;
  if (a.status !== 'available') return a;
  if (d.status !== 'available') return d;
  return { status: 'available', value: a.value.value + d.value.value };
}

/** True when `a` failed for a reason other than "nothing to divide by" (an empty but supported metric). */
function failed(a: Availability<unknown>): boolean {
  return a.status !== 'available' && !(a.status === 'unavailable' && a.reason === 'zero_denominator');
}

// ---------- insights ----------

/**
 * A time-of-day share. Its denominator is the commits with an author time (only those carry a real hour), so the
 * sentence names that basis whenever some counted commits have no author time.
 */
function hourShareText(c: Ctx, share: number, window: string): string {
  const basis = c.s.commitsWithAuthorTime < c.s.totalCommits ? 'of your commits with a recorded author time' : 'of your commits';
  return `${pct(share)} ${basis} were made between ${window}.`;
}

/** The Polyglot sentence (insight and archetype line): languages are an activity-weighted repository mix, not code written. */
function polyglotText(languages: number): string {
  return `You worked across ${plural(languages, 'language')}, each at least 5% of your activity-weighted repository mix.`;
}

function insightText(c: Ctx, i: Insight): InsightText {
  const r = c.r;
  const text = ((): string => {
    switch (i.id) {
      case 'peak_month':
        return `${monthName(`${i.year}-${String(i.month).padStart(2, '0')}`)} was your peak month: ${plural(i.n, 'commit')}, ${ratio(i.ratioToMedian)} a typical active month.`;
      case 'busiest_week':
        return `Your busiest week, ${dateLabel(epochToDate(i.startEpochDay))} to ${dateLabel(epochToDate(i.endEpochDay))}, had ${plural(i.n, 'commit')}, ${ratio(i.ratioToMedian)} a typical week.`;
      case 'weekend_share':
        return `${pct(i.share)} of your commits landed on a weekend.`;
      case 'night_work':
        return hourShareText(c, i.share, '22:00 and 04:00');
      case 'streak': {
        // The same qualifier as the glance tile, the streak screen and the card: "at least" only when the streak may be longer.
        const lead = kpiIsLowerBound('longest_streak', c.s, c.gap) ? `You kept a streak of at least ${plural(i.days, 'day')}` : `You kept a ${i.days}-day streak`;
        return `${lead} from ${dateLabel(epochToDate(i.startEpochDay))} to ${dateLabel(epochToDate(i.endEpochDay))}${i.continuesFromPreviousPeriod === 1 ? ', carried over from the previous period' : ''}.`;
      }
      case 'review_balance':
        return `You reviewed ${plural(i.reviews, 'pull request')} and opened ${formatNumber(i.authored)}.`;
      case 'fast_merges':
        return `${plural(i.merged, 'pull request')} merged, with a median of ${duration(i.medianHours)} from open to merge.`;
      case 'polyglot':
        return polyglotText(i.languages);
      case 'top_language': {
        // The share is of activity weighted by each repository's language mix (unknown-language activity included in
        // the total), never of code written: the same raw basis as the languages screen rows.
        // The percent is the languages screen row's (largest remainder), so the sentence and the row never disagree. It
        // ranks only over detected languages ("most common detected"), never over the whole mix (unknown-language activity
        // can be larger), and only when it strictly leads the next language row (share and printed percent); on a tie or in a
        // quiet year it does not rank.
        const shares = r.languages.status === 'available' ? r.languages.value.value.shares : [];
        const lang = shares[i.languageIndex]?.language ?? 'One language';
        const named = wrappedLanguageRows(shares).filter((x) => x.kind === 'language');
        const row = named.find((x) => x.name === lang);
        const percent = row === undefined ? pct(i.share) : `${row.percent}%`;
        const second = named.find((x) => x.name !== lang);
        const leads = row !== undefined && named[0]?.name === lang && (second === undefined || (row.share > second.share && row.percent > second.percent));
        return leads && !c.quiet
          ? `${lang} was your most common detected language (${percent} of activity).`
          : `${lang} made up ${percent} of activity in your repositories' language mix.`;
      }
      case 'top_repo': {
        const top = availableOr(r.repos.top, []);
        return `${top[i.lineageIndex]?.label ?? 'One repository'} received ${pct(i.share)} of your commits.`;
      }
      case 'top_provider':
        // A share of commits (the slide's overlap bar and the share card's provider band count commits too).
        // Its basis is distinct commits (the commits total); the card's band splits per-host commit counts. With no commit
        // seen on two hosts the two are the same number, and percentViaPermille rounds it exactly as the card does.
        return i.share > 0.5 ? `Most of your commits (${percentViaPermille(i.share)}%) were on {provider}.` : `The largest share of your commits (${percentViaPermille(i.share)}%) was on {provider}.`;
      case 'new_repos':
        return `You started work in ${plural(i.count, 'new repository', 'new repositories')}.`;
      case 'yoy': {
        const m = availableOr(map(r.yoy, (y) => y.metrics), [])[i.metricIndex];
        const label = YOY_LABELS[m?.metric ?? ''] ?? 'Activity';
        // The comparison window is analytics' previousWindow: the previous year, the previous month, or the equal-length
        // range before a custom period.
        const prev = c.periodWord === 'month' ? 'the previous month' : c.periodWord === 'year' ? 'the previous year' : 'the previous period';
        return `${label} ${i.deltaRatio >= 0 ? 'rose' : 'fell'} ${pct(Math.abs(i.deltaRatio))} compared with ${prev} (${formatNumber(i.previous)} to ${formatNumber(i.current)}).`;
      }
    }
  })();
  const out: InsightText = { id: i.id, text: SCOPED_INSIGHTS.has(i.id) ? scoped(c, text, PROPER_NOUN_START.has(i.id)) : text, volumeCaption: VOLUME_CAPTION.has(i.id) };
  if (i.id === 'top_provider') {
    const p = availableOr(r.commits.byProvider, [])[i.providerIndex];
    if (p !== undefined) out.providerId = p.providerId;
  }
  return out;
}

function pick(c: Ctx, ...ids: InsightId[]): InsightText[] {
  return ids.flatMap((id) => {
    const t = c.insights.get(id);
    return t === undefined ? [] : [t];
  });
}

// ---------- screens ----------

type Built = { skip: WrappedSkipReason; detail?: string } | { screen: Omit<WrappedScreen, 'index' | 'about' | 'notes'> & { notes?: string[] } };

function skip(reason: WrappedSkipReason, detail?: string): Built {
  return detail === undefined ? { skip: reason } : { skip: reason, detail };
}

function show<S extends Omit<WrappedScreen, 'index' | 'about' | 'notes'>>(screen: S & { notes?: string[] }): Built {
  return { screen };
}

function heatmap(c: Ctx): { date: string; level: 0 | 1 | 2 | 3 | 4 }[] {
  return periodHeatmap(c.r);
}

/** One level (0-4) per day of the period up to its end so far: the heatmap of the streak and summary screens. */
export function periodHeatmap(r: AnalyticsResult): { date: string; level: 0 | 1 | 2 | 3 | 4 }[] {
  const { start, periodEnd } = r.period;
  const daily = new Map<string, number>(r.activity.daily.map((d) => [d.date, d.events]));
  const inRange = [...daily].filter(([d]) => d >= start && d < periodEnd).map(([, n]) => n);
  const level = levelFn(inRange);
  const out: { date: string; level: 0 | 1 | 2 | 3 | 4 }[] = [];
  for (let d: CivilDate = start; d < periodEnd; d = addDays(d, 1)) out.push({ date: d, level: level(daily.get(d) ?? 0) });
  return out;
}

function welcome(c: Ctx, coverageNote: string | null): Built {
  const label = periodLabel(c.params.period);
  const heading = c.build.kind === 'wrapped' ? `${c.build.displayName}'s ${label} Wrapped` : `${c.build.displayName}'s ${label}`;
  const providerIds = [...new Set(c.selected.map((x) => x.providerId as string))].sort();
  return show({
    id: 'welcome',
    title: c.build.kind === 'wrapped' ? `Your ${label} in code` : `Your month in code: ${label}`,
    ariaSummary: `${heading}. ${c.build.scopeLabel}.${coverageNote === null ? '' : ` ${coverageNote}.`}`,
    heading,
    initials: initials(c.build.displayName),
    scopeLabel: c.build.scopeLabel,
    providerIds,
    coverageNote,
  });
}

function totalActivity(c: Ctx): Built {
  // Always shown when the Wrapped is ready (P5 section B): a period without activity shows real zeros, and data the
  // accounts do not provide shows as unavailable figures.
  const r = c.r;
  const authored = availableOr(r.pullRequests.authored, 0);
  const commits = kpiFigure(c, 'commits');
  const activeDays = kpiFigure(c, 'active_days');
  const prsOpened = figure(c, r.pullRequests.authored, 'pullRequests', false);
  const reviews = figure(c, r.reviews.prsReviewed, 'reviews', false);
  const commitsMissing = failed(r.commits.total) && !failed(r.pullRequests.authored);
  return show({
    id: 'total_activity',
    title: `Your ${c.periodWord} in numbers`,
    ariaSummary: activitySentences([
      { figure: commits, one: 'commit', name: 'commits' },
      { figure: activeDays, one: 'active day', name: 'active days' },
      { figure: prsOpened, one: 'pull request', suffix: ' opened', name: 'pull requests opened' },
      { figure: reviews, one: 'review', suffix: ' given', name: 'reviews given' },
    ]),
    lead: commitsMissing || (c.s.totalCommits === 0 && authored > 0) ? 'pull_requests' : 'commits',
    commits,
    activeDays,
    prsOpened,
    reviews,
  });
}

export interface ActivityItem {
  figure: WrappedFigure;
  one: string;
  suffix?: string;
  /** Plural noun phrase for "… are not available." */
  name: string;
}

/**
 * The total-activity summary: one sentence with the figures that have a number ("1,234 commits, 87 active days and 12
 * pull requests opened."), then one sentence per group of figures without one ("Reviews given are not collected
 * yet."). Every name is a plural noun phrase, so the verb is always "are".
 */
export function activitySentences(items: readonly ActivityItem[]): string {
  const shown: string[] = [];
  const unavailable: string[] = [];
  const notCollected: string[] = [];
  for (const it of items) {
    const t = countText(it.figure, it.one);
    if (t !== null) shown.push(`${t}${it.suffix ?? ''}`);
    else if (it.figure.kind === 'not_collected') notCollected.push(it.name);
    else unavailable.push(it.name);
  }
  const out = [shown.length > 0 ? `${sentenceCase(listText(shown))}.` : 'No activity figures are available.'];
  if (unavailable.length > 0) out.push(`${sentenceCase(listText(unavailable))} are not available.`);
  if (notCollected.length > 0) out.push(`${sentenceCase(listText(notCollected))} are not collected yet.`);
  return out.join(' ');
}

function busiestMonth(c: Ctx): Built {
  const r = c.r;
  const T = WRAPPED_THRESHOLDS;
  if (failed(r.commits.byMonth) || failed(r.activity.busiestMonth)) return skip('capability_unavailable');
  const peak = availableOr(r.activity.busiestMonth, null);
  if (c.s.totalCommits === 0) return skip('no_activity');
  if (monthsIn(c.params.period.start, c.params.period.endExclusive).length < 2) return skip('period_too_short');
  if (peak === null) return skip('no_activity');
  if (r.coverage.blocking) return skip('coverage_blocking');
  if (c.quiet || c.s.totalCommits < T.busiestMonthMinTotal || c.s.activeMonths < T.busiestMonthMinActiveMonths) return skip('below_threshold');
  const count = figure(c, { status: 'available', value: peak.count }, 'commits', c.gap);
  const months = availableOr(r.commits.byMonth, []);
  // Every month with the peak count is a busiest month: a tie never names one of them as "more than any other".
  const tied = months.filter((m) => m.count === peak.count).map((m) => m.month);
  const peaks = new Set(tied.length > 0 ? tied : [peak.month]);
  const tie = peaks.size >= 2;
  const ordered = [...peaks].sort();
  return show({
    id: 'busiest_month',
    title: tie ? `${listText(ordered.map(monthName))} tied as your busiest months` : `${monthName(peak.month)} was your busiest month`,
    ariaSummary: tie
      ? `${listText(ordered.map(monthLabel))} each had ${countClause(count, 'commit')}; no month had more.`
      : `${monthLabel(peak.month)} had ${countClause(count, 'commit')}, more than any other month.`,
    monthLabel: tie ? listText(ordered.map(monthLabel)) : monthLabel(peak.month),
    count,
    bars: months.map((m) => ({ month: m.month, label: monthName(m.month).slice(0, 3), value: m.count, peak: peaks.has(m.month) })),
    insight: pick(c, 'peak_month')[0] ?? null,
  });
}

function busiestDay(c: Ctx): Built {
  const r = c.r;
  if (failed(r.commits.byWeekdayNormalized) || failed(r.activity.busiestDay)) return skip('capability_unavailable');
  const day = availableOr(r.activity.busiestDay, null);
  if (c.s.totalCommits === 0 || day === null) return skip('no_activity');
  if (r.coverage.blocking) return skip('coverage_blocking');
  if (c.quiet || c.s.activeDays < WRAPPED_THRESHOLDS.busiestDayMinActiveDays) return skip('below_threshold');
  const order = [0, 1, 2, 3, 4, 5, 6].map((i) => (i + c.params.weekStartsOn) % 7);
  const byWeekday = new Map(availableOr(r.commits.byWeekdayNormalized, []).map((w) => [w.weekday, w.count]));
  const hidden = hoursHidden(c.s);
  const byHour = availableOr(r.commits.byHour, null);
  const hours = hidden || byHour === null ? null : byHour.map((value, hour) => ({ hour, value }));
  const count = figure(c, { status: 'available', value: day.count }, 'commits', c.gap);
  return show({
    id: 'busiest_day',
    title: 'Your busiest day',
    ariaSummary: `${dateLabel(day.date)} had ${countClause(count, 'commit')}.`,
    dateLabel: dateLabel(day.date),
    count,
    weekdays: order.map((weekday) => ({ weekday, label: WEEKDAY_NAMES[weekday] ?? String(weekday), value: byWeekday.get(weekday) ?? 0 })),
    hours,
    hoursHiddenReason: hidden ? HOURS_HIDDEN : byHour === null ? 'Commit hours are not available.' : null,
    insights: pick(c, 'weekend_share', ...(hidden ? [] : (['night_work'] as InsightId[]))),
  });
}

function longestStreak(c: Ctx, hm: { date: string; level: 0 | 1 | 2 | 3 | 4 }[]): Built {
  const r = c.r;
  if (failed(r.activity.longestStreak)) return skip('capability_unavailable');
  const st = availableOr(r.activity.longestStreak, null);
  if (st === null || st.length === 0 || st.start === null || st.end === null) return skip('no_activity');
  if (c.quiet || st.length < WRAPPED_THRESHOLDS.streakMinDays) return skip('below_threshold');
  const cur = availableOr(r.activity.currentStreak, null);
  const mayBeLonger = c.s.streakMayBeLonger;
  return show({
    id: 'longest_streak',
    title: `A ${st.length}-day streak`,
    ariaSummary: `Your longest streak was ${st.length} days, from ${dateLabel(st.start)} to ${dateLabel(st.end)}.${mayBeLonger ? ` ${STREAK_MAY_BE_LONGER}` : ''}`,
    days: st.length,
    startLabel: dateLabel(st.start),
    endLabel: dateLabel(st.end),
    continuesFromPreviousPeriod: st.continuesFromPreviousPeriod,
    mayBeLonger,
    current: cur !== null && cur.length > 0 && cur.start !== null ? { days: cur.length, startLabel: dateLabel(cur.start) } : null,
    heatmap: hm,
    insight: pick(c, 'streak')[0] ?? null,
    notes: mayBeLonger ? [STREAK_MAY_BE_LONGER] : [],
  });
}

function topRepos(c: Ctx): Built {
  const r = c.r;
  if (failed(r.repos.top)) return skip('capability_unavailable');
  const top = availableOr(r.repos.top, []).filter((l) => l.commits > 0).slice(0, WRAPPED_THRESHOLDS.maxTopRepos);
  if (top.length === 0 || c.s.totalCommits === 0) return skip('no_activity');
  const single = top.length === 1;
  const repos = top.map((l) => ({ label: l.label, commits: figure(c, { status: 'available', value: l.commits }, 'commits', c.gap), share: l.commits / c.s.totalCommits }));
  return show({
    id: 'top_repos',
    variant: single ? 'single' : 'list',
    title: c.quiet || single ? 'Where you worked' : 'Your top repositories',
    ariaSummary: `Where you worked: ${repos.map((x) => `${x.label} with ${countClause(x.commits, 'commit')}`).join(', ')}.`,
    repos: repos.map(({ label, commits, share }) => ({ label, commits, share })),
    insight: pick(c, 'top_repo')[0] ?? null,
  });
}

export interface WrappedLanguageRow {
  name: string;
  share: number;
  percent: number;
  kind: 'language' | 'other' | 'unknown';
}

/**
 * The languages screen rows, on the raw analytics basis (shares of activity weighted by each repository's language mix,
 * with activity in repositories without language data in the total, as the dashboard total and the share card use):
 * the top LANGUAGE_TOP_N named languages, then the rest folded into 'Other languages', then OTHER_NONE as 'Unknown
 * language', last. Percents are whole numbers summing to exactly 100 (largest remainder over every row); a row that
 * rounds to 0% is dropped, except the unknown row, which stays while its share is above 0 (its percent can be 0).
 */
export function wrappedLanguageRows(shares: ReadonlyArray<{ language: string; share: number }>): WrappedLanguageRow[] {
  const unknown = shares.filter((x) => x.language === OTHER_NONE).reduce((a, x) => a + Math.max(0, x.share), 0);
  const named = shares
    .filter((x) => x.language !== OTHER_NONE && x.share > 0)
    .sort((a, b) => b.share - a.share || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));
  const rest = named.slice(LANGUAGE_TOP_N).reduce((a, x) => a + x.share, 0);
  const rows: Omit<WrappedLanguageRow, 'percent'>[] = [
    ...named.slice(0, LANGUAGE_TOP_N).map((x) => ({ name: x.language, share: x.share, kind: 'language' as const })),
    ...(rest > 0 ? [{ name: OTHER_LANGUAGES_LABEL, share: rest, kind: 'other' as const }] : []),
    ...(unknown > 0 ? [{ name: UNKNOWN_LANGUAGE_LABEL, share: unknown, kind: 'unknown' as const }] : []),
  ];
  const percents = largestRemainder(rows.map((x) => x.share), 100);
  return rows.map((x, i) => ({ ...x, percent: percents[i] ?? 0 })).filter((x) => x.percent > 0 || x.kind === 'unknown');
}

function languages(c: Ctx): Built {
  const l = c.r.languages;
  if (l.status === 'not_collected' || failed(l)) return skip('capability_unavailable');
  if (l.status !== 'available' || l.value.coverage.total === 0 || l.value.value.shares.length === 0) return skip('no_activity');
  if (l.value.coverage.available / l.value.coverage.total < WRAPPED_THRESHOLDS.languagesMinCoverage) return skip('capability_unavailable');
  const shares = l.value.value.shares;
  if (!shares.some((x) => x.language !== OTHER_NONE && x.share > 0)) return skip('below_threshold', 'Your repositories report no language data yet.');
  const m = l.value.value;
  const rows = wrappedLanguageRows(shares);
  const hasUnknown = rows.some((x) => x.kind === 'unknown');
  return show({
    id: 'languages',
    title: 'Your languages',
    ariaSummary: `Your repositories' language mix: ${rows.map((x) => `${x.name} ${x.percent > 0 ? `${x.percent}%` : 'under 1%'}`).join(', ')}.${m.approximate ? ' Shares are approximate.' : ''}`,
    languages: rows.map((x) => ({ name: x.name, share: x.share, percent: x.percent, kind: x.kind })),
    caption: m.caption,
    approximate: m.approximate,
    basisNote: m.approximate ? APPROXIMATE_NOTE : null,
    insights: pick(c, 'polyglot', 'top_language'),
    notes: hasUnknown ? [UNKNOWN_LANGUAGE_NOTE] : [],
  });
}

function pullRequests(c: Ctx): Built {
  const pr = c.r.pullRequests;
  if (failed(pr.authored)) return skip('capability_unavailable');
  if (availableOr(pr.authored, 0) === 0 && availableOr(pr.merged, 0) === 0) return skip('no_pull_requests');
  const opened = figure(c, pr.authored, 'pullRequests', false);
  const merged = figure(c, pr.merged, 'pullRequests', false);
  const lifetimeHidden = c.s.prMergedAtUnknownShare > WRAPPED_THRESHOLDS.hiddenShare;
  const median = availableOr(pr.lifetimeMedianHours, null);
  const medianTimeToMerge = lifetimeHidden || median === null ? null : duration(median);
  const b = c.s.biggestPr;
  return show({
    id: 'pull_requests',
    title: 'Your pull requests',
    ariaSummary: `You opened ${countClause(opened, 'pull request')}${mergedClause(merged)}.${medianTimeToMerge === null ? '' : ` Median time to merge: ${medianTimeToMerge}.`}`,
    opened,
    merged,
    medianTimeToMerge,
    lifetimeHiddenReason: lifetimeHidden ? LIFETIME_HIDDEN : null,
    biggest: b === null ? null : { label: `${b.repositoryFullName}#${b.number}`, measure: b.measure, value: b.value },
    insights: pick(c, 'review_balance', 'fast_merges'),
  });
}

function mergedClause(f: WrappedFigure): string {
  if (f.kind === 'value') return ` and merged ${formatNumber(f.value)}`;
  if (f.kind === 'lower_bound') return ` and merged at least ${formatNumber(f.value)}`;
  return `; merged pull requests are ${f.kind === 'not_collected' ? 'not collected yet' : 'not available'}`;
}

function providers(c: Ctx): Built {
  if (c.s.providersWithActivity < 2) return skip('single_provider');
  const rows = c.s.perProvider.map((p) => {
    const footnotes: string[] = [];
    const commits = figure(c, p.commits, 'commits', c.gap, p.connectionIds);
    const prs = figure(c, p.prsOpened, 'pullRequests', false, p.connectionIds);
    const reviews = figure(c, p.reviews, 'reviews', false, p.connectionIds);
    if (prs.kind === 'unavailable') footnotes.push('Pull requests are not available from this account.');
    if (reviews.kind === 'unavailable') footnotes.push('Reviews are not available from this account.');
    return { providerId: p.providerId as string, commits, prs, reviews, footnotes };
  });
  const venn = availableOr(c.r.commits.venn, []).map((v) => ({ providerIds: v.providers.map((x: ProviderId) => x as string), commits: v.count }));
  // Under a gap a group count is no lower bound: an "only on X" group shrinks when a missing copy of one of its commits
  // arrives from another account. The counts are scoped to the collected data instead, in a line shown with them.
  const vennNote = c.gap && venn.length > 0 ? VENN_SCOPED : null;
  return show({
    id: 'providers',
    title: 'Where your work happened',
    ariaSummary: `Your work spanned ${c.s.providersWithActivity} kinds of account.${venn.some((v) => v.providerIds.length > 1) ? ' Some commits appear in more than one.' : ''}${vennNote === null ? '' : ` ${vennNote}`}`,
    providers: rows,
    venn,
    vennNote,
    insight: pick(c, 'top_provider')[0] ?? null,
  });
}

function metricValue(e: RuleEvaluation | undefined, key: string): number {
  return e?.metrics.find((m) => m.key === key)?.value ?? 0;
}

const COLLECTED_SCOPE = 'In the data that could be collected, ';

/** A share or ratio sentence: scoped to the collected data while coverage has gaps (it is no lower bound). */
function scoped(c: Ctx, sentence: string, keepCase = false): string {
  if (!c.gap) return sentence;
  return keepCase ? `${COLLECTED_SCOPE}${sentence}` : `${COLLECTED_SCOPE}${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
}

/** A partial count (commits, days, repositories) as a figure, so it becomes "at least N" under coverage gaps. */
function partialCount(c: Ctx, n: number): WrappedFigure {
  return figure(c, { status: 'available', value: n }, 'commits', c.gap);
}

/**
 * The archetype's "because" line. Every number comes from a figure or an evaluation metric: counts that coverage gaps
 * can only undercount read "at least N", shares and ratios are scoped to the collected data, and a count the accounts
 * do not provide is left out rather than shown as 0.
 */
function because(c: Ctx, id: ArchetypeChoice, a: ArchetypeResult): string {
  const e = a.evaluations.find((x) => x.id === id);
  const s = c.s;
  switch (id) {
    case 'reviewer':
      return `You reviewed ${plural(metricValue(e, 'reviews_given'), 'pull request')} and opened ${formatNumber(metricValue(e, 'prs_authored'))}.`;
    case 'streak_keeper': {
      // The same qualifier as the glance tile and the streak screen: "at least" only when the streak may be longer.
      const streak = figure(c, { status: 'available', value: metricValue(e, 'longest_streak') }, 'commits', kpiIsLowerBound('longest_streak', c.s, c.gap), undefined, STREAK_MAY_BE_LONGER);
      const days = countText(kpiFigure(c, 'active_days'), 'active day');
      const lead = streak.kind === 'lower_bound' ? `You kept a streak of ${countText(streak, 'day')}` : `You kept a ${metricValue(e, 'longest_streak')}-day streak`;
      return `${lead}${days === null ? '' : ` across ${days}`}.`;
    }
    case 'night_owl':
      return scoped(c, hourShareText(c, s.commitsWithAuthorTime === 0 ? 0 : s.nightCommits / s.commitsWithAuthorTime, '22:00 and 04:00'));
    case 'early_bird':
      return scoped(c, hourShareText(c, s.commitsWithAuthorTime === 0 ? 0 : s.earlyCommits / s.commitsWithAuthorTime, '05:00 and 09:00'));
    case 'weekend_warrior':
      return scoped(c, `${formatNumber(s.weekendActiveDays)} of your ${plural(metricValue(e, 'active_days'), 'active day')} fell on a weekend.`);
    case 'shipper': {
      const median = s.prMergedAtUnknownShare > WRAPPED_THRESHOLDS.hiddenShare ? null : availableOr(c.r.pullRequests.lifetimeMedianHours, null);
      return `${plural(metricValue(e, 'prs_merged'), 'pull request')} merged${median === null ? '' : `, with a median of ${duration(median)} to merge`}.`;
    }
    case 'polyglot':
      // A count with a share threshold: a gap could both add languages and change the shares, so it is scoped.
      return scoped(c, polyglotText(metricValue(e, 'languages_at_5pct')));
    case 'deep_diver':
      return scoped(c, `${pct(metricValue(e, 'top_lineage_share'))} of your commits went to ${availableOr(c.r.repos.top, [])[0]?.label ?? 'one repository'}.`);
    case 'explorer':
      return `You made at least 3 commits in each of ${countText(partialCount(c, metricValue(e, 'lineages_with_3_commits')), 'repository', 'repositories')}.`;
    case 'sprinter':
      return scoped(c, `${pct(metricValue(e, 'top_four_weeks_share'))} of your commits came in just four weeks.`);
    case 'steady_builder':
      return scoped(c, `You committed in ${formatNumber(s.activeWeeks)} of ${plural(metricValue(e, 'elapsed_weeks'), 'week')}.`);
    case 'builder':
      return builderBecause(c, a);
  }
}

function builderBecause(c: Ctx, a: ArchetypeResult): string {
  const commits = countText(kpiFigure(c, 'commits'), 'commit');
  const days = countText(kpiFigure(c, 'active_days'), 'active day');
  const made = commits !== null ? `You made ${commits}${days === null ? '' : ` on ${days}`}` : days !== null ? `You were active on ${days}` : null;
  switch (a.fallbackReason) {
    case 'no_rule_matched':
      return made === null ? 'No one pattern stood out in your activity.' : `${made} without one pattern standing out.`;
    case 'coverage_blocking':
      return made === null ? 'Some repositories could not be read.' : `${made}, but some repositories could not be read.`;
    default:
      return made === null ? 'Many archetype rules need more data than this to decide.' : `${made}; many archetype rules need more data than that to decide.`;
  }
}

function archetypeCard(c: Ctx, a: ArchetypeResult): ArchetypeCard {
  const fallbackNote =
    a.chosen !== 'builder'
      ? null
      : a.fallbackReason === 'no_rule_matched'
        ? 'No archetype rule matched your activity.'
        : a.fallbackReason === 'coverage_blocking'
          ? 'Some data could not be collected, so a specific archetype could not be chosen.'
          : 'Not enough data for a specific archetype.';
  return {
    id: a.chosen,
    name: ARCHETYPE_NAMES[a.chosen],
    because: because(c, a.chosen, a),
    fallbackNote,
    runnersUp: a.runnersUp.map((id) => ({ id, name: ARCHETYPE_NAMES[id], because: because(c, id, a) })),
    evaluations: a.evaluations.map((e) => ({
      id: e.id,
      name: ARCHETYPE_NAMES[e.id],
      status: e.status,
      metrics: e.metrics.map((m) => ({ key: m.key, value: m.value, threshold: m.threshold, comparator: m.comparator })),
    })),
  };
}

function archetype(c: Ctx, card: ArchetypeCard): Built {
  const article = /^[AEIOU]/.test(card.name) ? 'an' : 'a';
  return show({
    id: 'archetype',
    title: `You are ${article} ${card.name}`,
    ariaSummary: `Your archetype: ${card.name}. ${card.because}${card.fallbackNote === null ? '' : ` ${card.fallbackNote}`}`,
    archetype: card,
    notes: card.fallbackNote === null ? [] : [card.fallbackNote],
  });
}

function summary(c: Ctx, card: ArchetypeCard, hm: { date: string; level: 0 | 1 | 2 | 3 | 4 }[]): Built {
  const tiles = KPI_ORDER.map((id) => ({ id, label: KPI_LABELS[id], figure: kpiFigure(c, id) }))
    .filter((t) => t.figure.kind !== 'unavailable' && t.figure.kind !== 'not_collected')
    .slice(0, WRAPPED_THRESHOLDS.maxSummaryTiles);
  const l = c.r.languages;
  const usable = l.status === 'available' && l.value.coverage.total > 0 && l.value.coverage.available / l.value.coverage.total >= WRAPPED_THRESHOLDS.languagesMinCoverage;
  const topLanguage = usable ? (l.value.value.shares.find((x) => x.language !== OTHER_NONE && x.share > 0)?.language ?? null) : null;
  const streak = countText(kpiFigure(c, 'longest_streak'), 'day');
  const facts = [countClause(kpiFigure(c, 'commits'), 'commit'), countClause(kpiFigure(c, 'active_days'), 'active day'), ...(streak === null ? [] : [`a streak of ${streak}`])];
  return show({
    id: 'summary',
    title: `Your ${periodLabel(c.params.period)} at a glance`,
    ariaSummary: `${sentenceCase(listText(facts))}. Archetype: ${card.name}.`,
    tiles,
    heatmap: hm,
    topLanguage,
    archetypeName: card.name,
  });
}

// ---------- entry points ----------

/** True when two or more months share the highest monthly commit count. */
function peakMonthTied(r: AnalyticsResult): boolean {
  const months = availableOr(r.commits.byMonth, []);
  const max = Math.max(0, ...months.map((m) => m.count));
  return max > 0 && months.filter((m) => m.count === max).length >= 2;
}

/**
 * The coverage and quiet-year flags of a story. `gap`: coverage has holes, so partial counts are lower bounds. `quiet`:
 * fewer than the minimum events or active days; an active-day count the accounts do not provide is unknown, not 0, so
 * it cannot make the year quiet.
 */

export function wrappedFlags(r: AnalyticsResult, s: StorySignals): { ratio: number; blocking: boolean; gap: boolean; quiet: boolean } {
  const ratio = r.coverage.ratio.status === 'available' ? r.coverage.ratio.value : 1;
  const blocking = r.coverage.blocking;
  const quiet =
    s.totalCommits + availableOr(r.pullRequests.authored, 0) + availableOr(r.reviews.prsReviewed, 0) < WRAPPED_THRESHOLDS.quietMinEvents ||
    (r.activity.activeDays.status === 'available' && s.activeDays < WRAPPED_THRESHOLDS.quietMinActiveDays);
  return { ratio, blocking, gap: blocking || ratio < 1, quiet };
}

export function buildWrapped(input: AnalyticsInput, params: AnalyticsParams, ctx: WrappedBuildContext): WrappedViewModel {
  const story = computeStory(input, params);
  const r = story.result;
  const s = story.signals;
  const { ratio: ratioValue, blocking, gap, quiet } = wrappedFlags(r, s);
  const end = addDays(params.period.endExclusive, -1);
  const throughDate = r.period.todayTz < end ? r.period.todayTz : end;
  const periodWord = params.period.kind === 'custom' ? 'period' : params.period.kind;
  const c: Ctx = { input, params, build: ctx, r, s, selected: selectedConnections(input, params), gap, quiet, insights: new Map(), periodWord };
  const tiedPeak = peakMonthTied(r);
  for (const i of story.insights) {
    if (quiet && QUIET_DROPPED.has(i.id)) continue;
    // "X was your peak month" would single out one of several months with the same count.
    if (tiedPeak && i.id === 'peak_month') continue;
    if (blocking && BLOCKING_DROPPED.has(i.id)) continue;
    // The busiest-day screen hides the hours (and this insight) when most commit times are of unknown kind; the view
    // model drops it too, so no surface quotes an hour share the screen withholds.
    if (i.id === 'night_work' && hoursHidden(s)) continue;
    c.insights.set(i.id, insightText(c, i));
  }
  const coverageNote = gap ? COVERAGE_NOTE : null;
  const base = {
    schemaVersion: 2 as const,
    kind: ctx.kind,
    period: { start: params.period.start as string, end: end as string, label: periodLabel(params.period), kind: params.period.kind },
    throughDate: throughDate as string,
    quietYear: quiet,
    coverage: { ratio: ratioValue, blocking, note: coverageNote },
  };
  if (input.connections.length === 0 || !hasData(input)) {
    return {
      ...base,
      status: 'no_data',
      noData: {
        title: 'Nothing to wrap yet',
        body: 'Connect an account and run a sync, then come back to see your story.',
        cta: { label: 'Connect a provider', href: '/connections' },
      },
      insights: [],
      yoy: null,
      screens: [],
    };
  }
  const card = archetypeCard(c, story.archetype);
  const hm = heatmap(c);
  const built: Record<WrappedScreenId, () => Built> = {
    welcome: () => welcome(c, coverageNote),
    total_activity: () => totalActivity(c),
    busiest_month: () => busiestMonth(c),
    busiest_day: () => busiestDay(c),
    longest_streak: () => longestStreak(c, hm),
    top_repos: () => topRepos(c),
    languages: () => languages(c),
    pull_requests: () => pullRequests(c),
    providers: () => providers(c),
    archetype: () => archetype(c, card),
    summary: () => summary(c, card, hm),
  };
  const screens = WRAPPED_SCREEN_ORDER.map((id, i): WrappedScreenSlot => {
    const index = i;
    const b = built[id]();
    if ('skip' in b) return { id, index, state: 'skipped', skipReason: b.skip, detail: b.detail ?? SKIP_DETAIL[b.skip] };
    const about: AboutLink = { label: 'How this is counted', href: aboutHref(ABOUT[id]) };
    const screen = { ...b.screen, index, about, notes: b.screen.notes ?? [] } as WrappedScreen;
    return { id, index, state: 'shown', screen };
  });
  return { ...base, status: 'ready', noData: null, insights: [...c.insights.values()], yoy: c.insights.get('yoy') ?? null, screens };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}

/** Stable canonical JSON of the view model (sorted keys, no timestamp): equal stories give equal digests. */
export function wrappedDigest(vm: WrappedViewModel): string {
  return JSON.stringify(canonical(vm));
}
