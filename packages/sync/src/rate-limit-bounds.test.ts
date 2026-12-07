// A provider can hint arbitrarily long rate-limit waits; the engine parks the job for at most two hours, never burns
// an attempt doing so, and never arms a timer beyond the 32-bit setTimeout limit (which would fire after 1 ms).
import { ProviderFailure, type ProviderError } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ATTEMPTS } from './engine.js';
import { createHarness, type Harness } from './test-support/harness.js';

let h: Harness;
afterEach(() => h.close());

const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CAP = 2 * HOUR;
const MAX_TIMER = 2 ** 31 - 1;
const tick = () => new Promise<void>((r) => setImmediate(r));
const q = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).get(...p) as T;

/** Records every delay the engine hands to clock.sleep. */
function recordSleeps(x: Harness): number[] {
  const delays: number[] = [];
  const sleep = x.clock.sleep.bind(x.clock);
  x.clock.sleep = (ms, signal) => {
    delays.push(ms);
    return sleep(ms, signal);
  };
  return delays;
}

describe('rate-limit waits are bounded', () => {
  it.each<[string, ProviderError]>([
    ['Retry-After of about 23 days', { kind: 'RateLimited', scope: 'unknown', retryAfterMs: 2_000_000_000 }],
    ['Retry-After past the 32-bit timer limit', { kind: 'RateLimited', scope: 'unknown', retryAfterMs: 2.2e9 }],
    ['reset 30 days ahead', { kind: 'RateLimited', scope: 'primary', resetAt: new Date(T0 + 30 * DAY).toISOString() as never }],
  ])('parks the job for at most two hours: %s', async (_name, error) => {
    h = createHarness();
    h.addConnection('k1');
    let calls = 0;
    h.script.beforeViewer = () => {
      calls++;
      if (calls === 1) throw new ProviderFailure(error);
    };
    const delays = recordSleeps(h);
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    const v = e.view({ connectionId: 'k1' });
    expect(v.jobs[0]).toMatchObject({ state: 'waiting', attempt: 0, lastErrorCode: 'rate_limited' });
    expect(Date.parse(v.runs[0]?.waitingUntil ?? '')).toBe(T0 + CAP);
    expect(Math.max(...delays)).toBeLessThanOrEqual(CAP);
    h.clock.advance(CAP);
    await tick();
    await e.settled();
    expect(e.view({ connectionId: 'k1' }).runs[0]?.outcome).toBe('ok');
    await e.stop();
  });

  it(`keeps the attempt and never fails a job parked more than ${MAX_ATTEMPTS} times`, async () => {
    h = createHarness();
    h.addConnection('k1');
    const parks = MAX_ATTEMPTS + 3;
    let calls = 0;
    h.script.beforeViewer = () => {
      calls++;
      if (calls <= parks) throw new ProviderFailure({ kind: 'RateLimited', scope: 'unknown', retryAfterMs: 30 * DAY });
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    for (let i = 0; i < parks; i++) {
      await e.settled();
      const job = e.view({ connectionId: 'k1' }).jobs[0];
      expect(job).toMatchObject({ state: 'waiting', attempt: 0, lastErrorCode: 'rate_limited' });
      h.clock.advance(CAP);
      await tick();
    }
    await e.settled();
    expect(calls).toBe(parks + 1);
    expect(q<{ n: number }>(h, "SELECT COUNT(*) AS n FROM sync_job WHERE state = 'failed'").n).toBe(0);
    expect(e.view({ connectionId: 'k1' }).runs[0]?.outcome).toBe('ok');
    await e.stop();
  });

  it('never arms the pump timer beyond the 32-bit setTimeout limit', async () => {
    h = createHarness();
    h.addConnection('k1');
    const delays = recordSleeps(h);
    const e = h.newEngine();
    e.requestSync('k1', 'manual');
    // A run_after written by an older build (or by hand) far beyond the timer limit.
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'waiting', run_after = ?").run(new Date(T0 + 2.2e9).toISOString());
    e.start();
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBe(MAX_TIMER);
    // Waking at the clamp re-arms for the remainder instead of firing a 1 ms loop.
    h.clock.advance(MAX_TIMER);
    await tick();
    expect(delays).toHaveLength(2);
    expect(delays[1]).toBe(2.2e9 - MAX_TIMER);
    expect(delays.every((d) => d > 1 && d <= MAX_TIMER)).toBe(true);
    await e.stop();
  });
});
