// DB → AnalyticsInput (P3 read path, §10). Reads only the database: no engine, no provider, no outbound I/O.
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import type { AnalyticsInput } from '@odw/analytics';
import { readModel, setupState, type AnalyticsRows, type DbExecutor } from '@odw/db';
import { deriveCoverageCells } from './coverage.js';
import {
  connectionIndex,
  mapDefined,
  pullRequestLookup,
  toAliasLink,
  toCapabilities,
  toConnectionInfos,
  toCoAuthorRow,
  toContributionDay,
  toDeveloper,
  toLanguageStat,
  toManualAttribution,
  toObservation,
  toPullRequest,
  toRepoShaState,
  toRepository,
  toReview,
  toReviewComment,
  toGroups,
} from './to-domain.js';

export interface LoadInputOptions {
  /** The current instant; coverage cells run through its month. Defaults to the system clock. */
  now?: Date;
}

/** Maps a consistent snapshot of stored rows to the analytics input. Exported for tests that build rows by hand. */
export function analyticsInputFromRows(rows: AnalyticsRows, setupTimezone: string | null, now: InstantUtc): AnalyticsInput {
  const developer = toDeveloper(rows.developer, setupTimezone);
  const conns = connectionIndex(rows.connections);
  const canonicalById = new Map(rows.canonicalRepositories.map((c) => [c.id, c]));
  const repoConnection = new Map(rows.repositories.map((r) => [r.id, r.connectionId]));

  const pullRequests = mapDefined(rows.pullRequests, (r) => toPullRequest(r, conns));
  const prs = pullRequestLookup(pullRequests);

  return {
    developer,
    aliases: mapDefined(rows.aliases, toAliasLink),
    observations: mapDefined(rows.observations, (r) => toObservation(r, conns)),
    manualAttributions: mapDefined(rows.manualAttributions, toManualAttribution),
    repoShas: mapDefined(rows.repoShas, toRepoShaState),
    pullRequests,
    reviews: mapDefined(rows.reviews, (r) => toReview(r, conns, prs)),
    reviewComments: mapDefined(rows.reviewComments, (r) => toReviewComment(r, conns, prs)),
    languages: mapDefined(rows.languages, (r) => toLanguageStat(r, repoConnection, conns)),
    calendar: mapDefined(rows.calendar, (r) => toContributionDay(r, conns)),
    repositories: mapDefined(rows.repositories, (r) => toRepository(r, canonicalById.get(r.canonicalRepositoryId), conns)),
    groups: toGroups(rows.groups, rows.groupMembers),
    connections: toConnectionInfos(rows.connections, rows.lastSuccessfulSyncAt),
    capabilities: toCapabilities(rows.connections),
    coverage: deriveCoverageCells({
      repositories: rows.repositories.map((r) => ({
        id: r.id,
        connectionId: r.connectionId,
        canonicalRepositoryId: r.canonicalRepositoryId,
        fullName: r.fullName,
        accessState: r.accessState,
        pushedAt: canonicalById.get(r.canonicalRepositoryId)?.pushedAt ?? null,
      })),
      checkpoints: rows.commitCheckpoints,
      latestJobs: rows.latestCommitJobs,
      timezone: developer.timezone,
      now,
      openIssues: rows.openCoverageIssues,
      filteredRepositoryIds: rows.filteredRepositoryIds,
    }),
    excludedRepositoryIds: rows.repositories.filter((r) => r.excludedByUser).map((r) => r.id),
    // P8: co-author candidates of every repository (selection and exclusion apply in the analytics, so sha_set works).
    coAuthorRows: mapDefined(rows.coAuthorRows, toCoAuthorRow),
    filteredRepositoryIds: [...rows.filteredRepositoryIds],
  };
}

/** Everything the analytics need, read from one consistent snapshot of the database. */
export function loadAnalyticsInput(db: DbExecutor, opts: LoadInputOptions = {}): AnalyticsInput {
  const now = toInstantUtc(opts.now ?? new Date());
  const rows = readModel.analyticsRows(db);
  return analyticsInputFromRows(rows, setupState.get(db).timezone, now);
}
