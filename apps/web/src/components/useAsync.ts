import { useEffect, useState } from "react";

export type Async<T> = { status: "loading" } | { status: "ok"; value: T } | { status: "error"; error: unknown };

export function useAsync<T>(fn: () => Promise<T>, deps: readonly unknown[]): Async<T> {
  const [state, setState] = useState<Async<T>>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    fn().then(
      (value) => live && setState({ status: "ok", value }),
      (error: unknown) => live && setState({ status: "error", error }),
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}
