// The public surfaces' abuse limits: the sliding-window limiter (budget, Retry-After, window slide, bounded memory),
// the render gate (concurrency, queue, 503 when full, FIFO hand-off) and the PNG byte LRU.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  createPublicGuards,
  GateFullError,
  LruCache,
  PUBLIC_API_LIMIT_PER_MIN,
  PUBLIC_EMBED_LIMIT_PER_MIN,
  rateLimited,
  RenderGate,
  SlidingWindowLimiter,
} from './public-rate-limit.js';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('SlidingWindowLimiter', () => {
  it('allows `limit` requests per window, then refuses with the seconds until the oldest leaves the window', () => {
    let t = 1_000_000;
    const l = new SlidingWindowLimiter(3, 60_000, () => t);
    expect([l.hit('a'), l.hit('a'), l.hit('a')].every((d) => d.allowed)).toBe(true);
    t += 10_000;
    expect(l.hit('a')).toEqual({ allowed: false, retryAfterSeconds: 50 });
    // Another client has its own budget.
    expect(l.hit('b').allowed).toBe(true);
    // A refused request is not counted: once the first three leave the window, three more pass.
    t += 50_000;
    expect([l.hit('a'), l.hit('a'), l.hit('a')].every((d) => d.allowed)).toBe(true);
    expect(l.hit('a').allowed).toBe(false);
  });

  it('slides: requests leave the window one by one', () => {
    let t = 0;
    const l = new SlidingWindowLimiter(2, 1_000, () => t);
    l.hit('a');
    t = 600;
    l.hit('a');
    expect(l.hit('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    t = 1_000;
    expect(l.hit('a').allowed).toBe(true);
    expect(l.hit('a').allowed).toBe(false);
  });

  it('stays bounded under a flood of new clients, evicting idle ones first', () => {
    let t = 0;
    const l = new SlidingWindowLimiter(5, 1_000, () => t, 100, 8);
    for (let i = 0; i < 100; i++) l.hit(`old-${i}`);
    t = 5_000;
    for (let i = 0; i < 10_000; i++) l.hit(`new-${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
  });

  it('the production budgets are 60/min for the JSON API and 120/min for embeds', () => {
    const g = createPublicGuards(() => 0);
    expect([g.api.limit, g.api.windowMs, g.embed.limit, g.embed.windowMs]).toEqual([PUBLIC_API_LIMIT_PER_MIN, 60_000, PUBLIC_EMBED_LIMIT_PER_MIN, 60_000]);
    expect([PUBLIC_API_LIMIT_PER_MIN, PUBLIC_EMBED_LIMIT_PER_MIN]).toEqual([60, 120]);
    expect([g.gate.concurrency, g.gate.queue, g.pngCache.max]).toEqual([2, 16, 64]);
  });
});

describe('rateLimited', () => {
  it('answers 429 with Retry-After and no-store; unknown client addresses share one bucket', async () => {
    const limiter = new SlidingWindowLimiter(1, 60_000, () => 0);
    const app = new Hono().get('/x', (c) => rateLimited(c, limiter, []) ?? c.text('ok'));
    expect((await app.request('/x')).status).toBe(200);
    const res = await app.request('/x', { headers: { 'x-forwarded-for': '198.51.100.7' } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'too_many_requests' });
  });
});

describe('RenderGate', () => {
  it('runs at most `concurrency` tasks, queues up to `queue`, and refuses beyond', async () => {
    const gate = new RenderGate(2, 2);
    const holds = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    const runs = holds.map((d, i) =>
      gate.run(async () => {
        started.push(i);
        await d.promise;
        return i;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    expect([gate.running, gate.waiting]).toEqual([2, 2]);
    await expect(gate.run(() => 99)).rejects.toBeInstanceOf(GateFullError);

    holds[1]?.resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    expect([gate.running, gate.waiting]).toEqual([2, 1]);
    for (const d of holds) d.resolve();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
    expect([gate.running, gate.waiting]).toEqual([0, 0]);
  });

  it('releases the slot when a task throws', async () => {
    const gate = new RenderGate(1, 0);
    await expect(gate.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(gate.running).toBe(0);
    expect(await gate.run(() => 'ok')).toBe('ok');
  });
});

describe('LruCache', () => {
  it('keeps the most recently used `max` entries', () => {
    const c = new LruCache<number>(2);
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1);
    c.set('c', 3);
    expect(c.get('b')).toBeUndefined();
    expect([c.get('a'), c.get('c'), c.size]).toEqual([1, 3, 2]);
    c.set('a', 4);
    expect(c.get('a')).toBe(4);
    c.clear();
    expect(c.size).toBe(0);
  });
});
