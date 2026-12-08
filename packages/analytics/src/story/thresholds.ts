// Story thresholds (§10.7 insights, §10.8 archetypes). Every value is an [Assumption] taken verbatim from the spec
// and kept as the calibrated default: the P5 calibration personas (src/test-support/personas.ts) each land on their
// intended archetype and insights with these values, so none was changed.

/** Shared hour windows (§10.7): night 22:00-03:59 (6 h, baseline 25 %), early 05:00-08:59 (4 h, baseline 4/24). */
export const NIGHT_WINDOW = { startHour: 22, endHourExclusive: 4, baseline: 6 / 24 } as const;
export const EARLY_WINDOW = { startHour: 5, endHourExclusive: 9, baseline: 4 / 24 } as const;

/** Tolerance for threshold comparisons, so a value exactly at a boundary passes despite float rounding. */
export const EPSILON = 1e-9;

/** §10.7 insight preconditions. [Assumption] */
export const INSIGHT_THRESHOLDS = {
  peakMonth: { minTotal: 20, minActiveMonths: 3, minRatioToMedian: 1.5 },
  busiestWeek: { minActiveWeeks: 4, minRatioToMedian: 2 },
  weekendShare: { minActiveDays: 30, minLift: 1.4 },
  nightWork: { minAuthorTimeCommits: 50, minLift: 1.4 },
  streak: { minLongest: 7 },
  reviewBalance: { minReviews: 10, minRatio: 1.5 },
  /**
   * maxMergedAtUnknownShare: the §13.3 screen 8 rule "lifetime hidden when mergedAt is unavailable for > 50 %" also
   * withholds this insight, which quotes the same median (P5 review). [Recommendation]
   */
  fastMerges: { minMerged: 10, maxMergedAtUnknownShare: 0.5 },
  polyglot: { minLanguages: 4, minShare: 0.05, minCoverage: 0.7 },
  topLanguage: { minCoverage: 0.7 },
  topProvider: { minProviders: 2 },
  newRepos: { minDecidableShare: 0.8, minQualifying: 3 },
  yoy: { minAbsDelta: 0.2 },
} as const;

/** §10.8 archetype rules and minimum data. [Assumption] */
export const ARCHETYPE_THRESHOLDS = {
  reviewer: { minRatio: 1.5, minReviews: 25 },
  streakKeeper: { minLongest: 30, minActiveDays: 60 },
  nightOwl: { minLift: 1.6, minAuthorTimeCommits: 100 },
  earlyBird: { minLift: 1.6, minAuthorTimeCommits: 100 },
  weekendWarrior: { minLift: 1.6, minActiveDays: 40 },
  shipper: { minMerged: 50, maxMedianHours: 24 },
  polyglot: { minLanguages: 5, minShare: 0.05, minCoverage: 0.7 },
  deepDiver: { minTopLineageShare: 0.7, minCommits: 100 },
  explorer: { minLineages: 15, minCommitsPerLineage: 3, minCommits: 100 },
  sprinter: { minTopFourWeeksShare: 0.4, minCommits: 100 },
  steadyBuilder: { minActiveWeekRatio: 0.75, minElapsedWeeks: 26 },
  /** A not_met rule is a runner-up only when it is within this relative gap of its threshold (§13.3 screen 10, P5-A13). [Assumption] */
  runnerUp: { maxGap: 0.75 },
  /**
   * Hour-based rules (Night Owl, Early Bird) are capability_unavailable when more than half of the counted commits have
   * a date of unknown kind, or fewer than half carry an author time.
   */
  dateKind: { maxUnknownShare: 0.5, minAuthorTimeShare: 0.5 },
  /** Polyglot is capability_unavailable when more than half of the language weight is label-only. */
  labelOnly: { maxLabelShare: 0.5 },
  /**
   * Builder fallback reason (§10.8 "none matched, or too little data"; §13.3 screen 10). The fallback is
   * 'insufficient_data' when more rules lack their minimum data than were decided (matched or not_met), so a year that
   * only failed the rules with no activity minimum (Reviewer, Steady Builder) is not called "no pattern stood out".
   * 'no_rule_matched' needs at least as many decided rules as rules without enough data. [Assumption]
   */
  fallback: { maxInsufficientPerDecided: 1 },
} as const;

/** Language shares at or above this count as "a language you worked in" (both §10.7 and §10.8). */
export const LANGUAGE_MIN_SHARE = 0.05;

export function atLeast(value: number, threshold: number): boolean {
  return value >= threshold - EPSILON;
}

export function atMost(value: number, threshold: number): boolean {
  return value <= threshold + EPSILON;
}
