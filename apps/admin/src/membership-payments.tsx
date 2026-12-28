import {
  Alert,
  Button,
  DescriptionList,
  type DescriptionListItem,
  Dialog,
  Field,
  Input,
  RadioCards,
} from "@community-hub/ui";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import type { Outcome } from "./giving/api";
import { FreshPrompt } from "./giving/states";
import { useFreshAction } from "./giving/use-fresh-action";
import {
  cancelRepeating,
  formatMoney,
  MESSAGES,
  parseMoney,
  refundPayment,
} from "./membership-api";
import { useMembershipWrites } from "./membership-writes";
import { formatAdded } from "./records-api";

// Giving money back and stopping a monthly payment. Both ask for the fresh second factor, in the
// same dialog.

const TEXT = {
  refundReason: "Do this before you refund a payment.",
  cancelReason: "Do this before you cancel monthly payments.",
  card: "The money goes back to the payer's card.",
  closes: "A full refund closes this request.",
  closesMonthly:
    "A full refund closes this request and stops its monthly payments if no member has them.",
  stays: "This doesn't end the membership.",
  goesOn: "Their monthly payments go on. To stop them, use Cancel monthly payments.",
  amount: "Enter an amount, such as 25 or 25.50.",
  refundFailed: "The refund did not go through. Try again.",
  refundUnsure:
    "We couldn't confirm the refund. Check what has been refunded before you try again.",
  cancel: "They stop at once. The member keeps the month they paid for.",
  cancelFailed: "The monthly payments could not be cancelled. Try again.",
  changed: "This has changed. The membership has been loaded again.",
} as const;

const CODE_WORDS: Readonly<Record<string, string>> = {
  recovery_session: "Sign in again with your authenticator before you do this.",
  fresh_required: "Confirm it's you again, then try once more.",
  amount_too_large: "That is more than can still be refunded.",
  already_refunded: "This payment has already been refunded in full.",
  refund_pending:
    "A refund of a different amount is still waiting to finish. Choose “All of what is left” to finish it.",
  not_refundable: "This payment can't be refunded.",
  payments_not_ready: "Your community's payment account isn't ready, so nothing was refunded.",
  provider_unavailable:
    "The payment provider did not answer, so the refund may or may not have gone through. Try the same refund again. It won't be made twice.",
};

/** What the screen does once the request has been answered, whatever the answer. */
export interface PaymentResult {
  readonly ok: boolean;
  readonly message: string;
}

/** A dialog whose one action may need "Confirm it's you" first. */
function FreshDialog({
  title,
  description,
  confirmLabel,
  cancelLabel,
  fresh,
  onConfirm,
  onClose,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly fresh: ReturnType<typeof useFreshAction>;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
  readonly children?: ReactNode;
}) {
  const writes = useMembershipWrites();
  const checking = fresh.pending !== null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !fresh.busy) {
          onClose();
        }
      }}
      title={title}
      {...(checking ? {} : { description })}
      {...(checking
        ? {}
        : {
            footer: (
              <>
                <Button type="button" variant="outline" disabled={fresh.busy} onClick={onClose}>
                  {cancelLabel}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={fresh.busy || writes.writesOff}
                  focusableWhenDisabled
                  onClick={onConfirm}
                >
                  {confirmLabel}
                </Button>
              </>
            ),
          })}
    >
      {fresh.pending === null ? (
        children
      ) : (
        <FreshPrompt
          reason={fresh.pending.reason}
          onPassed={fresh.passed}
          onCancel={fresh.cancel}
        />
      )}
    </Dialog>
  );
}

function useAlive() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

/** When a payment was made and what it took, where each is known. */
export function paymentItems(
  paidAt: string | null,
  takenCents: number | null,
  timeZone: string,
): DescriptionListItem[] {
  return [
    ...(paidAt === null ? [] : [{ term: "Paid", value: formatAdded(paidAt, timeZone) }]),
    ...(takenCents === null ? [] : [{ term: "Amount taken", value: formatMoney(takenCents) }]),
  ];
}

export interface RefundTarget {
  /** Which payment this is, shown above the choice: the list behind the dialog is covered. */
  readonly about: DescriptionListItem[];
  /** The request's id. */
  readonly requestId: string;
  readonly refundableCents: number;
  /** A held request, not yet a term: whether it pays every month. Absent for a term. */
  readonly request?: { readonly repeats: boolean };
  /** A term's member has a monthly payment that isn't cancelled or being cancelled. */
  readonly paysMonthly?: boolean;
}

export function RefundDialog({
  slug,
  target,
  onClose,
  onDone,
}: {
  readonly slug: string;
  readonly target: RefundTarget;
  readonly onClose: () => void;
  readonly onDone: (result: PaymentResult & { readonly whole: boolean }) => void;
}) {
  const writes = useMembershipWrites();
  const fresh = useFreshAction();
  const alive = useAlive();
  const name = useId();
  const [how, setHow] = useState<"all" | "part">("all");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  function answered(outcome: Outcome<unknown>) {
    if (!alive.current) {
      return;
    }
    if (outcome.kind === "ok") {
      const data = outcome.data as { refundedCents: number; status: string };
      const whole = data.status === "refunded";
      onDone({
        ok: true,
        whole,
        message: whole
          ? `Refunded. ${formatMoney(data.refundedCents)} has gone back.`
          : `Refunded. ${formatMoney(data.refundedCents)} of this payment has gone back so far.`,
      });
      return;
    }
    let message: string;
    if (outcome.kind === "unavailable") {
      message = TEXT.refundUnsure;
    } else if (outcome.status === 402) {
      message = writes.explain(outcome, TEXT.refundFailed);
    } else if (outcome.status === 404) {
      message = target.request === undefined ? TEXT.changed : MESSAGES.requestChanged;
    } else if (outcome.error !== null && CODE_WORDS[outcome.error] !== undefined) {
      message = CODE_WORDS[outcome.error] as string;
    } else {
      message = writes.explain(outcome, TEXT.refundFailed);
    }
    onDone({ ok: false, whole: false, message });
  }

  function send() {
    if (fresh.busy || writes.writesOff) {
      return;
    }
    let cents: number | null = null;
    if (how === "part") {
      cents = parseMoney(amount);
      const wrong =
        cents === null || cents < 1
          ? TEXT.amount
          : cents > target.refundableCents
            ? `You can refund up to ${formatMoney(target.refundableCents)}.`
            : null;
      setError(wrong);
      if (wrong !== null) {
        input.current?.focus();
        return;
      }
    }
    void fresh.start({
      reason: TEXT.refundReason,
      send: () => refundPayment(slug, target.requestId, cents),
      done: answered,
    });
  }

  const effect =
    target.request === undefined
      ? target.paysMonthly === true
        ? `${TEXT.stays} ${TEXT.goesOn}`
        : TEXT.stays
      : target.request.repeats
        ? TEXT.closesMonthly
        : TEXT.closes;

  return (
    <FreshDialog
      title="Refund payment"
      description={`${TEXT.card} ${effect}`}
      confirmLabel="Refund"
      cancelLabel="Cancel"
      fresh={fresh}
      onConfirm={send}
      onClose={onClose}
    >
      <DescriptionList items={target.about} />
      <RadioCards
        legend="How much to refund"
        name={name}
        value={how}
        onChange={(value) => {
          setHow(value === "part" ? "part" : "all");
          setError(null);
        }}
        options={[
          { value: "all", label: `All of what is left, ${formatMoney(target.refundableCents)}` },
          { value: "part", label: "Part of it" },
        ]}
      />
      {how === "part" ? (
        <Field label="Amount to refund in A$" {...(error !== null ? { error } : {})}>
          <Input
            ref={input}
            value={amount}
            inputMode="decimal"
            autoComplete="off"
            onChange={(event) => {
              setAmount(event.target.value);
              setError(null);
            }}
          />
        </Field>
      ) : null}
    </FreshDialog>
  );
}

export function CancelMonthlyDialog({
  slug,
  membershipId,
  onClose,
  onDone,
}: {
  readonly slug: string;
  readonly membershipId: string;
  readonly onClose: () => void;
  readonly onDone: (result: PaymentResult) => void;
}) {
  const writes = useMembershipWrites();
  const fresh = useFreshAction();
  const alive = useAlive();
  const [problem, setProblem] = useState<string | null>(null);

  function answered(outcome: Outcome<unknown>) {
    if (!alive.current) {
      return;
    }
    if (outcome.kind === "ok") {
      onDone({ ok: true, message: "Monthly payments cancelled." });
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 404) {
      onDone({ ok: false, message: TEXT.changed });
      return;
    }
    const words =
      outcome.kind === "failed" && outcome.status === 502
        ? MESSAGES.stopUnconfirmed
        : outcome.kind === "failed" && outcome.status === 402
          ? writes.explain(outcome, TEXT.cancelFailed)
          : outcome.kind === "failed" && outcome.error === "payments_not_ready"
            ? "Your community's payment account isn't ready, so nothing was changed."
            : ((outcome.kind === "failed" && outcome.error !== null
                ? CODE_WORDS[outcome.error]
                : undefined) ?? writes.explain(outcome, TEXT.cancelFailed));
    setProblem(words);
  }

  return (
    <FreshDialog
      title="Cancel monthly payments?"
      description={TEXT.cancel}
      confirmLabel="Cancel monthly payments"
      cancelLabel="Keep them"
      fresh={fresh}
      onConfirm={() => {
        if (fresh.busy || writes.writesOff) {
          return;
        }
        setProblem(null);
        void fresh.start({
          reason: TEXT.cancelReason,
          send: () => cancelRepeating(slug, membershipId),
          done: answered,
        });
      }}
      onClose={onClose}
    >
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          {problem}
        </Alert>
      ) : null}
    </FreshDialog>
  );
}
