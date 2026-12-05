// Production ports of the connections module over the @odw/db repositories.
import {
  AliasNotFoundError,
  aliasesRepo,
  connectionsRepo,
  credentials,
  disconnectConnection,
  DuplicateConnectionError,
  type OdwDatabase,
} from '@odw/db';
import { DuplicateConnection, type ConnectionStore, type CredentialRowStore, type IdentityStore } from './ports.js';

export function dbConnectionStore(db: OdwDatabase): ConnectionStore {
  return {
    create(c) {
      try {
        return connectionsRepo.create(db, c);
      } catch (err) {
        if (err instanceof DuplicateConnectionError) throw new DuplicateConnection();
        throw err;
      }
    },
    get: (id) => connectionsRepo.get(db, id),
    list: () => connectionsRepo.list(db),
    setStatus: (id, s) => connectionsRepo.setStatus(db, id, s),
    updateValidation: (id, v) => connectionsRepo.updateValidation(db, id, v),
    disconnect: (id, mode) => disconnectConnection(db, id, mode),
  };
}

export function dbCredentialRowStore(db: OdwDatabase): CredentialRowStore {
  return {
    listForConnection: (id) => credentials.listForConnection(db, id),
    upsertAll(rows) {
      db.transaction((tx) => {
        for (const r of rows) credentials.upsert(tx, r);
      });
    },
  };
}

export function dbIdentityStore(db: OdwDatabase): IdentityStore {
  return {
    list: () => aliasesRepo.list(db),
    setStatus(id, s) {
      try {
        aliasesRepo.setStatus(db, id, s);
        return true;
      } catch (err) {
        if (err instanceof AliasNotFoundError) return false;
        throw err;
      }
    },
    confirmAllSuggested: () => aliasesRepo.confirmAllSuggested(db),
  };
}
