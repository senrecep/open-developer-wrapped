// Rate governor (report §9.4): one fixed-window token bucket per (host, providerUserId, bucket), seeded from the
// manifest, corrected by rate-limit headers, persisted through a GovernorStore. All waiting goes through clock.sleep.
import { toInstantUtc } from '@odw/domain';
import { abortError, isAbortError, throwIfAborted } from './abort.js';
import { ProviderFailure } from './errors.js';
import type { BucketKey, BucketState, Clock, GovernorStore, RateBucketSeed, RateGovernor, RateObservation } from './infra.js';

const DEFAULT_PERSIST_EVERY = 20;
const DEFAULT_LEASE_MS = 120_000;
/** Minimum back-off after a secondary/unknown limit without Retry-After (common provider guidance: at least one minute). */
const MIN_LIMIT_BACKOFF_MS = 60_000;
const MIN_PRIMARY_BACKOFF_MS = 1_000;
/**
 * Upper bound on any reset adopted from a provider or a stored snapshot. Real provider windows are at most one hour;
 * the cap leaves margin so a legitimate reset is never shortened, while a hostile or broken value (Retry-After of
 * weeks, a reset far in the future) cannot block a key indefinitely.
 */
export const MAX_RATE_BACKOFF_MS = 2 * 3_600_000;
/** Default longest in-process wait in acquire(); a longer wait throws RateLimited so the caller can park the job. */
const DEFAULT_MAX_WAIT_MS = 60_000;

export interface RateGovernorOptions {
  clock: Clock;
  seeds: readonly RateBucketSeed[];
  store?: GovernorStore;
  /** Save a snapshot every N acquisitions (also right after any rate-limit hit). Default 20. */
  persistEvery?: number;
  /** A concurrency slot not released by observe/release within this time is reclaimed. Default 120 s. */
  leaseMs?: number;
  /**
   * Longest wait for budget acquire() sleeps through. A longer wait releases the slot and rejects with a
   * ProviderFailure RateLimited carrying `resetAt`, so the sync engine parks the job instead of holding a worker.
   * Default 60 s.
   */
  maxWaitMs?: number;
}

export type SnapshotRateGovernor = RateGovernor & {
  release(bucket: BucketKey): void;
  /** Current state of every key seen so far, sorted by host, providerUserId, bucket. */
  snapshot(): BucketState[];
};

interface Slot {
  /** Infinity while the holder still waits for budget. */
  expiresAt: number;
}

interface Ticket {
  notify: () => void;
}

interface KeyState {
  key: BucketKey;
  seed: RateBucketSeed;
  capacity: number;
  remaining: number;
  resetAt: number;
  updatedAt: number;
  /** False until a header observation has replaced the cold-start estimate. */
  synced: boolean;
  slots: Slot[];
  queue: Ticket[];
}

function mapKey(k: BucketKey): string {
  return JSON.stringify([k.host, k.providerUserId, k.bucket]);
}

function compareKeys(a: BucketKey, b: BucketKey): number {
  return a.host.localeCompare(b.host) || a.providerUserId.localeCompare(b.providerUserId) || a.bucket.localeCompare(b.bucket);
}

/**
 * Creates the governor. Rules per key, with C = capacity, W = window, p = paceFraction:
 * - a reserve of C·(1−p) is never spent; a request costs min(cost, C·p) units;
 * - cold start (no stored state, or stored state past its reset) assumes C/2 left until resetAt = now + W for a
 *   bucket with `accounting: 'headers'`, where the first header observation replaces that estimate; a bucket with
 *   `accounting: 'client'` gets no such observation, so it starts at C (half would idle a whole window) and relies on
 *   the rate-limit block below if another client of the same account already spent part of the window;
 * - at resetAt the window rolls: remaining = C, resetAt = now + W;
 * - `observe` adopts header values (a later reset = a new window; otherwise the lower remaining wins), and on a rate
 *   limit (429, 403 with remaining 0, or `limited`) blocks the key until Retry-After, the reset or at least 60 s;
 * - `maxConcurrency` slots per key, granted FIFO; `observe` or `release` frees one, a lease reclaims a lost one.
 */
export function createRateGovernor(o: RateGovernorOptions): SnapshotRateGovernor {
  const persistEvery = o.persistEvery ?? DEFAULT_PERSIST_EVERY;
  if (!Number.isInteger(persistEvery) || persistEvery < 1) throw new RangeError('persistEvery must be a positive integer');
  const leaseMs = o.leaseMs ?? DEFAULT_LEASE_MS;
  if (!(leaseMs > 0)) throw new RangeError('leaseMs must be positive');
  const maxWaitMs = o.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  if (!(maxWaitMs >= 0)) throw new RangeError('maxWaitMs must be non-negative');
  const seeds = new Map<string, RateBucketSeed>();
  for (const seed of o.seeds) {
    if (seeds.has(seed.bucket)) throw new Error(`duplicate rate bucket seed: ${seed.bucket}`);
    if (!(seed.capacity > 0) || !(seed.windowMs > 0)) throw new RangeError(`invalid rate bucket seed: ${seed.bucket}`);
    const pace = seed.paceFraction ?? 1;
    if (!(pace > 0 && pace <= 1)) throw new RangeError(`invalid paceFraction: ${seed.bucket}`);
    if (seed.maxConcurrency !== undefined && !(Number.isInteger(seed.maxConcurrency) && seed.maxConcurrency >= 1)) {
      throw new RangeError(`invalid maxConcurrency: ${seed.bucket}`);
    }
    seeds.set(seed.bucket, seed);
  }
  const states = new Map<string, KeyState>();
  let acquisitions = 0;
  const now = (): number => o.clock.now().getTime();

  function stateOf(k: BucketKey): KeyState {
    const id = mapKey(k);
    const existing = states.get(id);
    if (existing !== undefined) return existing;
    const seed = seeds.get(k.bucket);
    if (seed === undefined) throw new Error(`unknown rate bucket: ${k.bucket}`);
    const t = now();
    const key = { host: k.host, providerUserId: k.providerUserId, bucket: k.bucket };
    const st: KeyState = {
      key,
      seed,
      capacity: seed.capacity,
      remaining: seed.accounting === 'client' ? seed.capacity : seed.capacity / 2,
      resetAt: t + seed.windowMs,
      updatedAt: t,
      synced: false,
      slots: [],
      queue: [],
    };
    const stored = o.store?.load(key);
    if (stored !== undefined) {
      const storedReset = Date.parse(stored.resetAt);
      if (
        Number.isFinite(storedReset) &&
        storedReset > t &&
        storedReset <= t + MAX_RATE_BACKOFF_MS &&
        Number.isFinite(stored.remaining)
      ) {
        st.remaining = Math.min(Math.max(stored.remaining, 0), seed.capacity);
        st.resetAt = storedReset;
        st.updatedAt = Date.parse(stored.updatedAt) || t;
        st.synced = true;
      }
    }
    states.set(id, st);
    return st;
  }

  function roll(st: KeyState, t: number): void {
    if (t >= st.resetAt) {
      st.remaining = st.capacity;
      st.resetAt = t + st.seed.windowMs;
      st.updatedAt = t;
    }
  }

  function snapshot(): BucketState[] {
    return [...states.values()]
      .map((st) => ({
        ...st.key,
        remaining: st.remaining,
        resetAt: toInstantUtc(new Date(st.resetAt)),
        updatedAt: toInstantUtc(new Date(st.updatedAt)),
      }))
      .sort(compareKeys);
  }

  function persist(): void {
    o.store?.save(snapshot());
  }

  function expireLeases(st: KeyState, t: number): void {
    const before = st.slots.length;
    st.slots = st.slots.filter((s) => s.expiresAt > t);
    if (st.slots.length !== before) wakeHead(st);
  }

  function wakeHead(st: KeyState): void {
    st.queue[0]?.notify();
  }

  function releaseSlot(st: KeyState): void {
    // Free the oldest slot whose holder already got its budget (holders still waiting are not in flight yet).
    const i = st.slots.findIndex((s) => Number.isFinite(s.expiresAt));
    if (i < 0) return;
    st.slots.splice(i, 1);
    wakeHead(st);
  }

  /** Waits for a notification, the optional timeout, or an abort (rejects with AbortError). */
  async function park(ticket: Ticket, timeoutMs: number | undefined, signal: AbortSignal): Promise<void> {
    const woke = new AbortController();
    ticket.notify = () => woke.abort();
    try {
      if (timeoutMs !== undefined) {
        await o.clock.sleep(Math.max(1, timeoutMs), AbortSignal.any([signal, woke.signal]));
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(abortError(signal));
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        woke.signal.addEventListener(
          'abort',
          () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          { once: true },
        );
      });
    } catch (e) {
      if (signal.aborted) throw abortError(signal);
      if (woke.signal.aborted && isAbortError(e)) return;
      throw e;
    } finally {
      ticket.notify = () => undefined;
    }
  }

  async function takeSlot(st: KeyState, max: number, signal: AbortSignal): Promise<Slot> {
    const ticket: Ticket = { notify: () => undefined };
    st.queue.push(ticket);
    try {
      for (;;) {
        throwIfAborted(signal);
        const t = now();
        expireLeases(st, t);
        if (st.queue[0] === ticket && st.slots.length < max) {
          st.queue.shift();
          const slot: Slot = { expiresAt: Infinity };
          st.slots.push(slot);
          wakeHead(st);
          return slot;
        }
        let timeout: number | undefined;
        if (st.queue[0] === ticket) {
          const earliest = Math.min(...st.slots.map((s) => s.expiresAt));
          if (Number.isFinite(earliest)) timeout = earliest - t;
        }
        await park(ticket, timeout, signal);
      }
    } catch (e) {
      const i = st.queue.indexOf(ticket);
      if (i >= 0) st.queue.splice(i, 1);
      wakeHead(st);
      throw e;
    }
  }

  async function acquire(k: BucketKey, cost: number, signal: AbortSignal): Promise<void> {
    if (!(Number.isFinite(cost) && cost >= 0)) throw new RangeError('cost must be a finite non-negative number');
    throwIfAborted(signal);
    const st = stateOf(k);
    const max = st.seed.maxConcurrency;
    const slot = max === undefined ? undefined : await takeSlot(st, max, signal);
    try {
      for (;;) {
        throwIfAborted(signal);
        const t = now();
        roll(st, t);
        const pace = st.seed.paceFraction ?? 1;
        const reserve = st.capacity * (1 - pace);
        const effective = Math.min(cost, st.capacity * pace);
        if (st.remaining - reserve >= effective) {
          st.remaining -= effective;
          st.updatedAt = t;
          break;
        }
        const wait = Math.max(1, st.resetAt - t);
        if (wait > maxWaitMs) {
          // Too long to hold a worker: hand the wait back to the caller (the catch below frees the slot).
          throw new ProviderFailure({ kind: 'RateLimited', scope: 'primary', resetAt: toInstantUtc(new Date(st.resetAt)) });
        }
        try {
          await o.clock.sleep(wait, signal);
        } catch (e) {
          if (signal.aborted) throw abortError(signal);
          throw e;
        }
      }
    } catch (e) {
      if (slot !== undefined) {
        const i = st.slots.indexOf(slot);
        if (i >= 0) st.slots.splice(i, 1);
        wakeHead(st);
      }
      throw e;
    }
    if (slot !== undefined) {
      slot.expiresAt = now() + leaseMs;
      wakeHead(st);
    }
    acquisitions++;
    if (acquisitions % persistEvery === 0) persist();
  }

  function observe(k: BucketKey, obs: RateObservation): void {
    const st = stateOf(k);
    const t = now();
    releaseSlot(st);
    expireLeases(st, t);
    if (obs.limit !== undefined && Number.isFinite(obs.limit) && obs.limit > 0) st.capacity = obs.limit;
    const cap = t + MAX_RATE_BACKOFF_MS;
    const parsedReset = obs.resetAt === undefined ? NaN : Date.parse(obs.resetAt);
    const obsReset = Number.isFinite(parsedReset) ? Math.min(parsedReset, cap) : undefined;
    const scope =
      obs.limited ?? (obs.status === 429 ? 'unknown' : obs.status === 403 && obs.remaining === 0 ? 'primary' : undefined);
    if (scope !== undefined) {
      let until: number;
      if (obs.retryAfterMs !== undefined && Number.isFinite(obs.retryAfterMs) && obs.retryAfterMs >= 0) {
        until = t + obs.retryAfterMs;
      } else if (scope === 'primary') {
        until = obsReset !== undefined ? Math.max(obsReset, t + MIN_PRIMARY_BACKOFF_MS) : Math.max(st.resetAt, t + MIN_LIMIT_BACKOFF_MS);
      } else {
        until = Math.max(obsReset ?? 0, t + MIN_LIMIT_BACKOFF_MS);
      }
      st.remaining = 0;
      st.resetAt = Math.min(until, cap);
      st.updatedAt = t;
      st.synced = true;
      persist();
      return;
    }
    const remaining = obs.remaining !== undefined && Number.isFinite(obs.remaining) ? obs.remaining : undefined;
    if (remaining === undefined && obsReset === undefined) return;
    roll(st, t);
    const newWindow = obsReset !== undefined && obsReset > st.resetAt;
    if (!st.synced || newWindow) {
      if (remaining !== undefined) st.remaining = remaining;
      if (obsReset !== undefined && obsReset > t) st.resetAt = obsReset;
    } else {
      if (remaining !== undefined) st.remaining = Math.min(st.remaining, remaining);
      if (obsReset !== undefined && obsReset > t) st.resetAt = obsReset;
    }
    st.remaining = Math.min(Math.max(st.remaining, 0), st.capacity);
    st.synced = true;
    st.updatedAt = t;
  }

  function release(k: BucketKey): void {
    const st = stateOf(k);
    releaseSlot(st);
    expireLeases(st, now());
  }

  return { acquire, observe, release, snapshot };
}
