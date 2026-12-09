// Production ports of the connections module over the @odw/db repositories.
import {
  AliasNotFoundError,
  aliasesRepo,
  connectionsRepo,
  credentials,
  disconnectConnectionAsync,
  DuplicateAliasError,
  DuplicateConnectionError,
  getConnectionOptIns,
  readModel,
  setConnectionOptIn,
  type OdwDatabase,
} from '@odw/db';
import type { ConnectionId } from '@odw/domain';
import { parseCapabilities } from '../read-model/to-domain.js';
import {
  DuplicateAlias,
  DuplicateConnection,
  credentialVersion,
  type ConnectionStore,
  type CredentialRowStore,
  type IdentityStore,
  type OptInStore,
} from './ports.js';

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
    reconnect(c, fromCredentialScopeKey) {
      try {
        return connectionsRepo.reconnect(db, c, fromCredentialScopeKey);
      } catch (err) {
        if (err instanceof DuplicateConnectionError) throw new DuplicateConnection();
        throw err;
      }
    },
    get: (id) => connectionsRepo.get(db, id),
    list: () => connectionsRepo.list(db),
    setStatus: (id, s) => connectionsRepo.setStatus(db, id, s),
    updateValidation: (id, v) => connectionsRepo.updateValidation(db, id, v),
    setLabel: (id, label) => connectionsRepo.setLabel(db, id, label),
    disconnect: (id, mode) => disconnectConnectionAsync(db, id, mode),
    capabilities(id) {
      // A handful of connections per instance: scanning the read-model rows avoids a second query shape.
      const r = readModel.connections(db).find((c) => c.id === id);
      return r === undefined ? null : (parseCapabilities(r.capabilitiesJson) ?? null);
    },
  };
}

/**
 * The opt-in flags over `provider_connection.opt_ins_json`. `pendingCount` is sync's selector (`optInPendingCount`),
 * passed in so this module stays a thin adapter over storage.
 */
export function dbOptInStore(db: OdwDatabase, pendingCount: (id: ConnectionId, capability: string) => number): OptInStore {
  return {
    flags: (id) => getConnectionOptIns(db, id),
    set: (id, capability, enabled, now) => setConnectionOptIn(db, id, capability, enabled, now),
    pendingCount,
  };
}

export function dbCredentialRowStore(db: OdwDatabase): CredentialRowStore {
  return {
    listForConnection: (id) => credentials.listForConnection(db, id),
    deleteForConnection(id) {
      credentials.deleteForConnection(db, id);
    },
    upsertAll(rows) {
      db.transaction((tx) => {
        for (const r of rows) credentials.upsert(tx, r);
      });
    },
    upsertAllIfVersion(id, expected, rows) {
      return db.transaction(
        (tx) => {
          if (credentialVersion(credentials.listForConnection(tx, id)) !== expected) return false;
          for (const r of rows) credentials.upsert(tx, r);
          return true;
        },
        { behavior: 'immediate' },
      );
    },
    deleteForConnectionIfVersion(id, expected) {
      return db.transaction(
        (tx) => {
          if (credentialVersion(credentials.listForConnection(tx, id)) !== expected) return false;
          credentials.deleteForConnection(tx, id);
          return true;
        },
        { behavior: 'immediate' },
      );
    },
  };
}

export function dbIdentityStore(db: OdwDatabase): IdentityStore {
  return {
    list: () => aliasesRepo.list(db),
    get: (id) => aliasesRepo.get(db, id),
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
    add(emailNorm) {
      try {
        return aliasesRepo.addManualEmail(db, emailNorm);
      } catch (err) {
        if (err instanceof DuplicateAliasError) throw new DuplicateAlias();
        throw err;
      }
    },
    evidenceCounts: () => aliasesRepo.evidenceCounts(db),
  };
}
