// Row-level reads and the few writes behind the dashboard and repository settings (P3 read path). Rows come back as
// stored; the server's read model maps them to domain types. Nothing here knows about analytics (dependency rules).
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { DbExecutor } from './database.js';
import { newId } from './ids.js';
import {
  canonicalPullRequest,
  canonicalRepository,
  commitAttribution,
  commitObservation,
  contributionDay,
  developer,
  identityAlias,
  languageStat,
  providerConnection,
  pullRequest,
  repoSeenSha,
  repository,
  repositoryGroup,
  repositoryGroupMember,
  review,
  reviewComment,
  syncCheckpoint,
  syncIssue,
  syncJob,
  syncRun,
} from './schema.js';

export type DeveloperRecord = typeof developer.$inferSelect;
export type IdentityAliasRecord = typeof identityAlias.$inferSelect;
/** provider_connection holds no secrets (credentials live in provider_credential). */
export type ConnectionRecordRow = typeof providerConnection.$inferSelect;
export type CommitObservationRecord = typeof commitObservation.$inferSelect;
export type CommitAttributionRecord = typeof commitAttribution.$inferSelect;
export type RepoSeenShaRecord = typeof repoSeenSha.$inferSelect;
export type RepositoryRecord = typeof repository.$inferSelect;
export type CanonicalRepositoryRecord = typeof canonicalRepository.$inferSelect;
export type RepositoryGroupRecord = typeof repositoryGroup.$inferSelect;
export type RepositoryGroupMemberRecord = typeof repositoryGroupMember.$inferSelect;
export type PullRequestRecord = typeof pullRequest.$inferSelect;
export type CanonicalPullRequestRecord = typeof canonicalPullRequest.$inferSelect;
export type ReviewRecord = typeof review.$inferSelect;
export type ReviewCommentRecord = typeof reviewComment.$inferSelect;
export type LanguageStatRecord = typeof languageStat.$inferSelect;
export type ContributionDayRecord = typeof contributionDay.$inferSelect;
export type CheckpointRecord = typeof syncCheckpoint.$inferSelect;

/** The repo-level checkpoint stream a complete `repo.commits` run sets to 'idle' (P2 sync). */
export const REPO_COMMITS_STREAM = 'commits';
/** The job type that walks a repository's commits. */
export const REPO_COMMITS_JOB = 'repo.commits';

/** Latest `repo.commits` job of one repository. */
export interface RepoCommitsJobState {
  repositoryId: string;
  state: string;
  /** `code` of `last_error_json`, when it has one. */
  lastErrorCode: string | null;
}

/** Unresolved sync issues grouped by code and repository (`repositoryId` null for connection-level issues). */
export interface SyncIssueGroup {
  code: string;
  repositoryId: string | null;
  fullName: string | null;
  count: number;
}

/**
 * One co-author candidate (P8): a reachable non-merge walked SHA with its dates, author and stored co-authors.
 * `coAuthorsJson` is NULL when the provider gave no co-author information, else a JSON array of {"e","u"} objects.
 */
export interface CoAuthorCandidateRow {
  repositoryId: string;
  connectionId: string;
  sha: string;
  authorDate: string | null;
  committerDate: string | null;
  providerDate: string | null;
  providerDateKind: string | null;
  authorUserId: string | null;
  authorEmailNorm: string | null;
  onDefaultBranch: boolean;
  coAuthorsJson: string | null;
}

/** An unresolved repository-scoped sync issue that changes how coverage is read ('heuristic_stop', 'filtered_mode'). */
export interface OpenRepoIssue {
  repositoryId: string;
  code: string;
}

/** Repository-scoped sync issue codes the coverage reading needs. */
const COVERAGE_ISSUE_CODES: readonly string[] = Object.freeze(['heuristic_stop', 'filtered_mode']);

/** Every stored row the analytics input is built from. */
export interface AnalyticsRows {
  /** The primary developer (oldest row), or undefined before the first connection created one. */
  developer: DeveloperRecord | undefined;
  aliases: IdentityAliasRecord[];
  connections: ConnectionRecordRow[];
  /** connectionId → latest finished_at of a run whose outcome is 'ok' or 'partial'. */
  lastSuccessfulSyncAt: Map<string, string>;
  observations: CommitObservationRecord[];
  manualAttributions: CommitAttributionRecord[];
  /** Only rows whose SHA has an observation or a manual attribution. */
  repoShas: RepoSeenShaRecord[];
  repositories: RepositoryRecord[];
  canonicalRepositories: CanonicalRepositoryRecord[];
  groups: RepositoryGroupRecord[];
  groupMembers: RepositoryGroupMemberRecord[];
  pullRequests: PullRequestRecord[];
  canonicalPullRequests: CanonicalPullRequestRecord[];
  reviews: ReviewRecord[];
  reviewComments: ReviewCommentRecord[];
  languages: LanguageStatRecord[];
  calendar: ContributionDayRecord[];
  /** Repo-level 'commits' checkpoints. */
  commitCheckpoints: CheckpointRecord[];
  latestCommitJobs: RepoCommitsJobState[];
  /** Co-author candidates of every repository (reachable, at most one parent), by repository then SHA. */
  coAuthorRows: CoAuthorCandidateRow[];
  /** Repositories whose 'commits' checkpoint lists only the developer's commits (author_filter_hash set), sorted. */
  filteredRepositoryIds: string[];
  /** Unresolved 'heuristic_stop' / 'filtered_mode' issues per repository (deduplicated), sorted. */
  openCoverageIssues: OpenRepoIssue[];
}

function errorCode(lastErrorJson: string | null): string | null {
  if (lastErrorJson === null) return null;
  try {
    const v = JSON.parse(lastErrorJson) as unknown;
    const code = typeof v === 'object' && v !== null ? (v as { code?: unknown }).code : undefined;
    return typeof code === 'string' && code.length > 0 ? code : null;
  } catch {
    return null;
  }
}

export const readModel = {
  primaryDeveloper(db: DbExecutor): DeveloperRecord | undefined {
    return db.select().from(developer).orderBy(asc(developer.createdAt), asc(developer.id)).get();
  },

  connections(db: DbExecutor): ConnectionRecordRow[] {
    return db.select().from(providerConnection).orderBy(asc(providerConnection.createdAt), asc(providerConnection.id)).all();
  },

  lastSuccessfulSyncAt(db: DbExecutor): Map<string, string> {
    const rows = db
      .select({ connectionId: syncRun.connectionId, at: sql<string | null>`max(${syncRun.finishedAt})` })
      .from(syncRun)
      .where(and(inArray(syncRun.outcome, ['ok', 'partial']), isNotNull(syncRun.finishedAt)))
      .groupBy(syncRun.connectionId)
      .all();
    const out = new Map<string, string>();
    for (const r of rows) if (r.at !== null) out.set(r.connectionId, r.at);
    return out;
  },

  repositories(db: DbExecutor): RepositoryRecord[] {
    return db.select().from(repository).orderBy(asc(repository.fullName), asc(repository.id)).all();
  },

  canonicalRepositories(db: DbExecutor): CanonicalRepositoryRecord[] {
    return db.select().from(canonicalRepository).orderBy(asc(canonicalRepository.id)).all();
  },

  groups(db: DbExecutor): { groups: RepositoryGroupRecord[]; members: RepositoryGroupMemberRecord[] } {
    return {
      groups: db.select().from(repositoryGroup).orderBy(asc(repositoryGroup.name), asc(repositoryGroup.id)).all(),
      members: db
        .select()
        .from(repositoryGroupMember)
        .orderBy(asc(repositoryGroupMember.groupId), asc(repositoryGroupMember.canonicalRepositoryId))
        .all(),
    };
  },

  commitCheckpoints(db: DbExecutor): CheckpointRecord[] {
    return db
      .select()
      .from(syncCheckpoint)
      .where(and(eq(syncCheckpoint.stream, REPO_COMMITS_STREAM), isNotNull(syncCheckpoint.repositoryId)))
      .orderBy(asc(syncCheckpoint.repositoryId), asc(syncCheckpoint.id))
      .all();
  },

  /** The most recently updated `repo.commits` job of each repository (by updated_at, then id). */
  latestCommitJobs(db: DbExecutor): RepoCommitsJobState[] {
    const rows = db
      .select({
        repositoryId: sql<string | null>`json_extract(${syncJob.payloadJson}, '$.repositoryId')`,
        state: syncJob.state,
        lastErrorJson: syncJob.lastErrorJson,
      })
      .from(syncJob)
      .where(eq(syncJob.type, REPO_COMMITS_JOB))
      .orderBy(desc(syncJob.updatedAt), desc(syncJob.id))
      .all();
    const seen = new Set<string>();
    const out: RepoCommitsJobState[] = [];
    for (const r of rows) {
      if (typeof r.repositoryId !== 'string' || seen.has(r.repositoryId)) continue;
      seen.add(r.repositoryId);
      out.push({ repositoryId: r.repositoryId, state: r.state, lastErrorCode: errorCode(r.lastErrorJson) });
    }
    return out.sort((a, b) => (a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0));
  },

  /**
   * Co-author candidates: reachable walked SHAs with at most one parent (merges excluded), of every repository, with
   * the owning connection. Selection, exclusion and the period are applied by analytics.
   */
  coAuthorRows(db: DbExecutor): CoAuthorCandidateRow[] {
    return db
      .select({
        repositoryId: repoSeenSha.repositoryId,
        connectionId: repository.connectionId,
        sha: repoSeenSha.sha,
        authorDate: repoSeenSha.authorDate,
        committerDate: repoSeenSha.committerDate,
        providerDate: repoSeenSha.providerDate,
        providerDateKind: repoSeenSha.providerDateKind,
        authorUserId: repoSeenSha.authorUserId,
        authorEmailNorm: repoSeenSha.authorEmailNorm,
        onDefaultBranch: repoSeenSha.onDefaultBranch,
        coAuthorsJson: repoSeenSha.coAuthorsJson,
      })
      .from(repoSeenSha)
      .innerJoin(repository, eq(repository.id, repoSeenSha.repositoryId))
      .where(and(eq(repoSeenSha.reachable, true), sql`json_array_length(${repoSeenSha.parentsJson}) <= 1`))
      .orderBy(asc(repoSeenSha.repositoryId), asc(repoSeenSha.sha))
      .all();
  },

  /** Repositories in filtered mode: a 'commits' checkpoint with an author filter hash. */
  filteredRepositoryIds(db: DbExecutor): string[] {
    const rows = db
      .selectDistinct({ repositoryId: syncCheckpoint.repositoryId })
      .from(syncCheckpoint)
      .where(and(eq(syncCheckpoint.stream, REPO_COMMITS_STREAM), isNotNull(syncCheckpoint.repositoryId), isNotNull(syncCheckpoint.authorFilterHash)))
      .orderBy(asc(syncCheckpoint.repositoryId))
      .all();
    return rows.map((r) => r.repositoryId).filter((r): r is string => r !== null);
  },

  /** Unresolved repository-scoped 'heuristic_stop' / 'filtered_mode' issues, one per (repository, code). */
  openCoverageIssues(db: DbExecutor): OpenRepoIssue[] {
    const rows = db
      .selectDistinct({ repositoryId: syncIssue.repositoryId, code: syncIssue.code })
      .from(syncIssue)
      .where(and(isNull(syncIssue.resolvedAt), isNotNull(syncIssue.repositoryId), inArray(syncIssue.code, [...COVERAGE_ISSUE_CODES])))
      .all();
    return rows
      .filter((r): r is OpenRepoIssue => r.repositoryId !== null)
      .map((r) => ({ repositoryId: r.repositoryId, code: r.code }))
      .sort((a, b) => cmp(a.repositoryId, b.repositoryId) || cmp(a.code, b.code));
  },

  /** Unresolved issues grouped by (code, repository); ordered by code, then full name (connection-level first). */
  syncIssueGroups(db: DbExecutor): SyncIssueGroup[] {
    const rows = db
      .select({
        code: syncIssue.code,
        repositoryId: syncIssue.repositoryId,
        fullName: repository.fullName,
        count: sql<number>`count(*)`,
      })
      .from(syncIssue)
      .leftJoin(repository, eq(repository.id, syncIssue.repositoryId))
      .where(isNull(syncIssue.resolvedAt))
      .groupBy(syncIssue.code, syncIssue.repositoryId)
      .all();
    return rows
      .map((r) => ({ code: r.code, repositoryId: r.repositoryId, fullName: r.fullName ?? null, count: Number(r.count) }))
      .sort((a, b) => cmp(a.code, b.code) || cmp(a.fullName ?? '', b.fullName ?? '') || cmp(a.repositoryId ?? '', b.repositoryId ?? ''));
  },

  /**
   * What the list of years with data is computed from: one representative instant per commit observation year, and
   * the distinct calendar years of contribution days.
   *
   * An observation's instant (author date, else committer date, else provider date) can fall in another local year
   * than its UTC year only on 31 December or 1 January UTC (offsets are at most ±14 h). Those instants are returned
   * as stored; every other instant collapses to mid-June of its UTC year, so the result stays small (a few rows per
   * year) while the caller still converts each one to the developer's time zone exactly.
   */
  dataYears(db: DbExecutor): { observationInstants: string[]; calendarYears: number[] } {
    const at = sql`coalesce(${commitObservation.authorDate}, ${commitObservation.committerDate}, ${commitObservation.providerDate})`;
    const obs = db
      .selectDistinct({
        at: sql<string>`CASE WHEN substr(${at}, 6, 5) IN ('12-31', '01-01') THEN ${at} ELSE substr(${at}, 1, 4) || '-06-15T00:00:00.000Z' END`,
      })
      .from(commitObservation)
      .all();
    const cal = db.selectDistinct({ year: sql<string>`substr(${contributionDay.date}, 1, 4)` }).from(contributionDay).all();
    const calendarYears = cal.map((r) => Number(r.year)).filter((y) => Number.isInteger(y) && y > 0);
    return { observationInstants: obs.map((r) => r.at).sort(), calendarYears: [...new Set(calendarYears)].sort((a, b) => a - b) };
  },

  /** Everything `loadAnalyticsInput` needs, read in one transaction so the snapshot is consistent. */
  analyticsRows(db: DbExecutor): AnalyticsRows {
    return db.transaction((tx) => {
      const groups = readModel.groups(tx);
      return {
        developer: readModel.primaryDeveloper(tx),
        aliases: tx.select().from(identityAlias).orderBy(asc(identityAlias.createdAt), asc(identityAlias.id)).all(),
        connections: readModel.connections(tx),
        lastSuccessfulSyncAt: readModel.lastSuccessfulSyncAt(tx),
        observations: tx
          .select()
          .from(commitObservation)
          .orderBy(asc(commitObservation.sha), asc(commitObservation.connectionId), asc(commitObservation.repositoryId))
          .all(),
        manualAttributions: tx
          .select()
          .from(commitAttribution)
          .where(eq(commitAttribution.attributionPath, 'manual'))
          .orderBy(asc(commitAttribution.sha))
          .all(),
        repoShas: tx
          .select()
          .from(repoSeenSha)
          .where(
            or(
              exists(tx.select({ one: sql`1` }).from(commitObservation).where(eq(commitObservation.sha, repoSeenSha.sha))),
              exists(
                tx
                  .select({ one: sql`1` })
                  .from(commitAttribution)
                  .where(and(eq(commitAttribution.sha, repoSeenSha.sha), eq(commitAttribution.attributionPath, 'manual'))),
              ),
            ),
          )
          .orderBy(asc(repoSeenSha.repositoryId), asc(repoSeenSha.sha))
          .all(),
        repositories: readModel.repositories(tx),
        canonicalRepositories: readModel.canonicalRepositories(tx),
        groups: groups.groups,
        groupMembers: groups.members,
        pullRequests: tx.select().from(pullRequest).orderBy(asc(pullRequest.id)).all(),
        canonicalPullRequests: tx.select().from(canonicalPullRequest).orderBy(asc(canonicalPullRequest.id)).all(),
        reviews: tx.select().from(review).orderBy(asc(review.id)).all(),
        reviewComments: tx.select().from(reviewComment).orderBy(asc(reviewComment.id)).all(),
        languages: tx.select().from(languageStat).orderBy(asc(languageStat.id)).all(),
        calendar: tx.select().from(contributionDay).orderBy(asc(contributionDay.connectionId), asc(contributionDay.date)).all(),
        commitCheckpoints: readModel.commitCheckpoints(tx),
        latestCommitJobs: readModel.latestCommitJobs(tx),
        coAuthorRows: readModel.coAuthorRows(tx),
        filteredRepositoryIds: readModel.filteredRepositoryIds(tx),
        openCoverageIssues: readModel.openCoverageIssues(tx),
      };
    });
  },
};

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// repository settings writes
// ---------------------------------------------------------------------------------------------------------------

export type RepositoryGroupKind = 'mirror_set' | 'lineage' | 'custom';
export const REPOSITORY_GROUP_KINDS: readonly RepositoryGroupKind[] = Object.freeze(['mirror_set', 'lineage', 'custom']);

/** A canonical repository is already in a group of this kind (mirror sets and lineages are exclusive). */
export class GroupMembershipConflictError extends Error {
  override readonly name = 'GroupMembershipConflictError';
  constructor() {
    super('a repository is already in a group of this kind');
  }
}

/** A repository id named in a group does not exist. */
export class UnknownRepositoryError extends Error {
  override readonly name = 'UnknownRepositoryError';
  constructor() {
    super('unknown repository');
  }
}

export interface CreatedGroup {
  id: string;
  name: string;
  kind: RepositoryGroupKind;
  /** Canonical repository ids, sorted. */
  canonicalRepositoryIds: string[];
}

export const repoSettingsRepo = {
  /** Sets `excluded_by_user`; false when no repository has this id. */
  setExcluded(db: DbExecutor, repositoryId: string, excluded: boolean): boolean {
    return db.update(repository).set({ excludedByUser: excluded }).where(eq(repository.id, repositoryId)).run().changes > 0;
  },

  /**
   * Creates a user-confirmed group over the canonical repositories of `repositoryIds` (local repository ids).
   * Throws {@link UnknownRepositoryError} for an unknown id, RangeError when fewer than two distinct canonical
   * repositories remain, and {@link GroupMembershipConflictError} when one is already in a mirror set / lineage.
   */
  createGroup(db: DbExecutor, g: { name: string; kind: RepositoryGroupKind; repositoryIds: readonly string[] }): CreatedGroup {
    if (!REPOSITORY_GROUP_KINDS.includes(g.kind)) throw new TypeError('invalid group kind');
    return db.transaction((tx) => {
      const ids = [...new Set(g.repositoryIds)];
      const rows =
        ids.length === 0
          ? []
          : tx.select({ id: repository.id, canonical: repository.canonicalRepositoryId }).from(repository).where(inArray(repository.id, ids)).all();
      if (rows.length !== ids.length) throw new UnknownRepositoryError();
      const canonical = [...new Set(rows.map((r) => r.canonical))].sort();
      if (canonical.length < 2) throw new RangeError('a group needs at least two distinct repositories');
      if (g.kind !== 'custom') {
        const taken = tx
          .select({ id: repositoryGroupMember.canonicalRepositoryId })
          .from(repositoryGroupMember)
          .where(and(eq(repositoryGroupMember.groupKind, g.kind), inArray(repositoryGroupMember.canonicalRepositoryId, canonical)))
          .get();
        if (taken !== undefined) throw new GroupMembershipConflictError();
      }
      const id = newId();
      tx.insert(repositoryGroup).values({ id, kind: g.kind, name: g.name, confirmedByUser: true }).run();
      for (const c of canonical) tx.insert(repositoryGroupMember).values({ groupId: id, canonicalRepositoryId: c, groupKind: g.kind }).run();
      return { id, name: g.name, kind: g.kind, canonicalRepositoryIds: canonical };
    });
  },

  /** Deletes a group and its memberships; false when no group has this id. */
  deleteGroup(db: DbExecutor, groupId: string): boolean {
    return db.delete(repositoryGroup).where(eq(repositoryGroup.id, groupId)).run().changes > 0;
  },
};
