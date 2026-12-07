// computeAnalytics (§10.1-10.6): every dashboard metric for one period, from stored rows and an explicit `now`.
import {
  addDays,
  available,
  daysBetween,
  epochDay,
  fromEpochDay,
  notCollected,
  toLocalDate,
  unavailable,
  type Availability,
  type CivilDate,
  type ConnectionId,
  type InstantUtc,
  type Measured,
  type ProviderId,
  type ReviewState,
} from '@odw/domain';
import { elapsedWeeks, inRange, monthOf, monthsIn, weekdayOccurrences, weekdayOf } from './calendar.js';
import { configHash } from './config-hash.js';
import { coAuthoredCommits } from './co-authored.js';
import { computeCoverage } from './coverage.js';
import { buildFacts, type CommitFact, type Facts } from './facts.js';
import { buildGate, gated, isIdentityUnresolved, type Gate } from './gates.js';
import { computeLanguages, primaryLanguageOf } from './languages.js';
import { currentRun, longestStreak, runsOf } from './streaks.js';
import type {
  ActivityMetrics,
  AnalyticsInput,
  AnalyticsParams,
  AnalyticsResult,
  CommitMetrics,
  ConnectionInfo,
  CoverageMetrics,
  LineageCount,
  MonthCount,
  PerConnectionMetrics,
  PullRequestMetrics,
  ReviewMetrics,
  StreakResult,
  WeekdayCount,
  YoyMetric,
  YoyResult,
} from './types.js';
import {
  activeDaysIn,
  countedIn,
  inWindow,
  lineageActiveDays,
  lineageRanking,
  makeWindow,
  mergedIn,
  previousWindow,
  reviewedPrCount,
  reviewsIn,
  type Window,
} from './window.js';

const HOUR_MS = 3_600_000;
const STALE_AFTER_MS = 24 * HOUR_MS;
/** §10.5 thresholds ([Assumption]). */
const YOY_MIN_COVERAGE = 0.9;
const YOY_MIN_PREVIOUS = 10;
/** §10.2: the authored-vs-reviewed ratio needs at least this many PRs in total. */
const RATIO_MIN_SUM = 5;
const REVIEW_STATES: readonly ReviewState[] = ['approved', 'changes_requested', 'commented', 'reviewed', 'dismissed'];

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ratio(num: number, den: number): Availability<number> {
  return den === 0 ? unavailable('zero_denominator') : available(num / den);
}

/** Median of a non-empty list (average of the middle two). */
function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** Nearest-rank percentile of a non-empty list. */
function percentile(values: readonly number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(p * s.length) - 1)] ?? 0;
}

/** Earliest maximum; null when every count is 0. */
function argmax<T>(items: readonly T[], count: (t: T) => number): T | null {
  let best: T | null = null;
  for (const it of items) if (count(it) > 0 && (best === null || count(it) > count(best))) best = it;
  return best;
}

function monthCounts(months: readonly string[], dates: Iterable<CivilDate>): MonthCount[] {
  const counts = new Map<string, number>(months.map((m) => [m, 0]));
  for (const d of dates) {
    const m = monthOf(d);
    const cur = counts.get(m);
    if (cur !== undefined) counts.set(m, cur + 1);
  }
  return months.map((m) => ({ month: m, count: counts.get(m) ?? 0 }));
}

/** Latest successful sync over the given connections. */
function lastSync(connections: readonly ConnectionInfo[]): InstantUtc | null {
  let last: InstantUtc | null = null;
  for (const c of connections) if (c.lastSuccessfulSyncAt !== null && (last === null || c.lastSuccessfulSyncAt > last)) last = c.lastSuccessfulSyncAt;
  return last;
}

/**
 * The streak may extend before the period start only if the month before the start was synced for every repository
 * active in the first 7 days of the period (§10.2, issue 52). A missing coverage cell counts as not synced.
 */
function previousPeriodDataAvailable(input: AnalyticsInput, facts: Facts, w: Window): Availability<true> {
  const firstWeekEnd = addDays(w.start, 7);
  const repos = new Set<string>();
  for (const c of countedIn(facts, w)) if (c.date < firstWeekEnd) for (const r of c.scopedRepos) repos.add(r);
  const month = monthOf(addDays(w.start, -1));
  const synced = new Set(input.coverage.filter((c) => c.month === month && c.status === 'synced').map((c) => c.repositoryId));
  for (const r of repos) if (!synced.has(r)) return unavailable('previous_period_not_collected');
  return available(true);
}

function commitMetrics(facts: Facts, gate: Gate, w: Window, counted: readonly CommitFact[], params: AnalyticsParams, coverage: CoverageMetrics): CommitMetrics {
  const g = gate.check('commits');
  const months = monthsIn(w.start, w.periodEnd);
  const occurrences = weekdayOccurrences(w.start, w.periodEnd);
  const byWeekday = [0, 0, 0, 0, 0, 0, 0];
  const byHour = Array.from({ length: 24 }, () => 0);
  const punch = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  const venn = new Map<string, { providers: ProviderId[]; count: number }>();
  const byProvider = new Map<ProviderId, number>();
  for (const c of facts.selection.connections) byProvider.set(c.providerId, 0);
  for (const c of counted) {
    const wd = weekdayOf(c.date);
    byWeekday[wd] = (byWeekday[wd] ?? 0) + 1;
    byHour[c.hour] = (byHour[c.hour] ?? 0) + 1;
    const row = punch[wd];
    if (row !== undefined) row[c.hour] = (row[c.hour] ?? 0) + 1;
    const k = c.providers.join('\u0000');
    const cell = venn.get(k) ?? { providers: c.providers, count: 0 };
    cell.count += 1;
    venn.set(k, cell);
    for (const p of c.providers) byProvider.set(p, (byProvider.get(p) ?? 0) + 1);
  }
  const weekdays: WeekdayCount[] = byWeekday.map((count, weekday) => {
    const occ = occurrences[weekday] ?? 0;
    return { weekday, count, occurrences: occ, normalized: occ === 0 ? null : count / occ };
  });
  const coverageMeasure = { available: coverage.synced, total: coverage.expected };
  return {
    total: gated(g, () => available({ value: counted.length, coverage: coverageMeasure })),
    merges: gated(g, () =>
      available(facts.commits.filter((c) => c.attributed && c.status === 'in_scope' && c.commit.isMerge && inWindow(c.date, w)).length),
    ),
    orphaned: gated(g, () =>
      params.includeOrphaned
        ? available(facts.commits.filter((c) => c.attributed && c.status === 'orphaned' && !c.commit.isMerge && inWindow(c.date, w)).length)
        : notCollected('disabled_by_user'),
    ),
    venn: gated(g, () => available([...venn.values()].sort((a, b) => b.count - a.count || cmp(a.providers.join(','), b.providers.join(','))))),
    byMonth: gated(g, () => available(monthCounts(months, counted.map((c) => c.date)))),
    byRepoGroup: gated(g, () => available(lineageRanking(facts, w))),
    byProvider: gated(g, () => available([...byProvider].map(([providerId, count]) => ({ providerId, count })).sort((a, b) => cmp(a.providerId, b.providerId)))),
    byWeekdayNormalized: gated(g, () => available(weekdays)),
    byHour: gated(g, () => available(byHour)),
    punchCard: gated(g, () => available(punch)),
    unknownDateKindCount: counted.filter((c) => c.commit.activityAtKind === 'unknown').length,
  };
}

function activityMetrics(
  input: AnalyticsInput,
  facts: Facts,
  gate: Gate,
  w: Window,
  counted: readonly CommitFact[],
  params: AnalyticsParams,
  todayTz: CivilDate,
): ActivityMetrics {
  const commitGate = gate.check('commits');
  // all_events days need at least one event source; commits_only days need commits.
  const dayGate =
    params.activeDayBasis === 'commits_only'
      ? commitGate
      : [commitGate, gate.check('pullRequests'), gate.check('reviews')].some((x) => x === null)
        ? null
        : commitGate;
  const basisCount = (v: { events: number; commits: number }): number => (params.activeDayBasis === 'commits_only' ? v.commits : v.events);
  const daily = [...facts.days]
    .filter(([d, v]) => inWindow(d, w) && basisCount(v) > 0)
    .map(([date, v]) => ({ date, events: basisCount(v), commits: v.commits }))
    .sort((a, b) => cmp(a.date, b.date));
  const elapsedDays = daysBetween(w.start, w.periodEnd);
  const months = monthsIn(w.start, w.periodEnd);
  const total = counted.length;

  const allDays = [...facts.days].filter(([, v]) => basisCount(v) > 0).map(([d]) => d);
  const runs = runsOf(allDays);
  const longest: Availability<StreakResult> = gated(dayGate, () =>
    available(longestStreak(runs, w.start, w.periodEnd, previousPeriodDataAvailable(input, facts, w))),
  );
  const last = lastSync(facts.selection.connections);
  const current = gated(dayGate, () => {
    if (!inRange(todayTz, w.start, w.endExclusive)) return notCollected('out_of_range');
    const run = currentRun(runs, todayTz, w.start);
    const stale = last === null || Date.parse(params.now) - Date.parse(last) > STALE_AFTER_MS;
    return available({ ...run, stale, lastSyncAt: last });
  });

  const perDay = new Map<CivilDate, number>();
  for (const c of counted) perDay.set(c.date, (perDay.get(c.date) ?? 0) + 1);
  const byMonth = monthCounts(months, counted.map((c) => c.date));
  const occurrences = weekdayOccurrences(w.start, w.periodEnd);
  const weekdayOrder = Array.from({ length: 7 }, (_, i) => (i + params.weekStartsOn) % 7);
  const weekdayCounts: WeekdayCount[] = weekdayOrder.map((weekday) => {
    const count = counted.filter((c) => weekdayOf(c.date) === weekday).length;
    const occ = occurrences[weekday] ?? 0;
    return { weekday, count, occurrences: occ, normalized: occ === 0 ? null : count / occ };
  });
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, count: counted.filter((c) => c.hour === hour).length }));
  const dayList = [...perDay].map(([date, count]) => ({ date, count })).sort((a, b) => cmp(a.date, b.date));

  // Rolling 7-day window over the elapsed period (a shorter period is one window).
  let busiestWeek: { start: CivilDate; end: CivilDate; count: number } | null = null;
  if (total > 0) {
    const s = epochDay(w.start);
    const len = Math.min(7, elapsedDays);
    for (let first = s; first + len <= s + elapsedDays; first += 1) {
      let count = 0;
      for (let d = first; d < first + len; d += 1) count += perDay.get(fromEpochDay(d)) ?? 0;
      if (busiestWeek === null || count > busiestWeek.count) busiestWeek = { start: fromEpochDay(first), end: fromEpochDay(first + len - 1), count };
    }
  }

  return {
    activeDays: gated(dayGate, () => available(daily.length)),
    inactiveDays: gated(dayGate, () => available(elapsedDays - daily.length)),
    avgPerActiveDay: gated(commitGate, () => ratio(total, daily.length)),
    avgPerWeek: gated(commitGate, () => ratio(total, elapsedWeeks(w.start, w.periodEnd, params.weekStartsOn))),
    avgPerMonth: gated(commitGate, () => ratio(total, months.length)),
    daily,
    longestStreak: longest,
    currentStreak: current,
    busiestMonth: gated(commitGate, () => available(months.length < 2 ? null : argmax(byMonth, (m) => m.count))),
    busiestWeekday: gated(commitGate, () => available(argmax(weekdayCounts, (x) => x.normalized ?? 0))),
    busiestHour: gated(commitGate, () => available(argmax(hours, (h) => h.count))),
    busiestDay: gated(commitGate, () => available(argmax(dayList, (d) => d.count))),
    busiestWeek: gated(commitGate, () => available(busiestWeek)),
  };
}

function measuredAverage(values: Array<number | null>): Availability<Measured<number>> {
  const present = values.filter((v): v is number => v !== null);
  if (values.length === 0) return unavailable('zero_denominator');
  if (present.length === 0) return unavailable('provider_does_not_support');
  return available({ value: present.reduce((s, v) => s + v, 0) / present.length, coverage: { available: present.length, total: values.length } });
}

function pullRequestMetrics(facts: Facts, gate: Gate, w: Window): PullRequestMetrics {
  const g = gate.check('pullRequests');
  const statsGate = g ?? gate.check('prStats');
  const created = facts.prs.filter((p) => inWindow(p.created, w));
  const merged = mergedIn(facts, w);
  const open = facts.prs.filter((p) => p.pr.state === 'open');
  const lifetimes = merged.map((p) => (p.merged !== null && p.merged !== 'unknown' ? (Date.parse(p.merged.at) - Date.parse(p.pr.createdAt)) / HOUR_MS : 0));
  const draftKnown = open.filter((p) => p.pr.isDraft.status === 'available');
  const months = monthsIn(w.start, w.periodEnd);
  const num = (a: { status: string; value?: number }): number | null => (a.status === 'available' && typeof a.value === 'number' ? a.value : null);
  return {
    authored: gated(g, () => available(created.length)),
    merged: gated(g, () => available(merged.length)),
    closed: gated(g, () => available(facts.prs.filter((p) => p.merged === null && p.closed !== null && inWindow(p.closed, w)).length)),
    open: gated(g, () => available(open.length)),
    draft: gated(g, () =>
      open.length > 0 && draftKnown.length === 0
        ? unavailable('provider_does_not_support')
        : available(draftKnown.filter((p) => p.pr.isDraft.status === 'available' && p.pr.isDraft.value).length),
    ),
    mergedDateUnknown: gated(g, () => available(facts.prs.filter((p) => p.merged === 'unknown').length)),
    lifetimeMedianHours: gated(g, () => (lifetimes.length === 0 ? unavailable('zero_denominator') : available(median(lifetimes)))),
    lifetimeP90Hours: gated(g, () => (lifetimes.length === 0 ? unavailable('zero_denominator') : available(percentile(lifetimes, 0.9)))),
    avgCommits: gated(statsGate, () => measuredAverage(merged.map((p) => num(p.pr.commitCount)))),
    avgFiles: gated(statsGate, () => measuredAverage(merged.map((p) => num(p.pr.stats.changedFiles)))),
    avgLines: gated(statsGate, () =>
      measuredAverage(
        merged.map((p) => {
          const a = num(p.pr.stats.additions);
          const d = num(p.pr.stats.deletions);
          return a === null || d === null ? null : a + d;
        }),
      ),
    ),
    byMonth: gated(g, () => available(monthCounts(months, created.map((p) => p.created)))),
  };
}

function reviewMetrics(facts: Facts, gate: Gate, w: Window, authoredInPeriod: number): ReviewMetrics {
  const g = gate.check('reviews');
  const inPeriod = reviewsIn(facts, w);
  const weight = (m: number): number => Math.max(1, m);
  const prsReviewed = reviewedPrCount(facts, w);
  const byState = REVIEW_STATES.map((state) => ({
    state,
    count: inPeriod.filter((r) => r.review.state === state).reduce((s, r) => s + weight(r.review.multiplicity), 0),
  })).filter((x) => x.count > 0);
  const prGate = gate.check('pullRequests');
  return {
    prsReviewed: gated(g, () => available(prsReviewed)),
    reviewEvents: gated(g, () => available(inPeriod.reduce((s, r) => s + weight(r.review.multiplicity), 0))),
    reviewComments: gated(gate.check('reviewComments'), () =>
      available(facts.comments.filter((c) => !c.onOwnPr && inWindow(c.date, w)).length),
    ),
    approvals: gated(g, () =>
      available(inPeriod.filter((r) => r.review.state === 'approved').reduce((s, r) => s + weight(r.review.multiplicity), 0)),
    ),
    approvedDateUnknown: gated(g, () =>
      available(facts.reviews.filter((r) => !r.onOwnPr && r.date === null && r.review.state === 'approved').length),
    ),
    authoredVsReviewedRatio: gated(g ?? prGate, () => {
      if (authoredInPeriod + prsReviewed < RATIO_MIN_SUM) return unavailable('insufficient_data');
      // §10.2: reviewsGiven / prsAuthored; nothing authored is a zero denominator.
      return ratio(prsReviewed, authoredInPeriod);
    }),
    byState: gated(g, () => available(byState)),
  };
}

function lineMetrics(gate: Gate, counted: readonly CommitFact[]): AnalyticsResult['lines'] {
  const g = gate.check('commitStats');
  const eligible = counted.filter((c) => !c.isRoot);
  const field = (name: 'additions' | 'deletions'): Availability<Measured<number>> =>
    gated(g, () => {
      let value = 0;
      let n = 0;
      let firstMissing: Availability<number> | null = null;
      for (const c of eligible) {
        const v = c.commit.stats[name];
        if (v.status === 'available') {
          value += v.value;
          n += 1;
        } else if (firstMissing === null || (firstMissing.status !== 'not_collected' && v.status === 'not_collected')) {
          firstMissing = v;
        }
      }
      if (eligible.length > 0 && n === 0 && firstMissing !== null) return firstMissing as Availability<never>;
      return available({ value, coverage: { available: n, total: eligible.length } });
    });
  return { added: field('additions'), deleted: field('deletions') };
}

function contributions(input: AnalyticsInput, gate: Gate, w: Window): AnalyticsResult['contributions'] {
  return gated(gate.check('contributionCalendar'), () => {
    const conns = gate.usable('contributionCalendar');
    // The calendar belongs to a provider account, not to a credential: two connections of one account (two tokens,
    // or a token next to the App) report the same days. Per account a day counts once, with the highest count any of
    // its connections reported (a narrower credential may see fewer); accounts are then added up (P8-A31).
    const accountOf = new Map<string, string>(conns.map((c) => [c.connectionId, c.accountKey ?? `connection:${c.connectionId}`]));
    const perAccount = new Map<string, Map<string, number>>();
    for (const day of input.calendar) {
      const account = accountOf.get(day.connectionId);
      if (account === undefined || day.date < w.start || day.date >= w.periodEnd) continue;
      let days = perAccount.get(account);
      if (days === undefined) perAccount.set(account, (days = new Map()));
      days.set(day.date, Math.max(days.get(day.date) ?? 0, day.count));
    }
    const byDate = new Map<string, number>();
    for (const days of perAccount.values()) for (const [date, count] of days) byDate.set(date, (byDate.get(date) ?? 0) + count);
    const daily = [...byDate].map(([date, count]) => ({ date, count })).sort((a, b) => cmp(a.date, b.date));
    const first = conns[0];
    const semantics = first === undefined ? undefined : input.capabilities[first.connectionId]?.semantics;
    return available({
      total: daily.reduce((s, d) => s + d.count, 0),
      daily,
      calendarLabel: semantics?.calendarLabel ?? null,
      caveat: semantics?.calendarCaveat ?? null,
    });
  });
}

/**
 * Why a per-commit fact is missing from every counted commit, past the capability gate: the first `not_collected`
 * state (the provider has it, it was just not fetched yet), else the first `unavailable` one. Only when no commit says
 * anything is it reported as not supported.
 */
function missingState(states: ReadonlyArray<Availability<unknown> | null>): Availability<never> {
  let first: Availability<never> | null = null;
  for (const s of states) {
    if (s === null || s.status === 'available') continue;
    if (s.status === 'not_collected') return s;
    first ??= s;
  }
  return first ?? unavailable('provider_does_not_support');
}

function verifiedShare(gate: Gate, counted: readonly CommitFact[]): Availability<Measured<number>> {
  return gated(gate.check('commitVerification'), () => {
    const known = counted.filter((c) => c.verification.status === 'available');
    if (counted.length === 0) return unavailable('zero_denominator');
    if (known.length === 0) return missingState(counted.map((c) => c.verification));
    const verified = known.filter((c) => c.verification.status === 'available' && c.verification.value.verified).length;
    return available({ value: verified / known.length, coverage: { available: known.length, total: counted.length } });
  });
}

function messageMetrics(gate: Gate, counted: readonly CommitFact[]): AnalyticsResult['message'] {
  const g = gate.check('commits');
  const parsed = counted.filter((c) => c.messageParsed);
  const types = new Map<string, number>();
  for (const c of parsed) if (c.conventionalType !== null) types.set(c.conventionalType, (types.get(c.conventionalType) ?? 0) + 1);
  return {
    medianLength: gated(g, () => {
      if (counted.length === 0) return unavailable('zero_denominator');
      if (parsed.length === 0) return missingState(counted.map((c) => c.messageMissing));
      return available({ value: median(parsed.map((c) => c.messageLength)), coverage: { available: parsed.length, total: counted.length } });
    }),
    conventionalTypes: gated(g, () =>
      counted.length > 0 && parsed.length === 0
        ? missingState(counted.map((c) => c.messageMissing))
        : available([...types].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || cmp(a.type, b.type))),
    ),
  };
}

function perConnection(facts: Facts, gate: Gate, w: Window, counted: readonly CommitFact[]): PerConnectionMetrics[] {
  const merged = mergedIn(facts, w);
  const reviews = reviewsIn(facts, w);
  return facts.selection.connections.map((c) => {
    const only = [c];
    const has = (list: readonly ConnectionId[]): boolean => list.includes(c.connectionId);
    return {
      connectionId: c.connectionId,
      providerId: c.providerId,
      commits: gated(gate.check('commits', only), () => available(counted.filter((x) => has(x.connections)).length)),
      prsMerged: gated(gate.check('pullRequests', only), () => available(merged.filter((p) => has(p.connections)).length)),
      reviewsGiven: gated(gate.check('reviews', only), () =>
        available(new Set(reviews.filter((r) => has(r.connections)).map((r) => r.review.canonicalPullRequestId)).size),
      ),
    };
  });
}

interface WindowValues {
  commits: Availability<number>;
  active_days: Availability<number>;
  prs_merged: Availability<number>;
  reviews_given: Availability<number>;
}

function windowValues(facts: Facts, gate: Gate, w: Window, params: AnalyticsParams): WindowValues {
  return {
    commits: gated(gate.check('commits'), () => available(countedIn(facts, w).length)),
    active_days: gated(gate.check('commits'), () => available(activeDaysIn(facts, w, params.activeDayBasis).length)),
    prs_merged: gated(gate.check('pullRequests'), () => available(mergedIn(facts, w).length)),
    reviews_given: gated(gate.check('reviews'), () => available(reviewedPrCount(facts, w))),
  };
}

/**
 * §10.5. Both periods come from the same input and params, so the config_hash inputs match by construction; the
 * remaining gates are coverage ≥ 0.9 on both sides (no expected cell = nothing missing) and previous ≥ 10.
 */
function yoy(input: AnalyticsInput, facts: Facts, gate: Gate, w: Window, params: AnalyticsParams, currentCoverage: CoverageMetrics): Availability<YoyResult> {
  return gated(gate.check('commits'), () => {
    const prev = previousWindow(params.period.kind, w);
    const prevCoverage = computeCoverage(input, facts, prev, new Set());
    const cur = windowValues(facts, gate, w, params);
    const old = windowValues(facts, gate, prev, params);
    const curRatio = currentCoverage.ratio.status === 'available' ? currentCoverage.ratio.value : null;
    const prevRatio = prevCoverage.ratio.status === 'available' ? prevCoverage.ratio.value : null;
    const coverageOk = (curRatio === null || curRatio >= YOY_MIN_COVERAGE) && (prevRatio === null || prevRatio >= YOY_MIN_COVERAGE);
    const ids = ['commits', 'active_days', 'prs_merged', 'reviews_given'] as const;
    const metrics: YoyMetric[] = ids.map((metric) => {
      const c = cur[metric];
      const p = old[metric];
      const current = c.status === 'available' ? c.value : null;
      const previous = p.status === 'available' ? p.value : null;
      let reason: string | null = null;
      if (current === null || previous === null) reason = 'value_unavailable';
      else if (!coverageOk) reason = 'coverage_below_threshold';
      else if (previous < YOY_MIN_PREVIOUS) reason = 'previous_below_threshold';
      const comparable = reason === null && current !== null && previous !== null;
      return { metric, current, previous, comparable, reason, deltaRatio: comparable && previous !== null && current !== null ? (current - previous) / previous : null };
    });
    return available({
      previousPeriod: { start: prev.start, endExclusive: prev.endExclusive, periodEnd: prev.periodEnd },
      currentCoverage: curRatio,
      previousCoverage: prevRatio,
      metrics,
    });
  });
}

/**
 * The result together with the internal state it was derived from: the facts, the capability gate, the period window
 * and the counted commits. Internal to @odw/analytics (the story signals read these instead of re-counting).
 */
export interface ComputeState {
  result: AnalyticsResult;
  facts: Facts;
  gate: Gate;
  window: Window;
  counted: readonly CommitFact[];
  todayTz: CivilDate;
}

/**
 * Computes every metric of the period. Pure: time comes from `params.now` only; the result is a function of
 * (input, params). Period membership is `localDate ∈ [start, periodEnd)` with periodEnd = min(endExclusive, todayTz + 1).
 */
export function computeAnalytics(input: AnalyticsInput, params: AnalyticsParams): AnalyticsResult {
  return computeWithFacts(input, params).result;
}

/** computeAnalytics plus the facts, gate and window behind it (one pass; see ComputeState). */
export function computeWithFacts(input: AnalyticsInput, params: AnalyticsParams): ComputeState {
  const todayTz = toLocalDate(params.now, params.timezone);
  const w = makeWindow(params.period.start, params.period.endExclusive, todayTz);
  const facts = buildFacts(input, params);
  const gate = buildGate(input, facts.selection.connections, facts.aliases);
  const counted = countedIn(facts, w);

  const prev = previousWindow(params.period.kind, w);
  const previousTop5 = new Set(lineageRanking(facts, prev).slice(0, 5).map((l) => l.lineageId));
  const coverage = computeCoverage(input, facts, w, previousTop5);

  const commits = commitMetrics(facts, gate, w, counted, params, coverage);
  const activity = activityMetrics(input, facts, gate, w, counted, params, todayTz);
  const pullRequests = pullRequestMetrics(facts, gate, w);
  const authoredInPeriod = pullRequests.authored.status === 'available' ? pullRequests.authored.value : 0;
  const commitGate = gate.check('commits');
  const ranking: LineageCount[] = lineageRanking(facts, w);

  const result: AnalyticsResult = {
    period: { start: w.start, endExclusive: w.endExclusive, periodEnd: w.periodEnd, todayTz, elapsedDays: daysBetween(w.start, w.periodEnd) },
    configHash: configHash(input, params),
    commits,
    activity,
    pullRequests,
    reviews: reviewMetrics(facts, gate, w, authoredInPeriod),
    lines: lineMetrics(gate, counted),
    repos: {
      active: gated(commitGate, () => available(ranking.filter((l) => l.commits > 0 || l.prs > 0).length)),
      top: gated(commitGate, () => available(ranking.slice(0, 10))),
      details: gated(commitGate, () => {
        const days = lineageActiveDays(facts, w);
        return available(
          ranking.slice(0, 10).map((l) => ({ lineageId: l.lineageId, activeDays: days.get(l.lineageId) ?? 0, primaryLanguage: primaryLanguageOf(input, l.repositoryIds, w.periodEnd) })),
        );
      }),
    },
    languages: gated(gate.check('languages'), () => computeLanguages(input, facts, w)),
    contributions: contributions(input, gate, w),
    verifiedShare: verifiedShare(gate, counted),
    message: messageMetrics(gate, counted),
    coAuthored: coAuthoredCommits(input, params, facts, commitGate, w),
    coverage,
    identity: {
      unresolvedConnectionIds: facts.selection.connections.filter((c) => isIdentityUnresolved(c, facts.aliases)).map((c) => c.connectionId),
    },
    perConnection: perConnection(facts, gate, w, counted),
    yoy: yoy(input, facts, gate, w, params, coverage),
    issues: facts.build.issues,
  };
  return { result, facts, gate, window: w, counted, todayTz };
}

