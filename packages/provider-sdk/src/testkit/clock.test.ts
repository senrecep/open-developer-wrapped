import { describe, expect, it } from 'vitest';
import { isAbortError } from '../abort.js';
import { createFakeClock, DEFAULT_FAKE_CLOCK_START } from './clock.js';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('createFakeClock', () => {
  it('starts at the default instant and never moves on its own', async () => {
    const clock = createFakeClock();
    expect(clock.now().toISOString()).toBe(DEFAULT_FAKE_CLOCK_START);
    await flush();
    expect(clock.now().toISOString()).toBe(DEFAULT_FAKE_CLOCK_START);
  });

  it('starts at a given instant and returns a fresh Date each time', () => {
    const clock = createFakeClock('2026-01-02T03:04:05.000Z');
    const a = clock.now();
    a.setTime(0);
    expect(clock.now().toISOString()).toBe('2026-01-02T03:04:05.000Z');
  });

  it('rejects an invalid start', () => {
    expect(() => createFakeClock('not a date')).toThrow(RangeError);
  });

  it('wakes sleepers in wake-up order, ties in call order', async () => {
    const clock = createFakeClock();
    const signal = new AbortController().signal;
    const order: string[] = [];
    void clock.sleep(300, signal).then(() => order.push('c300'));
    void clock.sleep(100, signal).then(() => order.push('a100'));
    void clock.sleep(100, signal).then(() => order.push('b100'));
    expect(clock.pending()).toBe(3);
    clock.advance(99);
    await flush();
    expect(order).toEqual([]);
    clock.advance(1);
    await flush();
    expect(order).toEqual(['a100', 'b100']);
    expect(clock.pending()).toBe(1);
    clock.advance(500);
    await flush();
    expect(order).toEqual(['a100', 'b100', 'c300']);
    expect(clock.pending()).toBe(0);
    expect(clock.now().getTime() - Date.parse(DEFAULT_FAKE_CLOCK_START)).toBe(600);
  });

  it('resolves a zero, negative or non-finite sleep at once', async () => {
    const clock = createFakeClock();
    const signal = new AbortController().signal;
    await clock.sleep(0, signal);
    await clock.sleep(-5, signal);
    await clock.sleep(Number.NaN, signal);
    expect(clock.pending()).toBe(0);
    expect(clock.now().toISOString()).toBe(DEFAULT_FAKE_CLOCK_START);
  });

  it('rejects with AbortError when aborted before or during the sleep', async () => {
    const clock = createFakeClock();
    const pre = new AbortController();
    pre.abort();
    await expect(clock.sleep(10, pre.signal)).rejects.toSatisfy(isAbortError);

    const ac = new AbortController();
    const p = clock.sleep(1000, ac.signal);
    expect(clock.pending()).toBe(1);
    ac.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
    expect(clock.pending()).toBe(0);
  });

  it('auto-advance moves time by the slept duration and resolves at once', async () => {
    const clock = createFakeClock('2026-03-01T00:00:00.000Z', { autoAdvance: true });
    const signal = new AbortController().signal;
    await clock.sleep(1500, signal);
    await clock.sleep(500, signal);
    expect(clock.now().toISOString()).toBe('2026-03-01T00:00:02.000Z');
    expect(clock.pending()).toBe(0);
    const pre = new AbortController();
    pre.abort();
    await expect(clock.sleep(10, pre.signal)).rejects.toSatisfy(isAbortError);
    expect(clock.now().toISOString()).toBe('2026-03-01T00:00:02.000Z');
  });

  it('rejects a negative or NaN advance', () => {
    const clock = createFakeClock();
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    clock.advance(0);
    expect(clock.now().toISOString()).toBe(DEFAULT_FAKE_CLOCK_START);
  });
});
