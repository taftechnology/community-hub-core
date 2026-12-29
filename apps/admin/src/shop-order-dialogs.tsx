import { composeStatusEmail } from "@community-hub/commerce/emails";
import { Alert, Button, Checkbox, Dialog, Field, Input, RadioCards } from "@community-hub/ui";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";

import { useCommunity } from "./community";
import type { Outcome } from "./events-api";
import { FreshPrompt } from "./giving/states";
import { useFreshAction } from "./giving/use-fresh-action";
import { formatMoney, parseMoney } from "./membership-api";
import { focusSoon, wrap } from "./record-documents";
import { readSettings } from "./shop-api";
import {
  acceptOrder,
  changeStatus,
  deleteOrder,
  DELETE_REFUSALS,
  ORDER_GONE,
  ORDER_REFUSALS,
  ORDER_STATUS_LABELS,
  type OrderDetail,
  type OrderStatus,
  refundOrder,
} from "./shop-orders-api";
import { useShopWrites } from "./shop-writes";

// The windows of one order: its status, the refund, accepting a held payment and deleting.

/** What the page does once a window's request has been answered, whatever the answer. */
export interface OrderResult {
  readonly ok: boolean;
  readonly message: string;
}

interface Shared {
  readonly slug: string;
  readonly order: OrderDetail;
  /** Where focus goes when the window closes, if not back to what opened it. */
  readonly after: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
  readonly onDone: (result: OrderResult) => void;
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

/** A window with one action. It can't be left while the action is on its way. */
function OrderWindow({
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy,
  off = false,
  after,
  onConfirm,
  onClose,
  bare = false,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly danger?: boolean;
  readonly busy: boolean;
  readonly off?: boolean;
  readonly after: RefObject<HTMLElement | null>;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
  /** Only the body: no words or buttons of the window's own. */
  readonly bare?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose();
        }
      }}
      title={title}
      finalFocus={() => after.current ?? true}
      {...(bare || description === undefined ? {} : { description })}
      {...(bare
        ? {}
        : {
            footer: (
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                  {cancelLabel}
                </Button>
                <Button
                  type="button"
                  variant={danger ? "destructive" : "default"}
                  disabled={busy || off}
                  focusableWhenDisabled
                  onClick={onConfirm}
                >
                  {confirmLabel}
                </Button>
              </>
            ),
          })}
    >
      {children}
    </Dialog>
  );
}

/**
 * The very words of the email, from the module that sends it, so that the two can't drift apart.
 * The admin can't know whether a reply reaches the parish, so that line is left to the sender.
 */
function EmailPreview({
  slug,
  number,
  kind,
}: {
  readonly slug: string;
  readonly number: number;
  readonly kind: Exclude<OrderStatus, "new">;
}) {
  const { communities } = useCommunity();
  const alive = useAlive();
  const [pickup, setPickup] = useState<{ text: string | null } | "failed" | null>(
    kind === "ready" ? null : { text: null },
  );

  useEffect(() => {
    if (kind !== "ready") {
      return;
    }
    void (async () => {
      const outcome = await readSettings(slug, () => alive.current);
      if (outcome.kind === "ok") {
        setPickup({ text: outcome.data.pickupText });
      } else if (outcome.kind !== "stale") {
        setPickup("failed");
      }
    })();
  }, [slug, kind, alive]);

  if (pickup === null) {
    return <p className="text-sm text-muted-foreground">Loading the email's words…</p>;
  }
  if (pickup === "failed") {
    return <p className="text-sm">The email's words couldn't be loaded.</p>;
  }
  const words = composeStatusEmail({
    kind,
    number,
    communityName: communities.find((community) => community.slug === slug)?.label ?? slug,
    pickupText: pickup.text,
    canReply: null,
  });
  return (
    <div className={`rounded-lg border border-border bg-muted p-3 text-sm ${wrap}`}>
      <p className="mb-2 font-semibold">{words.subject}</p>
      <p data-testid="email-text" className="whitespace-pre-wrap">
        {words.text}
      </p>
      {kind === "cancelled" ? (
        <p className="mt-2 text-muted-foreground">The email also says how to ask a question.</p>
      ) : null}
    </div>
  );
}

export function StatusDialog({
  slug,
  order,
  to,
  after,
  onClose,
  onDone,
  onStale,
}: Shared & {
  readonly to: OrderStatus;
  /** Somebody else changed the order: it is read again, and the window stays. */
  readonly onStale: () => void;
}) {
  const writes = useShopWrites();
  const alive = useAlive();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const said = useRef<HTMLDivElement>(null);
  const label = ORDER_STATUS_LABELS[to];
  const emailKind = to === "new" || order.email === null ? null : to;

  async function send() {
    if (inFlight.current || writes.writesOff) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    const outcome = await changeStatus(
      {
        communitySlug: slug,
        id: order.id,
        version: order.version,
        status: to,
        emailBuyer: emailKind !== null && tick,
      },
      () => alive.current,
    );
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(false);
    if (outcome.kind === "ok") {
      const email =
        outcome.data.email === "queued"
          ? " The buyer will be emailed."
          : outcome.data.email === "no_address"
            ? " The buyer has no email address, so no email goes."
            : "";
      onDone({ ok: true, message: `Order ${String(order.number)} is now ${label}.${email}` });
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 404) {
      onDone({ ok: false, message: ORDER_GONE });
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "needs_checking") {
      onDone({ ok: false, message: ORDER_REFUSALS.needs_checking! });
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "conflict") {
      setProblem(
        "Someone else changed this order. It has been loaded again. Check it, then try again.",
      );
      onStale();
    } else {
      setProblem(writes.explain(outcome, "The status could not be changed. Try again."));
    }
    focusSoon(said);
  }

  return (
    <OrderWindow
      title={`Mark order ${String(order.number)} as ${label}?`}
      confirmLabel={`Mark as ${label.toLowerCase()}`}
      cancelLabel="Keep as it is"
      busy={busy}
      off={writes.writesOff}
      after={after}
      onConfirm={() => void send()}
      onClose={onClose}
    >
      <div ref={said} tabIndex={-1}>
        {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      </div>
      {to === "cancelled" ? (
        <p className="text-sm font-medium">Cancelling refunds nothing.</p>
      ) : null}
      {to === "new" ? (
        <p className="text-sm">The buyer isn't emailed.</p>
      ) : emailKind === null ? (
        <p className="text-sm">This order has no email address, so the buyer can't be emailed.</p>
      ) : (
        <>
          <Checkbox
            label="Email the buyer"
            checked={tick}
            onChange={(event) => {
              setTick(event.target.checked);
            }}
          />
          {tick ? (
            <EmailPreview slug={slug} number={order.number} kind={emailKind} />
          ) : (
            <p className="text-sm">The buyer won't be emailed.</p>
          )}
        </>
      )}
    </OrderWindow>
  );
}

const REFUND_WORDS: Readonly<Record<string, string>> = {
  recovery_session: "Sign in again with your authenticator before you do this.",
  fresh_required: "Confirm it's you again, then try once more.",
  amount_too_large: "That is more than can still be refunded.",
  already_refunded: "This payment has already been refunded in full.",
  refund_pending:
    "A refund of a different amount is still waiting to finish. Check it, then try again.",
  not_refundable: "This payment can't be refunded.",
  payments_not_ready: "Your community's payment account isn't ready, so nothing was refunded.",
  provider_unavailable:
    "The payment provider did not answer, so the refund may or may not have gone through. Try the same refund again. It won't be made twice.",
};

/** As Membership's refund window: whole or part, after the fresh second factor. */
export function RefundDialog({ slug, order, after, onClose, onDone }: Shared) {
  const writes = useShopWrites();
  const fresh = useFreshAction();
  const alive = useAlive();
  const inFlight = useRef(false);
  const name = useId();
  const [how, setHow] = useState<"all" | "part">("all");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const refundable = order.payment?.refundableCents ?? 0;
  const pending = order.payment?.pendingRefundCents ?? null;

  function send() {
    if (inFlight.current || fresh.busy || writes.writesOff) {
      return;
    }
    // A refund that is still waiting is finished for its own amount before any other.
    let cents: number | null = pending;
    if (pending === null && how === "part") {
      cents = parseMoney(amount);
      const wrong =
        cents === null || cents < 1
          ? "Enter an amount, such as 25 or 25.50."
          : cents > refundable
            ? `You can refund up to ${formatMoney(refundable)}.`
            : null;
      setError(wrong);
      if (wrong !== null) {
        input.current?.focus();
        return;
      }
    }
    inFlight.current = true;
    void fresh.start({
      reason: "Do this before you refund a payment.",
      send: () => refundOrder(slug, order.id, cents),
      done: (outcome) => {
        inFlight.current = false;
        answered(outcome as Outcome<unknown>);
      },
    });
  }

  function answered(outcome: Outcome<unknown>) {
    if (!alive.current || outcome.kind === "stale") {
      return;
    }
    if (outcome.kind === "ok") {
      const data = outcome.data as { refundedCents: number; status: string };
      onDone({
        ok: true,
        message:
          data.status === "refunded"
            ? `Refunded. ${formatMoney(data.refundedCents)} has gone back.`
            : `Refunded. ${formatMoney(data.refundedCents)} of this payment has gone back so far.`,
      });
      return;
    }
    const known =
      outcome.kind === "failed" && outcome.error !== null ? REFUND_WORDS[outcome.error] : undefined;
    onDone({
      ok: false,
      message:
        outcome.kind === "unavailable"
          ? "We couldn't confirm the refund. Check what has been refunded before you try again."
          : outcome.status === 404
            ? "This order has changed. It has been loaded again."
            : (known ?? writes.explain(outcome, "The refund did not go through. Try again.")),
    });
  }

  return (
    <OrderWindow
      title={`Refund order ${String(order.number)}`}
      description="The money goes back to the payer's card."
      confirmLabel={pending === null ? "Refund" : "Finish the refund"}
      cancelLabel="Cancel"
      danger
      busy={fresh.busy}
      off={writes.writesOff}
      bare={fresh.pending !== null}
      after={after}
      onConfirm={send}
      onClose={() => {
        inFlight.current = false;
        onClose();
      }}
    >
      {fresh.pending !== null ? (
        <FreshPrompt
          reason={fresh.pending.reason}
          onPassed={fresh.passed}
          onCancel={() => {
            inFlight.current = false;
            fresh.cancel();
          }}
        />
      ) : pending !== null ? (
        <p className="text-sm">A refund of {formatMoney(pending)} is still waiting to finish.</p>
      ) : (
        <>
          <RadioCards
            legend="How much to refund"
            name={name}
            value={how}
            onChange={(value) => {
              setHow(value === "part" ? "part" : "all");
              setError(null);
            }}
            options={[
              { value: "all", label: `All of what is left, ${formatMoney(refundable)}` },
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
        </>
      )}
    </OrderWindow>
  );
}

/** Cancelling refunds nothing, so Refund is offered next. */
export function OfferRefundDialog({
  order,
  after,
  onClose,
  onRefund,
}: Pick<Shared, "order" | "after" | "onClose"> & { readonly onRefund: () => void }) {
  return (
    <OrderWindow
      title={`Refund order ${String(order.number)} now?`}
      description={`Nothing has been refunded by cancelling. ${formatMoney(order.payment?.refundableCents ?? 0)} can still be refunded.`}
      confirmLabel="Refund"
      cancelLabel="Not now"
      busy={false}
      after={after}
      onConfirm={onRefund}
      onClose={onClose}
    />
  );
}

/** The amount taken against what the order asked, in the same words on the page and the window. */
export function heldLead(takenCents: number, askedCents: number): string {
  return takenCents === askedCents
    ? `The amount taken, ${formatMoney(takenCents)}, is what the order asked.`
    : `${formatMoney(takenCents)} was taken, and the order asked for ${formatMoney(askedCents)}.`;
}

/** A window whose one request either succeeds, is refused for a known reason, or may be tried again. */
function useOneRequest(
  refusals: Readonly<Record<string, string>>,
  failed: string,
  onDone: (result: OrderResult) => void,
) {
  const writes = useShopWrites();
  const alive = useAlive();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const said = useRef<HTMLDivElement>(null);

  async function run(
    send: (isCurrent: () => boolean) => Promise<Outcome<unknown>>,
    done: () => void,
  ) {
    if (inFlight.current || writes.writesOff) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    const outcome = await send(() => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(false);
    if (outcome.kind === "ok") {
      done();
      return;
    }
    const refusal =
      outcome.kind !== "failed"
        ? undefined
        : outcome.status === 404
          ? ORDER_GONE
          : outcome.error === null
            ? undefined
            : refusals[outcome.error];
    if (refusal !== undefined) {
      onDone({ ok: false, message: refusal });
      return;
    }
    setProblem(writes.explain(outcome, failed));
    focusSoon(said);
  }

  return {
    busy,
    off: writes.writesOff,
    run,
    problem: (
      <div ref={said} tabIndex={-1}>
        {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      </div>
    ),
  };
}

export function AcceptDialog({ slug, order, after, onClose, onDone }: Shared) {
  const request = useOneRequest(
    ORDER_REFUSALS,
    "The payment could not be accepted. Try again.",
    onDone,
  );
  const taken = order.payment?.takenCents ?? 0;
  const becomes = `Accepting makes it a New order${taken === order.totalCents ? "" : ` for ${formatMoney(taken)}`}`;
  const receipt =
    order.email === null
      ? ". No receipt is sent, as the buyer's email is gone."
      : ", and the buyer gets the receipt.";
  return (
    <OrderWindow
      title={`Accept the payment for order ${String(order.number)}?`}
      description={`${heldLead(taken, order.totalCents)} ${becomes}${receipt}`}
      confirmLabel="Accept"
      cancelLabel="Not now"
      busy={request.busy}
      off={request.off}
      after={after}
      onConfirm={() =>
        void request.run(
          (isCurrent) => acceptOrder(slug, order.id, isCurrent),
          () => {
            onDone({
              ok: true,
              message: `Order ${String(order.number)} was accepted. It is now a New order.`,
            });
          },
        )
      }
      onClose={onClose}
    >
      {request.problem}
    </OrderWindow>
  );
}

export function DeleteDialog({
  slug,
  order,
  after,
  onClose,
  onDone,
  onDeleted,
}: Shared & { readonly onDeleted: () => void }) {
  const request = useOneRequest(
    DELETE_REFUSALS,
    "The order could not be deleted. Try again.",
    onDone,
  );
  return (
    <OrderWindow
      title={`Delete order ${String(order.number)}?`}
      description="It leaves every screen, and its phone number and note are erased. The buyer's name and email, the products and the payment are kept as a record for 7 years. This can't be undone."
      confirmLabel="Delete order"
      cancelLabel="Keep it"
      danger
      busy={request.busy}
      off={request.off}
      after={after}
      onConfirm={() =>
        void request.run((isCurrent) => deleteOrder(slug, order.id, isCurrent), onDeleted)
      }
      onClose={onClose}
    >
      {request.problem}
    </OrderWindow>
  );
}
