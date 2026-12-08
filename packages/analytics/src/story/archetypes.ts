// Archetype selection (§10.8): the 11 rules in priority order, first match wins, fallback 'builder'.
import type { Availability } from '@odw/domain';
import type { AnalyticsResult } from '../types.js';
import type { StorySignals } from './signals.js';
import { ARCHETYPE_THRESHOLDS as A, EARLY_WINDOW, NIGHT_WINDOW, atLeast, atMost } from './thresholds.js';

export type ArchetypeRuleId =
  | 'reviewer'
  | 'streak_keeper'
  | 'night_owl'
  | 'early_bird'
  | 'weekend_warrior'
  | 'shipper'
  | 'polyglot'
  | 'deep_diver'
  | 'explorer'
  | 'sprinter'
  | 'steady_builder';
export type ArchetypeChoice = ArchetypeRuleId | 'builder';
export type RuleStatus = 'matched' | 'not_met' | 'insufficient_data' | 'capability_unavailable';

export interface RuleMetric {
  key: string;
  /** null when the value cannot be computed (capability unusable). */
  value: number | null;
  threshold: number;
  comparator: '>=' | '<=';
  /** 'rule': part of the archetype rule; 'minimum': the minimum data the rule needs. */
  role: 'rule' | 'minimum';
}

export interface RuleEvaluation {
  id: ArchetypeRuleId;
  status: RuleStatus;
  metrics: RuleMetric[];
  /** Largest relative distance of a rule metric to its threshold (0 when every rule metric passes); null when unknown. */
  gap: number | null;
}

export interface ArchetypeResult {
  chosen: ArchetypeChoice;
  fallbackReason: null | 'no_rule_matched' | 'insufficient_data' | 'coverage_blocking';
  /** All 11 rules, in §10.8 priority order. */
  evaluations: RuleEvaluation[];
  /** At most 2: other matched rules first (priority order), then not_met rules with gap < 1 and gap <= ARCHETYPE_THRESHOLDS.runnerUp.maxGap by smallest gap. */
  runnersUp: ArchetypeRuleId[];
}

export const ARCHETYPE_ORDER: readonly ArchetypeRuleId[] = [
  'reviewer',
  'streak_keeper',
  'night_owl',
  'early_bird',
  'weekend_warrior',
  'shipper',
  'polyglot',
  'deep_diver',
  'explorer',
  'sprinter',
  'steady_builder',
];

/** Rules computed from commits: insufficient_data while the coverage blocking rule fires. */
const COMMIT_BASED: ReadonlySet<ArchetypeRuleId> = new Set<ArchetypeRuleId>([
  'streak_keeper',
  'night_owl',
  'early_bird',
  'weekend_warrior',
  'deep_diver',
  'explorer',
  'sprinter',
  'steady_builder',
]);

function passes(m: RuleMetric): boolean {
  if (m.value === null) return false;
  return m.comparator === '>=' ? atLeast(m.value, m.threshold) : atMost(m.value, m.threshold);
}

/** Relative distance to the threshold in [0, 1]; 0 when passing. */
function relativeGap(m: RuleMetric): number | null {
  if (m.value === null) return null;
  if (passes(m)) return 0;
  if (m.comparator === '>=') return m.threshold <= 0 ? 0 : (m.threshold - m.value) / m.threshold;
  return m.value <= 0 ? 0 : (m.value - m.threshold) / m.value;
}

const metric = (key: string, value: number | null, threshold: number, comparator: '>=' | '<=', role: RuleMetric['role']): RuleMetric => ({
  key,
  value,
  threshold,
  comparator,
  role,
});

function statusOfFailure(a: Availability<unknown>): RuleStatus | null {
  if (a.status === 'available') return null;
  return a.status === 'unavailable' ? 'capability_unavailable' : 'insufficient_data';
}

function lift(share: number, baseline: number): number {
  return baseline <= 0 ? 0 : share / baseline;
}

interface Draft {
  id: ArchetypeRuleId;
  metrics: RuleMetric[];
  /** Availability the rule's capability is read from. */
  capability: Availability<unknown>;
  /** Extra capability check: the capability is unusable for most activity. */
  unusable?: boolean;
}

function drafts(r: AnalyticsResult, s: StorySignals): Draft[] {
  const commits = r.commits.total;
  const commitsKnown = commits.status === 'available';
  const n = (v: number): number | null => (commitsKnown ? v : null);
  const reviews = r.reviews.prsReviewed;
  const authored = r.pullRequests.authored;
  const reviewsValue = reviews.status === 'available' ? reviews.value : null;
  const authoredValue = authored.status === 'available' ? authored.value : null;
  const streak = r.activity.longestStreak;
  const merged = r.pullRequests.merged;
  const lifetime = r.pullRequests.lifetimeMedianHours;
  const authorShare = s.totalCommits === 0 ? 0 : s.commitsWithAuthorTime / s.totalCommits;
  const dateKindUnusable = s.unknownDateKindShare > A.dateKind.maxUnknownShare || (s.totalCommits > 0 && authorShare < A.dateKind.minAuthorTimeShare);
  const nightShare = s.commitsWithAuthorTime === 0 ? 0 : s.nightCommits / s.commitsWithAuthorTime;
  const earlyShare = s.commitsWithAuthorTime === 0 ? 0 : s.earlyCommits / s.commitsWithAuthorTime;
  const weekendBaseline = s.elapsedDays === 0 ? 0 : s.weekendDaysElapsed / s.elapsedDays;
  const weekendActiveShare = s.activeDays === 0 ? 0 : s.weekendActiveDays / s.activeDays;
  const languagesKnown = r.languages.status === 'available';
  return [
    {
      id: 'reviewer',
      capability: reviews.status !== 'available' ? reviews : authored,
      metrics: [
        metric('reviews_given', reviewsValue, A.reviewer.minReviews, '>=', 'rule'),
        // reviewsGiven ≥ 1.5 × prsAuthored, read as prsAuthored ≤ reviewsGiven / 1.5.
        metric('prs_authored', authoredValue, (reviewsValue ?? 0) / A.reviewer.minRatio, '<=', 'rule'),
      ],
    },
    {
      id: 'streak_keeper',
      capability: streak,
      metrics: [
        metric('longest_streak', streak.status === 'available' ? streak.value.length : null, A.streakKeeper.minLongest, '>=', 'rule'),
        metric('active_days', r.activity.activeDays.status === 'available' ? s.activeDays : null, A.streakKeeper.minActiveDays, '>=', 'minimum'),
      ],
    },
    {
      id: 'night_owl',
      capability: commits,
      unusable: dateKindUnusable,
      metrics: [
        metric('night_lift', n(lift(nightShare, NIGHT_WINDOW.baseline)), A.nightOwl.minLift, '>=', 'rule'),
        metric('author_time_commits', n(s.commitsWithAuthorTime), A.nightOwl.minAuthorTimeCommits, '>=', 'minimum'),
      ],
    },
    {
      id: 'early_bird',
      capability: commits,
      unusable: dateKindUnusable,
      metrics: [
        metric('early_lift', n(lift(earlyShare, EARLY_WINDOW.baseline)), A.earlyBird.minLift, '>=', 'rule'),
        metric('author_time_commits', n(s.commitsWithAuthorTime), A.earlyBird.minAuthorTimeCommits, '>=', 'minimum'),
      ],
    },
    {
      id: 'weekend_warrior',
      capability: r.activity.activeDays,
      metrics: [
        metric('weekend_active_day_lift', n(lift(weekendActiveShare, weekendBaseline)), A.weekendWarrior.minLift, '>=', 'rule'),
        metric('active_days', n(s.activeDays), A.weekendWarrior.minActiveDays, '>=', 'minimum'),
      ],
    },
    {
      id: 'shipper',
      capability: merged,
      metrics: [
        metric('prs_merged', merged.status === 'available' ? merged.value : null, A.shipper.minMerged, '>=', 'rule'),
        metric('median_lifetime_hours', lifetime.status === 'available' ? lifetime.value : null, A.shipper.maxMedianHours, '<=', 'rule'),
        metric('merged_with_date', merged.status === 'available' ? merged.value : null, A.shipper.minMerged, '>=', 'minimum'),
      ],
    },
    {
      id: 'polyglot',
      capability: r.languages,
      unusable: s.labelOnlyMajority,
      metrics: [
        metric('languages_at_5pct', languagesKnown ? s.languagesAtOrAbove5pct : null, A.polyglot.minLanguages, '>=', 'rule'),
        metric('language_coverage', languagesKnown ? s.languageCoverage : null, A.polyglot.minCoverage, '>=', 'minimum'),
      ],
    },
    {
      id: 'deep_diver',
      capability: commits,
      metrics: [
        metric('top_lineage_share', n(s.topLineageShare), A.deepDiver.minTopLineageShare, '>=', 'rule'),
        metric('commits', n(s.totalCommits), A.deepDiver.minCommits, '>=', 'minimum'),
      ],
    },
    {
      id: 'explorer',
      capability: commits,
      metrics: [
        metric('lineages_with_3_commits', n(s.lineagesWithAtLeast3), A.explorer.minLineages, '>=', 'rule'),
        metric('commits', n(s.totalCommits), A.explorer.minCommits, '>=', 'minimum'),
      ],
    },
    {
      id: 'sprinter',
      capability: commits,
      metrics: [
        metric('top_four_weeks_share', n(s.topFourWeeksShare), A.sprinter.minTopFourWeeksShare, '>=', 'rule'),
        metric('commits', n(s.totalCommits), A.sprinter.minCommits, '>=', 'minimum'),
      ],
    },
    {
      id: 'steady_builder',
      capability: commits,
      metrics: [
        metric('active_week_ratio', n(s.elapsedWeeks === 0 ? 0 : s.activeWeeks / s.elapsedWeeks), A.steadyBuilder.minActiveWeekRatio, '>=', 'rule'),
        metric('elapsed_weeks', n(s.elapsedWeeks), A.steadyBuilder.minElapsedWeeks, '>=', 'minimum'),
      ],
    },
  ];
}

function evaluate(d: Draft, blocking: boolean): { evaluation: RuleEvaluation; blockedByCoverage: boolean } {
  const ruleMetrics = d.metrics.filter((m) => m.role === 'rule');
  const gaps = ruleMetrics.map(relativeGap);
  const gap = gaps.some((g) => g === null) ? null : Math.max(0, ...(gaps as number[]));
  const done = (status: RuleStatus, blockedByCoverage = false): { evaluation: RuleEvaluation; blockedByCoverage: boolean } => ({
    evaluation: { id: d.id, status, metrics: d.metrics, gap },
    blockedByCoverage,
  });
  const failure = statusOfFailure(d.capability);
  if (failure !== null) return done(failure);
  if (d.unusable === true) return done('capability_unavailable');
  if (blocking && COMMIT_BASED.has(d.id)) return done('insufficient_data', true);
  if (d.metrics.some((m) => m.role === 'minimum' && !passes(m))) return done('insufficient_data');
  if (ruleMetrics.some((m) => m.value === null)) return done('insufficient_data');
  return done(ruleMetrics.every(passes) ? 'matched' : 'not_met');
}

/** Evaluates the §10.8 rules in priority order; first match wins; fallback 'builder' with its reason. */
export function selectArchetype(result: AnalyticsResult, signals: StorySignals): ArchetypeResult {
  const evaluated = drafts(result, signals).map((d) => evaluate(d, result.coverage.blocking));
  const evaluations = evaluated.map((e) => e.evaluation);
  const first = evaluations.find((e) => e.status === 'matched');
  let fallbackReason: ArchetypeResult['fallbackReason'] = null;
  if (first === undefined) {
    const decided = evaluations.filter((e) => e.status === 'not_met').length;
    const thin = evaluations.filter((e) => e.status === 'insufficient_data').length;
    if (evaluated.some((e) => e.blockedByCoverage)) fallbackReason = 'coverage_blocking';
    else if (decided > 0 && thin <= decided * A.fallback.maxInsufficientPerDecided) fallbackReason = 'no_rule_matched';
    else fallbackReason = 'insufficient_data';
  }
  const others = evaluations.filter((e) => e.id !== first?.id);
  const matched = others.filter((e) => e.status === 'matched');
  const notMet = others
    // A rule with a relative gap of 1 (or unknown) shows no progress at all (for example 0 reviews), and one farther
    // than runnerUp.maxGap from its threshold is not close either (for example 4 reviews against 1089 authored PRs),
    // so neither is a runner-up. [Assumption]
    .filter((e) => e.status === 'not_met' && e.gap !== null && e.gap < 1 && e.gap <= A.runnerUp.maxGap)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.gap ?? 1) - (b.e.gap ?? 1) || a.i - b.i)
    .map((x) => x.e);
  return {
    chosen: first?.id ?? 'builder',
    fallbackReason,
    evaluations,
    runnersUp: [...matched, ...notMet].slice(0, 2).map((e) => e.id),
  };
}
