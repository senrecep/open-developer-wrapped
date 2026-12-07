// Governor tests run on the fake clock only: time moves solely through clock.advance().
import { describe, expect, it } from 'vitest';
import type { InstantUtc } from '@odw/domain';
import { isAbortError } from './abort.js';
import { failureFromResponse } from './classify.js';
import { isProviderFailure, type ProviderFailure } from './errors.js';
import { createRateGovernor, MAX_RATE_BACKOFF_MS } from './governor.js';
import type { BucketKey, BucketState, GovernorStore, RateBucketSeed } from './infra.js';
import { createFakeClock, type FakeClock } from './testkit/clock.js';

const START = '2026-06-01T00:00:00.000Z' as InstantUtc;
const T0 = Date.parse(START);
const HOUR = 3_600_000;
const KEY: BucketKey = { host: 'api.example.com', providerUserId: 'u1', bucket: 'core' };
const seed = (over: Partial<RateBucketSeed> = {}): RateBucketSeed => ({
  bucket: 'core',
  capacity: 100,
  windowMs: HOUR,
  keyedBy: 'user',
  accounting: 'headers',
  ...over,
});
const iso = (ms: number) => new Date(ms).toISOString() as InstantUtc;
const live = () => new AbortController().signal;

/** Lets pending promise callbacks run (no time passes on the fake clock). */
const flush = () => new Promise<void>((r) => setImmediate(r));

/** Tracks whether a promise settled, without awaiting it. */
function track(p: Promise<void>) {
  const s = { done: false, error: undefined as unknown };
  p.then(
    () => {
      s.done = true;
    },
    (e: unknown) => {
      s.done = true;
      s.error = e;
    },
  );
  return s;
}

/**
 * These suites cover the in-process wait itself, so they lift the park threshold; the default (park any wait over
 * 60 s) is covered by 'createRateGovernor: bounded waits'.
 */
function setup(
  seeds: RateBucketSeed[] = [seed()],
  extra: { store?: GovernorStore; persistEvery?: number; leaseMs?: number; maxWaitMs?: number } = {},
) {
  const clock: FakeClock = createFakeClock(START);
  const gov = createRateGovernor({ clock, seeds, maxWaitMs: Number.POSITIVE_INFINITY, ...extra });
  const remaining = (k: BucketKey = KEY) => gov.snapshot().find((s) => s.bucket === k.bucket && s.providerUserId === k.providerUserId)?.remaining;
  return { clock, gov, remaining };
}

async function acquireN(gov: ReturnType<typeof setup>['gov'], n: number, cost = 1, k: BucketKey = KEY): Promise<void> {
  for (let i = 0; i < n; i++) await gov.acquire(k, cost, live());
}

describe('createRateGovernor: budget', () => {
  it('cold-starts at half capacity and waits for the window reset', async () => {
    const { clock, gov, remaining } = setup();
    await acquireN(gov, 50);
    expect(remaining()).toBe(0);
    const blocked = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(blocked.done).toBe(false);
    expect(clock.pending()).toBe(1);
    clock.advance(HOUR - 1);
    await flush();
    expect(blocked.done).toBe(false);
    clock.advance(1);
    await flush();
    expect(blocked).toEqual({ done: true, error: undefined });
    expect(remaining()).toBe(99);
    expect(gov.snapshot()[0]?.resetAt).toBe(iso(T0 + 2 * HOUR));
  });

  it('cold-starts a client-accounted bucket at full capacity, keeping the pace reserve', async () => {
    const { clock, gov, remaining } = setup([seed({ accounting: 'client', paceFraction: 0.8 })]);
    await acquireN(gov, 80); // 100 at cold start, 20 reserved
    expect(remaining()).toBe(20);
    const blocked = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(blocked.done).toBe(false);
    clock.advance(HOUR);
    await flush();
    expect(blocked.done).toBe(true);
  });

  it('keeps a reserve of capacity·(1 − paceFraction)', async () => {
    const { clock, gov } = setup([seed({ paceFraction: 0.8 })]);
    await acquireN(gov, 30); // 50 left at cold start, 20 reserved
    const blocked = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(blocked.done).toBe(false);
    clock.advance(HOUR);
    await flush();
    expect(blocked.done).toBe(true);
  });

  it('caps a single cost at capacity·paceFraction', async () => {
    const { gov, remaining } = setup([seed({ paceFraction: 0.8 })]);
    gov.observe(KEY, { remaining: 100, resetAt: iso(T0 + HOUR) });
    await gov.acquire(KEY, 10_000, live());
    expect(remaining()).toBe(20);
  });

  it('accepts a zero cost and rejects invalid costs', async () => {
    const { gov, remaining } = setup();
    await gov.acquire(KEY, 0, live());
    expect(remaining()).toBe(50);
    for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(gov.acquire(KEY, cost, live())).rejects.toThrow(RangeError);
    }
  });

  it('throws for an unknown bucket', async () => {
    const { gov } = setup();
    await expect(gov.acquire({ ...KEY, bucket: 'search' }, 1, live())).rejects.toThrow('unknown rate bucket: search');
    expect(() => gov.observe({ ...KEY, bucket: 'search' }, {})).toThrow('unknown rate bucket');
  });

  it('keeps separate state per host, user and bucket, snapshot sorted', async () => {
    const { gov } = setup([seed(), seed({ bucket: 'search', capacity: 30, windowMs: 60_000 })]);
    await gov.acquire({ ...KEY, providerUserId: 'u2' }, 1, live());
    await gov.acquire({ ...KEY, bucket: 'search' }, 1, live());
    await gov.acquire(KEY, 2, live());
    await gov.acquire({ ...KEY, host: 'a.example.com' }, 1, live());
    expect(gov.snapshot().map((s) => [s.host, s.providerUserId, s.bucket, s.remaining])).toEqual([
      ['a.example.com', 'u1', 'core', 49],
      ['api.example.com', 'u1', 'core', 48],
      ['api.example.com', 'u1', 'search', 14],
      ['api.example.com', 'u2', 'core', 49],
    ]);
    expect(gov.snapshot()[0]).toEqual({
      host: 'a.example.com',
      providerUserId: 'u1',
      bucket: 'core',
      remaining: 49,
      resetAt: iso(T0 + HOUR),
      updatedAt: START,
    });
  });
});

describe('createRateGovernor: observations', () => {
  it('adopts the first header observation, then keeps the lower remaining within a window', async () => {
    const { gov, remaining } = setup();
    gov.observe(KEY, { remaining: 90, resetAt: iso(T0 + 1_800_000) });
    expect(remaining()).toBe(90);
    expect(gov.snapshot()[0]?.resetAt).toBe(iso(T0 + 1_800_000));
    gov.observe(KEY, { remaining: 95, resetAt: iso(T0 + 1_800_000) });
    expect(remaining()).toBe(90);
    gov.observe(KEY, { remaining: 80 });
    expect(remaining()).toBe(80);
    gov.observe(KEY, { remaining: 99, resetAt: iso(T0 + 2 * HOUR) }); // later reset = new window
    expect(remaining()).toBe(99);
  });

  it('lets the limit header change capacity and clamps remaining to it', async () => {
    const { gov, remaining } = setup();
    gov.observe(KEY, { limit: 10, remaining: 60, resetAt: iso(T0 + HOUR) });
    expect(remaining()).toBe(10);
    gov.observe(KEY, { remaining: -5 });
    expect(remaining()).toBe(0);
  });

  it('ignores observations without data', () => {
    const { gov, remaining } = setup();
    gov.observe(KEY, { status: 200 });
    gov.observe(KEY, { remaining: Number.NaN });
    expect(remaining()).toBe(50);
  });

  it('does not treat a 403 with budget left as a limit', () => {
    const { gov, remaining } = setup();
    gov.observe(KEY, { status: 403, remaining: 5, resetAt: iso(T0 + HOUR) });
    expect(remaining()).toBe(5);
  });

  async function blockedFor(observation: Parameters<ReturnType<typeof setup>['gov']['observe']>[1]): Promise<number> {
    const { clock, gov } = setup();
    gov.observe(KEY, observation);
    const p = track(gov.acquire(KEY, 1, live()));
    let waited = 0;
    for (const step of [1000, 9000, 50_000, 540_000, 3_000_000]) {
      await flush();
      if (p.done) break;
      clock.advance(step);
      waited += step;
    }
    await flush();
    expect(p).toEqual({ done: true, error: undefined });
    return waited;
  }

  it.each<[string, Parameters<ReturnType<typeof setup>['gov']['observe']>[1], number]>([
    ['429 with Retry-After', { status: 429, retryAfterMs: 10_000 }, 10_000],
    ['429 without Retry-After waits a minute', { status: 429 }, 60_000],
    ['secondary limit with an early reset still waits a minute', { limited: 'secondary', resetAt: iso(T0 + 1000) }, 60_000],
    ['secondary limit with a late reset waits for it', { limited: 'secondary', resetAt: iso(T0 + 600_000) }, 600_000],
    ['primary 403 waits for the reset', { status: 403, remaining: 0, resetAt: iso(T0 + 600_000) }, 600_000],
    ['primary 403 with a past reset waits one second', { status: 403, remaining: 0, resetAt: iso(T0 - 5000) }, 1000],
    ['primary limit without a reset waits for the window', { limited: 'primary' }, 3_600_000],
    ['GraphQL 200 flagged as limited, Retry-After 0', { status: 200, limited: 'unknown', retryAfterMs: 0 }, 0],
    ['GraphQL 200 flagged as limited, no hints', { status: 200, limited: 'unknown' }, 60_000],
  ])('%s', async (_name, observation, expected) => {
    expect(await blockedFor(observation)).toBe(expected);
  });

  it('blocks only the limited key', async () => {
    const { gov } = setup();
    gov.observe(KEY, { status: 429, retryAfterMs: 60_000 });
    await gov.acquire({ ...KEY, providerUserId: 'other' }, 1, live());
  });
});

describe('createRateGovernor: persistence', () => {
  function memoryStore(initial: BucketState[] = []) {
    const saves: BucketState[][] = [];
    const store: GovernorStore = {
      load: (k) => initial.find((s) => s.host === k.host && s.providerUserId === k.providerUserId && s.bucket === k.bucket),
      save: (states) => {
        saves.push([...states]);
      },
    };
    return { store, saves };
  }

  it('loads a stored state that is still inside its window', async () => {
    const { store } = memoryStore([{ ...KEY, remaining: 7, resetAt: iso(T0 + 600_000), updatedAt: iso(T0 - 1000) }]);
    const { clock, gov, remaining } = setup([seed()], { store });
    await acquireN(gov, 7);
    expect(remaining()).toBe(0);
    const p = track(gov.acquire(KEY, 1, live()));
    clock.advance(600_000);
    await flush();
    expect(p).toEqual({ done: true, error: undefined });
    // synced: a later observation with the same reset only lowers remaining
    gov.observe(KEY, { remaining: 1000 });
    expect(remaining()).toBe(99);
  });

  it('clamps a stored remaining to the capacity', () => {
    const { store } = memoryStore([{ ...KEY, remaining: 5000, resetAt: iso(T0 + 600_000), updatedAt: START }]);
    const { gov, remaining } = setup([seed()], { store });
    gov.observe(KEY, {});
    expect(remaining()).toBe(100);
  });

  it('ignores a stored state past its reset', () => {
    const { store } = memoryStore([{ ...KEY, remaining: 3, resetAt: iso(T0 - 1), updatedAt: START }]);
    const { gov, remaining } = setup([seed()], { store });
    gov.observe(KEY, {});
    expect(remaining()).toBe(50);
  });

  it('saves every persistEvery acquisitions and right after a limit hit', async () => {
    const { store, saves } = memoryStore();
    const { gov } = setup([seed()], { store, persistEvery: 3 });
    await acquireN(gov, 5);
    expect(saves).toHaveLength(1);
    expect(saves[0]?.[0]?.remaining).toBe(47);
    await acquireN(gov, 1);
    expect(saves).toHaveLength(2);
    gov.observe(KEY, { status: 429, retryAfterMs: 5000 });
    expect(saves).toHaveLength(3);
    expect(saves[2]?.[0]).toMatchObject({ remaining: 0, resetAt: iso(T0 + 5000) });
  });

  it('defaults to saving every 20 acquisitions', async () => {
    const { store, saves } = memoryStore();
    const { gov } = setup([seed()], { store });
    await acquireN(gov, 19);
    expect(saves).toHaveLength(0);
    await acquireN(gov, 1);
    expect(saves).toHaveLength(1);
  });
});

describe('createRateGovernor: concurrency', () => {
  const concurrent = (max: number) => [seed({ maxConcurrency: max, capacity: 10_000 })];

  it('grants slots FIFO and frees one per observe', async () => {
    const { gov } = setup(concurrent(2));
    const order: number[] = [];
    const ps = [1, 2, 3, 4].map((i) => gov.acquire(KEY, 1, live()).then(() => order.push(i)));
    await flush();
    expect(order).toEqual([1, 2]);
    gov.observe(KEY, { status: 200 });
    await flush();
    expect(order).toEqual([1, 2, 3]);
    gov.release(KEY);
    await flush();
    expect(order).toEqual([1, 2, 3, 4]);
    await Promise.all(ps);
  });

  it('reclaims a slot whose lease expired', async () => {
    const { clock, gov } = setup(concurrent(1), { leaseMs: 30_000 });
    await gov.acquire(KEY, 1, live());
    const second = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(second.done).toBe(false);
    clock.advance(29_999);
    await flush();
    expect(second.done).toBe(false);
    clock.advance(1);
    await flush();
    expect(second).toEqual({ done: true, error: undefined });
  });

  it('aborting a queued acquire leaves the queue intact', async () => {
    const { gov } = setup(concurrent(1));
    await gov.acquire(KEY, 1, live());
    const ac = new AbortController();
    const aborted = track(gov.acquire(KEY, 1, ac.signal));
    const next = track(gov.acquire(KEY, 1, live()));
    await flush();
    ac.abort();
    await flush();
    expect(aborted.done).toBe(true);
    expect(isAbortError(aborted.error)).toBe(true);
    expect(next.done).toBe(false);
    gov.observe(KEY, {});
    await flush();
    expect(next).toEqual({ done: true, error: undefined });
  });

  it('aborting while waiting for budget frees the slot', async () => {
    const { clock, gov } = setup([seed({ maxConcurrency: 1, capacity: 2 })]);
    await gov.acquire(KEY, 1, live()); // cold start: 1 unit
    gov.observe(KEY, {});
    const ac = new AbortController();
    const starving = track(gov.acquire(KEY, 1, ac.signal));
    await flush();
    expect(clock.pending()).toBe(1);
    const queued = track(gov.acquire(KEY, 1, live()));
    await flush();
    ac.abort();
    await flush();
    expect(isAbortError(starving.error)).toBe(true);
    // the queued request now holds the slot and waits for budget itself
    expect(queued.done).toBe(false);
    clock.advance(HOUR);
    await flush();
    expect(queued).toEqual({ done: true, error: undefined });
  });

  it('rejects a pre-aborted signal without touching state', async () => {
    const { gov } = setup();
    const ac = new AbortController();
    ac.abort();
    await expect(gov.acquire(KEY, 1, ac.signal)).rejects.toSatisfy(isAbortError);
    expect(gov.snapshot()).toEqual([]);
  });
});

describe('createRateGovernor: options', () => {
  it.each<[string, RateBucketSeed[]]>([
    ['duplicate bucket', [seed(), seed()]],
    ['zero capacity', [seed({ capacity: 0 })]],
    ['zero window', [seed({ windowMs: 0 })]],
    ['pace above 1', [seed({ paceFraction: 1.5 })]],
    ['pace 0', [seed({ paceFraction: 0 })]],
    ['fractional concurrency', [seed({ maxConcurrency: 1.5 })]],
    ['zero concurrency', [seed({ maxConcurrency: 0 })]],
  ])('rejects %s', (_name, seeds) => {
    expect(() => createRateGovernor({ clock: createFakeClock(), seeds })).toThrow();
  });

  it.each([0, -1, 2.5])('rejects persistEvery %s', (persistEvery) => {
    expect(() => createRateGovernor({ clock: createFakeClock(), seeds: [seed()], persistEvery })).toThrow(RangeError);
  });

  it('rejects a non-positive lease', () => {
    expect(() => createRateGovernor({ clock: createFakeClock(), seeds: [seed()], leaseMs: 0 })).toThrow(RangeError);
  });
});

describe('createRateGovernor: bounded waits', () => {
  const DAY = 24 * HOUR;
  const CAP = MAX_RATE_BACKOFF_MS;

  /** A governor with the production defaults (no lifted park threshold). */
  function strict(seeds: RateBucketSeed[] = [seed()], store?: GovernorStore) {
    const clock = createFakeClock(START);
    const gov = createRateGovernor({ clock, seeds, ...(store ? { store } : {}) });
    const resetAt = () => Date.parse(gov.snapshot()[0]?.resetAt ?? '');
    return { clock, gov, resetAt };
  }

  /** The RateLimited error an acquire rejects with, or a failure when it does not reject at once. */
  async function rejection(p: Promise<void>) {
    const s = track(p);
    await flush();
    expect(s.done).toBe(true);
    expect(isProviderFailure(s.error)).toBe(true);
    const err = (s.error as ProviderFailure).error;
    expect(err.kind).toBe('RateLimited');
    return err as Extract<typeof err, { kind: 'RateLimited' }>;
  }

  it('caps at two hours, above every real provider window', () => {
    expect(CAP).toBe(2 * HOUR);
  });

  it('clamps a GitLab-style 429 with Retry-After: 2000000 (about 23 days)', () => {
    const { clock, gov, resetAt } = strict();
    // Same path as the GitLab transport: classify the response, then observe with the classifier's retryAfterMs.
    const failure = failureFromResponse({ status: 429, headers: { 'retry-after': '2000000' }, bodyText: '' }, clock.now());
    const err = failure.error as Extract<typeof failure.error, { kind: 'RateLimited' }>;
    gov.observe(KEY, { status: 429, limited: err.scope, ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}) });
    expect(resetAt()).toBeLessThanOrEqual(T0 + CAP);
  });

  it('clamps a raw retryAfterMs beyond the cap even when the classifier did not', () => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, { status: 429, retryAfterMs: 2_000_000_000 });
    expect(resetAt()).toBe(T0 + CAP);
  });

  it.each<[string, Parameters<ReturnType<typeof strict>['gov']['observe']>[1]]>([
    ['primary 403 with a far reset', { status: 403, remaining: 0, resetAt: iso(T0 + 30 * DAY) }],
    ['secondary limit with a far reset', { limited: 'secondary', resetAt: iso(T0 + 30 * DAY) }],
  ])('clamps the limited branch: %s', (_name, observation) => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, observation);
    expect(resetAt()).toBe(T0 + CAP);
  });

  it('clamps a 200 with remaining 0 and a reset 30 days ahead (first observation)', () => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, { status: 200, remaining: 0, resetAt: iso(T0 + 30 * DAY) });
    expect(resetAt()).toBe(T0 + CAP);
  });

  it('clamps a 200 with remaining 0 and a reset 30 days ahead (already synced key)', () => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, { status: 200, remaining: 10, resetAt: iso(T0 + HOUR) });
    gov.observe(KEY, { status: 200, remaining: 0, resetAt: iso(T0 + 30 * DAY) });
    expect(resetAt()).toBe(T0 + CAP);
  });

  it('keeps a legitimate one-hour reset untouched', () => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, { status: 403, remaining: 0, resetAt: iso(T0 + HOUR) });
    expect(resetAt()).toBe(T0 + HOUR);
  });

  it('ignores an unparsable reset on a primary limit instead of storing NaN', () => {
    const { gov, resetAt } = strict();
    gov.observe(KEY, { limited: 'primary', resetAt: 'not-a-date' as InstantUtc });
    expect(Number.isFinite(resetAt())).toBe(true);
    expect(resetAt()).toBeLessThanOrEqual(T0 + CAP);
  });

  it('discards a stored state whose reset lies beyond the cap', () => {
    const stored: BucketState = { ...KEY, remaining: 0, resetAt: iso(T0 + 30 * DAY), updatedAt: START };
    const store: GovernorStore = { load: () => stored, save: () => undefined };
    const { gov, resetAt } = strict([seed()], store);
    gov.observe(KEY, {});
    expect(resetAt()).toBe(T0 + HOUR);
    expect(gov.snapshot()[0]?.remaining).toBe(50);
  });

  it("rejects a second job's acquire with RateLimited{resetAt} instead of sleeping", async () => {
    const { clock, gov } = strict();
    gov.observe(KEY, { status: 429, retryAfterMs: 2_000_000_000 });
    const err = await rejection(gov.acquire(KEY, 1, live()));
    expect(err.resetAt).toBe(iso(T0 + CAP));
    expect(clock.pending()).toBe(0);
  });

  it('frees the concurrency slot when it rejects, and serves again after the reset', async () => {
    const { clock, gov } = strict([seed({ maxConcurrency: 1 })]);
    gov.observe(KEY, { status: 403, remaining: 0, resetAt: iso(T0 + 10 * 60_000) });
    await rejection(gov.acquire(KEY, 1, live()));
    // A held slot would leave this one queued forever instead of rejecting at once.
    await rejection(gov.acquire(KEY, 1, live()));
    clock.advance(10 * 60_000);
    const s = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(s).toEqual({ done: true, error: undefined });
  });

  it('rejects with the window reset when the budget is simply spent', async () => {
    const { clock, gov } = strict();
    await acquireN(gov, 50); // cold start: half of 100
    const err = await rejection(gov.acquire(KEY, 1, live()));
    expect(err.resetAt).toBe(iso(T0 + HOUR));
    expect(clock.pending()).toBe(0);
  });

  it('still sleeps in place for a wait of at most a minute', async () => {
    const { clock, gov } = strict();
    gov.observe(KEY, { status: 429 }); // 60 s minimum back-off
    const s = track(gov.acquire(KEY, 1, live()));
    await flush();
    expect(s.done).toBe(false);
    expect(clock.pending()).toBe(1);
    clock.advance(60_000);
    await flush();
    expect(s).toEqual({ done: true, error: undefined });
  });

  it('rejects an invalid maxWaitMs', () => {
    expect(() => createRateGovernor({ clock: createFakeClock(START), seeds: [seed()], maxWaitMs: -1 })).toThrow(RangeError);
  });
});
