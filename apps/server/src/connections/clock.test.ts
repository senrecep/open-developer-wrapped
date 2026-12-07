// systemClock.sleep must never hand setTimeout a delay beyond 2^31-1 ms: Node clamps such a delay to 1 ms, which would
// turn a long rate-limit wait into a tight wake-up loop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_DELAY_MS, systemClock } from './clock.js';

describe('systemClock.sleep', () => {
  let delays: number[];

  beforeEach(() => {
    vi.useFakeTimers();
    const fake = globalThis.setTimeout;
    delays = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return fake(fn, ms);
    }) as typeof setTimeout);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('is the 32-bit signed timer limit', () => {
    expect(MAX_TIMER_DELAY_MS).toBe(2 ** 31 - 1);
  });

  it('sleeps 2.2e9 ms in chunks no timer can overflow, resolving only after the full delay', async () => {
    let done = false;
    const p = systemClock.sleep(2.2e9, new AbortController().signal).then(() => {
      done = true;
    });
    expect(delays).toEqual([MAX_TIMER_DELAY_MS]);
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
    expect(done).toBe(false);
    expect(delays).toEqual([MAX_TIMER_DELAY_MS, 2.2e9 - MAX_TIMER_DELAY_MS]);
    await vi.advanceTimersByTimeAsync(2.2e9 - MAX_TIMER_DELAY_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(delays.every((d) => d > 1 && d <= MAX_TIMER_DELAY_MS)).toBe(true);
  });

  it('still sleeps a short delay in one timer', async () => {
    const p = systemClock.sleep(500, new AbortController().signal);
    expect(delays).toEqual([500]);
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toBeUndefined();
  });

  it('aborts a long sleep in its second chunk', async () => {
    const ac = new AbortController();
    const p = systemClock.sleep(2.2e9, ac.signal);
    const settled = p.then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS + 10);
    const reason = new Error('stop');
    ac.abort(reason);
    expect(await settled).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an infinite delay arms no timer and settles only when the signal aborts', async () => {
    const ac = new AbortController();
    let state = 'pending';
    const p = systemClock.sleep(Number.POSITIVE_INFINITY, ac.signal).then(
      () => (state = 'resolved'),
      () => (state = 'rejected'),
    );
    expect(delays).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * MAX_TIMER_DELAY_MS);
    expect(state).toBe('pending');
    ac.abort(new Error('stop'));
    await p;
    expect(state).toBe('rejected');
  });

  it('treats NaN and negative delays as 0 ms', async () => {
    for (const ms of [Number.NaN, -5, Number.NEGATIVE_INFINITY]) {
      const p = systemClock.sleep(ms, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      await expect(p).resolves.toBeUndefined();
    }
  });

  it('rejects at once on an aborted signal', async () => {
    const ac = new AbortController();
    ac.abort(new Error('gone'));
    await expect(systemClock.sleep(10, ac.signal)).rejects.toThrow('gone');
    expect(delays).toEqual([]);
  });
});
