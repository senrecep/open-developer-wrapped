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
/**
 * Also not available when the report is counted from a public event feed (`basis.kind === 'events'`): the feed has no
 * private-contribution count and names no repositories, so neither is shown (never as zero).
 */
export const LOOKUP_EVENTS_UNAVAILABLE_METRICS = [...LOOKUP_UNAVAILABLE_METRICS, 'private_contributions', 'top_repositories'] as const;
/**
 * Not available when the report is counted repository by repository with the user's own token (`repoCoverage`):
 * there is no private-contribution count and no contribution calendar, and reviews and issues are not counted (never
 * shown as zero). The repositories read are named, with the commits counted in each (lower bounds).
 */
export const LOOKUP_REPOS_UNAVAILABLE_METRICS = [...LOOKUP_UNAVAILABLE_METRICS, 'private_contributions', 'contribution_calendar', 'reviews', 'issues'] as const;
export type LookupUnavailableMetric = (typeof LOOKUP_EVENTS_UNAVAILABLE_METRICS)[number] | (typeof LOOKUP_REPOS_UNAVAILABLE_METRICS)[number];

/** Singular and plural label of one provider count, e.g. ["merge request", "merge requests"]. */
export type LookupCountLabel = readonly [one: string, many: string];

/**
 * How a report was counted when it is not the provider's own contribution calendar (absent: the calendar and the
 * provider's own totals, the P1 shape, unchanged). `events`: counted here from the provider's public event feed, so
 * every figure is approximate and labelled as such.
 */
export interface LookupBasis {
  kind: 'events';
  /** Always true for events: a feed count is not the provider's own total (bulk pushes carry no commit count). */
  approximate: true;
  /** The feed was cut short by the page or time budget: every figure is a lower bound. */
  partial: boolean;
  /** First day the provider still keeps events for, when the period starts before it (the period starts there). */
  coverageStart: CivilDate | null;
  /** The whole year is older than the provider's event retention: there is no data, which is never shown as zero. */
  noData: boolean;
  /** Why data is missing before `coverageStart` or for a `noData` year, e.g. "GitLab event retention". */
  retentionLabel: string;
  /** Labels of the provider counts as this provider names them. */
  countLabels: { commits: LookupCountLabel; pullRequests: LookupCountLabel; reviews: LookupCountLabel; issues: LookupCountLabel };
}

/**
 * How much of the user's repositories a report counted repository by repository read (a provider without a
 * contribution calendar or event feed, read with the user's own token). Every figure carries "partial: N/M
 * repositories" when `partial`; commits are always a lower bound (the commit's own date, the account as author).
 */
export interface LookupRepoCoverage {
  kind: 'repos';
  /** Cut short by the repository cap, the request ceiling or the time budget: every figure is a lower bound. */
  partial: boolean;
  /** Repositories read in full (N). */
  repositoriesRead: number;
  /** Repositories that can hold activity of the year (M). */
  repositoriesTotal: number;
  /** Always true: commits are counted as a lower bound. */
  commitsLowerBound: true;
  /** Labels of the counted figures as this provider names them. */
  countLabels: { commits: LookupCountLabel; pullRequests: LookupCountLabel };
}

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
  /**
   * Contributions to private repositories, as a count only (no names, no dates beyond the calendar). Null when the
   * source has no such count (an events basis lists `private_contributions` in `unavailable`): never shown as zero.
   */
  privateContributions: number | null;
  /** Public repositories with the most commit contributions. `lowerBound`: the provider listed only some of them. */
  topRepositories: { items: Array<{ name: string; commits: number; language: string | null }>; lowerBound: boolean; repositoriesWithCommits: number };
  unavailable: readonly LookupUnavailableMetric[];
  /** Present only when the report is not the provider's contribution calendar (see {@link LookupBasis}). */
  basis?: LookupBasis;
  /** Present only for a report counted repository by repository (see {@link LookupRepoCoverage}). */
  repoCoverage?: LookupRepoCoverage;
}
