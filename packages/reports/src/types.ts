// Dashboard view model (§10.9, §13.5). Pinned contract, paste-identical with the server-read and web briefs.
import type { CivilDate, ConnectionId, InstantUtc, NotCollectedReason, ProviderId } from '@odw/domain';
import type { RepoScope } from '@odw/analytics';

export type KpiId = 'commits' | 'active_days' | 'current_streak' | 'longest_streak' | 'active_repos' | 'prs_merged' | 'reviews_given' | 'lines_changed';
export type TileState =
  | { kind: 'value'; value: number; display: string }
  | { kind: 'zero' }
  | { kind: 'partial'; lowerBound: number; display: string /* '≥ 12' */; missingRepos: Array<{ fullName: string; reason: string }> }
  | { kind: 'unavailable'; reason: string; providerIds: ProviderId[]; caveat: string | null; aboutHref: string }
  | { kind: 'not_collected'; reason: NotCollectedReason; cta: { label: string; href: string } }
  | { kind: 'identity_unresolved'; cta: { label: string; href: '/identity' } };
/**
 * Dashboard reading ids: the Wrapped/share KPI ids plus `prs_opened`. KpiId itself stays pinned because the Wrapped
 * summary and share card map over it exhaustively.
 */
export type DashboardKpiId = KpiId | 'prs_opened';
export interface TileModel {
  id: DashboardKpiId; label: string; state: TileState; detail: string | null; aboutHref: string;
  /** Additive: short unit beside the value ('days', 'PRs reviewed'). */
  unit?: string | null;
  /** Additive: methodology footnote shown under the reading row. */
  footnote?: string | null;
}
/** One calendar month of the period. Months after the period end are present with `elapsed: false` and value 0. */
export interface MonthlyPoint { month: string /* YYYY-MM */; label: string; value: number; elapsed: boolean; record: boolean }
export interface MonthlyModel {
  points: MonthlyPoint[];
  total: number;
  /** total / elapsedMonths (mean of observed months). */
  normal: number;
  normalLabel: 'mean of observed months';
  elapsedMonths: number;
}
export interface LanguageRow {
  language: string;
  /** fraction of all activity, incl. activity of unknown language, 0..1 */
  share: number;
  /** whole percent; rows sum to exactly 100 */
  percent: number;
  /** 'other' folds the languages past the top six, 'unknown' is activity without language data. Optional: older answers lack it. */
  kind?: 'language' | 'other' | 'unknown';
}
export interface LanguagesModel {
  /**
   * The Wrapped rows: top six languages by share, then 'Other languages', then 'Unknown language' (kept even at 0%);
   * percents sum to 100.
   */
  shares: LanguageRow[];
  approximate: boolean;
  caption: string;
  /** The unknown-language row again (same whole percent) with its repository count and reason. Null when there is none. */
  notDetected: { share: number; percent: number; repoCount: number; reason: string } | null;
}
export interface RecordsModel {
  busiestDay: { date: CivilDate; count: number } | null;
  longestStreak: { days: number; start: CivilDate; end: CivilDate } | null;
  busiestMonth: { month: string; count: number } | null;
  busiestWeek: { start: CivilDate; count: number } | null;
  currentStreak: { days: number; start: CivilDate } | null;
}
export interface ProviderBandModel {
  /** Partition of the counted commits by the set of providers that saw each commit (overlap cells have 2+ ids). */
  segments: Array<{ providerIds: ProviderId[]; commits: number }>;
  total: number;
}
export interface TopRepoRow { label: string; fullNames: string[]; commits: number; prs: number; /** commits / commits KPI */ share: number; primaryLanguage: string | null; activeDays: number }
export interface ChartPoint { key: string; label: string; value: number }
export interface HeatmapModel { source: 'activity' | 'contributions'; calendarLabel: string; caveat: string | null; weeks: Array<Array<{ date: CivilDate; count: number; level: 0 | 1 | 2 | 3 | 4 } | null>> }
export type Section<T> = { state: 'ready'; data: T } | { state: 'empty'; message: string } | { state: 'unavailable'; reason: string; caveat: string | null } | { state: 'not_collected'; reason: NotCollectedReason; cta: { label: string; href: string } };
export interface DashboardViewModel {
  schemaVersion: 1; configHash: string; state: 'empty' | 'ready';
  header: { period: { kind: 'year' | 'month' | 'custom'; start: CivilDate; endExclusive: CivilDate; label: string }; availableYears: number[]; scope: RepoScope | 'mixed'; providers: Array<{ connectionId: ConnectionId; providerId: ProviderId; selected: boolean }>; lastSyncAt: InstantUtc | null; stale: boolean };
  kpis: TileModel[]; // exactly 9, in DASHBOARD_KPI_ORDER
  /** The six readings of the headline row, in display order. */
  headline: DashboardKpiId[];
  heatmap: { activity: HeatmapModel; contributions: HeatmapModel | null };
  monthly: Section<MonthlyModel>; punchCard: Section<{ weekdays: string[]; cells: number[][]; max: number }>;
  topRepos: Section<{ rows: TopRepoRow[]; /** active repositories in the period */ totalRepos: number }>;
  languages: Section<LanguagesModel>;
  records: Section<RecordsModel>;
  prFunnel: Section<{ opened: number; merged: number; closed: number; open: number; draft: number; mergedDateUnknown: number }>;
  prLifetime: Section<{ medianHours: number; p90Hours: number }>;
  /** byState sums to `total` (review submissions); `prsReviewed` is the distinct pull requests they were on. */
  reviewDonut: Section<{ byState: Array<{ state: string; count: number }>; total: number; prsReviewed: number | null }>;
  /** Null when commits are unavailable. Sums to the commits reading. */
  providerBand: ProviderBandModel | null;
  /** Per connection; a commit seen by two connections counts in both. */
  providerSplit: Array<{ connectionId: ConnectionId; providerId: ProviderId; commits: number | null; prsMerged: number | null; reviewsGiven: number | null }>;
  coverage: {
    ratio: number | null; blocking: boolean; failingRepos: Array<{ fullName: string; reason: string }>;
    /** P8 (additive): set only when non-empty. Repositories whose listing covers only the developer's own commits. */
    caveatRepos?: Array<{ fullName: string; caveat: 'filtered_mode' }>;
  };
  syncIssues: Array<{ code: string; fullName: string | null; count: number }>;
  /**
   * P4 (additive, schemaVersion stays 1): set exactly when some counted commits carry a date of unknown kind
   * (author vs committer). `providerIds` are the selected connections' providers that declare
   * `semantics.commitDateKind === 'unknown'`; `text` is the first such connection's `semantics.dateCaveat`, else a
   * generic sentence. Consumers treat an absent field (older server) as null.
   */
  dateKindCaveat: { count: number; text: string; providerIds: ProviderId[] } | null;
  /**
   * P8 (additive, schemaVersion stays 1): commits authored by someone else that list the developer in a
   * `Co-authored-by` trailer. Shown beside the KPIs, never one of them and never part of any total. `detail` names the
   * trailer coverage when some repositories were not read ('trailers read in 3 of 4 repositories'). Consumers treat an
   * absent field (older server) as not shown.
   */
  coAuthored?: CoAuthoredTile;
}

export interface CoAuthoredTile {
  id: 'co_authored';
  label: 'Co-authored commits';
  note: 'not included in totals';
  state: Extract<TileState, { kind: 'value' | 'zero' | 'unavailable' | 'not_collected' | 'identity_unresolved' }>;
  detail: string | null;
  aboutHref: string;
}
