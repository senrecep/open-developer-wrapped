// In-process mutual exclusion between the maintenance job (backup, pruning) and "Delete everything" (report §11.6):
// a wipe must not run while a backup is being written, and a scheduled run is skipped while a wipe is in progress.
// Streaming exports are counted separately: they may overlap each other and the maintenance job, but not a wipe (an
// export's open read snapshot keeps the wipe's checkpoint from overwriting the deleted pages).
//
// P1.5 process roles: when the web and worker roles run as separate processes over one database file, the lock is
// also taken as the database row lock (`maintenance_lock`, see @odw/db db-lock), so the worker's daily maintenance,
// the web process's "Delete everything" and `odw backup now` exclude each other across processes. Role `all` keeps
// the v1.2.5 in-process lock only. Exports stay in-process: they and wipes are both served by the web process.
import { releaseDbLock, renewDbLock, tryAcquireDbLock, type DatabaseHandle } from '@odw/db';

export type MaintenanceLockHolder = 'maintenance' | 'wipe';

/** Default lifetime of the database row lock; renewed every third of it while held. */
export const DB_LOCK_TTL_MS = 15 * 60_000;

export interface DbBackedLockOptions {
  sqlite: DatabaseHandle['sqlite'];
  /** Opaque id of this process (see newLockOwnerId). */
  owner: string;
  ttlMs?: number;
  now?: () => Date;
}

export class MaintenanceLock {
  #holder: MaintenanceLockHolder | null = null;
  #exports = 0;
  readonly #db: Required<DbBackedLockOptions> | null;

  constructor(db?: DbBackedLockOptions) {
    this.#db = db === undefined ? null : { ttlMs: DB_LOCK_TTL_MS, now: () => new Date(), ...db };
  }

  /**
   * Takes the lock for `holder`; returns the release function, or null when the lock is already held. A wipe is also
   * refused while any export is open.
   */
  tryAcquire(holder: MaintenanceLockHolder): (() => void) | null {
    if (this.#holder !== null) return null;
    if (holder === 'wipe' && this.#exports > 0) return null;
    const db = this.#db;
    let renew: ReturnType<typeof setInterval> | null = null;
    if (db !== null) {
      if (!tryAcquireDbLock(db.sqlite, { holder, owner: db.owner, ttlMs: db.ttlMs, now: db.now() })) return null;
      renew = setInterval(() => {
        try {
          renewDbLock(db.sqlite, { owner: db.owner, ttlMs: db.ttlMs, now: db.now() });
        } catch {
          // A busy database: the next tick retries; the lock is valid for two more ticks.
        }
      }, Math.max(1_000, Math.floor(db.ttlMs / 3)));
      renew.unref();
    }
    this.#holder = holder;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holder = null;
      if (renew !== null) clearInterval(renew);
      if (db !== null) releaseDbLock(db.sqlite, db.owner);
    };
  }

  /**
   * Registers an open export; returns the release function (idempotent), or null while a wipe holds the lock.
   */
  beginExport(): (() => void) | null {
    if (this.#holder === 'wipe') return null;
    this.#exports++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#exports--;
    };
  }

  /** Number of exports still streaming. */
  openExports(): number {
    return this.#exports;
  }

  /** Who holds the lock, or null. */
  holder(): MaintenanceLockHolder | null {
    return this.#holder;
  }

  isHeld(): boolean {
    return this.#holder !== null;
  }
}
