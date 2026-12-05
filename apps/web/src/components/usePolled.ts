import { useCallback, useEffect, useRef, useState } from "react";

/** Poll cadence of the connections and sync screens (§13, P2 plan: polling, not SSE). */
export const ACTIVE_POLL_MS = 2_000;
export const IDLE_POLL_MS = 15_000;

export type Polled<T> =
  | { status: "loading" }
  | { status: "error"; error: unknown }
  /** `refreshError` is set when the latest refresh failed; `value` is then the last good value. */
  | { status: "ok"; value: T; refreshError: unknown };

/**
 * Loads `fn` and then reloads it after `delayFor(value)` ms (`delayFor(null)` after a failure), until unmount or
 * until `deps` change. Unlike useAsync, a refresh keeps the previous value on screen, so forms, dialogs and device
 * codes rendered from it are not remounted. Requests never overlap; `reload()` refreshes immediately (or right after
 * the request in flight).
 */
export function usePolled<T>(fn: () => Promise<T>, delayFor: (value: T | null) => number, deps: readonly unknown[]): [Polled<T>, () => void] {
  const [state, setState] = useState<Polled<T>>({ status: "loading" });
  const fnRef = useRef(fn);
  const delayRef = useRef(delayFor);
  const reloadRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    fnRef.current = fn;
    delayRef.current = delayFor;
  });

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let again = false;

    const run = async (): Promise<void> => {
      if (!live) return;
      if (inFlight) {
        again = true;
        return;
      }
      clearTimeout(timer);
      inFlight = true;
      let delay: number;
      try {
        const value = await fnRef.current();
        if (!live) return;
        setState({ status: "ok", value, refreshError: undefined });
        delay = delayRef.current(value);
      } catch (error: unknown) {
        if (!live) return;
        setState((prev) => (prev.status === "ok" ? { ...prev, refreshError: error } : { status: "error", error }));
        delay = delayRef.current(null);
      } finally {
        inFlight = false;
      }
      if (!live) return;
      if (again) {
        again = false;
        void run();
        return;
      }
      timer = setTimeout(() => void run(), delay);
    };

    setState({ status: "loading" });
    reloadRef.current = () => void run();
    void run();
    return () => {
      live = false;
      clearTimeout(timer);
      reloadRef.current = () => undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const reload = useCallback(() => reloadRef.current(), []);
  return [state, reload];
}
