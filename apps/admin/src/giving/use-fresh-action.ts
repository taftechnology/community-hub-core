import { useState } from "react";

import type { Outcome } from "./api";

/** A request that spends the fresh second factor: it is sent, and sent once more if the check passes. */
export interface FreshAction {
  readonly reason: string;
  readonly send: () => Promise<Outcome<unknown>>;
  readonly done: (outcome: Outcome<unknown>) => void;
}

export function useFreshAction() {
  const [pending, setPending] = useState<FreshAction | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: FreshAction, retried: boolean): Promise<void> {
    setBusy(true);
    const outcome = await action.send();
    setBusy(false);
    if (outcome.kind === "failed" && outcome.status === 403 && outcome.error === "fresh_required") {
      if (retried) {
        action.done({ kind: "failed", status: 403, error: "fresh_required" });
      } else {
        setPending(action);
      }
      return;
    }
    action.done(outcome);
  }

  return {
    busy,
    pending,
    start: (action: FreshAction) => run(action, false),
    passed: () => {
      const action = pending;
      setPending(null);
      if (action !== null) {
        void run(action, true);
      }
    },
    cancel: () => {
      setPending(null);
    },
  };
}
