// Story signals (§10.7, §10.8): the numbers insights and archetypes are decided on. Derived from the same facts,
// window, gate and counted commits as the AnalyticsResult (computeWithFacts), never re-counted from raw input.
import { addDays, available, daysBetween, epochDay, fromEpochDay, type Availability, type CivilDate, type ConnectionId, type ProviderId } from '@odw/domain';
import { addMonths, elapsedWeeks, inRange, localDateOrNull, monthOf, weekdayOf, weekStart } from '../calendar.js';
import type { ComputeState } from '../compute.js';
import { isCounted } from '../facts.js';
import { gated } from '../gates.js';
import { OTHER_NONE } from '../languages.js';
import type { AnalyticsInput, AnalyticsParams } from '../types.js';
import { inWindow, mergedIn, reviewsIn } from '../window.js';
import { ARCHETYPE_THRESHOLDS, EARLY_WINDOW, LANGUAGE_MIN_SHARE, NIGHT_WINDOW } from './thresholds.js';

/** One provider's deduplicated activity in the period (several connections of one provider count once). */
export interface ProviderActivity {
  providerId: ProviderId;
  connectionIds: ConnectionId[];
  commits: Availability<number>;
  prsOpened: Availability<number>;
  /** Distinct reviewed PRs not authored by the developer. */
  reviews: Availability<number>;
}

export interface BiggestPr {
  repositoryFullName: string;
  number: number;
  /** 'lines' when line stats exist for some PR of the period, else 'commits'. */
  measure: 'lines' | 'commits';
  value: number;
}

export interface StorySignals {
  /** Counted commits in the period (= result.commits.total when available). */
  totalCommits: number;
  /** Counted commits whose activity date is an author date. */
  commitsWithAuthorTime: number;
  /** Author-time commits at 22:00-03:59 local. */
  nightCommits: number;
  /** Author-time commits at 05:00-08:59 local. */
  earlyCommits: number;
  weekendCommits: number;
  /** Active days (result.activity.daily, params.activeDayBasis) on a weekend day. */
  weekendActiveDays: number;
  /** Weekend days in [start, periodEnd). */
  weekendDaysElapsed: number;
  /** Days in [start, periodEnd), clipped to params.now. */
  elapsedDays: number;
  activeDays: number;
  /** Weeks (params.weekStartsOn) with at least one counted commit. */
  activeWeeks: number;
  /** Weeks touched by [start, periodEnd), partial weeks included. */
  elapsedWeeks: number;
  activeMonths: number;
  /** Median commits over months with at least one commit (0 when none). */
  medianActiveMonthCommits: number;
  maxWindow7: { start: CivilDate; end: CivilDate; n: number } | null;
  /** Median commits over the rolling 7-day windows that hold at least one commit ([Assumption], as issue 66). */
  medianWindow7: number;
  /** Share of commits in the 4 busiest weeks, weeks clipped to the period. */
  topFourWeeksShare: number;
  lineagesWithAtLeast3: number;
  /** max over lineages(commits) / total commits. */
  topLineageShare: number;
  /** Repositories with language data / repositories with weight; 0 when languages are unavailable. */
  languageCoverage: number;
  /** Named languages (not Other/none) with a share ≥ 5 %. */
  languagesAtOrAbove5pct: number;
  /** More than half of the language weight comes from label-only repositories. */
  labelOnlyMajority: boolean;
  /** unknownDateKindCount / totalCommits (0 when there are no commits). */
  unknownDateKindShare: number;
  newRepos: { decidable: number; active: number; qualifying: number };
  providersWithActivity: number;
  perProvider: ProviderActivity[];
  /** Authored PRs created in the period that merged without a usable date / all merged authored PRs of the period. */
  prMergedAtUnknownShare: number;
  biggestPr: BiggestPr | null;
  /** A non-synced coverage cell of an active repository touches the longest streak, or the run reaches the period
   *  start while the previous period was not collected. */
  streakMayBeLonger: boolean;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Median of a list (average of the middle two); 0 when empty. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

function isNight(hour: number): boolean {
  return hour >= NIGHT_WINDOW.startHour || hour < NIGHT_WINDOW.endHourExclusive;
}

function isEarly(hour: number): boolean {
  return hour >= EARLY_WINDOW.startHour && hour < EARLY_WINDOW.endHourExclusive;
}

function valueOr<T>(a: Availability<T>, fallback: T): T {
  return a.status === 'available' ? a.value : fallback;
}

function rollingWindows(perDay: ReadonlyMap<CivilDate, number>, start: CivilDate, elapsed: number): { max: StorySignals['maxWindow7']; nonZero: number[] } {
  const nonZero: number[] = [];
  if (elapsed <= 0) return { max: null, nonZero };
  const s = epochDay(start);
  const len = Math.min(7, elapsed);
  let max: StorySignals['maxWindow7'] = null;
  for (let first = s; first + len <= s + elapsed; first += 1) {
    let n = 0;
    for (let d = first; d < first + len; d += 1) n += perDay.get(fromEpochDay(d)) ?? 0;
    if (n > 0) nonZero.push(n);
    if (n > 0 && (max === null || n > max.n)) max = { start: fromEpochDay(first), end: fromEpochDay(first + len - 1), n };
  }
  return { max, nonZero };
}

export function computeSignals(state: ComputeState, input: AnalyticsInput, params: AnalyticsParams): StorySignals {
  const { result: r, facts, window: w, counted } = state;
  const total = counted.length;
  const elapsed = daysBetween(w.start, w.periodEnd);
  const weekend = new Set(params.weekendDays);

  let commitsWithAuthorTime = 0;
  let nightCommits = 0;
  let earlyCommits = 0;
  let weekendCommits = 0;
  const perDay = new Map<CivilDate, number>();
  const perWeek = new Map<CivilDate, number>();
  const perMonth = new Map<string, number>();
  for (const c of counted) {
    if (c.commit.activityAtKind === 'author') {
      commitsWithAuthorTime += 1;
      if (isNight(c.hour)) nightCommits += 1;
      if (isEarly(c.hour)) earlyCommits += 1;
    }
    if (weekend.has(weekdayOf(c.date))) weekendCommits += 1;
    perDay.set(c.date, (perDay.get(c.date) ?? 0) + 1);
    const ws = weekStart(c.date, params.weekStartsOn);
    perWeek.set(ws, (perWeek.get(ws) ?? 0) + 1);
    const m = monthOf(c.date);
    perMonth.set(m, (perMonth.get(m) ?? 0) + 1);
  }

  let weekendDaysElapsed = 0;
  for (let d = 0; d < elapsed; d += 1) if (weekend.has(weekdayOf(addDays(w.start, d)))) weekendDaysElapsed += 1;
  const daily = r.activity.daily;
  const weekendActiveDays = daily.filter((d) => weekend.has(weekdayOf(d.date))).length;

  const busiest = valueOr(r.activity.busiestWeek, null);
  const windows = rollingWindows(perDay, w.start, elapsed);
  const maxWindow7 = busiest === null ? windows.max : { start: busiest.start, end: busiest.end, n: busiest.count };
  const weekCounts = [...perWeek.values()].sort((a, b) => b - a);
  const topFour = weekCounts.slice(0, 4).reduce((s, n) => s + n, 0);

  const lineages = valueOr(r.commits.byRepoGroup, []);
  const topLineage = lineages.reduce((m, l) => Math.max(m, l.commits), 0);

  const languages = r.languages.status === 'available' ? r.languages.value : null;
  const languageCoverage = languages === null || languages.coverage.total === 0 ? 0 : languages.coverage.available / languages.coverage.total;

  const providers = providerActivity(state);
  const merged = mergedIn(facts, w);
  const mergedUnknown = facts.prs.filter((p) => p.merged === 'unknown' && inWindow(p.created, w)).length;

  return {
    totalCommits: total,
    commitsWithAuthorTime,
    nightCommits,
    earlyCommits,
    weekendCommits,
    weekendActiveDays,
    weekendDaysElapsed,
    elapsedDays: elapsed,
    activeDays: valueOr(r.activity.activeDays, 0),
    activeWeeks: perWeek.size,
    elapsedWeeks: elapsed === 0 ? 0 : elapsedWeeks(w.start, w.periodEnd, params.weekStartsOn),
    activeMonths: perMonth.size,
    medianActiveMonthCommits: median([...perMonth.values()]),
    maxWindow7,
    medianWindow7: median(windows.nonZero),
    topFourWeeksShare: total === 0 ? 0 : topFour / total,
    lineagesWithAtLeast3: lineages.filter((l) => l.commits >= ARCHETYPE_THRESHOLDS.explorer.minCommitsPerLineage).length,
    topLineageShare: total === 0 ? 0 : topLineage / total,
    languageCoverage,
    languagesAtOrAbove5pct: languages === null ? 0 : languages.value.shares.filter((s) => s.language !== OTHER_NONE && s.share >= LANGUAGE_MIN_SHARE).length,
    labelOnlyMajority: languages !== null && languages.value.basisMix.label > ARCHETYPE_THRESHOLDS.labelOnly.maxLabelShare,
    unknownDateKindShare: total === 0 ? 0 : r.commits.unknownDateKindCount / total,
    newRepos: newRepoSignals(state, input, params),
    providersWithActivity: providers.filter((p) => [p.commits, p.prsOpened, p.reviews].some((a) => valueOr(a, 0) > 0)).length,
    perProvider: providers,
    prMergedAtUnknownShare: merged.length + mergedUnknown === 0 ? 0 : mergedUnknown / (merged.length + mergedUnknown),
    biggestPr: biggestPr(state),
    streakMayBeLonger: streakMayBeLonger(state, input),
  };
}

function providerActivity(state: ComputeState): ProviderActivity[] {
  const { facts, gate, window: w, counted } = state;
  const byProvider = new Map<ProviderId, typeof facts.selection.connections>();
  for (const c of facts.selection.connections) byProvider.set(c.providerId, [...(byProvider.get(c.providerId) ?? []), c]);
  const reviews = reviewsIn(facts, w);
  return [...byProvider]
    .sort(([a], [b]) => cmp(a, b))
    .map(([providerId, conns]) => {
      const ids = new Set<ConnectionId>(conns.map((c) => c.connectionId));
      const touches = (list: readonly ConnectionId[]): boolean => list.some((c) => ids.has(c));
      return {
        providerId,
        connectionIds: [...ids].sort(cmp),
        commits: gated(gate.check('commits', conns), () => available(counted.filter((c) => c.providers.includes(providerId)).length)),
        prsOpened: gated(gate.check('pullRequests', conns), () => available(facts.prs.filter((p) => inWindow(p.created, w) && touches(p.connections)).length)),
        reviews: gated(gate.check('reviews', conns), () =>
          available(new Set(reviews.filter((x) => touches(x.connections)).map((x) => x.review.canonicalPullRequestId)).size),
        ),
      };
    });
}

/**
 * New repositories (issue 68). Per active lineage: decidable when one of its repositories was synced from a month at
 * or before the month of period.start − 1 year (the earliest synced coverage cell stands for the sync rangeStart:
 * cells exist from the rangeStart month on), or when a repository's createdAt falls in the period. It qualifies when a
 * repository was created in the period, or (decidable by rangeStart) when no counted commit or authored PR of the
 * lineage predates the period.
 */
function newRepoSignals(state: ComputeState, input: AnalyticsInput, params: AnalyticsParams): StorySignals['newRepos'] {
  const { result: r, facts, window: w } = state;
  const ranking = r.commits.byRepoGroup.status === 'available' ? r.commits.byRepoGroup.value : [];
  const active = ranking.filter((l) => l.commits > 0 || l.prs > 0);
  const horizon = monthOf(addMonths(w.start, -12));
  const earliestSynced = new Map<string, string>();
  for (const c of input.coverage) {
    if (c.status !== 'synced') continue;
    const cur = earliestSynced.get(c.repositoryId);
    if (cur === undefined || c.month < cur) earliestSynced.set(c.repositoryId, c.month);
  }
  const createdIn = (repositoryId: string): boolean => {
    const at = facts.selection.repo(repositoryId)?.createdAt;
    if (at === undefined) return false;
    const d = localDateOrNull(at, params.timezone);
    return d !== null && inRange(d, w.start, w.endExclusive);
  };
  const before = new Set<string>();
  for (const c of facts.commits) {
    if (!isCounted(c) || c.date >= w.start) continue;
    for (const repo of c.creditedRepos) before.add(facts.selection.lineageOf(repo).id);
  }
  for (const p of facts.prs) if (p.created < w.start) before.add(facts.selection.lineageOf(p.pr.repositoryId).id);
  let decidable = 0;
  let qualifying = 0;
  for (const l of active) {
    const created = l.repositoryIds.some(createdIn);
    const byRange = l.repositoryIds.some((id) => {
      const m = earliestSynced.get(id);
      return m !== undefined && m <= horizon;
    });
    if (!created && !byRange) continue;
    decidable += 1;
    if (created || !before.has(l.lineageId)) qualifying += 1;
  }
  return { decidable, active: active.length, qualifying };
}

function biggestPr(state: ComputeState): BiggestPr | null {
  const { facts, window: w } = state;
  const created = facts.prs.filter((p) => inWindow(p.created, w));
  const lines = (p: (typeof created)[number]): number | null => {
    const a = p.pr.stats.additions;
    const d = p.pr.stats.deletions;
    return a.status === 'available' && d.status === 'available' ? a.value + d.value : null;
  };
  const commits = (p: (typeof created)[number]): number | null => (p.pr.commitCount.status === 'available' ? p.pr.commitCount.value : null);
  const measure: BiggestPr['measure'] | null = created.some((p) => lines(p) !== null) ? 'lines' : created.some((p) => commits(p) !== null) ? 'commits' : null;
  if (measure === null) return null;
  let best: { p: (typeof created)[number]; v: number } | null = null;
  for (const p of created) {
    const v = measure === 'lines' ? lines(p) : commits(p);
    if (v === null) continue;
    if (
      best === null ||
      v > best.v ||
      (v === best.v && (cmp(facts.selection.fullNameOf(p.pr.repositoryId), facts.selection.fullNameOf(best.p.pr.repositoryId)) || p.pr.number - best.p.pr.number) < 0)
    ) {
      best = { p, v };
    }
  }
  if (best === null) return null;
  return { repositoryFullName: facts.selection.fullNameOf(best.p.pr.repositoryId), number: best.p.pr.number, measure, value: best.v };
}

function streakMayBeLonger(state: ComputeState, input: AnalyticsInput): boolean {
  const { result: r, counted, window: w } = state;
  const s = r.activity.longestStreak;
  if (s.status !== 'available' || s.value.start === null || s.value.end === null) return false;
  if (s.value.start === w.start && s.value.previousPeriodDataAvailable.status !== 'available') return true;
  const from = monthOf(addDays(s.value.start, -1));
  const to = monthOf(addDays(s.value.end, 1));
  const repos = new Set<string>();
  for (const c of counted) for (const repo of c.scopedRepos) repos.add(repo);
  return input.coverage.some((c) => c.status !== 'synced' && repos.has(c.repositoryId) && c.month >= from && c.month <= to);
}
