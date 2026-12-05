// Storage and engine ports of the connections module. The production implementations live in db-stores.ts (over the
// @odw/db repositories) and the sync engine; tests substitute their own.
import type { aliasesRepo, ConnectionRow, EncryptedCredential } from '@odw/db';
import type { ConnectionId } from '@odw/domain';
import type { SyncEngine } from '@odw/sync';

export type ConnectionRecord = ConnectionRow;
export type ConnectionStatus = ConnectionRow['status'];
export type NewConnection = Omit<ConnectionRow, 'createdAt' | 'status'>;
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
  get(id: ConnectionId): ConnectionRecord | undefined;
  list(): ConnectionRecord[];
  setStatus(id: ConnectionId, status: ConnectionStatus): void;
  updateValidation(id: ConnectionId, v: { scopes: string[]; writeCapable: boolean; login: string }): void;
  /** Deletes the credentials and cancels jobs; keep_data disables the connection, delete_data removes its rows. */
  disconnect(id: ConnectionId, mode: DisconnectMode): { deletedRows: number };
}

/** Ciphertext rows of provider_credential. Never sees plaintext. */
export interface CredentialRowStore {
  listForConnection(id: ConnectionId): EncryptedCredential[];
  /** Writes every row in one transaction. */
  upsertAll(rows: readonly EncryptedCredential[]): void;
}

export type AliasView = ReturnType<(typeof aliasesRepo)['list']>[number];

export interface IdentityStore {
  list(): AliasView[];
  /** False when no alias has this id. */
  setStatus(id: string, status: 'confirmed' | 'rejected'): boolean;
  confirmAllSuggested(): number;
}

export type SyncEnginePort = SyncEngine;

/** A failure the HTTP layer turns into `{error: code}` with `status`. */
export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 502,
    readonly code: string,
  ) {
    super(code);
  }
}
