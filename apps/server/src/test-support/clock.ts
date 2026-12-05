// Manual clock for the server tests: time moves only through `advance`, and `sleep` advances it at once (no timers).
import type { Clock } from '@odw/provider-sdk';

export type TestClock = Clock & { advance(ms: number): void };

export function createTestClock(startIso = '2026-06-01T00:00:00.000Z'): TestClock {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    sleep(ms, signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      t += Math.max(0, ms);
      return Promise.resolve();
    },
    advance(ms) {
      t += ms;
    },
  };
}
