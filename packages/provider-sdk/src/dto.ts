// DTO and query specification (report §9.2a). Plain JSON shapes returned by adapters: the domain types minus local
// ids, provenance and canonical ids. Runtime validation at the adapter boundary: `dtoSchemas` / `parseDto` (schemas.ts).
import type {
  Availability,
  ContributorRef,
  DateKind,
  DiffStats,
  InstantUtc,
  LanguageMeasurementKind,
  MergedAtMethod,
  Owner,
  PullRequestState,
  RepositoryVisibility,
  ReviewState,
  Sha,
} from '@odw/domain';

/** Cursor is opaque to sync; adapters own the encoding (page URL, GraphQL endCursor, keyset token). */
export type Cursor = string & { readonly __brand: 'Cursor' };

export interface Page<T> {
  items: T[];
  /** undefined => stream exhausted. */
  next?: Cursor;
  /** Sync records a SyncIssue. */
  partial?: { reason: string; affected?: string[] };
  /** When the provider exposes it. */
  budget?: { remaining?: number; resetAt?: InstantUtc };
  /** HTTP Date header, for walkStartedAt (§12.4). */
  serverDate?: InstantUtc;
}

/** What the adapter needs to address a repo. */
export interface RepoRef {
  externalRepositoryId: string;
  fullName: string;
  defaultBranch?: string;
}

export interface PullRequestRef {
  repo: RepoRef;
  number: number;
  externalPullRequestId: string;
}

/** `owner` feeds the `Owner` table. */
export interface RepositoryDTO {
  externalRepositoryId: string;
  owner: { externalOwnerId: string; kind: Owner['kind']; login: string };
  name: string;
  fullName: string;
  /** Provider repository description; null when empty. Kept or dropped by the normaliser per privacy settings. */
  description: string | null;
  visibility: RepositoryVisibility;
  defaultBranch?: string;
  isFork: Availability<boolean>;
  isArchived: Availability<boolean>;
  createdAt?: InstantUtc;
  updatedAt?: InstantUtc;
  pushedAt?: InstantUtc;
  webUrl: string;
}

/**
 * A repository the viewer contributed to in a time range (contribution graph or PR search), possibly owned by
 * someone else. Sync resolves it to a RepositoryDTO through normal repository reads where access allows.
 */
export interface ContributedRepositoryDTO {
  fullName: string;
  externalRepositoryId?: string;
  /** null = the source did not say. */
  isPrivate: boolean | null;
  source: 'contributions' | 'pr_search';
}

export interface BranchDTO {
  name: string;
  tipSha: Sha;
}

export type CommitVerification = Availability<{ verified: boolean; reason?: string }>;

/**
 * `message` is passed to the ingest step, which parses length, conventional type and trailers and then keeps or
 * drops the text per §11.4.
 */
export interface CommitDTO {
  sha: Sha;
  parentShas: Sha[];
  author: ContributorRef;
  committer?: ContributorRef;
  authorDate: Availability<InstantUtc>;
  authorDateRaw?: string;
  committerDate: Availability<InstantUtc>;
  providerDate: InstantUtc;
  providerDateKind: DateKind;
  message: string | null;
  stats?: DiffStats;
  verification?: CommitVerification;
  /** Co-authors from Co-authored-by trailers (or the provider's own co-author list), primary author excluded. Only email and externalUserId are ever set (no name, no login). undefined = the listing gave no co-author information; [] = parsed, none. Set in both 'graph' and 'full' modes. At most 20 entries. */
  coAuthors?: Array<{ email: string | null; externalUserId: string | null }>;
}

/** One `CommitDTO.coAuthors` entry: a normalised (trimmed, lower-cased) email and/or a provider account id. */
export type CommitCoAuthorDTO = NonNullable<CommitDTO['coAuthors']>[number];

/**
 * The per-commit fields a stats call can also answer, so an observation first written from a stored graph row (§12.4
 * step 4, promotion) ends with the columns a full commit listing writes.
 */
export interface CommitDetailDTO {
  message: string | null;
  verification?: CommitVerification;
  /** The author date as the provider wrote it, original UTC offset included (same value as `CommitDTO.authorDateRaw`). */
  authorDateRaw?: string;
}

/** Diffstat is reduced to sums inside the adapter; file paths never leave it. */
export interface CommitStatsDTO {
  sha: Sha;
  stats: DiffStats;
  detail?: CommitDetailDTO;
}

/** A reviewer or participant of a pull request, as listed with it (providers whose PR payload carries them). */
export interface PullRequestParticipantDTO {
  user: ContributorRef;
  role: 'reviewer' | 'participant';
  approved: boolean;
  state: 'approved' | 'changes_requested' | null;
}

export interface PullRequestDTO {
  externalPullRequestId: string;
  repo: RepoRef;
  number: number;
  author: ContributorRef;
  title: string | null;
  state: PullRequestState;
  originalState: string;
  isDraft: Availability<boolean>;
  createdAt: InstantUtc;
  updatedAt?: InstantUtc;
  mergedAt: Availability<InstantUtc | null>;
  mergedAtMethod?: MergedAtMethod;
  closedAt: Availability<InstantUtc | null>;
  commitCount: Availability<number>;
  stats: DiffStats;
  /** Reviewers and participants, when the listing carries them; sync keeps PRs the viewer took part in. */
  participants?: PullRequestParticipantDTO[];
}

/**
 * The merge instant of one pull request, for providers whose listing cannot say it (`mergedAt` 'not_collected'), e.g.
 * derived from the PR activity log.
 */
export interface PullRequestMergeInfoDTO {
  mergedAt: Availability<InstantUtc | null>;
  mergedAtMethod?: MergedAtMethod;
}

/** One `getCommitDetails` item: the per-commit detail fields of `sha`. */
export interface CommitDetailEntryDTO {
  sha: Sha;
  detail: CommitDetailDTO;
}

/** No `externalId` => derived key (§8.3). */
export interface ReviewDTO {
  externalId?: string;
  reviewer: ContributorRef;
  state: ReviewState;
  eventDate: Availability<InstantUtc>;
}

/** No body field exists in the DTO. */
export interface ReviewCommentDTO {
  externalId?: string;
  author: ContributorRef;
  createdAt: InstantUtc;
  kind: 'inline' | 'general';
}

export interface LanguageDTO {
  language: string;
  kind: LanguageMeasurementKind;
  value: number;
}

export interface ContributionDayDTO {
  /** YYYY-MM-DD, provider-bucketed. */
  date: string;
  count: number;
}

export interface ContributionCalendarDTO {
  days: ContributionDayDTO[];
  /** Private contributions the provider counts but does not attribute to a day or repository (0 when none). */
  restrictedContributionsCount: number;
}

export interface CommitQuery {
  /** A branch name; `{ all: true }` only where semantics.commitWalk allows it. */
  ref: string | { all: true };
  /** Other branch tips to exclude, where the provider supports it; ignored elsewhere. */
  exclude?: string[];
  /** Server-side lower bound, filtered mode only (§12.4); never an upper bound. */
  since?: InstantUtc;
  /** Filtered mode only (§12.4). */
  authorFilter?: { externalUserId?: string; emails?: string[] };
  /** 'graph' = sha, parents, author id/email, dates; no stats. */
  fields: 'graph' | 'full';
  cursor?: Cursor;
}

export interface PullRequestQuery {
  /** semantics.prListing picks one per provider. */
  scope: 'viewer' | { repo: RepoRef };
  /** Always explicit (some providers default to open only). */
  states: PullRequestState[];
  order: 'created_desc' | 'updated_desc';
  /** Stop condition for the initial walk. */
  createdSince?: InstantUtc;
  /** Stop condition for incremental walks. */
  updatedSince?: InstantUtc;
  cursor?: Cursor;
}
