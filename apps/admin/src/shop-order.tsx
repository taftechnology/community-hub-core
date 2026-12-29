import {
  Alert,
  Button,
  DataTable,
  type DataTableColumn,
  DescriptionList,
  type DescriptionListItem,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { browserTimeZone } from "./bulletins-api";
import { usePeopleAccess } from "./people-access";
import { formatMoney } from "./membership-api";
import { focusSoon, wrap } from "./record-documents";
import { formatAdded } from "./records-api";
import { ScreenTitle } from "./screen-title";
import { MESSAGES } from "./shop-api";
import {
  AcceptDialog,
  DeleteDialog,
  heldLead,
  OfferRefundDialog,
  type OrderResult,
  RefundDialog,
  StatusDialog,
} from "./shop-order-dialogs";
import { BackToOrders, OrderNotFound } from "./shop-order-not-found";
import {
  CHECK_LABEL,
  ERASED,
  ORDER_GONE,
  ORDER_REFUSALS,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_TONES,
  ORDER_STATUSES,
  type OrderDetail,
  type OrderStatus,
  readOrder,
  resendOrderReceipt,
} from "./shop-orders-api";
import { useShopWrites } from "./shop-writes";

// One order: the buyer, what was ordered, the payment, its changes, and what may be done to it.

const LOAD_FAILED = "Couldn't load the order. Try again.";

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "not_found" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly order: OrderDetail;
      /** Why the order could not be read again, so that this may be out of date. */
      readonly stale: string | null;
    };

type Open =
  | { readonly kind: "status"; readonly to: OrderStatus }
  | { readonly kind: "refund" | "offer" | "accept" | "delete" };

export function ShopOrder({ slug, id }: { slug: string; id: string }) {
  const writes = useShopWrites();
  const { access } = usePeopleAccess();
  const navigate = useNavigate();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [open, setOpen] = useState<Open | null>(null);
  const [said, setSaid] = useState<OrderResult | null>(null);
  const saidAt = useRef<HTMLDivElement>(null);
  /** Where focus goes when a window closes: null is back to what opened it. */
  const after = useRef<HTMLElement | null>(null);
  /** The button that started what is open. It may be gone by the time the window closes. */
  const opener = useRef<Element | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const sending = useRef(false);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await readOrder(slug, id, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({ kind: "ready", order: outcome.data.order, stale: null });
        return;
      }
      if (outcome.kind === "failed" && outcome.status === 404) {
        setOpen(null);
        setLoad({ kind: "not_found" });
        return;
      }
      const message = outcome.kind === "unavailable" ? MESSAGES.offline : LOAD_FAILED;
      setLoad((now) =>
        now.kind === "ready" ? { ...now, stale: message } : { kind: "error", message },
      );
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, id, reloadKey]);

  function show(next: Open) {
    opener.current = document.activeElement;
    after.current = null;
    setSaid(null);
    setOpen(next);
  }

  /** What was answered is said at the top, which takes focus; the order is read again. */
  function answered(result: OrderResult) {
    after.current = saidAt.current;
    setSaid(result);
    setOpen(null);
    reload();
    focusSoon(saidAt);
  }

  function close() {
    if (opener.current?.isConnected !== true) {
      after.current = saidAt.current;
      focusSoon(saidAt);
    }
    setOpen(null);
  }

  if (load.kind !== "ready") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Order</ScreenTitle>
        {load.kind === "loading" ? (
          <div>
            <span className="sr-only">Loading the order</span>
            <Skeleton lines={6} />
          </div>
        ) : load.kind === "not_found" ? (
          <OrderNotFound />
        ) : (
          <>
            <Alert variant="destructive" className="flex flex-wrap items-center gap-2">
              <span className="mr-2">{load.message}</span>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setLoad({ kind: "loading" });
                  reload();
                }}
              >
                Retry
              </Button>
            </Alert>
            <BackToOrders />
          </>
        )}
      </div>
    );
  }

  const { order } = load;
  const zone = browserTimeZone();
  const { payment, actions } = order;
  const mayRefund = access.permissions["giving.refund"] === true;
  const offersRefund = actions.refund && mayRefund;

  async function sendReceipt() {
    if (sending.current || writes.writesOff) {
      return;
    }
    sending.current = true;
    setSaid(null);
    const outcome = await resendOrderReceipt(slug, order.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    sending.current = false;
    if (outcome.kind === "ok") {
      answered({ ok: true, message: `The receipt is waiting to be sent to ${order.email!}.` });
      return;
    }
    answered({
      ok: false,
      message:
        outcome.kind === "failed" && outcome.status === 404
          ? ORDER_GONE
          : ((outcome.kind === "failed" && outcome.error !== null
              ? ORDER_REFUSALS[outcome.error]
              : undefined) ?? writes.explain(outcome, "The receipt could not be sent. Try again.")),
    });
  }

  const action = (
    label: string,
    onClick: () => void,
    variant: "default" | "outline" | "destructive" = "outline",
  ) => (
    <Button
      type="button"
      variant={variant}
      disabled={writes.writesOff}
      focusableWhenDisabled
      onClick={onClick}
    >
      {label}
    </Button>
  );

  const buyer: DescriptionListItem[] = [
    { term: "Name", value: <span className={wrap}>{order.name ?? ERASED}</span> },
    ...(order.email === null
      ? []
      : [{ term: "Email", value: <span className={wrap}>{order.email}</span> }]),
    ...(order.phone === null
      ? []
      : [{ term: "Phone", value: <span className={wrap}>{order.phone}</span> }]),
    ...(order.note === null
      ? []
      : [{ term: "Note", value: <p className={`whitespace-pre-wrap ${wrap}`}>{order.note}</p> }]),
  ];

  const columns: DataTableColumn<OrderDetail["items"][number] & { key: string }>[] = [
    {
      key: "name",
      header: "Product",
      primary: true,
      render: (item) => (
        <span className={`flex flex-col ${wrap}`}>
          <span className={wrap}>{item.name}</span>
          {item.sku === null ? null : (
            <span className={`text-sm font-normal text-muted-foreground ${wrap}`}>{item.sku}</span>
          )}
          {order.gstIncluded && item.gstFree ? (
            <span className="text-sm font-normal text-muted-foreground">No GST</span>
          ) : null}
        </span>
      ),
    },
    {
      key: "price",
      header: "Price",
      render: (item) => <span className="whitespace-nowrap">{formatMoney(item.priceCents)}</span>,
    },
    { key: "quantity", header: "Quantity", render: (item) => <span>{item.quantity}</span> },
    {
      key: "amount",
      header: "Amount",
      render: (item) => (
        <span className="whitespace-nowrap">{formatMoney(item.priceCents * item.quantity)}</span>
      ),
    },
  ];
  const sum = order.items.reduce((total, item) => total + item.priceCents * item.quantity, 0);
  const whole = sum === order.totalCents;
  const totals: DescriptionListItem[] = [
    ...(whole
      ? [{ term: "Total", value: formatMoney(order.totalCents) }]
      : [
          { term: "Products", value: formatMoney(sum) },
          { term: "Amount paid", value: formatMoney(order.totalCents) },
        ]),
    ...(order.gstIncluded
      ? [
          {
            term: `GST included in the ${whole ? "total" : "amount paid"}`,
            value: formatMoney(order.gstCents),
          },
        ]
      : []),
  ];

  const receipt = order.receipt;
  const receiptWords =
    receipt.status === "sent"
      ? receipt.sentAt === null
        ? "Sent"
        : `Sent ${formatAdded(receipt.sentAt, zone)}`
      : receipt.status === "pending"
        ? "Waiting to be sent"
        : receipt.status === "failed"
          ? "Could not be sent"
          : "None";
  const money: DescriptionListItem[] = [
    { term: "Paid", value: formatAdded(order.paidAt, zone) },
    ...(payment === null
      ? []
      : [
          {
            term: "Amount taken",
            value: payment.takenCents === null ? "Not known" : formatMoney(payment.takenCents),
          },
          ...(payment.refundedCents > 0
            ? [{ term: "Refunded", value: formatMoney(payment.refundedCents) }]
            : []),
          ...(payment.pendingRefundCents !== null
            ? [{ term: "Refund waiting", value: formatMoney(payment.pendingRefundCents) }]
            : []),
          ...(payment.dispute === "none"
            ? []
            : [{ term: "Dispute", value: payment.dispute === "open" ? "Open" : "Lost" }]),
        ]),
    { term: "Receipt", value: receiptWords },
  ];

  const held =
    !order.needsCheck || payment === null
      ? null
      : payment.takenCents === null
        ? "The amount taken isn't known here, so this order can't be accepted. Refund it in Stripe."
        : `${heldLead(payment.takenCents, order.totalCents)}${
            order.name === null && order.email === null
              ? " This payment came after the buyer's details were erased. Find the payer in Stripe."
              : ""
          }`;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{`Order ${String(order.number)}`}</ScreenTitle>
      <BackToOrders />
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      <div ref={saidAt} tabIndex={-1}>
        <p role="status" aria-live="polite" className={`text-sm font-medium text-primary-ink `}>
          {said?.ok === true ? said.message : ""}
        </p>
        {said?.ok === false ? (
          <Alert variant="destructive" className={wrap}>
            {said.message}
          </Alert>
        ) : null}
      </div>
      {load.stale !== null ? (
        <Alert variant="destructive" className="flex flex-wrap items-center gap-2">
          <span className="mr-2">{load.stale} What is shown may be out of date.</span>
          <Button type="button" variant="outline" onClick={reload}>
            Retry
          </Button>
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {order.needsCheck ? (
          <StatusBadge tone="danger">{CHECK_LABEL}</StatusBadge>
        ) : (
          <StatusBadge tone={ORDER_STATUS_TONES[order.status]}>
            {ORDER_STATUS_LABELS[order.status]}
          </StatusBadge>
        )}
        {(payment?.refundedCents ?? 0) > 0 ? (
          <StatusBadge tone="neutral">Refund made</StatusBadge>
        ) : null}
        {payment !== null && payment.dispute !== "none" ? (
          <StatusBadge tone="danger">Disputed</StatusBadge>
        ) : null}
      </div>
      {held !== null ? (
        <Alert variant="warning" live="polite" className={wrap}>
          {held}
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {actions.accept
          ? action(
              "Accept the payment",
              () => {
                show({ kind: "accept" });
              },
              "default",
            )
          : null}
        {actions.changeStatus
          ? ORDER_STATUSES.filter((status) => status !== order.status).map((status) => (
              <span key={status} className="contents">
                {action(`Mark as ${ORDER_STATUS_LABELS[status].toLowerCase()}`, () => {
                  show({ kind: "status", to: status });
                })}
              </span>
            ))
          : null}
        {offersRefund
          ? action("Refund", () => {
              show({ kind: "refund" });
            })
          : null}
        {actions.delete
          ? action(
              "Delete order",
              () => {
                show({ kind: "delete" });
              },
              "destructive",
            )
          : null}
      </div>
      {!mayRefund && (payment?.refundableCents ?? 0) > 0 ? (
        <p className="text-sm text-muted-foreground">
          Someone who can refund gifts can refund this.
        </p>
      ) : null}
      <Panel title="Buyer">
        <DescriptionList items={buyer} />
        {order.personId === null ? null : (
          <Link
            className="justify-self-start text-sm text-primary-ink underline"
            to={`/contacts?person=${order.personId}`}
          >
            View contact
          </Link>
        )}
      </Panel>
      <Panel title="What was ordered">
        <DataTable
          aria-label="What was ordered"
          columns={columns}
          rows={order.items.map((item, index) => ({ ...item, key: String(index) }))}
          rowKey={(item) => item.key}
        />
        <DescriptionList items={totals} />
      </Panel>
      <Panel title="Payment">
        <DescriptionList items={money} />
        {actions.resendReceipt && order.email !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            {action("Send the receipt again", () => void sendReceipt())}
            <p className={`text-sm text-muted-foreground ${wrap}`}>It goes to {order.email}.</p>
          </div>
        ) : null}
      </Panel>
      <Panel title="Changes">
        {order.changes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes yet.</p>
        ) : (
          <ol aria-label="Changes" className="m-0 grid list-none gap-2 p-0">
            {order.changes.map((change, index) => (
              <li key={index} className={`text-sm ${wrap}`}>
                <span className="font-medium">{ORDER_STATUS_LABELS[change.status]}</span>, by{" "}
                {change.by === "system" ? "Stripe" : (change.byName ?? "A staff member")} ·{" "}
                {formatAdded(change.at, zone)}
                {change.emailRequested ? " · Email to the buyer asked for" : ""}
              </li>
            ))}
          </ol>
        )}
      </Panel>

      {open?.kind === "status" ? (
        <StatusDialog
          slug={slug}
          order={order}
          to={open.to}
          after={after}
          onClose={close}
          onStale={reload}
          onDone={(result) => {
            answered(result);
            // Cancelling refunds nothing, so Refund is offered next.
            if (
              result.ok &&
              open.to === "cancelled" &&
              offersRefund &&
              (payment?.refundableCents ?? 0) > 0
            ) {
              after.current = null;
              setOpen({ kind: "offer" });
            }
          }}
        />
      ) : null}
      {open?.kind === "offer" ? (
        <OfferRefundDialog
          order={order}
          after={after}
          onClose={close}
          onRefund={() => {
            setOpen({ kind: "refund" });
          }}
        />
      ) : null}
      {open?.kind === "refund" ? (
        <RefundDialog slug={slug} order={order} after={after} onClose={close} onDone={answered} />
      ) : null}
      {open?.kind === "accept" ? (
        <AcceptDialog slug={slug} order={order} after={after} onClose={close} onDone={answered} />
      ) : null}
      {open?.kind === "delete" ? (
        <DeleteDialog
          slug={slug}
          order={order}
          after={after}
          onClose={close}
          onDone={answered}
          onDeleted={() => {
            void navigate("/shop/orders", { state: { deleted: order.number } });
          }}
        />
      ) : null}
    </div>
  );
}
