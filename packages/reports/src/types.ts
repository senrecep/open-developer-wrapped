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
export interface TileModel { id: KpiId; label: string; state: TileState; detail: string | null; aboutHref: string }
export interface ChartPoint { key: string; label: string; value: number }
export interface HeatmapModel { source: 'activity' | 'contributions'; calendarLabel: string; caveat: string | null; weeks: Array<Array<{ date: CivilDate; count: number; level: 0 | 1 | 2 | 3 | 4 } | null>> }
export type Section<T> = { state: 'ready'; data: T } | { state: 'empty'; message: string } | { state: 'unavailable'; reason: string; caveat: string | null } | { state: 'not_collected'; reason: NotCollectedReason; cta: { label: string; href: string } };
export interface DashboardViewModel {
  schemaVersion: 1; configHash: string; state: 'empty' | 'ready';
  header: { period: { kind: 'year' | 'month' | 'custom'; start: CivilDate; endExclusive: CivilDate; label: string }; availableYears: number[]; scope: RepoScope | 'mixed'; providers: Array<{ connectionId: ConnectionId; providerId: ProviderId; selected: boolean }>; lastSyncAt: InstantUtc | null; stale: boolean };
  kpis: TileModel[]; // exactly 8, in KpiId order
  heatmap: { activity: HeatmapModel; contributions: HeatmapModel | null };
  monthly: Section<ChartPoint[]>; punchCard: Section<{ weekdays: string[]; cells: number[][]; max: number }>;
  topRepos: Section<Array<{ label: string; fullNames: string[]; commits: number; prs: number }>>;
  languages: Section<{ shares: Array<{ language: string; share: number }>; approximate: boolean; caption: string }>;
  prFunnel: Section<{ opened: number; merged: number; closed: number; open: number; draft: number; mergedDateUnknown: number }>;
  prLifetime: Section<{ medianHours: number; p90Hours: number }>;
  reviewDonut: Section<Array<{ state: string; count: number }>>;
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
