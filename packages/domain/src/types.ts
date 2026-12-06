// Core domain types, transcribed from docs/RESEARCH_AND_ARCHITECTURE_REPORT.md §8.1 (rev2+).
// Pure type module: no runtime code, no imports (rule R2).

// ---------- primitives ----------

/**
 * Provider identifier. Open set, validated by the provider registry.
 * Deviation from §8.1: the report lists the known provider literals in this union. Rule R12 forbids provider id
 * string literals outside the provider packages, so the domain keeps the open `string` form only.
 */
export type ProviderId = string;
/** ULID, local. */
export type ConnectionId = string & { readonly __brand: 'ConnectionId' };
export type DeveloperId = string & { readonly __brand: 'DeveloperId' };
/** Full 40 (SHA-1) or 64 (SHA-256) hex, lowercase; never abbreviated. */
export type Sha = string & { readonly __brand: 'Sha' };
/** ISO-8601 with Z. */
export type InstantUtc = string & { readonly __brand: 'InstantUtc' };
/** YYYY-MM-DD in the developer timezone. */
export type CivilDate = string & { readonly __brand: 'CivilDate' };

/** Three-state availability; `zero` is just an available value of 0. */
export type Availability<T> =
  | { status: 'available'; value: T }
  | { status: 'unavailable'; reason: UnavailableReason; detail?: string }
  | { status: 'not_collected'; reason?: NotCollectedReason };

export type NotCollectedReason = 'disabled_by_user' | 'not_synced_yet' | 'expensive_opt_in' | 'out_of_range' | 'out_of_scope';

/** Open union: providers may add reasons; analytics only branches on the known ones and renders others generically. */
export type UnavailableReason =
  | 'provider_does_not_support' // e.g. language bytes on a provider without them
  | 'instance_version_too_old' // self-managed capability probe
  | 'insufficient_permission' // scope/permission missing
  | 'auth_type_limitation' // e.g. calendar under an app token
  | 'access_lost' // repo deleted / access revoked after collection
  | 'retention_expired' // e.g. provider event retention
  | 'identity_unresolved' // data exists, but no confirmed alias links it to the developer
  | 'provider_error' // persistent failure, see SyncIssue
  | (string & {});

// ---------- capabilities (§7.1; provider-sdk re-exports them) ----------

export type CapabilityKey =
  | 'repositories'
  | 'branches'
  | 'commits'
  | 'commitStats'
  | 'prStats'
  | 'pullRequests'
  | 'reviews'
  | 'reviewComments'
  | 'languages'
  | 'contributionCalendar'
  | 'commitVerification'
  | (string & {});

export type CapabilitySupport = 'native' | 'computed' | 'partial' | 'unavailable';
export type CapabilityCostHint = 'cheap' | 'per_item' | 'expensive';

/**
 * Cost model of a capability that runs only after the user opts in per connection (e.g. per-commit line stats on a
 * provider that needs one request per commit). Used for the cost preview and by sync to pick what to fetch.
 */
export interface CapabilityOptIn {
  requestsPerItem: number;
  requestsPerHour: number;
  skipMergeCommits: boolean;
}

export interface CapabilityState {
  support: CapabilitySupport;
  reason?: UnavailableReason;
  costHint?: CapabilityCostHint;
  /** Shown by the UI; no provider literal in web code. */
  display: { label: string; caveat?: string };
  /** Present => the capability runs only when the connection's opt-in for this capability key is enabled. */
  optIn?: CapabilityOptIn;
}

/** Named in the §7 module table; the per-key capability map used by manifests and resolved capabilities. */
export type CapabilityMap = Record<CapabilityKey, CapabilityState>;

export interface CapabilitySemantics {
  commitDateKind: DateKind;
  commitWalk: 'graph_closure' | 'filtered_by_author';
  prListing: 'viewer_authored' | 'per_repo';
  languageMeasure: LanguageMeasurementKind;
  calendarLabel?: string;
  calendarCaveat?: string;
  dateCaveat?: string;
  /** The adapter honours `CommitQuery.exclude` (per-branch walks exclude the default branch, §12.4 step 3). */
  branchExclude?: boolean;
  /**
   * Client-side cost cap for commit walks the provider cannot bound server-side (§9.5). `defaultMaxPages` is the
   * number of commit-walk pages one sync run may fetch per repository, counted across all branch walks. When the
   * budget runs out the walk checkpoints its cursor and resumes on the next run (a capped stream has not ended);
   * the run raises a `heuristic_stop` issue. Absent: no cap.
   */
  walkCostCap?: { defaultMaxPages: number };
  /**
   * The adapter honours `CommitQuery.authorFilter.externalUserId` (an id filter that also matches commits under the
   * account's provider-linked emails) and `CommitQuery.since`. Enables the filtered commit walk for repositories
   * whose yearly commit volume exceeds the configured threshold (§12.4 filtered mode).
   */
  authorFilteredWalk?: boolean;
}

export interface ResolvedCapabilities {
  manifestVersion: string;
  resolvedAt: InstantUtc;
  states: CapabilityMap;
  semantics: CapabilitySemantics;
}

/** Per-field: some providers report file counts but not lines. */
export interface DiffStats {
  additions: Availability<number>;
  deletions: Availability<number>;
  changedFiles: Availability<number>;
}

/** Aggregates computed over partially-available inputs. coverage < 1 => UI shows "≥" / note. */
export interface Measured<T> {
  value: T;
  coverage: { available: number; total: number };
}

// ---------- provenance ----------

export interface SourceRecord {
  provider: ProviderId;
  connectionId: ConnectionId;
  /** Cloud vs self-managed instance. */
  instanceBaseUrl: string;
  /** Provider's id for this object (node id, uuid, iid...). */
  externalId: string;
  /** Logical endpoint key, e.g. 'gql:Repository.history'; no tokens/query secrets. */
  endpoint: string;
  /** e.g. pinned API version header value, or self-managed instance version. */
  apiVersion?: string;
  fetchedAt: InstantUtc;
  syncRunId: string;
  /** Provider contract semver that produced the mapping. */
  contractVersion: string;
  /** Bump => re-fetch of the affected stream. */
  mapperVersion: number;
}

// ---------- identity ----------

/** "me" (single-user v1); every owned row carries developer_id. */
export interface DeveloperIdentity {
  id: DeveloperId;
  displayName: string;
  /** IANA, used for all calendar bucketing. */
  timezone: string;
  weekStartsOn: 0 | 1;
  /** Default [6, 0]; configurable. */
  weekendDays: number[];
}

export type IdentityAlias =
  | { kind: 'provider_account'; provider: ProviderId; instanceBaseUrl: string; externalUserId: string; username?: string }
  | { kind: 'email'; email: string /* lowercased, trimmed */ }
  | { kind: 'git_name'; name: string }; // never used for matching by default (weak); kept for display / manual opt-in

export type IdentityAliasStatus = 'confirmed' | 'suggested' | 'rejected';
export type IdentityAliasSource = 'connected_account' | 'provider_email_api' | 'manual' | 'observed_in_commits';

export interface IdentityAliasLink {
  developerId: DeveloperId;
  alias: IdentityAlias;
  /** Only 'confirmed' counts. */
  status: IdentityAliasStatus;
  source: IdentityAliasSource;
  confirmedAt?: InstantUtc;
}
// Only `connected_account` aliases start confirmed. Provider-verified emails start `suggested` and are confirmed in a
// first-run review.

/** Raw person reference as seen in one source record (never merged automatically). */
export interface ContributorRef {
  provider: ProviderId;
  instanceBaseUrl: string;
  /** Provider user id (node id / account id / numeric id). */
  externalUserId?: string;
  username?: string;
  displayName?: string;
  /** From git metadata; may be noreply. */
  email?: string;
  /** Verbatim "Name <email>" when the provider only gives the raw author string. */
  rawAuthor?: string;
  isBot?: boolean;
}

// ---------- connections, owners & repos ----------

export type ConnectionStatus = 'active' | 'needs_reauth' | 'pending_approval' | 'rate_limited' | 'error' | 'disabled';

export interface ProviderConnection {
  id: ConnectionId;
  developerId: DeveloperId;
  provider: ProviderId;
  instanceBaseUrl: string;
  /** Open. */
  authKind: 'oauth' | 'token' | (string & {});
  /** Manifest-defined auth method id. */
  authMethodId: string;
  /** Distinguishes two tokens of one account, e.g. PAT resource owner. */
  credentialScopeKey: string;
  externalAccountId: string;
  username: string;
  displayName?: string;
  connectedAt: InstantUtc;
  lastSyncAt?: InstantUtc;
  status: ConnectionStatus;
  /** Resolved at connect time + refreshed on version change (§9.2). */
  capabilities: ResolvedCapabilities;
}

/** Namespace that owns repositories: user/org, workspace, group/user namespace. */
export interface Owner {
  id: string;
  connectionId: ConnectionId;
  externalOwnerId: string;
  kind: 'user' | 'organization' | 'workspace' | 'group' | (string & {});
  login: string;
  displayName?: string;
}

export type RepositoryVisibility = 'public' | 'private' | 'internal';
export type RepositoryAccessState = 'accessible' | 'lost' | 'deleted';

/** One per (connection, external repo); several may share a canonical repo. */
export interface Repository {
  /** Local ULID. */
  id: string;
  connectionId: ConnectionId;
  /** (provider, instanceBaseUrl, externalRepositoryId), shared across connections. */
  canonicalRepositoryId: string;
  ownerId: string;
  provider: ProviderId;
  externalRepositoryId: string;
  name: string;
  fullName: string;
  /** Subject to privacy settings. */
  description: Availability<string>;
  visibility: RepositoryVisibility;
  defaultBranch?: string;
  createdAt?: InstantUtc;
  updatedAt?: InstantUtc;
  pushedAt?: InstantUtc;
  webUrl: string;
  isFork: Availability<boolean>;
  isArchived: Availability<boolean>;
  /** Keep history, mark. */
  accessState: RepositoryAccessState;
  source: SourceRecord;
}

/** User-defined, e.g. mirrors, renames or a product spanning repos. */
export interface RepositoryGroup {
  id: string;
  name: string;
  /** 'lineage' = rename/transfer chain. */
  kind: 'mirror_set' | 'lineage' | 'custom';
  /** Canonical repository ids. */
  members: string[];
  /** Groups are never auto-created; suggestions are separate. */
  confirmedByUser: true;
}

// ---------- commits ----------

export type DateKind = 'author' | 'committer' | 'unknown';

/** One per (connection, repository, sha). */
export interface CommitObservation {
  connectionId: ConnectionId;
  repositoryId: string;
  sha: Sha;
  author: ContributorRef;
  committer?: ContributorRef;
  /** Parsed from trailers; stored even when message text is not. */
  coAuthors: Availability<ContributorRef[]>;
  authorDate: Availability<InstantUtc>;
  /** Verbatim provider string (offset kept) for re-bucketing. */
  authorDateRaw?: string;
  /** Only if the raw string carries an offset. */
  authorTzOffsetMinutes: Availability<number>;
  committerDate: Availability<InstantUtc>;
  /** Whatever the provider returned as "the" date. */
  providerDate: InstantUtc;
  providerDateKind: DateKind;
  parentShas: Sha[];
  /** Default not_collected (§11.4). */
  message: SensitiveText;
  /** Always stored; feeds message stats. */
  messageLength: number;
  /** 'feat' | 'fix' | ...; parsed at ingest, text then discarded. */
  conventionalType?: string;
  stats: DiffStats;
  verification: Availability<{ verified: boolean; reason?: string }>;
  source: SourceRecord;
}

/** One per sha, derived (rebuildable) from observations. */
export interface CanonicalCommit {
  sha: Sha;
  /** max(parentShas.length) > 1 over all observations. */
  isMerge: boolean;
  /** Chosen date, see §10.1. */
  activityAt: InstantUtc;
  activityAtKind: DateKind;
  observationCount: number;
  providers: ProviderId[];
  /** Deterministic pick, §10.3. */
  stats: DiffStats;
  /** Observations disagreed on available stats. */
  statsConflict: boolean;
}

/** Path by which a canonical commit is attributed to the developer (table `commit_attribution`). */
export type AttributionPath = 'provider_account' | 'email' | 'manual';

export interface CommitAttribution {
  developerId: DeveloperId;
  sha: Sha;
  attributionPath: AttributionPath;
}

// ---------- sensitive text (§11.4) ----------

/** No HMAC mode. Length, conventional type and co-authors have their own fields. */
export type SensitiveText = { mode: 'stored'; text: string } | { mode: 'not_collected' };

/** Per-field collection setting (§11.4 table). */
export type SensitiveFieldMode = 'store' | 'not_collected';

/** Toggleable sensitive fields. Commit author email is always stored (attribution) and has no toggle. */
export interface SensitiveFieldSettings {
  commitMessage: SensitiveFieldMode;
  prTitle: SensitiveFieldMode;
  repoDescription: SensitiveFieldMode;
}

// ---------- PRs, reviews, review comments ----------

export type PullRequestState = 'open' | 'merged' | 'closed';
export type MergedAtMethod = 'native' | 'activity_log' | 'merge_commit_date';

/** One per (connection, repo, number); canonical PR dedups across connections. */
export interface PullRequest {
  id: string;
  /** (provider, instanceBaseUrl, externalRepositoryId, number). */
  canonicalPullRequestId: string;
  connectionId: ConnectionId;
  repositoryId: string;
  provider: ProviderId;
  externalPullRequestId: string;
  number: number;
  author: ContributorRef;
  title: SensitiveText;
  /** Normalized; mapping table in §10.2. */
  state: PullRequestState;
  /** Verbatim provider value. */
  originalState: string;
  isDraft: Availability<boolean>;
  createdAt: InstantUtc;
  updatedAt?: InstantUtc;
  /** null = not merged; unavailable = merged, date unknown. */
  mergedAt: Availability<InstantUtc | null>;
  mergedAtMethod?: MergedAtMethod;
  closedAt: Availability<InstantUtc | null>;
  commitCount: Availability<number>;
  stats: DiffStats;
  source: SourceRecord;
}

export type ReviewState = 'approved' | 'changes_requested' | 'commented' | 'reviewed' | 'dismissed';
export type RecordIdKind = 'native' | 'derived';

export interface Review {
  /** Native id, or derived key (see §8.3). */
  id: string;
  idKind: RecordIdKind;
  pullRequestId: string;
  canonicalPullRequestId: string;
  reviewer: ContributorRef;
  /** 'reviewed' = providers without approve/request-changes semantics. */
  state: ReviewState;
  /** Immutable event time only. */
  eventDate: Availability<InstantUtc>;
  /** Identical derived keys collapse with a count. */
  multiplicity: number;
  source: SourceRecord;
}

/** Inline/diff comments as a count source only; the body is never stored. */
export interface ReviewComment {
  id: string;
  idKind: RecordIdKind;
  pullRequestId: string;
  canonicalPullRequestId: string;
  author: ContributorRef;
  createdAt: InstantUtc;
  kind: 'inline' | 'general';
  source: SourceRecord;
}

export type ActivityEventKind = 'commit' | 'pr_opened' | 'pr_merged' | 'review' | 'review_comment';

/** Derived, rebuildable stream used for active days, streaks and heatmaps. */
export interface ActivityEvent {
  developerId: DeveloperId;
  kind: ActivityEventKind;
  /** Sha or canonical id. */
  ref: string;
  at: InstantUtc;
  /** Bucketed in DeveloperIdentity.timezone at build time. */
  localDate: CivilDate;
  canonicalRepositoryId: string;
}

// ---------- languages ----------

export type LanguageMeasurementKind = 'bytes' | 'percentage' | 'label';

/** Dated snapshot. An available-but-empty language map means "no detected languages", not unavailable. */
export interface LanguageStat {
  repositoryId: string;
  /** Provider's name; normalization table maps aliases. */
  language: string;
  kind: LanguageMeasurementKind;
  /** bytes | 0..100 | 1 for label. */
  value: number;
  /** Capture date; trends only across captured snapshots. */
  asOfDate: CivilDate;
  source: SourceRecord;
}

// ---------- provider-style contribution calendar (separate metric) ----------

export interface ContributionDay {
  connectionId: ConnectionId;
  /** YYYY-MM-DD, provider-bucketed. */
  date: string;
  count: number;
  source: SourceRecord;
}

// ---------- sync ----------

export type SyncCheckpointStatus = 'idle' | 'in_progress' | 'partial' | 'failed';

export interface SyncCheckpoint {
  connectionId: ConnectionId;
  /** null for connection-level streams (PR search, calendar). */
  repositoryId: string | null;
  /** Open: 'repo_meta' | 'languages' | `commits:${ref}` | 'prs' | 'reviews' | ... */
  stream: string;
  /** Opaque provider cursor for an in-flight walk (resume). */
  cursor?: string;
  /** Hash of the query that produced `cursor`, walk tip SHA included; mismatch => discard cursor. */
  queryHash: string;
  /** Only in filtered mode (§12.4). */
  authorFilterHash?: string;
  /** = walkStartedAt of the last complete walk. */
  highWatermark?: InstantUtc;
  /** Diagnostic only. */
  maxObservedDate?: InstantUtc;
  /** Branch tip at last complete walk. */
  lastTipSha?: Sha;
  /** Collected range for this stream. */
  rangeStart: InstantUtc;
  lastCompletedAt?: InstantUtc;
  lastReconciledAt?: InstantUtc;
  status: SyncCheckpointStatus;
}
