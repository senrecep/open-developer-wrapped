import type { Clock } from '@odw/provider-sdk';

/** Largest delay setTimeout honours; a longer one overflows and fires after 1 ms (TimeoutOverflowWarning). */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Wall clock with an abortable sleep. Delays beyond the timer limit are slept in chunks. An infinite delay never
 * resolves: it waits for the signal to abort (no timer is armed). NaN and negative delays sleep 0 ms.
 */
export const systemClock: Clock = {
  now: () => new Date(),
  sleep(ms, signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    const forever = ms === Number.POSITIVE_INFINITY;
    let left = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const arm = (): void => {
        const step = Math.min(left, MAX_TIMER_DELAY_MS);
        left -= step;
        timer = setTimeout(() => {
          if (left > 0) return arm();
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, step);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (!forever) arm();
    });
  },
};
