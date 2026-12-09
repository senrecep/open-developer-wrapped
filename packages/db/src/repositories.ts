import { parseInstantUtc, toInstantUtc } from '@odw/domain';
import { and, count, countDistinct, eq, sql } from 'drizzle-orm';
import type { DbExecutor } from './database.js';
import { appSettings, providerCredential, user, CREDENTIAL_FIELDS, type UserRole } from './schema.js';

// ---------------------------------------------------------------------------------------------------------------
// credentials (ciphertext only; encryption lives in apps/server/src/secrets)
// ---------------------------------------------------------------------------------------------------------------

export type CredentialField = (typeof CREDENTIAL_FIELDS)[number];

/** An encrypted credential row. Never contains plaintext. */
export interface EncryptedCredential {
  connectionId: string;
  field: CredentialField;
  provider: string;
  keyId: string;
  /** base64url 12-byte IV. */
  nonce: string;
  /** base64url(ciphertext ‖ 16-byte GCM tag). */
  ciphertext: string;
  /** Textual AAD context used at encryption (connection_id ‖ provider ‖ field ‖ keyId). */
  aadContext: string;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
}

function toEncryptedCredential(row: typeof providerCredential.$inferSelect): EncryptedCredential {
  return {
    connectionId: row.connectionId,
    field: row.field as CredentialField,
    provider: row.provider,
    keyId: row.keyId,
    nonce: row.nonce,
    ciphertext: row.ciphertext,
    aadContext: row.aadContext,
    expiresAt: row.expiresAt,
    refreshExpiresAt: row.refreshExpiresAt,
  };
}

/**
 * Normalises an expiry instant to the canonical `InstantUtc` form (standing decision 3). Provider expiries arrive in
 * any ISO-8601 spelling with a zone; anything unparsable is rejected rather than stored.
 */
function normalizeExpiry(value: string | null, field: 'expiresAt' | 'refreshExpiresAt'): string | null {
  if (value === null) return null;
  try {
    return toInstantUtc(Date.parse(parseInstantUtc(value)));
  } catch {
    throw new RangeError(`credentials.upsert: ${field} is not a valid ISO-8601 instant with a zone`);
  }
}

export const credentials = {
  /**
   * Insert or replace the ciphertext for `(connectionId, field)`. `expiresAt` / `refreshExpiresAt` are normalised
   * to canonical `InstantUtc`; an unparsable value throws RangeError and nothing is written.
   */
  upsert(db: DbExecutor, c: EncryptedCredential): void {
    const values = {
      ...c,
      expiresAt: normalizeExpiry(c.expiresAt, 'expiresAt'),
      refreshExpiresAt: normalizeExpiry(c.refreshExpiresAt, 'refreshExpiresAt'),
      formatVersion: 1,
      updatedAt: new Date().toISOString(),
    };
    db.insert(providerCredential)
      .values(values)
      .onConflictDoUpdate({
        target: [providerCredential.connectionId, providerCredential.field],
        set: {
          provider: values.provider,
          formatVersion: values.formatVersion,
          keyId: values.keyId,
          nonce: values.nonce,
          ciphertext: values.ciphertext,
          aadContext: values.aadContext,
          expiresAt: values.expiresAt,
          refreshExpiresAt: values.refreshExpiresAt,
          updatedAt: values.updatedAt,
        },
      })
      .run();
  },

  get(db: DbExecutor, connectionId: string, field: CredentialField): EncryptedCredential | null {
    const row = db
      .select()
      .from(providerCredential)
      .where(and(eq(providerCredential.connectionId, connectionId), eq(providerCredential.field, field)))
      .get();
    return row ? toEncryptedCredential(row) : null;
  },

  listForConnection(db: DbExecutor, connectionId: string): EncryptedCredential[] {
    return db
      .select()
      .from(providerCredential)
      .where(eq(providerCredential.connectionId, connectionId))
      .all()
      .map(toEncryptedCredential);
  },

  deleteForConnection(db: DbExecutor, connectionId: string): number {
    return db.delete(providerCredential).where(eq(providerCredential.connectionId, connectionId)).run().changes;
  },

  /** `odw credentials purge`: deletes every credential row; returns the number deleted. */
  deleteAll(db: DbExecutor): number {
    return db.delete(providerCredential).run().changes;
  },

  countAll(db: DbExecutor): number {
    return db.select({ n: count() }).from(providerCredential).get()?.n ?? 0;
  },

  countByKeyId(db: DbExecutor, keyId: string): number {
    return db.select({ n: count() }).from(providerCredential).where(eq(providerCredential.keyId, keyId)).get()?.n ?? 0;
  },

  /** Distinct keyIds in use, sorted ascending (boot check §11.3 step 2). */
  listDistinctKeyIds(db: DbExecutor): string[] {
    return db
      .selectDistinct({ keyId: providerCredential.keyId })
      .from(providerCredential)
      .orderBy(providerCredential.keyId)
      .all()
      .map((r) => r.keyId);
  },

  countDistinctKeyIds(db: DbExecutor): number {
    return db.select({ n: countDistinct(providerCredential.keyId) }).from(providerCredential).get()?.n ?? 0;
  },
};

// ---------------------------------------------------------------------------------------------------------------
// settings (JSON values)
// ---------------------------------------------------------------------------------------------------------------

/** Well-known setting keys. Other keys (privacy toggles, scope defaults) may be added by later phases. */
export const SETTING_KEYS = {
  keyBackupConfirmed: 'setup.key_backup_confirmed',
  /** keyId whose backup the admin confirmed; a different active keyId means the confirmation is stale. */
  keyBackupConfirmedKeyId: 'setup.key_backup_confirmed_key_id',
  setupComplete: 'setup.complete',
  timezone: 'app.timezone',
  /** `SensitiveFieldSettings` JSON (§11.4); absent keys fall back to the domain defaults. */
  sensitiveFields: 'privacy.sensitive_fields',
  /** Analytics commit scope applied to repositories without an override: 'all_branches' | 'default_branch'. */
  defaultScope: 'analytics.default_scope',
  /** JSON `Record<repositoryId, RepoScope>`: per-repository scope overrides. */
  repoScopeOverrides: 'analytics.repo_scope_overrides',
  /** 'sha_set' | 'this_copy_only' (§10.1 rule 4). */
  exclusionMode: 'analytics.exclusion_mode',
  /** 'upstream' | 'both' (§10.1 rule 5). */
  forkCredit: 'analytics.fork_credit',
} as const;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export const settings = {
  /** Returns the parsed JSON value, or `undefined` when the key is absent. */
  get<T extends JsonValue = JsonValue>(db: DbExecutor, key: string): T | undefined {
    const row = db.select({ v: appSettings.valueJson }).from(appSettings).where(eq(appSettings.key, key)).get();
    return row ? (JSON.parse(row.v) as T) : undefined;
  },

  set(db: DbExecutor, key: string, value: JsonValue): void {
    const valueJson = JSON.stringify(value);
    const updatedAt = new Date().toISOString();
    db.insert(appSettings)
      .values({ key, valueJson, updatedAt })
      .onConflictDoUpdate({ target: appSettings.key, set: { valueJson, updatedAt } })
      .run();
  },

  delete(db: DbExecutor, key: string): boolean {
    return db.delete(appSettings).where(eq(appSettings.key, key)).run().changes > 0;
  },
};

export interface SetupState {
  keyBackupConfirmed: boolean;
  keyBackupConfirmedKeyId: string | null;
  setupComplete: boolean;
  timezone: string | null;
}

export const setupState = {
  get(db: DbExecutor): SetupState {
    const tz = settings.get(db, SETTING_KEYS.timezone);
    const keyId = settings.get(db, SETTING_KEYS.keyBackupConfirmedKeyId);
    return {
      keyBackupConfirmed: settings.get(db, SETTING_KEYS.keyBackupConfirmed) === true,
      keyBackupConfirmedKeyId: typeof keyId === 'string' ? keyId : null,
      setupComplete: settings.get(db, SETTING_KEYS.setupComplete) === true,
      timezone: typeof tz === 'string' ? tz : null,
    };
  },

  confirmKeyBackup(db: DbExecutor, keyId: string): void {
    db.transaction((tx) => {
      settings.set(tx, SETTING_KEYS.keyBackupConfirmed, true);
      settings.set(tx, SETTING_KEYS.keyBackupConfirmedKeyId, keyId);
    });
  },

  /** Stores the IANA timezone and marks setup complete in one transaction. Validation is the caller's job. */
  complete(db: DbExecutor, timezone: string): void {
    db.transaction((tx) => {
      settings.set(tx, SETTING_KEYS.timezone, timezone);
      settings.set(tx, SETTING_KEYS.setupComplete, true);
    });
  },
};

// ---------------------------------------------------------------------------------------------------------------
// users (Better Auth `user` table)
// ---------------------------------------------------------------------------------------------------------------

export const users = {
  /** Users with role 'owner' (the instance owner; the column defaults to the least privileged 'user'). */
  countOwners(db: DbExecutor): number {
    return db.select({ n: count() }).from(user).where(eq(user.role, 'owner')).get()?.n ?? 0;
  },

  countAll(db: DbExecutor): number {
    return db.select({ n: count() }).from(user).get()?.n ?? 0;
  },

  /** The role of account `id`, or undefined when no such account exists. */
  roleOf(db: DbExecutor, id: string): UserRole | undefined {
    const role = db.select({ role: user.role }).from(user).where(eq(user.id, id)).get()?.role;
    return role === undefined ? undefined : role === 'owner' ? 'owner' : 'user';
  },
};

/** Lightweight liveness probe used by /healthz-style checks; returns true when a trivial query succeeds. */
export function ping(db: DbExecutor): boolean {
  return db.get<{ ok: number }>(sql`select 1 as ok`)?.ok === 1;
}
