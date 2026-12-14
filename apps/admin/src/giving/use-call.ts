import { useCallback, useEffect, useRef, useState } from "react";

import { call, type Outcome } from "./api";

export type CallState<T> =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number }
  | { readonly kind: "offline" };

/**
 * Reads one route when the screen opens and again when the request changes or `reload` is called.
 * An answer that was overtaken by a newer request (or that arrives after the screen is gone) is
 * dropped whole. A null body means "not yet": nothing is asked.
 */
export function useCall<T>(
  path: string,
  body: Record<string, unknown> | null,
  accept: (value: unknown) => value is T,
): { state: CallState<T>; reload: () => void } {
  const [state, setState] = useState<CallState<T>>({ kind: "loading" });
  const [tick, setTick] = useState(0);
  const generation = useRef(0);
  const key = JSON.stringify([path, body, tick]);
  const acceptRef = useRef(accept);
  acceptRef.current = accept;

  useEffect(() => {
    if (body === null) {
      return;
    }
    const mine = ++generation.current;
    setState({ kind: "loading" });
    void call(path, body, (value): value is T => acceptRef.current(value)).then(
      (outcome: Outcome<T>) => {
        if (generation.current !== mine) {
          return;
        }
        if (outcome.kind === "ok") {
          setState({ kind: "ok", data: outcome.data });
        } else if (outcome.kind === "unavailable") {
          setState({ kind: "offline" });
        } else {
          setState({ kind: "failed", status: outcome.status });
        }
      },
    );
    return () => {
      generation.current += 1;
    };
    // `key` carries the path, the body and the reload tick.
  }, [key]);

  const reload = useCallback(() => {
    setTick((value) => value + 1);
  }, []);
  return { state, reload };
}
