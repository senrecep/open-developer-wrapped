// In-process mutual exclusion between the maintenance job (backup, pruning) and "Delete everything" (report §11.6):
// a wipe must not run while a backup is being written, and a scheduled run is skipped while a wipe is in progress.
// Streaming exports are counted separately: they may overlap each other and the maintenance job, but not a wipe (an
// export's open read snapshot keeps the wipe's checkpoint from overwriting the deleted pages).

export type MaintenanceLockHolder = 'maintenance' | 'wipe';

export class MaintenanceLock {
  #holder: MaintenanceLockHolder | null = null;
  #exports = 0;

  /**
   * Takes the lock for `holder`; returns the release function, or null when the lock is already held. A wipe is also
   * refused while any export is open.
   */
  tryAcquire(holder: MaintenanceLockHolder): (() => void) | null {
    if (this.#holder !== null) return null;
    if (holder === 'wipe' && this.#exports > 0) return null;
    this.#holder = holder;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holder = null;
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
