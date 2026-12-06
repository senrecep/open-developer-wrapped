// Contract types of @odw/analytics (P3 pinned contract, report §10 with the P3 plan deviations).
// Pure type module. Providers are opaque ProviderId strings from the input (rule R12).
import type {
  Availability,
  AttributionPath,
  CanonicalCommit,
  CivilDate,
  CommitAttribution,
  CommitObservation,
  ConnectionId,
  ContributionDay,
  DeveloperIdentity,
  IdentityAliasLink,
  InstantUtc,
  LanguageStat,
  Measured,
  ProviderId,
  PullRequest,
  Repository,
  RepositoryGroup,
  ResolvedCapabilities,
  Review,
  ReviewComment,
  ReviewState,
  Sha,
} from '@odw/domain';

// ---------- pinned contract (paste-identical with the server-read and web briefs) ----------

export type RepoScope = 'all_branches' | 'default_branch';
export interface RepoShaState { repositoryId: string; sha: Sha; reachable: boolean; onDefaultBranch: boolean }
export interface ConnectionInfo { connectionId: ConnectionId; providerId: ProviderId; providerPriority: number; lastSuccessfulSyncAt: InstantUtc | null; status: 'active' | 'disabled' | 'needs_auth' }
export interface CoverageCell { repositoryId: string; connectionId: ConnectionId; fullName: string; month: string /* YYYY-MM, developer tz */; status: 'synced' | 'failed' | 'not_synced'; reason?: string; pushedInMonth: boolean }
export interface AnalyticsInput {
  developer: DeveloperIdentity; aliases: IdentityAliasLink[];
  observations: CommitObservation[];          // all stored, all time
  manualAttributions: CommitAttribution[];    // attributionPath 'manual' only
  repoShas: RepoShaState[];                   // for SHAs present in observations/manualAttributions
  pullRequests: PullRequest[]; reviews: Review[]; reviewComments: ReviewComment[];
  languages: LanguageStat[]; calendar: ContributionDay[];
  repositories: Repository[]; groups: RepositoryGroup[]; connections: ConnectionInfo[];
  capabilities: Record<ConnectionId, ResolvedCapabilities>; coverage: CoverageCell[];
  excludedRepositoryIds: string[];
}
export interface AnalyticsParams {
  period: { kind: 'year' | 'month' | 'custom'; start: CivilDate; endExclusive: CivilDate };
  timezone: string; weekStartsOn: 0 | 1; weekendDays: number[];
  dateBasis: 'author' | 'committer';
  scope: RepoScope; repoScopeOverrides: Record<string, RepoScope>;
  providerIds?: ProviderId[]; connectionIds?: ConnectionId[]; repositoryIds?: string[]; repositoryGroupIds?: string[];
  exclusionMode: 'sha_set' | 'this_copy_only'; forkCredit: 'upstream' | 'both';
  includeOrphaned: boolean; activeDayBasis: 'all_events' | 'commits_only';
  now: InstantUtc;
  /**
   * Optional as-of instant (frozen reports): commits, pull requests, reviews and review comments dated after it are
   * left out, and a merge or close dated after it is undone (the pull request counts as open). Day-level data
   * (contribution calendars), languages and coverage carry no instant and are not cut. Unset: nothing is cut.
   */
  asOf?: InstantUtc;
}
export interface CanonicalBuild {
  commits: ReadonlyMap<Sha, CanonicalCommit>;
  attribution: ReadonlyMap<Sha, AttributionPath>;
  repoMembership: ReadonlyMap<Sha, readonly string[]>;
  issues: Array<{ code: 'sha_parent_mismatch'; sha: Sha }>;
}
export interface StreakResult { length: number; start: CivilDate | null; end: CivilDate | null; continuesFromPreviousPeriod: boolean; continuesIntoNextPeriod: boolean; previousPeriodDataAvailable: Availability<true>; crossBoundaryRuns: Array<{ side: 'start' | 'end'; clippedLength: number; unclippedLength: number }> }

// ---------- lane-owned result types ----------

/** Current streak (§10.2). `length` is clipped to the period so that longest ≥ current always holds. */
export interface CurrentStreakResult {
  length: number;
  start: CivilDate | null;
  end: CivilDate | null;
  /** Length of the whole run, including days before the period start. */
  unclippedLength: number;
  /** The latest successful sync of the selected connections is missing or more than 24 h before `now`. */
  stale: boolean;
  lastSyncAt: InstantUtc | null;
}

export interface MonthCount { month: string /* YYYY-MM */; count: number }
export interface LineageCount {
  /** Stable lineage key: the smallest canonical repository id of the lineage. */
  lineageId: string;
  label: string;
  fullNames: string[];
  repositoryIds: string[];
  commits: number;
  prs: number;
  reviews: number;
}
export interface WeekdayCount {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  count: number;
  /** Occurrences of the weekday in [start, periodEnd). */
  occurrences: number;
  /** count / occurrences; null when the weekday does not occur in the elapsed period. */
  normalized: number | null;
}
export interface VennCell { providers: ProviderId[]; count: number }
export interface ProviderCount { providerId: ProviderId; count: number }
export interface DailyActivity { date: CivilDate; events: number; commits: number }

export interface CommitMetrics {
  /** In-scope, attributed, non-merge canonical commits; coverage = synced / expected (repo, month) cells. */
  total: Availability<Measured<number>>;
  merges: Availability<number>;
  /** Attributed non-merge commits unreachable from every branch tip. Separate count, never in `total`. */
  orphaned: Availability<number>;
  venn: Availability<VennCell[]>;
  byMonth: Availability<MonthCount[]>;
  byRepoGroup: Availability<LineageCount[]>;
  byProvider: Availability<ProviderCount[]>;
  byWeekdayNormalized: Availability<WeekdayCount[]>;
  byHour: Availability<number[]>;
  /** [weekday 0 = Sunday][hour 0..23], raw commit counts. */
  punchCard: Availability<number[][]>;
  /** Commits whose activityAtKind is 'unknown' (hour flagged as approximate). */
  unknownDateKindCount: number;
}

export interface ActivityMetrics {
  activeDays: Availability<number>;
  inactiveDays: Availability<number>;
  avgPerActiveDay: Availability<number>;
  avgPerWeek: Availability<number>;
  avgPerMonth: Availability<number>;
  /** Days of [start, periodEnd) with at least one event; `events` follows params.activeDayBasis. */
  daily: DailyActivity[];
  longestStreak: Availability<StreakResult>;
  currentStreak: Availability<CurrentStreakResult>;
  busiestMonth: Availability<MonthCount | null>;
  busiestWeekday: Availability<WeekdayCount | null>;
  busiestHour: Availability<{ hour: number; count: number } | null>;
  busiestDay: Availability<{ date: CivilDate; count: number } | null>;
  busiestWeek: Availability<{ start: CivilDate; end: CivilDate; count: number } | null>;
}

export interface PullRequestMetrics {
  /** Authored PRs created in the period. */
  authored: Availability<number>;
  merged: Availability<number>;
  closed: Availability<number>;
  /** State as of the last sync. */
  open: Availability<number>;
  /** Open authored PRs known to be drafts. */
  draft: Availability<number>;
  /** Authored merged PRs without a usable merge date (all time; never assigned to a period). */
  mergedDateUnknown: Availability<number>;
  lifetimeMedianHours: Availability<number>;
  lifetimeP90Hours: Availability<number>;
  avgCommits: Availability<Measured<number>>;
  avgFiles: Availability<Measured<number>>;
  avgLines: Availability<Measured<number>>;
  byMonth: Availability<MonthCount[]>;
}

export interface ReviewMetrics {
  /** Distinct canonical PRs not authored by the developer with ≥ 1 review event in the period. */
  prsReviewed: Availability<number>;
  reviewEvents: Availability<number>;
  reviewComments: Availability<number>;
  approvals: Availability<number>;
  /** Approvals without an immutable event date (all time; never assigned to a period). */
  approvedDateUnknown: Availability<number>;
  authoredVsReviewedRatio: Availability<number>;
  byState: Availability<Array<{ state: ReviewState; count: number }>>;
}

export interface LanguageShare { language: string; share: number }
export interface LanguageMetrics {
  shares: LanguageShare[];
  basisMix: { bytes: number; percentage: number; label: number; none: number };
  approximate: boolean;
  caption: string;
}

export interface ContributionMetrics {
  total: number;
  daily: Array<{ date: string; count: number }>;
  calendarLabel: string | null;
  caveat: string | null;
}

export interface CoverageMetrics {
  ratio: Availability<number>;
  synced: number;
  expected: number;
  blocking: boolean;
  failingRepos: Array<{ repositoryId: string; fullName: string; reason: string }>;
}

export type YoyMetricId = 'commits' | 'active_days' | 'prs_merged' | 'reviews_given';
export interface YoyMetric {
  metric: YoyMetricId;
  current: number | null;
  previous: number | null;
  comparable: boolean;
  /** Why the delta is withheld: 'config_changed' | 'coverage_below_threshold' | 'previous_below_threshold' | 'value_unavailable'. */
  reason: string | null;
  /** (current − previous) / previous when comparable. */
  deltaRatio: number | null;
}
export interface YoyResult {
  previousPeriod: { start: CivilDate; endExclusive: CivilDate; periodEnd: CivilDate };
  currentCoverage: number | null;
  previousCoverage: number | null;
  metrics: YoyMetric[];
}

export interface PerConnectionMetrics {
  connectionId: ConnectionId;
  providerId: ProviderId;
  commits: Availability<number>;
  prsMerged: Availability<number>;
  reviewsGiven: Availability<number>;
}

export interface AnalyticsResult {
  period: { start: CivilDate; endExclusive: CivilDate; periodEnd: CivilDate; todayTz: CivilDate; elapsedDays: number };
  configHash: string;
  commits: CommitMetrics;
  activity: ActivityMetrics;
  pullRequests: PullRequestMetrics;
  reviews: ReviewMetrics;
  lines: { added: Availability<Measured<number>>; deleted: Availability<Measured<number>> };
  repos: { active: Availability<number>; top: Availability<LineageCount[]> };
  languages: Availability<Measured<LanguageMetrics>>;
  contributions: Availability<ContributionMetrics>;
  verifiedShare: Availability<Measured<number>>;
  message: { medianLength: Availability<Measured<number>>; conventionalTypes: Availability<Array<{ type: string; count: number }>> };
  coAuthored: Availability<number>;
  coverage: CoverageMetrics;
  identity: { unresolvedConnectionIds: ConnectionId[] };
  perConnection: PerConnectionMetrics[];
  yoy: Availability<YoyResult>;
  issues: CanonicalBuild['issues'];
}
