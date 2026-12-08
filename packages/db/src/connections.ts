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
import { analyticsSettings } from './analytics-settings.js';
import type { DbExecutor, OdwDatabase } from './database.js';
import { newId } from './ids.js';
import { checkpointTruncate, checkpointTruncateAsync, walCheckpointStatus, type WalCheckpointResult, type WalCheckpointStatus } from './wal-checkpoint.js';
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
  repositoryGroup,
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
  /**
   * Migration 0008: the user's name for the connection, or null. Optional so callers that build rows by hand may leave
   * it out; rows read from the database always carry it.
   */
  label?: string | null;
  /** Migration 0010: the credential's resource owner (AuthValidation.resourceOwner), or null. Optional like `label`. */
  resourceOwner?: string | null;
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
    label: r.label,
    resourceOwner: r.resourceOwner,
  };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && String((e as { code: unknown }).code).startsWith('SQLITE_CONSTRAINT');
}

export type NewConnection = Omit<ConnectionRow, 'createdAt' | 'status' | 'label'>;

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
            resourceOwner: c.resourceOwner ?? null,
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

  /**
   * Re-authorizes the connection with `c`'s natural key in place, whatever its status: one that can no longer sync on
   * its own credentials (`needs_reauth`, or `disabled` by a keep-data disconnect), and a live one whose credential is
   * being replaced by a new one for the same account (a Bitbucket API token or a GitHub fine-grained token renewed
   * before it expires). Deletes its credential rows, stores the new login, scopes and auth method and sets it
   * `active`, keeping every synced row (§12.3 "user re-authorizes", K8). Returns the updated row with the status it
   * had, or undefined when no connection has the key. The caller stores the new credentials next.
   *
   * `fromCredentialScopeKey` re-keys a connection stored under an earlier key format (a GitHub fine-grained token
   * keyed before it carried its resource owner): the row with that key is re-authorized and takes `c`'s key and
   * resource owner. Throws {@link DuplicateConnectionError} when `c`'s key is already taken.
   */
  reconnect(
    db: OdwDatabase,
    c: NewConnection,
    fromCredentialScopeKey?: string,
  ): { connection: ConnectionRow; previousStatus: ConnectionStatus } | undefined {
    return db.transaction((tx) => {
      const existing = tx
        .select()
        .from(providerConnection)
        .where(
          and(
            eq(providerConnection.provider, c.provider),
            eq(providerConnection.instanceBaseUrl, c.instanceBaseUrl),
            eq(providerConnection.externalAccountId, c.externalAccountId),
            eq(providerConnection.credentialScopeKey, fromCredentialScopeKey ?? c.credentialScopeKey),
          ),
        )
        .get();
      if (!existing) return undefined;
      const now = new Date().toISOString();
      tx.delete(providerCredential).where(eq(providerCredential.connectionId, existing.id)).run();
      try {
        tx.update(providerConnection)
          .set({
            status: 'active',
            authKind: c.authMethodId,
            authMethodId: c.authMethodId,
            login: c.login,
            displayName: c.login,
            scopesJson: JSON.stringify(c.scopes),
            writeCapable: c.writeCapable,
            credentialScopeKey: c.credentialScopeKey,
            resourceOwner: c.resourceOwner ?? null,
            updatedAt: now,
          })
          .where(eq(providerConnection.id, existing.id))
          .run();
      } catch (e) {
        if (isUniqueViolation(e)) throw new DuplicateConnectionError();
        throw e;
      }
      tx.update(providerAccount).set({ username: c.login, updatedAt: now }).where(eq(providerAccount.id, existing.providerAccountId)).run();
      const row = tx.select().from(providerConnection).where(eq(providerConnection.id, existing.id)).get();
      if (!row) throw new Error('connection update did not persist');
      return { connection: toConnectionRow(row), previousStatus: toConnectionRow(existing).status };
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

  /**
   * Sets (or, with null, clears) the user's name for the connection. The caller validates the value. False when no
   * connection has this id.
   */
  setLabel(db: DbExecutor, id: ConnectionId, label: string | null): boolean {
    const row = db
      .update(providerConnection)
      .set({ label, updatedAt: new Date().toISOString() })
      .where(eq(providerConnection.id, id))
      .returning({ id: providerConnection.id })
      .get();
    return row !== undefined;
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
// per-connection capability opt-ins (migration 0002)
// ---------------------------------------------------------------------------------------------------------------

/** Longest accepted capability key in an opt-in (keys are short camelCase capability names). */
const MAX_OPT_IN_KEY_LENGTH = 64;

/** Parses `opt_ins_json`; anything that is not a JSON object of booleans degrades to the boolean entries (or `{}`). */
function parseOptIns(json: string): Record<string, boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'boolean') Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * The connection's opt-in flags, keyed by capability (e.g. `{ commitStats: true }`). An unknown connection, or a
 * capability never toggled, is simply absent: `{}`.
 */
export function getConnectionOptIns(db: DbExecutor, connectionId: ConnectionId): Record<string, boolean> {
  const row = db
    .select({ optInsJson: providerConnection.optInsJson })
    .from(providerConnection)
    .where(eq(providerConnection.id, connectionId))
    .get();
  return row ? parseOptIns(row.optInsJson) : {};
}

/**
 * Sets one opt-in flag of a connection, keeping the others, and bumps `updated_at` to `now`. Returns false when the
 * connection does not exist (nothing written). Throws RangeError for an empty or over-long capability key.
 */
export function setConnectionOptIn(
  db: DbExecutor,
  connectionId: ConnectionId,
  capability: string,
  enabled: boolean,
  now: InstantUtc | string | Date,
): boolean {
  if (capability.length === 0 || capability.length > MAX_OPT_IN_KEY_LENGTH) throw new RangeError('invalid opt-in capability key');
  const at = now instanceof Date ? now.toISOString() : now;
  const row = db
    .select({ optInsJson: providerConnection.optInsJson })
    .from(providerConnection)
    .where(eq(providerConnection.id, connectionId))
    .get();
  if (!row) return false;
  const next = parseOptIns(row.optInsJson);
  Object.defineProperty(next, capability, { value: enabled, enumerable: true, writable: true, configurable: true });
  db.update(providerConnection)
    .set({ optInsJson: JSON.stringify(next), updatedAt: at })
    .where(eq(providerConnection.id, connectionId))
    .run();
  return true;
}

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

/** Thrown by `aliasesRepo.addManualEmail` when an email alias with the same normalized address exists (any status). */
export class DuplicateAliasError extends Error {
  override readonly name = 'DuplicateAliasError';
  constructor() {
    super('an identity alias with this email already exists');
  }
}

function toAliasRow(r: typeof identityAlias.$inferSelect): AliasRow {
  return {
    id: r.id,
    kind: r.kind,
    value: (r.kind === 'email' ? r.emailNorm : r.kind === 'git_name' ? r.gitName : (r.username ?? r.externalUserId)) ?? '',
    status: r.status as AliasStatus,
    source: r.source,
    connectionId: r.connectionId === null ? null : asConnectionId(r.connectionId),
  };
}

export const aliasesRepo = {
  list(db: DbExecutor): AliasRow[] {
    return db
      .select()
      .from(identityAlias)
      .orderBy(asc(identityAlias.createdAt), asc(identityAlias.id))
      .all()
      .map(toAliasRow);
  },

  get(db: DbExecutor, id: string): AliasRow | undefined {
    const row = db.select().from(identityAlias).where(eq(identityAlias.id, id)).get();
    return row === undefined ? undefined : toAliasRow(row);
  },

  /**
   * Adds a confirmed, manually entered email alias for the primary developer (§10.4 "never suggested" path).
   * `emailNorm` must already be normalized by the caller. Throws `DuplicateAliasError` when an email alias with the
   * same address exists in any status: a suggested or rejected one is confirmed through `setStatus` instead.
   */
  addManualEmail(db: DbExecutor, emailNorm: string, now: InstantUtc = new Date().toISOString() as InstantUtc): AliasRow {
    if (emailNorm.length === 0) throw new TypeError('emailNorm must not be empty');
    return db.transaction((tx) => {
      const developerId = developersRepo.ensurePrimary(tx);
      const existing = tx
        .select({ id: identityAlias.id })
        .from(identityAlias)
        .where(
          and(eq(identityAlias.developerId, developerId), eq(identityAlias.kind, 'email'), eq(identityAlias.emailNorm, emailNorm)),
        )
        .get();
      if (existing) throw new DuplicateAliasError();
      const row = tx
        .insert(identityAlias)
        .values({
          id: newId(),
          developerId,
          kind: 'email',
          emailNorm,
          status: 'confirmed',
          source: 'manual',
          confirmedAt: now,
          createdAt: now,
          updatedAt: now,
          connectionId: null,
        })
        .returning()
        .get();
      return toAliasRow(row);
    });
  },

  /**
   * Evidence per alias id: the number of distinct SHAs among stored commit observations and walked `repo_seen_sha`
   * rows whose git author matches the alias. Email aliases match `author_email_norm`; provider accounts match the
   * author user id on a connection of the same provider and instance; git names match the observed author name
   * (shown for review only, never used for attribution).
   */
  evidenceCounts(db: DbExecutor): Map<string, number> {
    const rows = db.all<{ id: string; n: number }>(sql`
      SELECT a.id AS id,
        CASE a.kind
          WHEN 'email' THEN (
            SELECT COUNT(*) FROM (
              SELECT co.sha FROM commit_observation co WHERE co.author_email_norm = a.email_norm
              UNION
              SELECT rs.sha FROM repo_seen_sha rs WHERE rs.author_email_norm = a.email_norm
            )
          )
          WHEN 'provider_account' THEN (
            SELECT COUNT(*) FROM (
              SELECT co.sha FROM commit_observation co
                JOIN provider_connection pc ON pc.id = co.connection_id
                WHERE co.author_user_id = a.external_user_id
                  AND pc.provider = a.provider AND pc.instance_base_url = a.instance_base_url
              UNION
              SELECT rs.sha FROM repo_seen_sha rs
                JOIN repository r ON r.id = rs.repository_id
                JOIN provider_connection pc ON pc.id = r.connection_id
                WHERE rs.author_user_id = a.external_user_id
                  AND pc.provider = a.provider AND pc.instance_base_url = a.instance_base_url
            )
          )
          ELSE (SELECT COUNT(DISTINCT co.sha) FROM commit_observation co WHERE co.author_name = a.git_name)
        END AS n
      FROM identity_alias a
    `);
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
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

export interface DisconnectResult {
  deletedRows: number;
  walCheckpoint: WalCheckpointStatus;
  checkpoint: WalCheckpointResult;
}

/**
 * Disconnects a connection in one transaction (report §11.2, §12.8):
 * - always: deletes its credential rows, cancels its non-terminal jobs and finishes its open runs as cancelled;
 * - keep_data: marks the connection 'disabled' and keeps every synced row;
 * - delete_data: deletes every row the connection owns, then garbage-collects canonical rows (commits, pull requests,
 *   repositories) and provider accounts that nothing references any more.
 * After the commit the WAL is checkpointed with TRUNCATE (retried briefly while busy; the backoff blocks the thread, so
 * request paths use `disconnectConnectionAsync`) so deleted pages leave the -wal
 * file (secure_delete is set by openDatabase). Returns the number of rows deleted (updates are not counted) and the
 * checkpoint outcome: `pending` when another connection's read snapshot kept it from finishing, in which case the
 * deleted pages stay until a later checkpoint (next delete, daily maintenance or a restart).
 */
export function disconnectConnection(db: OdwDatabase, id: ConnectionId, mode: DisconnectMode): DisconnectResult {
  const deletedRows = disconnectRows(db, id, mode);
  const checkpoint = checkpointTruncate(db.$client);
  return { deletedRows, walCheckpoint: walCheckpointStatus(checkpoint), checkpoint };
}

/**
 * `disconnectConnection` for request paths: the checkpoint retries wait on a timer (`checkpointTruncateAsync`), so the
 * event loop keeps running and an in-process reader (e.g. a streaming export) can finish in between.
 */
export async function disconnectConnectionAsync(db: OdwDatabase, id: ConnectionId, mode: DisconnectMode): Promise<DisconnectResult> {
  const deletedRows = disconnectRows(db, id, mode);
  const checkpoint = await checkpointTruncateAsync(db.$client);
  return { deletedRows, walCheckpoint: walCheckpointStatus(checkpoint), checkpoint };
}

function disconnectRows(db: OdwDatabase, id: ConnectionId, mode: DisconnectMode): number {
  return db.transaction((tx) => {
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
}

/**
 * `pull_request.source_json.stream` of a pull request someone else opened, found through the connection's review
 * contributions; the sync stores only that connection's own reviews and comments on it.
 */
const REVIEWED_PR_STREAM = 'reviewed_prs';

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
  // connection produced are deleted, except the rows another connection that still lists the same pull request would
  // collect itself, which that connection takes over as provenance:
  // - a survivor that found the pull request through its own walk (any stream but 'reviewed_prs') stores every
  //   reviewer's activity, so it takes all of them;
  // - a survivor that found it only through its review contributions ('reviewed_prs') stores just its own account's
  //   reviews and comments (third parties' activity is not collected), so it takes only those, and the rest go.
  if (prIds.length > 0) n += tx.delete(prCommit).where(inArray(prCommit.pullRequestId, prIds)).run().changes;
  const survivors = tx
    .select({
      canonicalId: pullRequest.canonicalPullRequestId,
      connectionId: pullRequest.connectionId,
      stream: sql<string | null>`json_extract(${pullRequest.sourceJson}, '$.stream')`,
      accountId: providerConnection.externalAccountId,
    })
    .from(pullRequest)
    .innerJoin(providerConnection, eq(providerConnection.id, pullRequest.connectionId))
    .where(
      and(
        sql`${pullRequest.connectionId} <> ${id}`,
        inArray(
          pullRequest.canonicalPullRequestId,
          tx.select({ c: pullRequest.canonicalPullRequestId }).from(pullRequest).where(eq(pullRequest.connectionId, id)),
        ),
      ),
    )
    .orderBy(asc(pullRequest.canonicalPullRequestId), asc(pullRequest.connectionId))
    .all();
  const byCanonical = new Map<string, typeof survivors>();
  for (const s of survivors) {
    const list = byCanonical.get(s.canonicalId) ?? [];
    list.push(s);
    byCanonical.set(s.canonicalId, list);
  }
  for (const [canonicalId, list] of byCanonical) {
    const full = list.find((s) => s.stream !== REVIEWED_PR_STREAM);
    if (full !== undefined) {
      tx.update(review)
        .set({ connectionId: full.connectionId })
        .where(and(eq(review.canonicalPullRequestId, canonicalId), eq(review.connectionId, id)))
        .run();
      tx.update(reviewComment)
        .set({ connectionId: full.connectionId })
        .where(and(eq(reviewComment.canonicalPullRequestId, canonicalId), eq(reviewComment.connectionId, id)))
        .run();
      continue;
    }
    for (const s of list) {
      tx.update(review)
        .set({ connectionId: s.connectionId })
        .where(
          and(
            eq(review.canonicalPullRequestId, canonicalId),
            eq(review.connectionId, id),
            eq(review.reviewerUserId, s.accountId),
          ),
        )
        .run();
      tx.update(reviewComment)
        .set({ connectionId: s.connectionId })
        .where(
          and(
            eq(reviewComment.canonicalPullRequestId, canonicalId),
            eq(reviewComment.connectionId, id),
            eq(reviewComment.authorUserId, s.accountId),
          ),
        )
        .run();
    }
  }
  n += tx.delete(review).where(eq(review.connectionId, id)).run().changes;
  n += tx.delete(reviewComment).where(eq(reviewComment.connectionId, id)).run().changes;
  n += tx.delete(pullRequest).where(eq(pullRequest.connectionId, id)).run().changes;

  // Commits. A canonical commit another connection still observes is first rebuilt from those observations alone.
  rebuildSharedCanonicalCommits(tx, id);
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

  // Groups that list one of this connection's repositories. After the canonical sweep below, the ones left without a
  // member are this deletion's doing and go too; groups that were already empty, or keep a member, stay.
  const touchedGroupIds =
    repoIds.length === 0
      ? []
      : tx
          .selectDistinct({ id: repositoryGroupMember.groupId })
          .from(repositoryGroupMember)
          .where(
            inArray(
              repositoryGroupMember.canonicalRepositoryId,
              tx.select({ c: repository.canonicalRepositoryId }).from(repository).where(eq(repository.connectionId, id)),
            ),
          )
          .all()
          .map((g) => g.id);
  // Scope overrides are keyed by this connection's repository ids, which never come back.
  analyticsSettings.dropRepoScopeOverrides(tx, repoIds);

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
  if (touchedGroupIds.length > 0) {
    n += tx
      .delete(repositoryGroup)
      .where(
        and(
          inArray(repositoryGroup.id, touchedGroupIds),
          notExists(tx.select({ x: repositoryGroupMember.groupId }).from(repositoryGroupMember).where(eq(repositoryGroupMember.groupId, repositoryGroup.id))),
        ),
      )
      .run().changes;
  }
  return n;
}

/**
 * Rebuilds every canonical commit that the connection `id` observes and another connection also observes, from the
 * other connections' observations only, so nothing only the deleted connection supplied (line and file sums, an author
 * date) stays on a shared row. Survivors are read in provider priority order (connection created_at, connection id,
 * repository id, observation id), the order the sync writer's `recomputeCanonical` and analytics `buildCanonical` use:
 * - activity: the author date of the first survivor holding one; else the provider date of the first survivor whose
 *   provider date is an author date, else of the first survivor (a committer date is never the activity date);
 * - lines and files, each on its own: the first survivor with available values wins; 'unavailable' (with the first
 *   survivor's reason) only when every survivor is unavailable; otherwise 'not_collected' without a reason;
 * - `stats_conflict`: surviving available line sums or file counts disagree.
 * Rebuilt rows are not deleted rows, so they are not counted in `deletedRows`.
 */
function rebuildSharedCanonicalCommits(tx: DbExecutor, id: string): void {
  const from = sql`FROM commit_observation s LEFT JOIN provider_connection pc ON pc.id = s.connection_id
      WHERE s.sha = canonical_commit.sha AND s.connection_id <> ${id}`;
  const prio = sql`ORDER BY pc.created_at IS NULL, pc.created_at, s.connection_id, s.repository_id, s.id`;
  const authored = sql`s.author_date_status = 'available' AND s.author_date IS NOT NULL`;
  const fallback = sql`ORDER BY (s.provider_date_kind = 'author') DESC, pc.created_at IS NULL, pc.created_at, s.connection_id,
      s.repository_id, s.id LIMIT 1`;
  const linesOk = sql`s.lines_status = 'available' AND s.additions IS NOT NULL AND s.deletions IS NOT NULL`;
  const filesOk = sql`s.files_status = 'available' AND s.changed_files IS NOT NULL`;
  const linesAllUnavailable = sql`NOT EXISTS (SELECT 1 ${from} AND s.lines_status <> 'unavailable')`;
  const filesAllUnavailable = sql`NOT EXISTS (SELECT 1 ${from} AND s.files_status <> 'unavailable')`;
  tx.run(sql`
    UPDATE canonical_commit SET
      is_merge = (SELECT MAX(json_array_length(s.parent_shas_json) > 1) ${from}),
      activity_at = COALESCE((SELECT s.author_date ${from} AND ${authored} ${prio} LIMIT 1),
          (SELECT s.provider_date ${from} ${fallback})),
      activity_at_kind = CASE WHEN EXISTS (SELECT 1 ${from} AND ${authored}) THEN 'author'
          ELSE (SELECT s.provider_date_kind ${from} ${fallback}) END,
      stats_lines_status = CASE WHEN EXISTS (SELECT 1 ${from} AND ${linesOk}) THEN 'available'
          WHEN ${linesAllUnavailable} THEN 'unavailable' ELSE 'not_collected' END,
      stats_lines_reason = CASE WHEN EXISTS (SELECT 1 ${from} AND ${linesOk}) THEN NULL
          WHEN ${linesAllUnavailable} THEN (SELECT s.lines_reason ${from} ${prio} LIMIT 1) ELSE NULL END,
      stats_additions = (SELECT s.additions ${from} AND ${linesOk} ${prio} LIMIT 1),
      stats_deletions = (SELECT s.deletions ${from} AND ${linesOk} ${prio} LIMIT 1),
      stats_files_status = CASE WHEN EXISTS (SELECT 1 ${from} AND ${filesOk}) THEN 'available'
          WHEN ${filesAllUnavailable} THEN 'unavailable' ELSE 'not_collected' END,
      stats_files_reason = CASE WHEN EXISTS (SELECT 1 ${from} AND ${filesOk}) THEN NULL
          WHEN ${filesAllUnavailable} THEN (SELECT s.files_reason ${from} ${prio} LIMIT 1) ELSE NULL END,
      stats_changed_files = (SELECT s.changed_files ${from} AND ${filesOk} ${prio} LIMIT 1),
      stats_conflict = (SELECT COUNT(DISTINCT s.additions || ',' || s.deletions) > 1 ${from} AND ${linesOk})
          OR (SELECT COUNT(DISTINCT s.changed_files) > 1 ${from} AND ${filesOk})
    WHERE sha IN (SELECT o.sha FROM commit_observation o WHERE o.connection_id = ${id})
      AND EXISTS (SELECT 1 FROM commit_observation s WHERE s.sha = canonical_commit.sha AND s.connection_id <> ${id})
  `);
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
