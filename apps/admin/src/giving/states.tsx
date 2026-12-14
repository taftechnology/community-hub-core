import { Alert, Button, Skeleton } from "@community-hub/ui";

import { FreshCheck, useFreshCheckCalls } from "../fresh-check";
import { GIVING_MESSAGES } from "./api";
import type { CallState } from "./use-call";

export function LoadingBlock({ label }: { label: string }) {
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      <Skeleton />
    </div>
  );
}

/** What a failed read shows, with a way to try again. Null while loading or when it worked. */
export function LoadProblem({
  state,
  failedText,
  onRetry,
}: {
  state: CallState<unknown>;
  failedText: string;
  onRetry: () => void;
}) {
  if (state.kind !== "failed" && state.kind !== "offline") {
    return null;
  }
  const text =
    state.kind === "offline"
      ? GIVING_MESSAGES.offline
      : state.status === 403
        ? GIVING_MESSAGES.forbidden
        : failedText;
  return (
    <div className="flex flex-col items-start gap-3">
      <Alert variant="warning">{text}</Alert>
      <Button type="button" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** "Confirm it's you", as a role change asks it: the caller sends the request once more when it passes. */
export function FreshPrompt({
  reason,
  onPassed,
  onCancel,
}: {
  reason: string;
  onPassed: () => void;
  onCancel: () => void;
}) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={2}
      reason={reason}
      loading={calls.loading}
      hasApp={calls.hasApp}
      passkeyUsable={calls.passkeyUsable}
      onCode={async (code) => {
        const outcome = await calls.onCode(code);
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onPasskey={async () => {
        const outcome = await calls.onPasskey();
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onCancel={onCancel}
    />
  );
}
