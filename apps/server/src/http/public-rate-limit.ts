// Abuse limits of the public surfaces (report §11.7): published pages answer without a session, so every request is
// rate limited per client address, PNG rendering is gated, and rendered PNG bytes are cached by ETag. All state is in
// memory (single process, report §12), bounded, and created per application instance with an injectable clock.
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { resolveClientIp, throttleKey, type Cidr } from '../client-ip.js';
import { PublicShareCache } from '../read-model/public.js';

export const PUBLIC_API_LIMIT_PER_MIN = 60;
export const PUBLIC_EMBED_LIMIT_PER_MIN = 120;
export const PUBLIC_WINDOW_MS = 60_000;
/** Clients a limiter tracks at most; beyond it the oldest-inserted idle clients are evicted in small batches. */
export const PUBLIC_MAX_CLIENTS = 10_000;
export const PUBLIC_EVICT_BATCH = 64;
export const PNG_RENDER_CONCURRENCY = 2;
export const PNG_RENDER_QUEUE = 16;
export const PNG_CACHE_ENTRIES = 64;

/** Throttle key of the request's client: the trusted-proxy-aware address (client-ip.ts), or one shared bucket. */
export function publicClientKey(c: Context, trustedProxies: readonly Cidr[]): string {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    peer = undefined;
  }
  const ip = resolveClientIp(peer, c.req.header('x-forwarded-for'), trustedProxies);
  return ip === undefined ? 'unknown' : throttleKey(ip);
}

export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Sliding-window limiter: at most `limit` requests per client within `windowMs`. Each client keeps the times of its
 * requests inside the window (oldest first, at most `limit`). The map is bounded: while it is over `maxClients`, each
 * insert examines at most `evictBatch` of the oldest-inserted clients and drops those with no request in the window.
 */
export class SlidingWindowLimiter {
  readonly #clients = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
    readonly maxClients: number = PUBLIC_MAX_CLIENTS,
    readonly evictBatch: number = PUBLIC_EVICT_BATCH,
  ) {}

  get size(): number {
    return this.#clients.size;
  }

  hit(client: string): RateDecision {
    const t = this.now();
    let times = this.#clients.get(client);
    if (times === undefined) {
      times = [];
      this.#clients.set(client, times);
      this.#evict(t);
    }
    while (times.length > 0 && (times[0] ?? 0) <= t - this.windowMs) times.shift();
    if (times.length >= this.limit) {
      const oldest = times[0] ?? t;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - t) / 1000)) };
    }
    times.push(t);
    return { allowed: true };
  }

  #evict(t: number): void {
    if (this.#clients.size <= this.maxClients) return;
    let visited = 0;
    for (const [key, times] of this.#clients) {
      if (visited++ >= this.evictBatch || this.#clients.size <= this.maxClients) break;
      const last = times[times.length - 1];
      if (last === undefined || last <= t - this.windowMs) this.#clients.delete(key);
    }
    // Every examined client is active: drop the oldest-inserted one anyway so the map stays bounded.
    if (this.#clients.size > this.maxClients) {
      const first = this.#clients.keys().next();
      if (!first.done) this.#clients.delete(first.value);
    }
  }
}

export class GateFullError extends Error {
  constructor() {
    super('render gate full');
    this.name = 'GateFullError';
  }
}

/**
 * Async semaphore: at most `concurrency` tasks run at once, at most `queue` wait; beyond that `run` rejects with
 * GateFullError at once (the caller answers 503).
 */
export class RenderGate {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(
    readonly concurrency: number = PNG_RENDER_CONCURRENCY,
    readonly queue: number = PNG_RENDER_QUEUE,
  ) {}

  get running(): number {
    return this.#running;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  async run<T>(task: () => T | Promise<T>): Promise<T> {
    if (this.#running >= this.concurrency) {
      if (this.#waiting.length >= this.queue) throw new GateFullError();
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      // The slot passes straight to the next waiter; otherwise it is released.
      if (next !== undefined) next();
      else this.#running -= 1;
    }
  }
}

/** Least-recently-used map with a fixed number of entries (Map insertion order is the recency order). */
export class LruCache<V> {
  readonly #entries = new Map<string, V>();

  constructor(readonly max: number) {}

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): V | undefined {
    const v = this.#entries.get(key);
    if (v === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, v);
    return v;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, value);
    while (this.#entries.size > this.max) {
      const first = this.#entries.keys().next();
      if (first.done) break;
      this.#entries.delete(first.value);
    }
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** The per-application state of the public surfaces. */
export interface PublicGuards {
  api: SlidingWindowLimiter;
  embed: SlidingWindowLimiter;
  gate: RenderGate;
  pngCache: LruCache<Buffer>;
  /** Recomputed public shares, shared by the page meta, /api/public and the embeds. */
  shareCache: PublicShareCache;
}

export function createPublicGuards(clock: () => number = Date.now): PublicGuards {
  return {
    api: new SlidingWindowLimiter(PUBLIC_API_LIMIT_PER_MIN, PUBLIC_WINDOW_MS, clock),
    embed: new SlidingWindowLimiter(PUBLIC_EMBED_LIMIT_PER_MIN, PUBLIC_WINDOW_MS, clock),
    gate: new RenderGate(),
    pngCache: new LruCache<Buffer>(PNG_CACHE_ENTRIES),
    shareCache: new PublicShareCache(),
  };
}

/** 429 with Retry-After and no-store when the client is over its budget; undefined when the request may proceed. */
export function rateLimited(c: Context, limiter: SlidingWindowLimiter, trustedProxies: readonly Cidr[]): Response | undefined {
  const decision = limiter.hit(publicClientKey(c, trustedProxies));
  if (decision.allowed) return undefined;
  return c.json({ error: 'too_many_requests' }, 429, { 'Retry-After': String(decision.retryAfterSeconds), 'Cache-Control': 'no-store' });
}
