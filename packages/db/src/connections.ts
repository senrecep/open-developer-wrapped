import {
  asConnectionId,
  asDeveloperId,
  isValidTimeZone,
  type ConnectionId,
  type DeveloperId,
  type InstantUtc,
  type ProviderId,
} from '@odw/domain';
import { and, asc, eq, inArray, isNull, notExists, notInArray, sql } from 'drizzle-orm';
import type { DbExecutor, OdwDatabase } from './database.js';
import { newId } from './ids.js';
import { SETTING_KEYS, settings } from './repositories.js';
import {
  CONNECTION_STATUSES,
  canonicalCommit,
  canonicalPullRequest,
  canonicalRepository,
  commitAttribution,
  commitObservation,
  contributionDay,
  coverageItem,
  coverageRestricted,
  developer,
  identityAlias,
  languageStat,
  owner,
  prCommit,
  providerAccount,
  providerConnection,
  providerCredential,
  pullRequest,
  rateBucketState,
  repoSeenSha,
  repository,
  repositoryGroupMember,
  review,
  reviewComment,
  syncCheckpoint,
  syncIssue,
  syncJob,
  syncRun,
  user,
} from './schema.js';
import { NON_TERMINAL_JOB_STATES } from './sync-jobs.js';

// ---------------------------------------------------------------------------------------------------------------
// developers
// ---------------------------------------------------------------------------------------------------------------

export const developersRepo = {
  /**
   * The single developer profile (ODW is single-user). Created on first use and linked to the admin user when one
   * exists; the timezone comes from the `app.timezone` setting when that is a valid IANA name.
   */
  ensurePrimary(db: DbExecutor): DeveloperId {
    const existing = db.select({ id: developer.id }).from(developer).orderBy(asc(developer.createdAt), asc(developer.id)).get();
    if (existing) return asDeveloperId(existing.id);
    const admin = db
      .select({ id: user.id, name: user.name })
      .from(user)
      .where(eq(user.role, 'admin'))
      .orderBy(asc(user.createdAt), asc(user.id))
      .get();
    const tz = settings.get(db, SETTING_KEYS.timezone);
    const id = newId();
    db.insert(developer)
      .values({
        id,
        userId: admin?.id ?? null,
        displayName: admin?.name ?? 'Developer',
        timezone: typeof tz === 'string' && isValidTimeZone(tz) ? tz : null,
      })
      .run();
    return asDeveloperId(id);
  },
};

// ---------------------------------------------------------------------------------------------------------------
// connections
// ---------------------------------------------------------------------------------------------------------------

export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export interface ConnectionRow {
  id: ConnectionId;
  provider: ProviderId;
  instanceBaseUrl: string;
  authMethodId: string;
  externalAccountId: string;
  login: string;
  credentialScopeKey: string;
  status: ConnectionStatus;
  scopes: string[];
  writeCapable: boolean;
  createdAt: InstantUtc;
}

/** Thrown by `connectionsRepo.create` when the natural key (provider, instance, account, credential scope) exists. */
export class DuplicateConnectionError extends Error {
  override readonly name = 'DuplicateConnectionError';
  constructor() {
    super('a connection with the same provider, instance, account and credential scope already exists');
  }
}

function parseScopes(json: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
}

function isConnectionStatus(s: string): s is ConnectionStatus {
  return (CONNECTION_STATUSES as readonly string[]).includes(s);
}

function toConnectionRow(r: typeof providerConnection.$inferSelect): ConnectionRow {
  if (!isConnectionStatus(r.status)) throw new RangeError('unknown connection status in database');
  return {
    id: asConnectionId(r.id),
    provider: r.provider,
    instanceBaseUrl: r.instanceBaseUrl,
    authMethodId: r.authMethodId,
    externalAccountId: r.externalAccountId,
    login: r.login,
    credentialScopeKey: r.credentialScopeKey,
    status: r.status,
    scopes: parseScopes(r.scopesJson),
    writeCapable: r.writeCapable,
    createdAt: r.createdAt as InstantUtc,
  };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && String((e as { code: unknown }).code).startsWith('SQLITE_CONSTRAINT');
}

export type NewConnection = Omit<ConnectionRow, 'createdAt' | 'status'>;

export const connectionsRepo = {
  /**
   * Creates a connection for the primary developer: upserts the provider account (natural key provider, instance,
   * external account id), inserts the connection and records the connected account as a confirmed identity alias.
   * Throws {@link DuplicateConnectionError} when the connection's natural key exists.
   */
  create(db: OdwDatabase, c: NewConnection): ConnectionRow {
    return db.transaction((tx) => {
      const dup = tx
        .select({ id: providerConnection.id })
        .from(providerConnection)
        .where(
          and(
            eq(providerConnection.provider, c.provider),
            eq(providerConnection.instanceBaseUrl, c.instanceBaseUrl),
            eq(providerConnection.externalAccountId, c.externalAccountId),
            eq(providerConnection.credentialScopeKey, c.credentialScopeKey),
          ),
        )
        .get();
      if (dup) throw new DuplicateConnectionError();
      const developerId = developersRepo.ensurePrimary(tx);
      const now = new Date().toISOString();
      const account = tx
        .select({ id: providerAccount.id })
        .from(providerAccount)
        .where(
          and(
            eq(providerAccount.provider, c.provider),
            eq(providerAccount.instanceBaseUrl, c.instanceBaseUrl),
            eq(providerAccount.externalAccountId, c.externalAccountId),
          ),
        )
        .get();
      let accountId: string;
      if (account) {
        accountId = account.id;
        tx.update(providerAccount).set({ username: c.login, updatedAt: now }).where(eq(providerAccount.id, accountId)).run();
      } else {
        accountId = newId();
        tx.insert(providerAccount)
          .values({
            id: accountId,
            developerId,
            provider: c.provider,
            instanceBaseUrl: c.instanceBaseUrl,
            externalAccountId: c.externalAccountId,
            username: c.login,
          })
          .run();
      }
      try {
        tx.insert(providerConnection)
          .values({
            id: c.id,
            developerId,
            providerAccountId: accountId,
            provider: c.provider,
            instanceBaseUrl: c.instanceBaseUrl,
            externalAccountId: c.externalAccountId,
            credentialScopeKey: c.credentialScopeKey,
            displayName: c.login,
            authKind: c.authMethodId,
            authMethodId: c.authMethodId,
            login: c.login,
            scopesJson: JSON.stringify(c.scopes),
            writeCapable: c.writeCapable,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      } catch (e) {
        if (isUniqueViolation(e)) throw new DuplicateConnectionError();
        throw e;
      }
      const alias = tx
        .select({ id: identityAlias.id, connectionId: identityAlias.connectionId })
        .from(identityAlias)
        .where(
          and(
            eq(identityAlias.developerId, developerId),
            eq(identityAlias.kind, 'provider_account'),
            eq(identityAlias.provider, c.provider),
            eq(identityAlias.instanceBaseUrl, c.instanceBaseUrl),
            eq(identityAlias.externalUserId, c.externalAccountId),
          ),
        )
        .get();
      if (alias) {
        tx.update(identityAlias)
          .set({
            status: 'confirmed',
            confirmedAt: now,
            username: c.login,
            connectionId: alias.connectionId ?? c.id,
            updatedAt: now,
          })
          .where(eq(identityAlias.id, alias.id))
          .run();
      } else {
        tx.insert(identityAlias)
          .values({
            id: newId(),
            developerId,
            kind: 'provider_account',
            provider: c.provider,
            instanceBaseUrl: c.instanceBaseUrl,
            externalUserId: c.externalAccountId,
            username: c.login,
            status: 'confirmed',
            source: 'connected_account',
            confirmedAt: now,
            connectionId: c.id,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
      const row = tx.select().from(providerConnection).where(eq(providerConnection.id, c.id)).get();
      if (!row) throw new Error('connection insert did not persist');
      return toConnectionRow(row);
    });
  },

  get(db: DbExecutor, id: ConnectionId): ConnectionRow | undefined {
    const row = db.select().from(providerConnection).where(eq(providerConnection.id, id)).get();
    return row ? toConnectionRow(row) : undefined;
  },

  list(db: DbExecutor): ConnectionRow[] {
    return db
      .select()
      .from(providerConnection)
      .orderBy(asc(providerConnection.createdAt), asc(providerConnection.id))
      .all()
      .map(toConnectionRow);
  },

  setStatus(db: DbExecutor, id: ConnectionId, s: ConnectionStatus): void {
    db.update(providerConnection)
      .set({ status: s, updatedAt: new Date().toISOString() })
      .where(eq(providerConnection.id, id))
      .run();
  },

  /** Records the outcome of a credential validation; the account's username follows the login. */
  updateValidation(db: OdwDatabase, id: ConnectionId, v: { scopes: string[]; writeCapable: boolean; login: string }): void {
    db.transaction((tx) => {
      const now = new Date().toISOString();
      const row = tx
        .update(providerConnection)
        .set({ scopesJson: JSON.stringify(v.scopes), writeCapable: v.writeCapable, login: v.login, updatedAt: now })
        .where(eq(providerConnection.id, id))
        .returning({ accountId: providerConnection.providerAccountId })
        .get();
      if (row) {
        tx.update(providerAccount).set({ username: v.login, updatedAt: now }).where(eq(providerAccount.id, row.accountId)).run();
      }
    });
  },
};

// ---------------------------------------------------------------------------------------------------------------
// identity aliases
// ---------------------------------------------------------------------------------------------------------------

export type AliasStatus = 'suggested' | 'confirmed' | 'rejected';

export interface AliasRow {
  id: string;
  kind: string;
  value: string;
  status: AliasStatus;
  source: string;
  connectionId: ConnectionId | null;
}

/** Thrown by `aliasesRepo.setStatus` for an unknown alias id. */
export class AliasNotFoundError extends Error {
  override readonly name = 'AliasNotFoundError';
  constructor() {
    super('identity alias not found');
  }
}

export const aliasesRepo = {
  list(db: DbExecutor): AliasRow[] {
    return db
      .select()
      .from(identityAlias)
      .orderBy(asc(identityAlias.createdAt), asc(identityAlias.id))
      .all()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        value: (r.kind === 'email' ? r.emailNorm : r.kind === 'git_name' ? r.gitName : (r.username ?? r.externalUserId)) ?? '',
        status: r.status as AliasStatus,
        source: r.source,
        connectionId: r.connectionId === null ? null : asConnectionId(r.connectionId),
      }));
  },

  setStatus(db: DbExecutor, id: string, s: 'confirmed' | 'rejected'): void {
    const now = new Date().toISOString();
    const res = db
      .update(identityAlias)
      .set({ status: s, confirmedAt: s === 'confirmed' ? now : null, updatedAt: now })
      .where(eq(identityAlias.id, id))
      .run();
    if (res.changes === 0) throw new AliasNotFoundError();
  },

  /** Confirms every suggested alias; returns how many changed. */
  confirmAllSuggested(db: DbExecutor): number {
    const now = new Date().toISOString();
    return db
      .update(identityAlias)
      .set({ status: 'confirmed', confirmedAt: now, updatedAt: now })
      .where(eq(identityAlias.status, 'suggested'))
      .run().changes;
  },
};

// ---------------------------------------------------------------------------------------------------------------
// governor store
// ---------------------------------------------------------------------------------------------------------------

/** Structural mirror of the provider-sdk `BucketKey` (db does not depend on provider-sdk). */
export interface BucketKey {
  host: string;
  providerUserId: string;
  bucket: string;
}

/** Structural mirror of the provider-sdk `BucketState`. */
export interface BucketState extends BucketKey {
  remaining: number;
  resetAt: InstantUtc;
  updatedAt: InstantUtc;
}

/** Structural mirror of the provider-sdk `GovernorStore`. */
export interface GovernorStore {
  load(k: BucketKey): BucketState | undefined;
  save(states: readonly BucketState[]): void;
}

export function createGovernorStore(db: OdwDatabase): GovernorStore {
  return {
    load(k) {
      const r = db
        .select()
        .from(rateBucketState)
        .where(
          and(
            eq(rateBucketState.host, k.host),
            eq(rateBucketState.providerUserId, k.providerUserId),
            eq(rateBucketState.bucket, k.bucket),
          ),
        )
        .get();
      if (!r) return undefined;
      return {
        host: r.host,
        providerUserId: r.providerUserId,
        bucket: r.bucket,
        remaining: r.remaining,
        resetAt: r.resetAt as InstantUtc,
        updatedAt: r.updatedAt as InstantUtc,
      };
    },
    save(states) {
      if (states.length === 0) return;
      db.transaction((tx) => {
        for (const s of states) {
          const values = {
            host: s.host,
            providerUserId: s.providerUserId,
            bucket: s.bucket,
            remaining: Math.max(0, Math.trunc(s.remaining)),
            resetAt: s.resetAt,
            updatedAt: s.updatedAt,
          };
          tx.insert(rateBucketState)
            .values(values)
            .onConflictDoUpdate({
              target: [rateBucketState.host, rateBucketState.providerUserId, rateBucketState.bucket],
              set: { remaining: values.remaining, resetAt: values.resetAt, updatedAt: values.updatedAt },
            })
            .run();
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// disconnect
// ---------------------------------------------------------------------------------------------------------------

export type DisconnectMode = 'keep_data' | 'delete_data';

/**
 * Disconnects a connection in one transaction (report §11.2, §12.8):
 * - always: deletes its credential rows, cancels its non-terminal jobs and finishes its open runs as cancelled;
 * - keep_data: marks the connection 'disabled' and keeps every synced row;
 * - delete_data: deletes every row the connection owns, then garbage-collects canonical rows (commits, pull requests,
 *   repositories) and provider accounts that nothing references any more.
 * After the commit the WAL is checkpointed with TRUNCATE so deleted pages leave the -wal file (secure_delete is set
 * by openDatabase). Returns the number of rows deleted (updates are not counted).
 */
export function disconnectConnection(db: OdwDatabase, id: ConnectionId, mode: DisconnectMode): { deletedRows: number } {
  const deletedRows = db.transaction((tx) => {
    const now = new Date().toISOString();
    let deleted = tx.delete(providerCredential).where(eq(providerCredential.connectionId, id)).run().changes;
    tx.update(syncJob)
      .set({ state: 'cancelled', finishedAt: now, updatedAt: now })
      .where(and(eq(syncJob.connectionId, id), inArray(syncJob.state, [...NON_TERMINAL_JOB_STATES])))
      .run();
    tx.update(syncRun)
      .set({ outcome: 'cancelled', finishedAt: now })
      .where(and(eq(syncRun.connectionId, id), isNull(syncRun.outcome)))
      .run();
    const conn = tx.select().from(providerConnection).where(eq(providerConnection.id, id)).get();
    if (!conn) return deleted;
    if (mode === 'keep_data') {
      tx.update(providerConnection).set({ status: 'disabled', updatedAt: now }).where(eq(providerConnection.id, id)).run();
      return deleted;
    }
    deleted += deleteConnectionData(tx, conn, now);
    return deleted;
  });
  db.$client.pragma('wal_checkpoint(TRUNCATE)');
  return { deletedRows };
}

function deleteConnectionData(tx: DbExecutor, conn: typeof providerConnection.$inferSelect, now: string): number {
  const id = conn.id;
  let n = 0;
  const repoIds = tx
    .select({ id: repository.id })
    .from(repository)
    .where(eq(repository.connectionId, id))
    .all()
    .map((r) => r.id);
  const prIds = tx
    .select({ id: pullRequest.id })
    .from(pullRequest)
    .where(eq(pullRequest.connectionId, id))
    .all()
    .map((r) => r.id);

  // Pull requests and their children. Reviews and review comments hang off the canonical pull request; the ones this
  // connection produced are deleted unless another connection still lists the same pull request, in which case the
  // surviving connection becomes their provenance.
  if (prIds.length > 0) n += tx.delete(prCommit).where(inArray(prCommit.pullRequestId, prIds)).run().changes;
  const sharedCanonicalPrs = tx
    .select({ canonicalId: pullRequest.canonicalPullRequestId, connectionId: sql<string>`min(${pullRequest.connectionId})` })
    .from(pullRequest)
    .where(
      and(
        sql`${pullRequest.connectionId} <> ${id}`,
        inArray(
          pullRequest.canonicalPullRequestId,
          tx.select({ c: pullRequest.canonicalPullRequestId }).from(pullRequest).where(eq(pullRequest.connectionId, id)),
        ),
      ),
    )
    .groupBy(pullRequest.canonicalPullRequestId)
    .all();
  for (const s of sharedCanonicalPrs) {
    tx.update(review)
      .set({ connectionId: s.connectionId })
      .where(and(eq(review.canonicalPullRequestId, s.canonicalId), eq(review.connectionId, id)))
      .run();
    tx.update(reviewComment)
      .set({ connectionId: s.connectionId })
      .where(and(eq(reviewComment.canonicalPullRequestId, s.canonicalId), eq(reviewComment.connectionId, id)))
      .run();
  }
  n += tx.delete(review).where(eq(review.connectionId, id)).run().changes;
  n += tx.delete(reviewComment).where(eq(reviewComment.connectionId, id)).run().changes;
  n += tx.delete(pullRequest).where(eq(pullRequest.connectionId, id)).run().changes;

  // Commits.
  n += tx.delete(commitObservation).where(eq(commitObservation.connectionId, id)).run().changes;
  if (repoIds.length > 0) {
    n += tx.delete(repoSeenSha).where(inArray(repoSeenSha.repositoryId, repoIds)).run().changes;
    n += tx.delete(languageStat).where(inArray(languageStat.repositoryId, repoIds)).run().changes;
  }

  // Connection-level streams and sync bookkeeping.
  n += tx.delete(contributionDay).where(eq(contributionDay.connectionId, id)).run().changes;
  n += tx.delete(coverageItem).where(eq(coverageItem.connectionId, id)).run().changes;
  n += tx.delete(coverageRestricted).where(eq(coverageRestricted.connectionId, id)).run().changes;
  n += tx.delete(syncCheckpoint).where(eq(syncCheckpoint.connectionId, id)).run().changes;
  n += tx.delete(syncIssue).where(eq(syncIssue.connectionId, id)).run().changes;
  n += tx.delete(syncJob).where(eq(syncJob.connectionId, id)).run().changes;
  n += tx.delete(syncRun).where(eq(syncRun.connectionId, id)).run().changes;

  // Aliases sourced by this connection: another connection of the same provider account takes them over; otherwise
  // they are deleted.
  const heir = tx
    .select({ id: providerConnection.id })
    .from(providerConnection)
    .where(and(eq(providerConnection.providerAccountId, conn.providerAccountId), sql`${providerConnection.id} <> ${id}`))
    .orderBy(asc(providerConnection.createdAt), asc(providerConnection.id))
    .get();
  if (heir) {
    tx.update(identityAlias).set({ connectionId: heir.id, updatedAt: now }).where(eq(identityAlias.connectionId, id)).run();
  } else {
    n += tx.delete(identityAlias).where(eq(identityAlias.connectionId, id)).run().changes;
  }

  n += tx.delete(repository).where(eq(repository.connectionId, id)).run().changes;
  n += tx.delete(owner).where(eq(owner.connectionId, id)).run().changes;
  n += tx.delete(providerConnection).where(eq(providerConnection.id, id)).run().changes;
  n += tx
    .delete(providerAccount)
    .where(
      and(
        eq(providerAccount.id, conn.providerAccountId),
        notExists(tx.select({ x: providerConnection.id }).from(providerConnection).where(eq(providerConnection.providerAccountId, conn.providerAccountId))),
      ),
    )
    .run().changes;

  n += garbageCollectCanonical(tx);
  return n;
}

/** Deletes canonical rows that no connection-owned row references any more. Returns the number of rows deleted. */
function garbageCollectCanonical(tx: DbExecutor): number {
  let n = 0;
  const observedShas = tx.select({ sha: commitObservation.sha }).from(commitObservation);
  n += tx.delete(commitAttribution).where(notInArray(commitAttribution.sha, observedShas)).run().changes;
  n += tx.delete(canonicalCommit).where(notInArray(canonicalCommit.sha, observedShas)).run().changes;

  const listedPrs = tx.select({ c: pullRequest.canonicalPullRequestId }).from(pullRequest);
  n += tx.delete(review).where(notInArray(review.canonicalPullRequestId, listedPrs)).run().changes;
  n += tx.delete(reviewComment).where(notInArray(reviewComment.canonicalPullRequestId, listedPrs)).run().changes;
  n += tx.delete(canonicalPullRequest).where(notInArray(canonicalPullRequest.id, listedPrs)).run().changes;

  const listedRepos = tx.select({ c: repository.canonicalRepositoryId }).from(repository);
  n += tx.delete(repositoryGroupMember).where(notInArray(repositoryGroupMember.canonicalRepositoryId, listedRepos)).run().changes;
  n += tx.delete(canonicalRepository).where(notInArray(canonicalRepository.id, listedRepos)).run().changes;
  return n;
}
