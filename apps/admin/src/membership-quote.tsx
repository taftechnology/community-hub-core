import type { MembershipsQuoteBody } from "@community-hub/contracts/memberships";
import { Alert, Button } from "@community-hub/ui";
import { useEffect, useState } from "react";

import { formatMoney, MESSAGES, quote, type Quote } from "./membership-api";
import { formatDueDate } from "./records-api";

// The price and dates saving would give, from the server. A quote belongs to what was asked: an
// answer for an earlier plan or date is never shown.

/** Where a refusal belongs: beside the plan, beside the start date, or beside the price. */
export type QuoteState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly quote: Quote }
  | {
      readonly kind: "refused";
      readonly field: "plan" | "startsOn" | "price";
      readonly message: string;
    };

const FAILED = "The price couldn't be worked out. Try again.";

export function useQuote(body: MembershipsQuoteBody | null) {
  const [attempt, setAttempt] = useState(0);
  const key = body === null ? null : `${String(attempt)}|${JSON.stringify(body)}`;
  const [answer, setAnswer] = useState<{ key: string; state: QuoteState } | null>(null);

  useEffect(() => {
    if (key === null || body === null) {
      return;
    }
    let current = true;
    void (async () => {
      const outcome = await quote(body, () => current);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setAnswer({ key, state: { kind: "ready", quote: outcome.data } });
        return;
      }
      const refused = (field: "plan" | "startsOn" | "price", message: string) => {
        setAnswer({ key, state: { kind: "refused", field, message } });
      };
      if (outcome.kind === "unavailable") {
        refused("price", MESSAGES.offline);
      } else if (outcome.status === 400) {
        // The plan is chosen from a list and the date from a picker: only the date can be too far.
        refused("startsOn", MESSAGES.tooFarAhead);
      } else if (outcome.error === "plan_unavailable") {
        refused("plan", MESSAGES.planUnavailable);
      } else if (outcome.error === "overlaps_term") {
        refused("startsOn", MESSAGES.overlaps);
      } else if (outcome.error === "term_not_started") {
        refused("startsOn", MESSAGES.termNotStarted);
      } else if (outcome.status === 404) {
        refused("price", MESSAGES.gone);
      } else {
        refused("price", FAILED);
      }
    })();
    return () => {
      current = false;
    };
    // The key holds everything the body does.
  }, [key]);

  const state: QuoteState =
    key === null
      ? { kind: "idle" }
      : answer !== null && answer.key === key
        ? answer.state
        : { kind: "loading" };
  return {
    state,
    retry: () => {
      setAttempt((value) => value + 1);
    },
  };
}

export const errorOf = (state: QuoteState, field: "plan" | "startsOn") =>
  state.kind === "refused" && state.field === field ? state.message : undefined;

/** The price and last day, before saving. */
export function QuoteSummary({
  state,
  onRetry,
}: {
  readonly state: QuoteState;
  readonly onRetry: () => void;
}) {
  return (
    <div className="grid gap-2">
      <p role="status" aria-live="polite" className="m-0 text-sm text-foreground">
        {state.kind === "loading" ? "Working out the price" : null}
        {state.kind === "ready"
          ? `Price ${formatMoney(state.quote.amountCents)}. Starts ${formatDueDate(state.quote.startsOn)}, ends ${formatDueDate(state.quote.endsOn)}. Renewal date ${formatDueDate(state.quote.renewalDate)}.`
          : null}
      </p>
      {state.kind === "refused" && state.field === "price" ? (
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{state.message}</span>
            <Button type="button" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          </div>
        </Alert>
      ) : null}
    </div>
  );
}
