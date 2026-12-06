// Stored rows → domain values for the analytics input (P3 read path). Pure functions over the rows that
// `readModel.analyticsRows` returns; no I/O. Text the analytics never needs (commit messages, PR titles, repository
// descriptions) is not carried: it is mapped to `not_collected` here, so it never leaves the read model.
import {
  asConnectionId,
  asDeveloperId,
  available,
  isCivilDate,
  isInstantUtc,
  isSha,
  isValidTimeZone,
  notCollected,
  parseInstantUtc,
  unavailable,
  type Availability,
  type CivilDate,
  type CommitAttribution,
  type CommitObservation,
  type ConnectionId,
  type ContributionDay,
  type ContributorRef,
  type DateKind,
  type DeveloperId,
  type DeveloperIdentity,
  type DiffStats,
  type IdentityAliasLink,
  type IdentityAliasSource,
  type IdentityAliasStatus,
  type InstantUtc,
  type LanguageMeasurementKind,
  type LanguageStat,
  type MergedAtMethod,
  type NotCollectedReason,
  type PullRequest,
  type PullRequestState,
  type RecordIdKind,
  type Repository,
  type RepositoryAccessState,
  type RepositoryGroup,
  type RepositoryVisibility,
  type ResolvedCapabilities,
  type Review,
  type ReviewComment,
  type ReviewState,
  type Sha,
  type SourceRecord,
} from '@odw/domain';
import type { CoAuthorRow, ConnectionInfo, RepoShaState } from '@odw/analytics';
import type {
  CanonicalRepositoryRecord,
  CommitAttributionRecord,
  CommitObservationRecord,
  ConnectionRecordRow,
  ContributionDayRecord,
  DeveloperRecord,
  IdentityAliasRecord,
  LanguageStatRecord,
  PullRequestRecord,
  RepoSeenShaRecord,
  RepositoryGroupMemberRecord,
  RepositoryGroupRecord,
  RepositoryRecord,
  ReviewCommentRecord,
  AnalyticsRows,
  ReviewRecord,
} from '@odw/db';
import { instanceRootKey } from '../connections/instances.js';

/** Id of the developer synthesized when no developer row exists yet (no connection was ever made). */
export const FALLBACK_DEVELOPER_ID = 'primary';
export const DEFAULT_WEEKEND_DAYS: readonly number[] = Object.freeze([6, 0]);

// ---------------------------------------------------------------------------------------------------------------
// availability columns
// ---------------------------------------------------------------------------------------------------------------

const NOT_COLLECTED_REASONS: readonly string[] = ['disabled_by_user', 'not_synced_yet', 'expensive_opt_in', 'out_of_range', 'out_of_scope'];

/** Reason used when a row says "unavailable" without one, or claims a value that is missing (a malformed row). */
export const MISSING_VALUE_REASON = 'provider_error';

function notCollectedFrom<T>(reason: string | null): Availability<T> {
  return reason !== null && NOT_COLLECTED_REASONS.includes(reason) ? notCollected(reason as NotCollectedReason) : notCollected();
}

/**
 * A `<facet>_status` / `<facet>_reason` / value column triple. An 'available' status with a missing value reads as
 * unavailable (the CHECK constraints prevent it; the read model still never invents a value).
 */
export function facet<T>(status: string, reason: string | null, value: T | null | undefined): Availability<T> {
  if (status === 'available') return value === null || value === undefined ? unavailable(MISSING_VALUE_REASON) : available(value);
  if (status === 'unavailable') return unavailable(reason !== null && reason.length > 0 ? reason : MISSING_VALUE_REASON);
  return notCollectedFrom(reason);
}

/** Like {@link facet}, but an available NULL is a real value (`mergedAt`/`closedAt`: available null = not merged/closed). */
export function nullableFacet<T>(status: string, reason: string | null, value: T | null): Availability<T | null> {
  if (status === 'available') return available(value);
  return facet<T | null>(status, reason, null);
}

/** A stored instant in canonical form; other ISO-8601 spellings are normalized, anything else is null. */
export function instantOrNull(s: string | null | undefined): InstantUtc | null {
  if (typeof s !== 'string') return null;
  if (isInstantUtc(s)) return s;
  try {
    return parseInstantUtc(s);
  } catch {
    return null;
  }
}

function instantFacet(status: string, reason: string | null, value: string | null): Availability<InstantUtc> {
  if (status === 'available') {
    const at = instantOrNull(value);
    return at === null ? unavailable(MISSING_VALUE_REASON) : available(at);
  }
  return facet<InstantUtc>(status, reason, null);
}

function nullableInstantFacet(status: string, reason: string | null, value: string | null): Availability<InstantUtc | null> {
  if (status === 'available') {
    if (value === null) return available(null);
    const at = instantOrNull(value);
    return at === null ? unavailable(MISSING_VALUE_REASON) : available(at);
  }
  return facet<InstantUtc | null>(status, reason, null);
}

function diffStats(r: {
  linesStatus: string;
  linesReason: string | null;
  additions: number | null;
  deletions: number | null;
  filesStatus: string;
  filesReason: string | null;
  changedFiles: number | null;
}): DiffStats {
  return {
    additions: facet(r.linesStatus, r.linesReason, r.additions),
    deletions: facet(r.linesStatus, r.linesReason, r.deletions),
    changedFiles: facet(r.filesStatus, r.filesReason, r.changedFiles),
  };
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function oneOf<T extends string>(value: string, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------------------
// connections and provenance
// ---------------------------------------------------------------------------------------------------------------

/** What every mapper needs about the connection a row came from. */
export interface ConnectionContext {
  id: ConnectionId;
  provider: string;
  instanceBaseUrl: string;
  /** Fallback provenance time for rows without their own fetch time. */
  fetchedAt: InstantUtc;
}

export type ConnectionIndex = ReadonlyMap<string, ConnectionContext>;

const EPOCH = '1970-01-01T00:00:00.000Z' as InstantUtc;

export function connectionIndex(rows: readonly ConnectionRecordRow[]): ConnectionIndex {
  const out = new Map<string, ConnectionContext>();
  for (const r of rows) {
    out.set(r.id, {
      id: asConnectionId(r.id),
      provider: r.provider,
      instanceBaseUrl: r.instanceBaseUrl,
      fetchedAt: instantOrNull(r.updatedAt) ?? instantOrNull(r.createdAt) ?? EPOCH,
    });
  }
  return out;
}

/**
 * Provenance for a row read back from the database. The stored `source_json` columns hold short markers, not
 * SourceRecords, so the record is rebuilt from the owning connection; `endpoint` names the table it was read from.
 */
export function sourceRecord(conn: ConnectionContext, table: string, externalId: string, fetchedAt?: string | null): SourceRecord {
  return {
    provider: conn.provider,
    connectionId: conn.id,
    instanceBaseUrl: conn.instanceBaseUrl,
    externalId,
    endpoint: `db:${table}`,
    fetchedAt: instantOrNull(fetchedAt) ?? conn.fetchedAt,
    syncRunId: '',
    contractVersion: '',
    mapperVersion: 0,
  };
}

/** Connection status as analytics sees it: disabled, needs re-authorization, or anything else (active). */
export function analyticsConnectionStatus(status: string): ConnectionInfo['status'] {
  if (status === 'disabled') return 'disabled';
  if (status === 'needs_reauth') return 'needs_auth';
  return 'active';
}

/**
 * The provider account a connection reads as: provider, instance root and external account id. Two connections of
 * one account on one instance share it; the same account id on another instance does not (P8-A31).
 */
export function accountKeyOf(r: Pick<ConnectionRecordRow, 'provider' | 'instanceBaseUrl' | 'externalAccountId'>): string {
  return JSON.stringify([r.provider, instanceRootKey(r.instanceBaseUrl) ?? r.instanceBaseUrl, r.externalAccountId]);
}

/**
 * Connections in (created_at, id) order; `providerPriority` is the 0-based rank in that order (lower = preferred
 * when two connections observed the same commit).
 */
export function toConnectionInfos(rows: readonly ConnectionRecordRow[], lastSuccessfulSyncAt: ReadonlyMap<string, string>): ConnectionInfo[] {
  const ordered = [...rows].sort((a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id));
  return ordered.map((r, i) => ({
    connectionId: asConnectionId(r.id),
    providerId: r.provider,
    providerPriority: i,
    lastSuccessfulSyncAt: instantOrNull(lastSuccessfulSyncAt.get(r.id)),
    status: analyticsConnectionStatus(r.status),
    accountKey: accountKeyOf(r),
  }));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `capabilities_json` as stored at connect time; undefined when absent or not a ResolvedCapabilities shape. */
export function parseCapabilities(json: string | null): ResolvedCapabilities | undefined {
  const v = parseJson(json);
  if (!isRecord(v) || !isRecord(v['states']) || !isRecord(v['semantics'])) return undefined;
  if (typeof v['manifestVersion'] !== 'string' || typeof v['resolvedAt'] !== 'string') return undefined;
  for (const state of Object.values(v['states'])) {
    if (!isRecord(state) || typeof state['support'] !== 'string' || !isRecord(state['display'])) return undefined;
  }
  return v as unknown as ResolvedCapabilities;
}

export function toCapabilities(rows: readonly ConnectionRecordRow[]): Record<ConnectionId, ResolvedCapabilities> {
  const out: Record<ConnectionId, ResolvedCapabilities> = {};
  for (const r of rows) {
    const caps = parseCapabilities(r.capabilitiesJson);
    if (caps !== undefined) out[asConnectionId(r.id)] = caps;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// developer and identity
// ---------------------------------------------------------------------------------------------------------------

function weekendDays(json: string): number[] {
  const v = parseJson(json);
  if (!Array.isArray(v)) return [...DEFAULT_WEEKEND_DAYS];
  const days = v.filter((d): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6);
  return days.length === v.length ? [...new Set(days)] : [...DEFAULT_WEEKEND_DAYS];
}

/**
 * The developer the dashboard is about. Time zone: the developer row's, else the one chosen at setup, else UTC
 * (each only when Intl accepts it). Without a developer row (no connection yet) a placeholder identity is returned.
 */
export function toDeveloper(row: DeveloperRecord | undefined, setupTimezone: string | null): DeveloperIdentity {
  const tz = [row?.timezone, setupTimezone].find((t): t is string => typeof t === 'string' && t.length > 0 && isValidTimeZone(t)) ?? 'UTC';
  if (row === undefined) {
    return { id: asDeveloperId(FALLBACK_DEVELOPER_ID), displayName: '', timezone: tz, weekStartsOn: 1, weekendDays: [...DEFAULT_WEEKEND_DAYS] };
  }
  return {
    id: asDeveloperId(row.id),
    displayName: row.displayName,
    timezone: tz,
    weekStartsOn: row.weekStartsOn === 0 ? 0 : 1,
    weekendDays: weekendDays(row.weekendDaysJson),
  };
}

const ALIAS_STATUSES: readonly IdentityAliasStatus[] = ['confirmed', 'suggested', 'rejected'];
const ALIAS_SOURCES: readonly IdentityAliasSource[] = ['connected_account', 'provider_email_api', 'manual', 'observed_in_commits'];

/** Maps an alias row; undefined for a row whose kind, status or required columns do not fit the domain shape. */
export function toAliasLink(r: IdentityAliasRecord): IdentityAliasLink | undefined {
  if (!oneOf(r.status, ALIAS_STATUSES) || !oneOf(r.source, ALIAS_SOURCES)) return undefined;
  let alias: IdentityAliasLink['alias'];
  if (r.kind === 'provider_account') {
    if (r.provider === null || r.instanceBaseUrl === null || r.externalUserId === null) return undefined;
    alias = {
      kind: 'provider_account',
      provider: r.provider,
      instanceBaseUrl: r.instanceBaseUrl,
      externalUserId: r.externalUserId,
      ...(r.username !== null ? { username: r.username } : {}),
    };
  } else if (r.kind === 'email') {
    if (r.emailNorm === null || r.emailNorm.length === 0) return undefined;
    alias = { kind: 'email', email: r.emailNorm };
  } else if (r.kind === 'git_name') {
    if (r.gitName === null) return undefined;
    alias = { kind: 'git_name', name: r.gitName };
  } else {
    return undefined;
  }
  const confirmedAt = instantOrNull(r.confirmedAt);
  return {
    developerId: asDeveloperId(r.developerId),
    alias,
    status: r.status,
    source: r.source,
    ...(confirmedAt !== null ? { confirmedAt } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// commits
// ---------------------------------------------------------------------------------------------------------------

function ref(conn: ConnectionContext, f: { externalUserId?: string | null; username?: string | null; displayName?: string | null; email?: string | null; isBot?: boolean | null }): ContributorRef {
  return {
    provider: conn.provider,
    instanceBaseUrl: conn.instanceBaseUrl,
    ...(f.externalUserId != null ? { externalUserId: f.externalUserId } : {}),
    ...(f.username != null ? { username: f.username } : {}),
    ...(f.displayName != null ? { displayName: f.displayName } : {}),
    ...(f.email != null && f.email.length > 0 ? { email: f.email } : {}),
    ...(f.isBot != null ? { isBot: f.isBot } : {}),
  };
}

function shaList(json: string): Sha[] | undefined {
  const v = parseJson(json);
  if (!Array.isArray(v)) return undefined;
  const out: Sha[] = [];
  for (const s of v) {
    if (typeof s !== 'string') return undefined;
    const lower = s.toLowerCase();
    if (!isSha(lower)) return undefined;
    out.push(lower);
  }
  return out;
}

function coAuthors(conn: ConnectionContext, r: CommitObservationRecord): Availability<ContributorRef[]> {
  if (r.coAuthorsStatus !== 'available') return facet<ContributorRef[]>(r.coAuthorsStatus, r.coAuthorsReason, null);
  const v = parseJson(r.coAuthorsJson);
  if (!Array.isArray(v) || !v.every((e): e is string => typeof e === 'string')) return unavailable(MISSING_VALUE_REASON);
  return available(v.filter((e) => e.length > 0).map((email) => ref(conn, { email })));
}

const DATE_KINDS: readonly DateKind[] = ['author', 'committer', 'unknown'];

/**
 * One stored observation. The message text is never carried (mode 'not_collected'); its length and conventional
 * type are. Rows with an unknown connection, a malformed SHA, parent list or provider date are skipped (undefined).
 */
export function toObservation(r: CommitObservationRecord, conns: ConnectionIndex): CommitObservation | undefined {
  const conn = conns.get(r.connectionId);
  const parents = shaList(r.parentShasJson);
  const providerDate = instantOrNull(r.providerDate);
  if (conn === undefined || !isSha(r.sha) || parents === undefined || providerDate === null) return undefined;
  const committer =
    r.committerUserId !== null || r.committerEmailNorm !== null
      ? ref(conn, { externalUserId: r.committerUserId, email: r.committerEmailNorm })
      : undefined;
  return {
    connectionId: conn.id,
    repositoryId: r.repositoryId,
    sha: r.sha,
    author: ref(conn, {
      externalUserId: r.authorUserId,
      username: r.authorLogin,
      displayName: r.authorDisplayName ?? r.authorName,
      email: r.authorEmailNorm,
      isBot: r.authorIsBot,
    }),
    ...(committer !== undefined ? { committer } : {}),
    coAuthors: coAuthors(conn, r),
    authorDate: instantFacet(r.authorDateStatus, r.authorDateReason, r.authorDate),
    ...(r.authorDateRaw !== null ? { authorDateRaw: r.authorDateRaw } : {}),
    authorTzOffsetMinutes: facet(r.authorTzOffsetStatus, r.authorTzOffsetReason, r.authorTzOffsetMin),
    committerDate: instantFacet(r.committerDateStatus, r.committerDateReason, r.committerDate),
    providerDate,
    providerDateKind: oneOf(r.providerDateKind, DATE_KINDS) ? r.providerDateKind : 'unknown',
    parentShas: parents,
    message: { mode: 'not_collected' },
    messageLength: r.messageLen,
    ...(r.conventionalType !== null ? { conventionalType: r.conventionalType } : {}),
    stats: diffStats(r),
    verification:
      r.verificationStatus === 'available' && r.verified !== null
        ? available(r.verifiedReason !== null ? { verified: r.verified, reason: r.verifiedReason } : { verified: r.verified })
        : facet<{ verified: boolean; reason?: string }>(r.verificationStatus, r.verificationReason, null),
    source: sourceRecord(conn, 'commit_observation', r.sha, r.fetchedAt),
  };
}

export function toManualAttribution(r: CommitAttributionRecord): CommitAttribution | undefined {
  if (r.attributionPath !== 'manual' || !isSha(r.sha)) return undefined;
  return { developerId: asDeveloperId(r.developerId) as DeveloperId, sha: r.sha, attributionPath: 'manual' };
}

export function toRepoShaState(r: RepoSeenShaRecord): RepoShaState | undefined {
  if (!isSha(r.sha)) return undefined;
  return { repositoryId: r.repositoryId, sha: r.sha, reachable: r.reachable, onDefaultBranch: r.onDefaultBranch };
}

/** A stored co-author candidate row (seen graph, P8); `@odw/db` exports it only through `AnalyticsRows`. */
export type CoAuthorCandidateRecord = AnalyticsRows['coAuthorRows'][number];

/**
 * Parses `co_authors_json` (L4 contract: a JSON array of {"e": email | null, "u": external user id | null}). NULL (not
 * parsed) and malformed JSON both give null, so the row lowers the metric's coverage instead of counting as "none".
 * Entries with neither field are dropped; '[]' is a parsed commit without trailers.
 */
export function parseCoAuthors(json: string | null): CoAuthorRow['coAuthors'] {
  if (json === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const out: NonNullable<CoAuthorRow['coAuthors']> = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return null;
    const e = (entry as { e?: unknown }).e;
    const u = (entry as { u?: unknown }).u;
    const email = typeof e === 'string' && e.trim() !== '' ? e : null;
    const externalUserId = typeof u === 'string' && u !== '' ? u : typeof u === 'number' && Number.isFinite(u) ? String(u) : null;
    if (email !== null || externalUserId !== null) out.push({ email, externalUserId });
  }
  return out;
}

/**
 * A co-author candidate for the analytics. `at` is the provider date, else the committer date, else the author date;
 * a row with none of them, or with a malformed SHA, is dropped.
 */
export function toCoAuthorRow(r: CoAuthorCandidateRecord): CoAuthorRow | undefined {
  const authorAt = instantOrNull(r.authorDate);
  const committerAt = instantOrNull(r.committerDate);
  const at = instantOrNull(r.providerDate) ?? committerAt ?? authorAt;
  if (at === null || !isSha(r.sha)) return undefined;
  return {
    repositoryId: r.repositoryId,
    connectionId: asConnectionId(r.connectionId),
    sha: r.sha,
    at,
    coAuthors: parseCoAuthors(r.coAuthorsJson),
    authorAt,
    committerAt,
    onDefaultBranch: r.onDefaultBranch,
    authorEmailNorm: r.authorEmailNorm,
    authorUserId: r.authorUserId,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// repositories and groups
// ---------------------------------------------------------------------------------------------------------------

const VISIBILITIES: readonly RepositoryVisibility[] = ['public', 'private', 'internal'];
const ACCESS_STATES: readonly RepositoryAccessState[] = ['accessible', 'lost', 'deleted'];

/** A repository merged with its canonical row; the description is not carried (text-free read model). */
export function toRepository(r: RepositoryRecord, canonical: CanonicalRepositoryRecord | undefined, conns: ConnectionIndex): Repository | undefined {
  const conn = conns.get(r.connectionId);
  if (conn === undefined || canonical === undefined) return undefined;
  const createdAt = instantOrNull(canonical.providerCreatedAt);
  const updatedAt = instantOrNull(canonical.providerUpdatedAt);
  const pushedAt = instantOrNull(canonical.pushedAt);
  return {
    id: r.id,
    connectionId: conn.id,
    canonicalRepositoryId: r.canonicalRepositoryId,
    ownerId: r.ownerId ?? '',
    provider: canonical.provider,
    externalRepositoryId: r.externalRepositoryId,
    name: r.name,
    fullName: r.fullName,
    description: notCollected(),
    visibility: oneOf(canonical.visibility, VISIBILITIES) ? canonical.visibility : 'private',
    ...(r.defaultBranch !== null ? { defaultBranch: r.defaultBranch } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
    ...(updatedAt !== null ? { updatedAt } : {}),
    ...(pushedAt !== null ? { pushedAt } : {}),
    webUrl: r.webUrl ?? '',
    isFork: facet(canonical.isForkStatus, canonical.isForkReason, canonical.isFork),
    isArchived: facet(canonical.isArchivedStatus, canonical.isArchivedReason, canonical.isArchived),
    accessState: oneOf(r.accessState, ACCESS_STATES) ? r.accessState : 'accessible',
    source: sourceRecord(conn, 'repository', r.externalRepositoryId, r.lastSeenAt),
  };
}

const GROUP_KINDS: readonly RepositoryGroup['kind'][] = ['mirror_set', 'lineage', 'custom'];

export function toGroups(groups: readonly RepositoryGroupRecord[], members: readonly RepositoryGroupMemberRecord[]): RepositoryGroup[] {
  const byGroup = new Map<string, string[]>();
  for (const m of members) {
    const list = byGroup.get(m.groupId) ?? [];
    list.push(m.canonicalRepositoryId);
    byGroup.set(m.groupId, list);
  }
  const out: RepositoryGroup[] = [];
  for (const g of groups) {
    if (!oneOf(g.kind, GROUP_KINDS)) continue;
    out.push({ id: g.id, name: g.name, kind: g.kind, members: [...new Set(byGroup.get(g.id) ?? [])].sort(), confirmedByUser: true });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// pull requests, reviews, comments
// ---------------------------------------------------------------------------------------------------------------

const PR_STATES: readonly PullRequestState[] = ['open', 'merged', 'closed'];
const MERGED_AT_METHODS: readonly MergedAtMethod[] = ['native', 'activity_log', 'merge_commit_date'];

/** A pull request; the title is never carried (text-free read model). */
export function toPullRequest(r: PullRequestRecord, conns: ConnectionIndex): PullRequest | undefined {
  const conn = conns.get(r.connectionId);
  const createdAt = instantOrNull(r.createdAt);
  if (conn === undefined || createdAt === null || !oneOf(r.state, PR_STATES)) return undefined;
  const updatedAt = instantOrNull(r.updatedAt);
  return {
    id: r.id,
    canonicalPullRequestId: r.canonicalPullRequestId,
    connectionId: conn.id,
    repositoryId: r.repositoryId,
    provider: conn.provider,
    externalPullRequestId: r.externalId,
    number: r.number,
    author: ref(conn, { externalUserId: r.authorUserId, username: r.authorLogin }),
    title: { mode: 'not_collected' },
    state: r.state,
    originalState: r.originalState,
    isDraft: facet(r.draftStatus, r.draftReason, r.draft),
    createdAt,
    ...(updatedAt !== null ? { updatedAt } : {}),
    mergedAt: nullableInstantFacet(r.mergedAtStatus, r.mergedAtReason, r.mergedAt),
    ...(r.mergedAtMethod !== null && oneOf(r.mergedAtMethod, MERGED_AT_METHODS) ? { mergedAtMethod: r.mergedAtMethod } : {}),
    closedAt: nullableInstantFacet(r.closedAtStatus, r.closedAtReason, r.closedAt),
    commitCount: facet(r.commitCountStatus, r.commitCountReason, r.commitCount),
    stats: diffStats(r),
    source: sourceRecord(conn, 'pull_request', r.externalId, r.fetchedAt),
  };
}

/** Pull requests by canonical id; the first in (connection rank, id) order wins when several connections hold one. */
export interface PullRequestLookup {
  /** The pull request row for a canonical PR, preferring the given connection. */
  find(canonicalPullRequestId: string, preferConnectionId: string | null): PullRequest | undefined;
}

export function pullRequestLookup(prs: readonly PullRequest[]): PullRequestLookup {
  const byCanonical = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    const list = byCanonical.get(pr.canonicalPullRequestId) ?? [];
    list.push(pr);
    byCanonical.set(pr.canonicalPullRequestId, list);
  }
  for (const list of byCanonical.values()) list.sort((a, b) => cmp(a.id, b.id));
  return {
    find(canonicalId, prefer) {
      const list = byCanonical.get(canonicalId);
      if (list === undefined) return undefined;
      return (prefer !== null ? list.find((p) => p.connectionId === prefer) : undefined) ?? list[0];
    },
  };
}

const REVIEW_STATES: readonly ReviewState[] = ['approved', 'changes_requested', 'commented', 'reviewed', 'dismissed'];
const ID_KINDS: readonly RecordIdKind[] = ['native', 'derived'];

/**
 * A review. Its connection is the row's provenance connection, else the connection of a stored copy of its pull
 * request; a review with neither is skipped (no provider context to build the reviewer reference from).
 */
export function toReview(r: ReviewRecord, conns: ConnectionIndex, prs: PullRequestLookup): Review | undefined {
  const pr = prs.find(r.canonicalPullRequestId, r.connectionId);
  const conn = conns.get(r.connectionId ?? pr?.connectionId ?? '');
  if (conn === undefined || pr === undefined || !oneOf(r.state, REVIEW_STATES) || !oneOf(r.idKind, ID_KINDS)) return undefined;
  return {
    id: r.reviewKey,
    idKind: r.idKind,
    pullRequestId: pr.id,
    canonicalPullRequestId: r.canonicalPullRequestId,
    reviewer: ref(conn, { externalUserId: r.reviewerUserId, username: r.reviewerLogin, email: r.reviewerEmailNorm }),
    state: r.state,
    eventDate: instantFacet(r.eventDateStatus, r.eventDateReason, r.eventDate),
    multiplicity: Math.max(1, r.multiplicity),
    source: sourceRecord(conn, 'review', r.reviewKey),
  };
}

export function toReviewComment(r: ReviewCommentRecord, conns: ConnectionIndex, prs: PullRequestLookup): ReviewComment | undefined {
  const pr = prs.find(r.canonicalPullRequestId, r.connectionId);
  const conn = conns.get(r.connectionId ?? pr?.connectionId ?? '');
  const createdAt = instantOrNull(r.createdAt);
  if (conn === undefined || pr === undefined || createdAt === null || !oneOf(r.idKind, ID_KINDS)) return undefined;
  if (r.kind !== 'inline' && r.kind !== 'general') return undefined;
  return {
    id: r.commentKey,
    idKind: r.idKind,
    pullRequestId: pr.id,
    canonicalPullRequestId: r.canonicalPullRequestId,
    author: ref(conn, { externalUserId: r.authorUserId, username: r.authorLogin }),
    createdAt,
    kind: r.kind,
    source: sourceRecord(conn, 'review_comment', r.commentKey),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// languages and contribution calendar
// ---------------------------------------------------------------------------------------------------------------

const LANGUAGE_KINDS: readonly LanguageMeasurementKind[] = ['bytes', 'percentage', 'label'];

export function toLanguageStat(r: LanguageStatRecord, repoConnection: ReadonlyMap<string, string>, conns: ConnectionIndex): LanguageStat | undefined {
  const conn = conns.get(repoConnection.get(r.repositoryId) ?? '');
  if (conn === undefined || !oneOf(r.kind, LANGUAGE_KINDS) || !isCivilDate(r.asOfDate) || !Number.isFinite(r.value) || r.value < 0) return undefined;
  return {
    repositoryId: r.repositoryId,
    language: r.language,
    kind: r.kind,
    value: r.value,
    asOfDate: r.asOfDate as CivilDate,
    source: sourceRecord(conn, 'language_stat', `${r.repositoryId}:${r.language}:${r.asOfDate}`),
  };
}

export function toContributionDay(r: ContributionDayRecord, conns: ConnectionIndex): ContributionDay | undefined {
  const conn = conns.get(r.connectionId);
  if (conn === undefined || !isCivilDate(r.date) || !Number.isInteger(r.count) || r.count < 0) return undefined;
  return { connectionId: conn.id, date: r.date, count: r.count, source: sourceRecord(conn, 'contribution_day', r.date, r.fetchedAt) };
}

// ---------------------------------------------------------------------------------------------------------------

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Maps every row and drops the ones the mapper rejects. */
export function mapDefined<R, T>(rows: readonly R[], fn: (row: R) => T | undefined): T[] {
  const out: T[] = [];
  for (const r of rows) {
    const v = fn(r);
    if (v !== undefined) out.push(v);
  }
  return out;
}
