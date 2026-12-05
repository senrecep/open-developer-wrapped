// Synthetic stored data for the read-path tests: rows written straight into the tables the sync engine fills, so the
// read model can be checked without running a sync. Every value is made up (example.com addresses, octocat-style
// logins, documentation-range hosts).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilities } from '@odw/analytics/test-support';
import { asConnectionId, type ConnectionId, type ResolvedCapabilities } from '@odw/domain';
import {
  openDatabase,
  runMigrations,
  type DatabaseHandle,
  canonicalCommit,
  canonicalPullRequest,
  canonicalRepository,
  commitAttribution,
  commitObservation,
  connectionsRepo,
  contributionDay,
  developersRepo,
  identityAlias,
  languageStat,
  pullRequest,
  repoSeenSha,
  repository,
  review,
  syncCheckpoint,
  syncIssue,
  syncJob,
  syncRun,
  type OdwDatabase,
} from '@odw/db';
import { FAKE_PROVIDER_ID } from './fixtures/provider.js';

/** A migrated database in a fresh temp directory; `close` removes both. */
export function tempDatabase(): DatabaseHandle & { dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'odw-read-test-'));
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  return Object.assign(handle, {
    dispose() {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  });
}

export const SEED_INSTANCE = 'https://api.example.test';
export const SEED_SOURCE = JSON.stringify({ provider: FAKE_PROVIDER_ID });

/** A 40-hex SHA from a number. */
export const seedSha = (n: number): string => n.toString(16).padStart(40, '0');

export interface SeedConnectionOptions {
  id: string;
  login: string;
  externalAccountId: string;
  /** Resolved capabilities as discovery stores them. Default: every capability native; null leaves none stored. */
  capabilities?: ResolvedCapabilities | null;
}

/**
 * Creates a connection through the real store (which also records the account as a confirmed alias), then stores
 * its resolved capabilities the way discovery does.
 */
export function seedConnection(handle: Pick<DatabaseHandle, 'db' | 'sqlite'>, o: SeedConnectionOptions): ConnectionId {
  const id = asConnectionId(o.id);
  connectionsRepo.create(handle.db, {
    id,
    provider: FAKE_PROVIDER_ID,
    instanceBaseUrl: SEED_INSTANCE,
    authMethodId: 'fine_grained_pat',
    externalAccountId: o.externalAccountId,
    login: o.login,
    credentialScopeKey: `fg:${o.login}`,
    scopes: ['metadata:read', 'contents:read'],
    writeCapable: false,
  });
  const caps = o.capabilities === undefined ? capabilities() : o.capabilities;
  if (caps !== null) {
    handle.sqlite.prepare('UPDATE provider_connection SET capabilities_json = ?, capabilities_resolved_at = ? WHERE id = ?').run(JSON.stringify(caps), caps.resolvedAt, o.id);
  }
  return id;
}

export interface SeedRepoOptions {
  id: string;
  connectionId: string;
  name: string;
  /** Canonical repository id; default `c-<id>`. Two repositories sharing it are copies of one repository. */
  canonicalId?: string;
  externalId?: string;
  pushedAt?: string | null;
  isFork?: boolean;
  accessState?: 'accessible' | 'lost' | 'deleted';
  excluded?: boolean;
  defaultBranch?: string;
}

export function seedRepo(db: OdwDatabase, o: SeedRepoOptions): string {
  const canonicalId = o.canonicalId ?? `c-${o.id}`;
  const externalId = o.externalId ?? `ext-${o.id}`;
  db.insert(canonicalRepository)
    .values({
      id: canonicalId,
      provider: FAKE_PROVIDER_ID,
      instanceBaseUrl: SEED_INSTANCE,
      externalRepositoryId: externalId,
      fullName: `octocat/${o.name}`,
      visibility: 'private',
      isForkStatus: 'available',
      isFork: o.isFork ?? false,
      isArchivedStatus: 'available',
      isArchived: false,
      pushedAt: o.pushedAt ?? null,
    })
    .onConflictDoNothing()
    .run();
  db.insert(repository)
    .values({
      id: o.id,
      connectionId: o.connectionId,
      externalRepositoryId: externalId,
      canonicalRepositoryId: canonicalId,
      name: o.name,
      fullName: `octocat/${o.name}`,
      defaultBranch: o.defaultBranch ?? 'main',
      accessState: o.accessState ?? 'accessible',
      excludedByUser: o.excluded ?? false,
      sourceJson: SEED_SOURCE,
    })
    .run();
  return o.id;
}

export interface SeedCommitOptions {
  connectionId: string;
  repositoryId: string;
  sha: string;
  /** Author date (canonical instant). */
  at: string;
  committerAt?: string;
  authorEmail?: string | null;
  authorUserId?: string | null;
  authorName?: string | null;
  /** Default: one parent outside the dataset (a non-root commit; root commits carry no line stats). */
  parents?: string[];
  additions?: number;
  deletions?: number;
  onDefaultBranch?: boolean;
  /** Also write the walk row (`repo_seen_sha`). Default true. */
  seen?: boolean;
}

/** A parent SHA that no seeded commit has. */
export const OUTSIDE_PARENT = seedSha(0xfffff);

export function seedCommit(db: OdwDatabase, o: SeedCommitOptions): void {
  const committerAt = o.committerAt ?? o.at;
  const lines = o.additions !== undefined && o.deletions !== undefined;
  db.insert(commitObservation)
    .values({
      id: `obs-${o.connectionId}-${o.repositoryId}-${o.sha.slice(-8)}`,
      connectionId: o.connectionId,
      repositoryId: o.repositoryId,
      sha: o.sha,
      authorName: o.authorName ?? null,
      authorEmailNorm: o.authorEmail ?? null,
      authorUserId: o.authorUserId ?? null,
      authorDateStatus: 'available',
      authorDate: o.at,
      authorTzOffsetStatus: 'not_collected',
      committerDateStatus: 'available',
      committerDate: committerAt,
      providerDate: o.at,
      providerDateKind: 'author',
      parentShasJson: JSON.stringify(o.parents ?? [OUTSIDE_PARENT]),
      messageLen: 0,
      coAuthorsStatus: 'not_collected',
      linesStatus: lines ? 'available' : 'not_collected',
      additions: lines ? (o.additions ?? null) : null,
      deletions: lines ? (o.deletions ?? null) : null,
      filesStatus: 'not_collected',
      verificationStatus: 'not_collected',
      sourceJson: SEED_SOURCE,
      fetchedAt: committerAt,
    })
    .run();
  if (o.seen ?? true) {
    db.insert(repoSeenSha)
      .values({
        repositoryId: o.repositoryId,
        sha: o.sha,
        parentsJson: JSON.stringify(o.parents ?? [OUTSIDE_PARENT]),
        authorUserId: o.authorUserId ?? null,
        authorEmailNorm: o.authorEmail ?? null,
        authorDate: o.at,
        committerDate: committerAt,
        onDefaultBranch: o.onDefaultBranch ?? true,
      })
      .onConflictDoNothing()
      .run();
  }
}

/** A manual attribution: the SHA is the developer's whatever its author fields say. */
export function seedManualAttribution(db: OdwDatabase, sha: string, at = '2026-01-01T00:00:00.000Z'): void {
  const developerId = developersRepo.ensurePrimary(db);
  db.insert(canonicalCommit)
    .values({ sha, isMerge: false, activityAt: at, activityAtKind: 'author', statsLinesStatus: 'not_collected', statsFilesStatus: 'not_collected' })
    .onConflictDoNothing()
    .run();
  db.insert(commitAttribution).values({ developerId, sha, attributionPath: 'manual', computedAt: at }).run();
}

export function seedEmailAlias(db: OdwDatabase, id: string, email: string, status: 'confirmed' | 'suggested' | 'rejected'): void {
  const developerId = developersRepo.ensurePrimary(db);
  db.insert(identityAlias)
    .values({ id, developerId, kind: 'email', emailNorm: email, status, source: status === 'confirmed' ? 'manual' : 'observed_in_commits' })
    .run();
}

export interface SeedPrOptions {
  connectionId: string;
  repositoryId: string;
  number: number;
  createdAt: string;
  mergedAt?: string;
  closedAt?: string;
  authorUserId: string;
  authorLogin: string;
}

/** A pull request (and its canonical row, keyed by the repository's external id). Returns the canonical id. */
export function seedPr(db: OdwDatabase, o: SeedPrOptions): string {
  const repo = db.select().from(repository).all().find((r) => r.id === o.repositoryId);
  if (repo === undefined) throw new Error(`no repository ${o.repositoryId}`);
  const canonicalId = `cpr-${repo.externalRepositoryId}-${o.number}`;
  const state = o.mergedAt !== undefined ? 'merged' : o.closedAt !== undefined ? 'closed' : 'open';
  db.insert(canonicalPullRequest)
    .values({
      id: canonicalId,
      provider: FAKE_PROVIDER_ID,
      instanceBaseUrl: SEED_INSTANCE,
      externalRepositoryId: repo.externalRepositoryId,
      number: o.number,
      state,
      createdAt: o.createdAt,
      mergedAtStatus: 'available',
      mergedAt: o.mergedAt ?? null,
    })
    .onConflictDoNothing()
    .run();
  db.insert(pullRequest)
    .values({
      id: `pr-${o.repositoryId}-${o.number}`,
      connectionId: o.connectionId,
      repositoryId: o.repositoryId,
      number: o.number,
      canonicalPullRequestId: canonicalId,
      externalId: `ext-pr-${o.repositoryId}-${o.number}`,
      authorUserId: o.authorUserId,
      authorLogin: o.authorLogin,
      state,
      originalState: state.toUpperCase(),
      draftStatus: 'available',
      draft: false,
      createdAt: o.createdAt,
      closedAtStatus: 'available',
      closedAt: o.mergedAt ?? o.closedAt ?? null,
      commitCountStatus: 'available',
      commitCount: 1,
      mergedAtStatus: 'available',
      mergedAt: o.mergedAt ?? null,
      titleMode: 'not_collected',
      linesStatus: 'not_collected',
      filesStatus: 'not_collected',
      sourceJson: SEED_SOURCE,
      fetchedAt: o.createdAt,
    })
    .run();
  return canonicalId;
}

export function seedReview(
  db: OdwDatabase,
  o: { canonicalPullRequestId: string; connectionId: string; key: string; at: string; reviewerUserId: string; reviewerLogin: string; state?: string },
): void {
  db.insert(review)
    .values({
      id: `rv-${o.key}`,
      canonicalPullRequestId: o.canonicalPullRequestId,
      reviewKey: o.key,
      idKind: 'native',
      state: o.state ?? 'approved',
      eventDateStatus: 'available',
      eventDate: o.at,
      reviewerUserId: o.reviewerUserId,
      reviewerLogin: o.reviewerLogin,
      connectionId: o.connectionId,
      sourceJson: SEED_SOURCE,
    })
    .run();
}

export function seedLanguage(db: OdwDatabase, o: { repositoryId: string; language: string; bytes: number; asOf: string }): void {
  db.insert(languageStat)
    .values({ id: `lang-${o.repositoryId}-${o.language}`, repositoryId: o.repositoryId, language: o.language, kind: 'bytes', asOfDate: o.asOf, value: o.bytes, sourceJson: SEED_SOURCE })
    .run();
}

export function seedContributionDay(db: OdwDatabase, o: { connectionId: string; date: string; count: number; fetchedAt?: string }): void {
  db.insert(contributionDay)
    .values({ connectionId: o.connectionId, date: o.date, count: o.count, fetchedAt: o.fetchedAt ?? '2026-12-01T00:00:00.000Z', sourceJson: SEED_SOURCE })
    .run();
}

export interface SeedSyncOptions {
  connectionId: string;
  repositoryId: string;
  /** When the run finished (and the checkpoint completed). */
  finishedAt: string;
  outcome?: 'ok' | 'partial' | 'failed';
  /** Start of the commit walk window. */
  rangeStart: string;
  checkpointStatus?: string;
  /** Null: the checkpoint never completed. */
  lastCompletedAt?: string | null;
  authorFilterHash?: string | null;
  jobState?: string;
  lastErrorCode?: string;
}

/** A finished run with one `repo.commits` job and the repository's commit checkpoint. */
export function seedSync(db: OdwDatabase, o: SeedSyncOptions): void {
  const runId = `run-${o.connectionId}-${o.repositoryId}-${o.finishedAt}`;
  db.insert(syncRun)
    .values({ id: runId, connectionId: o.connectionId, trigger: 'manual', startedAt: o.finishedAt, finishedAt: o.finishedAt, outcome: o.outcome ?? 'ok' })
    .onConflictDoNothing()
    .run();
  db.insert(syncJob)
    .values({
      id: `job-${o.repositoryId}-${o.finishedAt}`,
      runId,
      connectionId: o.connectionId,
      type: 'repo.commits',
      dedupeKey: `repo.commits:${o.repositoryId}:${o.finishedAt}`,
      state: o.jobState ?? 'succeeded',
      runAfter: o.finishedAt,
      payloadJson: JSON.stringify({ repositoryId: o.repositoryId }),
      lastErrorJson: o.lastErrorCode !== undefined ? JSON.stringify({ code: o.lastErrorCode }) : null,
      createdAt: o.finishedAt,
      updatedAt: o.finishedAt,
      finishedAt: o.finishedAt,
    })
    .run();
  db.insert(syncCheckpoint)
    .values({
      id: `cp-${o.repositoryId}`,
      connectionId: o.connectionId,
      repositoryId: o.repositoryId,
      stream: 'commits',
      queryHash: 'q',
      authorFilterHash: o.authorFilterHash ?? null,
      rangeStart: o.rangeStart,
      lastCompletedAt: o.lastCompletedAt === undefined ? o.finishedAt : o.lastCompletedAt,
      status: o.checkpointStatus ?? 'idle',
      updatedAt: o.finishedAt,
    })
    .onConflictDoUpdate({
      target: syncCheckpoint.id,
      set: {
        rangeStart: o.rangeStart,
        lastCompletedAt: o.lastCompletedAt === undefined ? o.finishedAt : o.lastCompletedAt,
        status: o.checkpointStatus ?? 'idle',
        authorFilterHash: o.authorFilterHash ?? null,
        updatedAt: o.finishedAt,
      },
    })
    .run();
}

export function seedIssue(db: OdwDatabase, o: { id: string; connectionId: string; repositoryId: string | null; code: string; at: string; resolvedAt?: string }): void {
  db.insert(syncIssue)
    .values({
      id: o.id,
      connectionId: o.connectionId,
      repositoryId: o.repositoryId,
      stream: 'commits',
      code: o.code,
      firstSeenAt: o.at,
      lastSeenAt: o.at,
      resolvedAt: o.resolvedAt ?? null,
    })
    .run();
}

// ---------------------------------------------------------------------------------------------------------------
// The standard dataset
// ---------------------------------------------------------------------------------------------------------------

export const DATASET = {
  connectionId: 'conn-a',
  login: 'octocat',
  externalAccountId: '583231',
  email: 'octocat@example.com',
  repos: { app: 'repo-app', lib: 'repo-lib', gone: 'repo-gone' },
  /** Shas of the developer's 2026 commits (authored through the account id or the confirmed email). */
  ownShas2026: [1, 2, 3, 4, 5].map(seedSha),
  ownShas2025: [11, 12].map(seedSha),
  /** A commit by someone else in the same repository. */
  otherSha: seedSha(99),
} as const;

/**
 * One connection with three repositories and a year and a half of activity:
 * - repo-app: five own 2026 commits (account id and email authored), two 2025 commits, one other author's commit,
 *   a merged and an open pull request, a review given by the developer on another PR;
 * - repo-lib: synced but author-filtered, one merge commit by the developer;
 * - repo-gone: access lost (its coverage cells fail).
 * The sync finished on 2026-12-01; one unresolved `missing_parent` issue on repo-app.
 */
export function seedDataset(handle: Pick<DatabaseHandle, 'db' | 'sqlite'>): typeof DATASET {
  const { db } = handle;
  const d = DATASET;
  const conn = seedConnection(handle, { id: d.connectionId, login: d.login, externalAccountId: d.externalAccountId });
  seedEmailAlias(db, 'alias-mail', d.email, 'confirmed');
  seedRepo(db, { id: d.repos.app, connectionId: conn, name: 'app', pushedAt: '2026-11-30T09:00:00.000Z' });
  seedRepo(db, { id: d.repos.lib, connectionId: conn, name: 'lib', pushedAt: '2026-06-01T09:00:00.000Z' });
  seedRepo(db, { id: d.repos.gone, connectionId: conn, name: 'gone', accessState: 'lost', pushedAt: '2025-03-01T09:00:00.000Z' });

  const at2026 = ['2026-01-05T10:00:00.000Z', '2026-03-10T15:30:00.000Z', '2026-03-11T08:00:00.000Z', '2026-07-04T12:00:00.000Z', '2026-11-20T18:45:00.000Z'];
  d.ownShas2026.forEach((sha, i) =>
    seedCommit(db, {
      connectionId: conn,
      repositoryId: d.repos.app,
      sha,
      at: at2026[i] as string,
      ...(i % 2 === 0 ? { authorUserId: d.externalAccountId } : { authorEmail: d.email }),
      additions: 10 * (i + 1),
      deletions: i,
    }),
  );
  d.ownShas2025.forEach((sha, i) =>
    seedCommit(db, { connectionId: conn, repositoryId: d.repos.app, sha, at: `2025-0${i + 4}-15T10:00:00.000Z`, authorUserId: d.externalAccountId }),
  );
  seedCommit(db, { connectionId: conn, repositoryId: d.repos.app, sha: d.otherSha, at: '2026-05-05T10:00:00.000Z', authorEmail: 'someone@example.com' });
  seedCommit(db, {
    connectionId: conn,
    repositoryId: d.repos.lib,
    sha: seedSha(21),
    at: '2026-06-01T09:00:00.000Z',
    authorUserId: d.externalAccountId,
    parents: [seedSha(98), seedSha(97)],
  });

  seedPr(db, { connectionId: conn, repositoryId: d.repos.app, number: 1, createdAt: '2026-03-09T10:00:00.000Z', mergedAt: '2026-03-12T10:00:00.000Z', authorUserId: d.externalAccountId, authorLogin: d.login });
  seedPr(db, { connectionId: conn, repositoryId: d.repos.app, number: 2, createdAt: '2026-11-01T10:00:00.000Z', authorUserId: d.externalAccountId, authorLogin: d.login });
  const theirs = seedPr(db, { connectionId: conn, repositoryId: d.repos.app, number: 3, createdAt: '2026-04-01T10:00:00.000Z', authorUserId: '1000', authorLogin: 'hubot' });
  seedReview(db, { canonicalPullRequestId: theirs, connectionId: conn, key: 'r-1', at: '2026-04-02T10:00:00.000Z', reviewerUserId: d.externalAccountId, reviewerLogin: d.login });
  seedLanguage(db, { repositoryId: d.repos.app, language: 'TypeScript', bytes: 9000, asOf: '2026-12-01' });
  seedLanguage(db, { repositoryId: d.repos.app, language: 'CSS', bytes: 1000, asOf: '2026-12-01' });
  seedContributionDay(db, { connectionId: conn, date: '2026-03-10', count: 4 });

  for (const repositoryId of [d.repos.app, d.repos.lib]) {
    seedSync(db, {
      connectionId: conn,
      repositoryId,
      finishedAt: '2026-12-01T06:00:00.000Z',
      rangeStart: '2025-01-01T00:00:00.000Z',
      ...(repositoryId === d.repos.lib ? { authorFilterHash: 'author-filter' } : {}),
    });
  }
  seedIssue(db, { id: 'issue-1', connectionId: conn, repositoryId: d.repos.app, code: 'missing_parent', at: '2026-12-01T06:00:00.000Z' });
  return d;
}
