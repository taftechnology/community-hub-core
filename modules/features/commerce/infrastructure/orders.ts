// Orders as staff see and move them. An order that was never paid, and a deleted one, is never
// listed, read or changed. Every query names the organisation and community. No error carries a
// name, an email, a phone, a note or an amount.
//
// Locks: the payment, then the order, as Stripe's events take them (order-money.ts).

import { newId, type AppTransaction } from "@community-hub/db";
import {
  lockOrderPaymentIn,
  readOrderPaymentsIn,
  settleReviewedOrderPaymentIn,
  type OrderPaymentMoney,
} from "@community-hub/giving";
import { normaliseEmail, PeopleError, visiblePersonIds } from "@community-hub/people";

import { ORDER_LABELS } from "../domain/checkout.js";
import { CommerceError } from "../domain/error.js";
import { scaledGstCents } from "../domain/totals.js";
import type { OrderEmailKind, OrderState, OrderStatus, SendStatus } from "../domain/values.js";
import { COMMERCE_AUDIT } from "./audit.js";
import type { ShopSealer, ShopSealSession } from "./checkout.js";
import { isUuid } from "./ids.js";
import { audit } from "./record.js";

export const ORDER_PAGE = 25;

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface OrderListRow {
  readonly id: string;
  readonly number: number;
  /** Null when the buyer's details are gone. */
  readonly name: string | null;
  readonly paidAt: Date;
  readonly itemCount: number;
  readonly totalCents: number;
  readonly status: OrderStatus;
  /** It waits on "Check the payment". */
  readonly needsCheck: boolean;
  readonly refunded: boolean;
  readonly disputed: boolean;
}

export interface OrderPage {
  readonly orders: readonly OrderListRow[];
  readonly nextCursor: string | null;
  /** Of the placed orders that are not deleted, whatever the search; and how many need a check. */
  readonly cards: {
    readonly new: number;
    readonly ready: number;
    readonly completed: number;
    readonly cancelled: number;
    readonly needsCheck: number;
  };
}

export interface OrderDetail {
  readonly id: string;
  readonly version: number;
  readonly number: number;
  readonly status: OrderStatus;
  readonly needsCheck: boolean;
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly note: string | null;
  /** The buyer's contact, while it is a visible adult. */
  readonly personId: string | null;
  readonly paidAt: Date;
  readonly items: {
    readonly name: string;
    readonly sku: string | null;
    readonly priceCents: number;
    readonly quantity: number;
    readonly gstFree: boolean;
  }[];
  readonly totalCents: number;
  readonly gstCents: number;
  readonly gstIncluded: boolean;
  readonly payment: OrderPaymentMoney | null;
  readonly dispute: "none" | "open" | "lost";
  readonly receipt: { readonly status: SendStatus | null; readonly sentAt: Date | null };
  readonly changes: {
    readonly status: OrderStatus;
    readonly changedBy: string | null;
    readonly changedAt: Date;
    readonly emailRequested: boolean;
  }[];
  /** What may be done now, before the caller's own permissions. */
  readonly actions: {
    readonly changeStatus: boolean;
    readonly accept: boolean;
    readonly refund: boolean;
    readonly delete: boolean;
    readonly resendReceipt: boolean;
  };
}

const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([0-9a-f-]{36})$/;
/** At most the largest number an order can have. */
const NUMBER_RE = /^#?(\d{1,9})$/;

function cursorOf(cursor: string | undefined): { at: string; id: string } | null {
  if (cursor === undefined) {
    return null;
  }
  const [, at, id] = CURSOR_RE.exec(cursor) ?? [];
  if (at === undefined || !isUuid(id) || Number.isNaN(Date.parse(at))) {
    throw new CommerceError("invalid_input");
  }
  return { at, id };
}

/** The buyer's sealed values of one order, or null for each that is gone. */
async function opener(session: ShopSealSession | null) {
  return async (label: string, rowId: string, bytes: Uint8Array | null): Promise<string | null> => {
    if (bytes === null) {
      return null;
    }
    if (session === null) {
      throw new CommerceError("unavailable");
    }
    return session.open({ label, rowId, bytes: new Uint8Array(bytes) });
  };
}

/**
 * What the search asks for: an order number, a whole email's blind index, or nothing that can be
 * found. Names are sealed, so a part of one finds nothing.
 */
async function searchOf(
  tx: AppTransaction,
  sealer: ShopSealer,
  search: string,
): Promise<{ number: number | null; emailBidx: Uint8Array | null } | null> {
  const digits = NUMBER_RE.exec(search)?.[1];
  if (digits !== undefined) {
    return { number: Number(digits), emailBidx: null };
  }
  let email: string;
  try {
    email = normaliseEmail(search);
  } catch (error) {
    if (error instanceof PeopleError) {
      return null;
    }
    throw error;
  }
  const session = await sealer.openExisting(tx);
  if (session === null) {
    return null;
  }
  return {
    number: null,
    emailBidx: await session.blind({ purpose: ORDER_LABELS.email, value: email }),
  };
}

async function cardsIn(tx: AppTransaction, scope: Scope): Promise<OrderPage["cards"]> {
  const rows = await tx<{ state: OrderState; status: OrderStatus; n: number }[]>`
    select state, status, count(*)::int as n from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and state <> 'waiting' and deleted_at is null
    group by state, status
  `;
  const cards = { new: 0, ready: 0, completed: 0, cancelled: 0, needsCheck: 0 };
  for (const row of rows) {
    cards[row.state === "attention" ? "needsCheck" : row.status] += row.n;
  }
  return cards;
}

/**
 * Newest first by when they were paid, 25 to a page. A status filter shows placed orders only, and
 * `check` only the held ones.
 */
export async function listOrdersIn(
  tx: AppTransaction,
  deps: { readonly sealer: ShopSealer },
  scope: Scope,
  input: {
    readonly search?: string | undefined;
    readonly status?: OrderStatus | "check" | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<OrderPage> {
  const after = cursorOf(input.cursor);
  const status = input.status ?? null;
  const search = (input.search ?? "").trim();
  const wanted = search === "" ? undefined : await searchOf(tx, deps.sealer, search);
  const cards = await cardsIn(tx, scope);
  if (wanted === null) {
    return { orders: [], nextCursor: null, cards };
  }
  const number = wanted?.number ?? null;
  const emailBidx = wanted?.emailBidx ?? null;
  const rows = await tx<
    {
      id: string;
      number: number;
      name: Uint8Array | null;
      paid_at: Date;
      item_count: number;
      total_cents: number;
      status: OrderStatus;
      state: OrderState;
      payment_id: string | null;
    }[]
  >`
    select id::text as id, number, name, paid_at, item_count, total_cents, status, state,
      payment_id::text as payment_id
    from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and state <> 'waiting' and deleted_at is null
      and (${status}::text is null
        or (${status}::text = 'check' and state = 'attention')
        or (state = 'placed' and status = ${status}::text))
      and (${number}::int is null or number = ${number}::int)
      and (${emailBidx}::bytea is null or email_bidx = ${emailBidx}::bytea)
      and (${after?.at ?? null}::timestamptz is null
        or (paid_at, id) < (${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid))
    order by paid_at desc, id desc
    limit ${ORDER_PAGE + 1}
  `;
  const page = rows.slice(0, ORDER_PAGE);
  const money = await readOrderPaymentsIn(
    tx,
    scope,
    page.flatMap((row) => (row.payment_id === null ? [] : [row.payment_id])),
  );
  const open = await opener(page.length === 0 ? null : await deps.sealer.openExisting(tx));
  const orders: OrderListRow[] = [];
  for (const row of page) {
    const paid = row.payment_id === null ? undefined : money.get(row.payment_id);
    orders.push({
      id: row.id,
      number: row.number,
      name: await open(ORDER_LABELS.name, row.id, row.name),
      paidAt: row.paid_at,
      itemCount: row.item_count,
      totalCents: row.total_cents,
      status: row.status,
      needsCheck: row.state === "attention",
      refunded: (paid?.refundedCents ?? 0) > 0,
      disputed: paid?.disputed ?? false,
    });
  }
  const last = page.at(-1);
  return {
    orders,
    nextCursor:
      rows.length > ORDER_PAGE && last !== undefined
        ? `${last.paid_at.toISOString()}_${last.id}`
        : null,
    cards,
  };
}

interface Order {
  readonly id: string;
  readonly version: number;
  readonly state: OrderState;
  readonly status: OrderStatus;
  readonly number: number;
  readonly total_cents: number;
  readonly gst_cents: number;
  readonly gst_included: boolean;
  readonly payment_id: string | null;
  readonly person_id: string | null;
  readonly name: Uint8Array | null;
  readonly email: Uint8Array | null;
  readonly phone: Uint8Array | null;
  readonly note: Uint8Array | null;
  readonly receipt_status: SendStatus | null;
  readonly receipt_sent_at: Date | null;
  readonly paid_at: Date;
}

/** A paid order that is not deleted, or `not_found`. */
async function orderIn(
  tx: AppTransaction,
  scope: Scope,
  id: string,
  options: { readonly lock?: boolean } = {},
): Promise<Order> {
  const [row] = !isUuid(id)
    ? []
    : await tx<Order[]>`
        select id::text as id, version, state, status, number, total_cents, gst_cents,
          gst_included, payment_id::text as payment_id, person_id::text as person_id, name,
          email, phone, note, receipt_status, receipt_sent_at, paid_at
        from app.shop_orders
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid and state <> 'waiting' and deleted_at is null
        ${options.lock === true ? tx`for update` : tx``}
      `;
  if (row === undefined) {
    throw new CommerceError("not_found");
  }
  return row;
}

/** The order's payment, or null. It never changes once the order is written. */
export async function orderPaymentIdIn(
  tx: AppTransaction,
  scope: Scope,
  id: string,
): Promise<string | null> {
  return (await orderIn(tx, scope, id)).payment_id;
}

/** The payment, then the order, which is read again under its lock. */
async function lockOrderIn(
  tx: AppTransaction,
  scope: Scope,
  id: string,
): Promise<{ order: Order; money: OrderPaymentMoney | undefined }> {
  const paymentId = await orderPaymentIdIn(tx, scope, id);
  const money = paymentId === null ? undefined : await lockOrderPaymentIn(tx, scope, paymentId);
  return { order: await orderIn(tx, scope, id, { lock: true }), money };
}

function isFinished(order: Order): boolean {
  return order.state === "placed" && (order.status === "completed" || order.status === "cancelled");
}

function wholeRefund(money: OrderPaymentMoney): boolean {
  return money.takenCents !== null && money.refundedCents >= money.takenCents;
}

/** Why a held order can't be accepted, or null when it can. */
function acceptRefusal(
  order: Order,
  money: OrderPaymentMoney | undefined,
): "not_held" | "disputed" | "refunded" | "amount_unknown" | null {
  if (order.state !== "attention" || money === undefined) {
    return "not_held";
  }
  if (money.disputed) {
    return "disputed";
  }
  if (wholeRefund(money)) {
    return "refunded";
  }
  return money.takenCents === null ? "amount_unknown" : null;
}

/** Why the receipt can't be sent again, or null when it can. */
function resendRefusal(order: Order): "no_receipt" | "no_buyer_email" | "receipt_pending" | null {
  if (order.state !== "placed") {
    return "no_receipt";
  }
  if (order.email === null) {
    return "no_buyer_email";
  }
  if (order.receipt_status === "pending") {
    return "receipt_pending";
  }
  return order.receipt_status === null ? "no_receipt" : null;
}

export async function readOrderIn(
  tx: AppTransaction,
  deps: { readonly sealer: ShopSealer },
  scope: Scope,
  id: string,
): Promise<OrderDetail> {
  const order = await orderIn(tx, scope, id);
  const money =
    order.payment_id === null
      ? undefined
      : (await readOrderPaymentsIn(tx, scope, [order.payment_id])).get(order.payment_id);
  const items = await tx<
    {
      name: string;
      sku: string | null;
      price_cents: number;
      quantity: number;
      gst_free: boolean;
    }[]
  >`
    select name, sku, price_cents, quantity, gst_free from app.shop_order_items
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and order_id = ${order.id}::uuid
    order by position
  `;
  const changes = await tx<
    {
      status: OrderStatus;
      changed_by: string | null;
      changed_at: Date;
      email_requested: boolean;
    }[]
  >`
    select status, changed_by::text as changed_by, changed_at, email_requested
    from app.shop_order_changes
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and order_id = ${order.id}::uuid
    order by changed_at, id
  `;
  const person =
    order.person_id === null
      ? []
      : await visiblePersonIds(tx, [order.person_id], { childView: "presence" });
  const open = await opener(await deps.sealer.openExisting(tx));
  const dispute =
    money === undefined || !money.disputed ? "none" : money.status === "disputed" ? "open" : "lost";
  return {
    id: order.id,
    version: order.version,
    number: order.number,
    status: order.status,
    needsCheck: order.state === "attention",
    name: await open(ORDER_LABELS.name, order.id, order.name),
    email: await open(ORDER_LABELS.email, order.id, order.email),
    phone: await open(ORDER_LABELS.phone, order.id, order.phone),
    note: await open(ORDER_LABELS.note, order.id, order.note),
    personId: person[0] ?? null,
    paidAt: order.paid_at,
    items: items.map((item) => ({
      name: item.name,
      sku: item.sku,
      priceCents: item.price_cents,
      quantity: item.quantity,
      gstFree: item.gst_free,
    })),
    totalCents: order.total_cents,
    gstCents: order.gst_cents,
    gstIncluded: order.gst_included,
    payment: money ?? null,
    dispute,
    receipt: { status: order.receipt_status, sentAt: order.receipt_sent_at },
    changes: changes.map((change) => ({
      status: change.status,
      changedBy: change.changed_by,
      changedAt: change.changed_at,
      emailRequested: change.email_requested,
    })),
    actions: {
      changeStatus: order.state === "placed",
      accept: acceptRefusal(order, money) === null,
      // A refund still pending is asked again for the same amount.
      refund: (money?.refundableCents ?? 0) > 0,
      delete: isFinished(order) && money?.pendingRefundCents == null && dispute !== "open",
      resendReceipt: resendRefusal(order) === null,
    },
  };
}

async function recordChange(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly orderId: string;
    readonly status: OrderStatus;
    readonly actorUserId: string;
    readonly now: Date;
    readonly emailRequested: boolean;
  },
): Promise<void> {
  await tx`
    insert into app.shop_order_changes
      (org_id, community_id, id, order_id, status, changed_by, changed_at, email_requested)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid,
      ${input.orderId}::uuid, ${input.status}, ${input.actorUserId}::uuid, ${input.now},
      ${input.emailRequested})
  `;
}

export interface StatusChange {
  readonly changed: boolean;
  readonly version: number;
  /** Whether an email to the buyer now waits, or why none does though one was asked for. */
  readonly email: "queued" | "no_address" | "none";
}

/**
 * New, Ready to collect, Completed or Cancelled, in any order, on a placed order. The status it
 * already has writes nothing, whatever the version. An email that still waits is dropped, so only
 * the latest is ever sent. Cancelling refunds nothing.
 */
export async function changeOrderStatusIn(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly id: string;
    readonly version: number;
    readonly status: OrderStatus;
    readonly emailBuyer: boolean;
  },
): Promise<StatusChange> {
  const order = await orderIn(tx, scope, input.id, { lock: true });
  if (order.state !== "placed") {
    throw new CommerceError("needs_checking");
  }
  const { status, now } = input;
  if (order.status === status) {
    return { changed: false, version: order.version, email: "none" };
  }
  if (order.version !== input.version) {
    throw new CommerceError("conflict");
  }
  const kind: OrderEmailKind | null = status === "new" ? null : status;
  const asked = input.emailBuyer && kind !== null;
  const send = asked && order.email !== null;
  const finished = status === "completed" || status === "cancelled";
  await tx`
    update app.shop_orders
    set version = version + 1, status = ${status}, updated_at = ${now},
      finished_at = ${finished ? now : null},
      email_kind = case when ${send} then ${kind}
        when email_status = 'pending' then null else email_kind end,
      email_status = case when ${send} then 'pending'
        when email_status = 'pending' then null else email_status end,
      email_attempts = case when ${send} or email_status = 'pending' then 0
        else email_attempts end,
      email_next_at = case when ${send} then ${now}::timestamptz
        when email_status = 'pending' then null else email_next_at end
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${order.id}::uuid
  `;
  await recordChange(tx, scope, {
    orderId: order.id,
    status,
    actorUserId: input.actorUserId,
    now,
    emailRequested: asked,
  });
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.orderStatusChanged, [order.id]);
  return {
    changed: true,
    version: order.version + 1,
    email: send ? "queued" : asked ? "no_address" : "none",
  };
}

/**
 * A held order becomes an ordinary New one. A payment of another amount is settled as taken: the
 * order's total becomes it, its GST in proportion. One paid after the buyer was erased is already
 * paid. The receipt goes to a buyer who is still known. Staff were told of the order when it was
 * paid, so no alert follows.
 */
export async function acceptOrderIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  const { order, money } = await lockOrderIn(tx, scope, input.id);
  const refusal = acceptRefusal(order, money);
  if (refusal !== null) {
    throw new CommerceError(refusal);
  }
  const { paymentId, status, takenCents } = money!;
  let total = order.total_cents;
  let gst = order.gst_cents;
  if (status === "review") {
    await settleReviewedOrderPaymentIn(tx, scope, paymentId);
    total = takenCents!;
    gst = scaledGstCents(order.gst_cents, order.total_cents, total);
  }
  const receipt = order.email === null ? null : "pending";
  await tx`
    update app.shop_orders
    set version = version + 1, state = 'placed', total_cents = ${total}, gst_cents = ${gst},
      receipt_status = ${receipt}, receipt_attempts = 0,
      receipt_next_at = ${receipt === null ? null : input.now}, updated_at = ${input.now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${order.id}::uuid
  `;
  await recordChange(tx, scope, {
    orderId: order.id,
    status: "new",
    actorUserId: input.actorUserId,
    now: input.now,
    emailRequested: false,
  });
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.orderAccepted, [order.id]);
}

/**
 * A Completed or Cancelled order leaves every screen. Its phone and note are erased and its
 * waiting emails dropped; the name, email, lines and payment stay as the record.
 */
export async function deleteOrderIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  const { order, money } = await lockOrderIn(tx, scope, input.id);
  if (!isFinished(order)) {
    throw new CommerceError("not_finished");
  }
  if (money?.pendingRefundCents != null) {
    throw new CommerceError("refund_pending");
  }
  if (money?.status === "disputed") {
    throw new CommerceError("disputed");
  }
  await tx`
    update app.shop_orders
    set version = version + 1, deleted_at = ${input.now}, updated_at = ${input.now},
      phone = null, note = null,
      receipt_status = nullif(receipt_status, 'pending'), receipt_next_at = null,
      email_kind = case when email_status = 'pending' then null else email_kind end,
      email_status = nullif(email_status, 'pending'), email_next_at = null,
      alert_status = nullif(alert_status, 'pending'), alert_next_at = null
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${order.id}::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.orderDeleted, [order.id]);
}

/** The receipt waits to be sent again, its tries reset. One that already waits is not queued. */
export async function resendOrderReceiptIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  const order = await orderIn(tx, scope, input.id, { lock: true });
  const refusal = resendRefusal(order);
  if (refusal !== null) {
    throw new CommerceError(refusal);
  }
  await tx`
    update app.shop_orders
    set receipt_status = 'pending', receipt_attempts = 0, receipt_next_at = ${input.now},
      receipt_sent_at = null, updated_at = ${input.now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${order.id}::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.orderReceiptResent, [order.id]);
}

/** Whether this user asked for the "new order" emails. Off until they do. */
export async function readOrderAlertIn(
  tx: AppTransaction,
  scope: Scope,
  userId: string,
): Promise<boolean> {
  const rows = await tx`
    select 1 from app.shop_order_alerts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and user_id = ${userId}::uuid
  `;
  return rows.length > 0;
}

export async function saveOrderAlertIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly userId: string; readonly now: Date; readonly on: boolean },
): Promise<void> {
  const changed = input.on
    ? await tx`
        insert into app.shop_order_alerts (org_id, community_id, user_id, created_at)
        values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${input.userId}::uuid,
          ${input.now})
        on conflict do nothing
        returning user_id
      `
    : await tx`
        delete from app.shop_order_alerts
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and user_id = ${input.userId}::uuid
        returning user_id
      `;
  if (changed.length > 0) {
    await audit(tx, input.userId, COMMERCE_AUDIT.settingsSaved, [scope.communityId]);
  }
}
