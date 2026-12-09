// Public lookup view model (P1 fast lane): the allow-list projection the lookup route stores and serves. Every field is
// listed here; nothing else of the provider response reaches a visitor. Pure types (the web imports them type-only).
import type { CivilDate, InstantUtc } from '@odw/domain';

export const LOOKUP_VIEW_VERSION = 1;

/** A provider-reported count, shown with the provider's name ("GitHub's count"), never re-derived or ranked. */
export interface LookupProviderCount {
  value: number;
}

/** Metrics the fast lane cannot compute from an aggregate; the page lists them as not available, never as zero. */
export const LOOKUP_UNAVAILABLE_METRICS = ['commit_streaks', 'lines_changed', 'commit_times', 'languages_by_size', 'pull_request_lifetimes'] as const;
export type LookupUnavailableMetric = (typeof LOOKUP_UNAVAILABLE_METRICS)[number];

export interface LookupViewModel {
  version: typeof LOOKUP_VIEW_VERSION;
  /** Always the aggregate fast lane: a fast report from provider totals, not a full sync. */
  lane: 'aggregate';
  account: { login: string; profileUrl: string };
  /** Display name of the provider ("GitHub"), for the count qualifiers. */
  providerName: string;
  year: number;
  /** Days read: [start, endExclusive). `complete` is false for the current year (read up to the fetch time). */
  period: { start: CivilDate; endExclusive: CivilDate; complete: boolean };
  fetchedAt: InstantUtc;
  /** The provider's public contribution calendar over the period (contributions, not commits). */
  contributions: {
    total: number;
    label: string;
    caveat: string | null;
    /** Days with at least one contribution. */
    activeDays: number;
    /** Longest run of consecutive days with contributions inside the period. */
    longestStreak: number;
    busiestDay: { date: CivilDate; count: number } | null;
    byMonth: Array<{ month: string; count: number }>;
    daily: Array<{ date: CivilDate; count: number }>;
  };
  /** The provider's own counts for the period. */
  providerCounts: {
    commits: LookupProviderCount;
    pullRequests: LookupProviderCount;
    reviews: LookupProviderCount;
    issues: LookupProviderCount;
  };
  /** Contributions to private repositories, as a count only (no names, no dates beyond the calendar). */
  privateContributions: number;
  /** Public repositories with the most commit contributions. `lowerBound`: the provider listed only some of them. */
  topRepositories: { items: Array<{ name: string; commits: number; language: string | null }>; lowerBound: boolean; repositoriesWithCommits: number };
  unavailable: readonly LookupUnavailableMetric[];
}
