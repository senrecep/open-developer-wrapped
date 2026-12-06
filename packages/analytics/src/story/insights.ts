// Insight selection (§10.7). Insights carry numbers only; @odw/reports turns them into sentences. References to
// result rows are indices (into result.repos.top, result.languages shares, result.commits.byProvider, result.yoy
// metrics) so that no text leaves @odw/analytics. Flags are 0 | 1.
import { epochDay } from '@odw/domain';
import { OTHER_NONE } from '../languages.js';
import type { AnalyticsResult } from '../types.js';
import type { StorySignals } from './signals.js';
import { INSIGHT_THRESHOLDS as T, NIGHT_WINDOW, atLeast, atMost } from './thresholds.js';

export type Insight =
  | { id: 'peak_month'; year: number; month: number; n: number; ratioToMedian: number }
  | { id: 'busiest_week'; startEpochDay: number; endEpochDay: number; n: number; ratioToMedian: number }
  | { id: 'weekend_share'; share: number; lift: number }
  | { id: 'night_work'; share: number; lift: number }
  | { id: 'streak'; days: number; startEpochDay: number; endEpochDay: number; continuesFromPreviousPeriod: 0 | 1 }
  | { id: 'review_balance'; reviews: number; authored: number }
  | { id: 'fast_merges'; merged: number; medianHours: number }
  | { id: 'polyglot'; languages: number }
  | { id: 'top_language'; languageIndex: number; share: number }
  | { id: 'top_repo'; lineageIndex: number; commits: number; share: number }
  | { id: 'top_provider'; providerIndex: number; share: number }
  | { id: 'new_repos'; count: number; decidable: number; active: number }
  | { id: 'yoy'; metricIndex: number; current: number; previous: number; deltaRatio: number };

export type InsightKind = Insight['id'];

/** Every InsightId in the order insights are emitted. */
export const INSIGHT_ORDER: readonly InsightKind[] = [
  'peak_month',
  'busiest_week',
  'weekend_share',
  'night_work',
  'streak',
  'review_balance',
  'fast_merges',
  'polyglot',
  'top_language',
  'top_repo',
  'top_provider',
  'new_repos',
  'yoy',
];

/** Applies the §10.7 preconditions exactly (thresholds: INSIGHT_THRESHOLDS). */
export function selectInsights(result: AnalyticsResult, s: StorySignals): Insight[] {
  const out: Insight[] = [];
  const total = s.totalCommits;

  const peak = result.activity.busiestMonth;
  if (peak.status === 'available' && peak.value !== null && total >= T.peakMonth.minTotal && s.activeMonths >= T.peakMonth.minActiveMonths && s.medianActiveMonthCommits > 0) {
    const ratioToMedian = peak.value.count / s.medianActiveMonthCommits;
    if (atLeast(ratioToMedian, T.peakMonth.minRatioToMedian)) {
      out.push({ id: 'peak_month', year: Number(peak.value.month.slice(0, 4)), month: Number(peak.value.month.slice(5, 7)), n: peak.value.count, ratioToMedian });
    }
  }

  if (s.maxWindow7 !== null && s.activeWeeks >= T.busiestWeek.minActiveWeeks && s.medianWindow7 > 0) {
    const ratioToMedian = s.maxWindow7.n / s.medianWindow7;
    if (atLeast(ratioToMedian, T.busiestWeek.minRatioToMedian)) {
      out.push({ id: 'busiest_week', startEpochDay: epochDay(s.maxWindow7.start), endEpochDay: epochDay(s.maxWindow7.end), n: s.maxWindow7.n, ratioToMedian });
    }
  }

  if (s.activeDays >= T.weekendShare.minActiveDays && total > 0 && s.weekendDaysElapsed > 0 && s.elapsedDays > 0) {
    const share = s.weekendCommits / total;
    const lift = share / (s.weekendDaysElapsed / s.elapsedDays);
    if (atLeast(lift, T.weekendShare.minLift)) out.push({ id: 'weekend_share', share, lift });
  }

  if (s.commitsWithAuthorTime >= T.nightWork.minAuthorTimeCommits) {
    const share = s.nightCommits / s.commitsWithAuthorTime;
    const lift = share / NIGHT_WINDOW.baseline;
    if (atLeast(lift, T.nightWork.minLift)) out.push({ id: 'night_work', share, lift });
  }

  const streak = result.activity.longestStreak;
  if (streak.status === 'available' && streak.value.start !== null && streak.value.end !== null && streak.value.length >= T.streak.minLongest) {
    out.push({
      id: 'streak',
      days: streak.value.length,
      startEpochDay: epochDay(streak.value.start),
      endEpochDay: epochDay(streak.value.end),
      continuesFromPreviousPeriod: streak.value.continuesFromPreviousPeriod ? 1 : 0,
    });
  }

  const reviewed = result.reviews.prsReviewed;
  const authored = result.pullRequests.authored;
  // ratio = reviews / authored ≥ 1.5, written as reviews ≥ 1.5 × authored so that nothing authored passes.
  if (reviewed.status === 'available' && authored.status === 'available' && reviewed.value >= T.reviewBalance.minReviews) {
    if (atLeast(reviewed.value, T.reviewBalance.minRatio * authored.value)) out.push({ id: 'review_balance', reviews: reviewed.value, authored: authored.value });
  }

  const merged = result.pullRequests.merged;
  const lifetime = result.pullRequests.lifetimeMedianHours;
  if (merged.status === 'available' && lifetime.status === 'available' && merged.value >= T.fastMerges.minMerged && atMost(s.prMergedAtUnknownShare, T.fastMerges.maxMergedAtUnknownShare)) {
    out.push({ id: 'fast_merges', merged: merged.value, medianHours: lifetime.value });
  }

  if (s.languagesAtOrAbove5pct >= T.polyglot.minLanguages && atLeast(s.languageCoverage, T.polyglot.minCoverage)) {
    out.push({ id: 'polyglot', languages: s.languagesAtOrAbove5pct });
  }

  const languages = result.languages;
  if (languages.status === 'available' && atLeast(s.languageCoverage, T.topLanguage.minCoverage)) {
    const shares = languages.value.value.shares;
    const languageIndex = shares.findIndex((x) => x.language !== OTHER_NONE && x.share > 0);
    const top = shares[languageIndex];
    if (top !== undefined) out.push({ id: 'top_language', languageIndex, share: top.share });
  }

  // "Commit coverage gate passes": commits are available and the coverage blocking rule does not fire.
  const top = result.repos.top;
  if (top.status === 'available' && !result.coverage.blocking && total > 0) {
    const first = top.value[0];
    if (first !== undefined && first.commits > 0) out.push({ id: 'top_repo', lineageIndex: 0, commits: first.commits, share: first.commits / total });
  }

  const byProvider = result.commits.byProvider;
  if (s.providersWithActivity >= T.topProvider.minProviders && byProvider.status === 'available' && total > 0) {
    let providerIndex = -1;
    byProvider.value.forEach((p, i) => {
      const best = byProvider.value[providerIndex];
      if (p.count > 0 && (best === undefined || p.count > best.count)) providerIndex = i;
    });
    const best = byProvider.value[providerIndex];
    if (best !== undefined) out.push({ id: 'top_provider', providerIndex, share: best.count / total });
  }

  const nr = s.newRepos;
  if (nr.active > 0 && atLeast(nr.decidable / nr.active, T.newRepos.minDecidableShare) && nr.qualifying >= T.newRepos.minQualifying) {
    out.push({ id: 'new_repos', count: nr.qualifying, decidable: nr.decidable, active: nr.active });
  }

  const yoy = result.yoy;
  if (yoy.status === 'available') {
    const metricIndex = yoy.value.metrics.findIndex((m) => m.comparable && m.deltaRatio !== null && atLeast(Math.abs(m.deltaRatio), T.yoy.minAbsDelta));
    const m = yoy.value.metrics[metricIndex];
    if (m !== undefined && m.current !== null && m.previous !== null && m.deltaRatio !== null) {
      out.push({ id: 'yoy', metricIndex, current: m.current, previous: m.previous, deltaRatio: m.deltaRatio });
    }
  }
  return out;
}
