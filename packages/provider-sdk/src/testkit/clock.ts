// Deterministic clock for tests. Never reads the wall clock and never uses real timers.
import { abortError } from '../abort.js';
import type { Clock } from '../infra.js';

export const DEFAULT_FAKE_CLOCK_START = '2026-06-01T00:00:00.000Z';

export interface FakeClockOptions {
  /** true: `sleep(ms)` moves time forward by `ms` and resolves at once (for adapter tests). Default false. */
  autoAdvance?: boolean;
}

export type FakeClock = Clock & {
  /** Moves time forward and resolves every sleeper whose wake-up time has been reached, in wake-up order. */
  advance(ms: number): void;
  /** Number of sleepers still waiting (manual mode). */
  pending(): number;
};

interface Sleeper {
  wakeAt: number;
  seq: number;
  resolve: () => void;
}

/** A clock starting at `startIso` (default 2026-06-01T00:00:00.000Z); time moves only via `advance` or auto-advance. */
export function createFakeClock(startIso: string = DEFAULT_FAKE_CLOCK_START, o: FakeClockOptions = {}): FakeClock {
  let t = Date.parse(startIso);
  if (!Number.isFinite(t)) throw new RangeError('invalid fake clock start');
  let seq = 0;
  let sleepers: Sleeper[] = [];

  function wake(): void {
    const due = sleepers.filter((s) => s.wakeAt <= t).sort((a, b) => a.wakeAt - b.wakeAt || a.seq - b.seq);
    sleepers = sleepers.filter((s) => s.wakeAt > t);
    for (const s of due) s.resolve();
  }

  return {
    now: () => new Date(t),
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      if (signal.aborted) return Promise.reject(abortError(signal));
      const wait = Math.max(0, Number.isFinite(ms) ? ms : 0);
      if (o.autoAdvance === true) {
        t += wait;
        wake();
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const sleeper: Sleeper = {
          wakeAt: t + wait,
          seq: seq++,
          resolve: () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
        };
        const onAbort = (): void => {
          sleepers = sleepers.filter((s) => s !== sleeper);
          reject(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        sleepers.push(sleeper);
        if (wait === 0) wake();
      });
    },
    advance(ms: number): void {
      if (!(ms >= 0)) throw new RangeError('advance needs a non-negative duration');
      t += ms;
      wake();
    },
    pending: () => sleepers.length,
  };
}
