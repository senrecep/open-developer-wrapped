// Storage and engine ports of the connections module. The production implementations live in db-stores.ts (over the
// @odw/db repositories) and the sync engine; tests substitute their own.
import type { aliasesRepo, ConnectionRow, EncryptedCredential, WalCheckpointResult, WalCheckpointStatus } from '@odw/db';
import type { ConnectionId, ResolvedCapabilities } from '@odw/domain';
import type { ReattributeResult, SyncEngine } from '@odw/sync';

export type ConnectionRecord = ConnectionRow;
export type ConnectionStatus = ConnectionRow['status'];
export type NewConnection = Omit<ConnectionRow, 'createdAt' | 'status' | 'label'>;
export type DisconnectMode = 'keep_data' | 'delete_data';

/** The natural key (provider, instance, account, credential scope) is already connected. */
export class DuplicateConnection extends Error {
  override readonly name = 'DuplicateConnection';
  constructor() {
    super('connection already exists');
  }
}

export interface ConnectionStore {
  /** Throws {@link DuplicateConnection} on the natural key. */
  create(c: NewConnection): ConnectionRecord;
  /**
   * Re-authorizes the connection with `c`'s natural key, whatever its status (a live one is renewing its credential):
   * deletes its credentials, stores the new login and scopes and sets it active, keeping its synced data. Undefined
   * when no connection has the key; otherwise the updated connection and the status it had. `fromCredentialScopeKey`
   * re-keys the connection stored under that earlier key to `c`'s key (throws {@link DuplicateConnection} when taken).
   */
  reconnect(c: NewConnection, fromCredentialScopeKey?: string): { connection: ConnectionRecord; previousStatus: ConnectionStatus } | undefined;
  get(id: ConnectionId): ConnectionRecord | undefined;
  list(): ConnectionRecord[];
  setStatus(id: ConnectionId, status: ConnectionStatus): void;
  updateValidation(id: ConnectionId, v: { scopes: string[]; writeCapable: boolean; login: string }): void;
  /** Sets or (null) clears the user's name for the connection; false when it does not exist. */
  setLabel(id: ConnectionId, label: string | null): boolean;
  /**
   * Deletes the credentials and cancels jobs; keep_data disables the connection, delete_data removes its rows. Then
   * checkpoints the WAL without blocking the event loop (retries wait on a timer): `pending` when another reader kept the deleted pages from leaving the -wal file.
   */
  disconnect(id: ConnectionId, mode: DisconnectMode): Promise<{ deletedRows: number; walCheckpoint: WalCheckpointStatus; checkpoint?: WalCheckpointResult }>;
  /** The capabilities sync resolved and stored for the connection on discover; null when none (or unreadable). */
  capabilities(id: ConnectionId): ResolvedCapabilities | null;
}

/** Per-connection opt-in flags (`provider_connection.opt_ins_json`) and the work an opt-in would start. */
export interface OptInStore {
  /** The stored flags keyed by capability; `{}` for an unknown connection or one never toggled. */
  flags(id: ConnectionId): Record<string, boolean>;
  /** Sets one flag and keeps the others. False when the connection does not exist (nothing written). */
  set(id: ConnectionId, capability: string, enabled: boolean, now: string): boolean;
  /** Items the opt-in would fetch for this connection, counted as if it were enabled. */
  pendingCount(id: ConnectionId, capability: string): number;
}

/** Ciphertext rows of provider_credential. Never sees plaintext. */
export interface CredentialRowStore {
  listForConnection(id: ConnectionId): EncryptedCredential[];
  /** Writes every row in one transaction. */
  upsertAll(rows: readonly EncryptedCredential[]): void;
  /** Deletes every row of the connection. */
  deleteForConnection(id: ConnectionId): void;
  /**
   * Compare-and-swap for cross-process refreshes: writes `rows` in one IMMEDIATE transaction only while the
   * connection's stored rows still have version `expected` (see credentialVersion); true when written.
   */
  upsertAllIfVersion?(id: ConnectionId, expected: string, rows: readonly EncryptedCredential[]): boolean;
  /** Deletes every row of the connection only while its stored rows still have version `expected`; true when deleted. */
  deleteForConnectionIfVersion?(id: ConnectionId, expected: string): boolean;
}

/**
 * Version of a connection's stored credential rows: every seal uses a fresh random nonce, so any rewrite (a refresh in
 * another process included) changes it. Empty when no rows are stored.
 */
export function credentialVersion(rows: readonly Pick<EncryptedCredential, 'field' | 'nonce'>[]): string {
  return rows
    .map((r) => `${r.field}:${r.nonce}`)
    .sort()
    .join('|');
}

export type AliasView = ReturnType<(typeof aliasesRepo)['list']>[number];

/** An email alias with this normalized address already exists (any status). */
export class DuplicateAlias extends Error {
  override readonly name = 'DuplicateAlias';
  constructor() {
    super('alias already exists');
  }
}

export interface IdentityStore {
  list(): AliasView[];
  /** The alias with this id, or undefined. */
  get(id: string): AliasView | undefined;
  /** False when no alias has this id. */
  setStatus(id: string, status: 'confirmed' | 'rejected'): boolean;
  confirmAllSuggested(): number;
  /**
   * Adds a confirmed manual email alias (`emailNorm` already normalized). Throws {@link DuplicateAlias} when an email
   * alias with this address exists in any status.
   */
  add(emailNorm: string): AliasView;
  /** Distinct SHAs of stored commits and walked SHAs whose author matches each alias, keyed by alias id. */
  evidenceCounts(): Map<string, number>;
}

export type SyncEnginePort = SyncEngine;
export type { ReattributeResult };

/** A failure the HTTP layer turns into `{error: code}` with `status`. */
export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 502,
    readonly code: string,
    /** Extra non-secret fields of the error body (the connection a 409 is about). */
    readonly details?: Readonly<Record<string, string | null>>,
  ) {
    super(code);
  }
}
