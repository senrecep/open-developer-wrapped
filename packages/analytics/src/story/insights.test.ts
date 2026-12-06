// §10.7 boundary tests: for every insight precondition, a value just below the threshold yields no insight and the
// threshold itself yields one. Each case starts from a computed persona and changes only the numbers under test.
import { available, type CivilDate } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { PROV_ALPHA, PROV_BETA, persona } from '../test-support/index.js';
import type { AnalyticsResult } from '../types.js';
import { computeStory, INSIGHT_THRESHOLDS as T, selectInsights, type InsightKind } from './index.js';
import type { StorySignals } from './signals.js';

const base = computeStory(persona('polyglot').input, persona('polyglot').params);

type Patch = { result?: ((r: AnalyticsResult) => void) | undefined; signals?: Partial<StorySignals> };

function kinds(p: Patch): InsightKind[] {
  const result = structuredClone(base.result);
  p.result?.(result);
  return selectInsights(result, { ...structuredClone(base.signals), ...p.signals }).map((i) => i.id);
}

function boundary(kind: InsightKind, below: Patch, at: Patch): void {
  expect(kinds(below)).not.toContain(kind);
  expect(kinds(at)).toContain(kind);
}

const d = (s: string): CivilDate => s as CivilDate;

describe('selectInsights boundaries (§10.7)', () => {
  it('peak_month: ratio to the median active month ≥ 1.5', () => {
    const month = (n: number): Patch => ({
      result: (r) => (r.activity.busiestMonth = available({ month: '2025-03', count: n })),
      signals: { totalCommits: 60, activeMonths: 3, medianActiveMonthCommits: 10 },
    });
    boundary('peak_month', month(14), month(15));
    const atMin = (o: Partial<StorySignals>): Patch => ({ result: month(15).result, signals: { totalCommits: 60, activeMonths: 3, medianActiveMonthCommits: 10, ...o } });
    boundary('peak_month', atMin({ totalCommits: T.peakMonth.minTotal - 1 }), atMin({ totalCommits: T.peakMonth.minTotal }));
    boundary('peak_month', atMin({ activeMonths: T.peakMonth.minActiveMonths - 1 }), atMin({ activeMonths: T.peakMonth.minActiveMonths }));
  });

  it('busiest_week: max 7-day window ≥ 2 × median window, with ≥ 4 active weeks', () => {
    const week = (n: number, activeWeeks = 4): Patch => ({ signals: { maxWindow7: { start: d('2025-03-03'), end: d('2025-03-09'), n }, medianWindow7: 10, activeWeeks } });
    boundary('busiest_week', week(19), week(20));
    boundary('busiest_week', week(20, T.busiestWeek.minActiveWeeks - 1), week(20, T.busiestWeek.minActiveWeeks));
  });

  it('weekend_share: weekend lift ≥ 1.4 with ≥ 30 active days', () => {
    // 20 of 70 elapsed days are weekend days (baseline 2/7); 40 of 100 commits on weekends is a lift of exactly 1.4.
    const weekend = (commits: number, activeDays = 30): Patch => ({ signals: { totalCommits: 100, weekendCommits: commits, weekendDaysElapsed: 20, elapsedDays: 70, activeDays } });
    boundary('weekend_share', weekend(39), weekend(40));
    boundary('weekend_share', weekend(40, T.weekendShare.minActiveDays - 1), weekend(40, T.weekendShare.minActiveDays));
  });

  it('night_work: night lift ≥ 1.4 over ≥ 50 author-time commits', () => {
    boundary('night_work', { signals: { commitsWithAuthorTime: 100, nightCommits: 34 } }, { signals: { commitsWithAuthorTime: 100, nightCommits: 35 } });
    boundary('night_work', { signals: { commitsWithAuthorTime: 49, nightCommits: 49 } }, { signals: { commitsWithAuthorTime: 50, nightCommits: 50 } });
  });

  it('streak: longest streak ≥ 7 days', () => {
    const streak = (length: number): Patch => ({
      result: (r) =>
        (r.activity.longestStreak = available({
          length,
          start: d('2025-03-03'),
          end: d('2025-03-20'),
          continuesFromPreviousPeriod: false,
          continuesIntoNextPeriod: false,
          previousPeriodDataAvailable: available(true as const),
          crossBoundaryRuns: [],
        })),
    });
    boundary('streak', streak(T.streak.minLongest - 1), streak(T.streak.minLongest));
  });

  it('review_balance: ≥ 10 reviews and reviews ≥ 1.5 × authored PRs', () => {
    const rv = (reviews: number, authored: number): Patch => ({
      result: (r) => {
        r.reviews.prsReviewed = available(reviews);
        r.pullRequests.authored = available(authored);
      },
    });
    boundary('review_balance', rv(15, 11), rv(15, 10));
    boundary('review_balance', rv(9, 0), rv(10, 0));
  });

  it('fast_merges: ≥ 10 merged PRs with a median lifetime', () => {
    const merged = (n: number): Patch => ({
      result: (r) => {
        r.pullRequests.merged = available(n);
        r.pullRequests.lifetimeMedianHours = available(5);
      },
    });
    boundary('fast_merges', merged(T.fastMerges.minMerged - 1), merged(T.fastMerges.minMerged));
  });

  it('polyglot: ≥ 4 languages at ≥ 5 % with language coverage ≥ 0.7', () => {
    boundary('polyglot', { signals: { languagesAtOrAbove5pct: 3, languageCoverage: 1 } }, { signals: { languagesAtOrAbove5pct: 4, languageCoverage: 1 } });
    boundary('polyglot', { signals: { languagesAtOrAbove5pct: 4, languageCoverage: 0.69 } }, { signals: { languagesAtOrAbove5pct: 4, languageCoverage: 0.7 } });
  });

  it('top_language: language coverage ≥ 0.7', () => {
    boundary('top_language', { signals: { languageCoverage: 0.69 } }, { signals: { languageCoverage: 0.7 } });
  });

  it('top_repo: only when the commit coverage gate passes', () => {
    boundary('top_repo', { result: (r) => (r.coverage.blocking = true) }, { result: (r) => (r.coverage.blocking = false) });
  });

  it('top_provider: at least 2 providers with activity', () => {
    const providers = (n: number): Patch => ({
      signals: { providersWithActivity: n },
      result: (r) =>
        (r.commits.byProvider = available([
          { providerId: PROV_ALPHA, count: 40 },
          { providerId: PROV_BETA, count: 20 },
        ])),
    });
    boundary('top_provider', providers(1), providers(2));
  });

  it('new_repos: ≥ 3 qualifying with ≥ 80 % of active repositories decidable', () => {
    boundary('new_repos', { signals: { newRepos: { decidable: 10, active: 10, qualifying: 2 } } }, { signals: { newRepos: { decidable: 10, active: 10, qualifying: 3 } } });
    boundary('new_repos', { signals: { newRepos: { decidable: 7, active: 10, qualifying: 5 } } }, { signals: { newRepos: { decidable: 8, active: 10, qualifying: 5 } } });
  });

  it('yoy: a comparable metric with |Δ| ≥ 20 %', () => {
    const yoy = (deltaRatio: number): Patch => ({
      result: (r) =>
        (r.yoy = available({
          previousPeriod: { start: d('2024-01-01'), endExclusive: d('2025-01-01'), periodEnd: d('2024-12-31') },
          currentCoverage: 1,
          previousCoverage: 1,
          metrics: [{ metric: 'commits', current: 100 * (1 + deltaRatio), previous: 100, comparable: true, reason: null, deltaRatio }],
        })),
    });
    boundary('yoy', yoy(0.19), yoy(0.2));
    boundary('yoy', yoy(-0.19), yoy(-0.2));
  });

  it('emits insights in the fixed §10.7 order', () => {
    const order = ['peak_month', 'busiest_week', 'weekend_share', 'night_work', 'streak', 'review_balance', 'fast_merges', 'polyglot', 'top_language', 'top_repo', 'top_provider', 'new_repos', 'yoy'];
    const seen = kinds({ signals: { languagesAtOrAbove5pct: 5, languageCoverage: 1, commitsWithAuthorTime: 100, nightCommits: 60 } });
    expect(seen).toEqual(order.filter((k) => seen.includes(k as InsightKind)));
  });
});
