// What the shop stops keeping (spec 2026-12-28-commerce). An order never paid loses its buyer after
// 7 days; every order loses the phone and note in time. Nothing else is removed. Every query names
// the organisation and community, and each change is audited with ids only.

import type { AppTransaction } from "@community-hub/db";
import { lockUnpaidPaymentsIn } from "@community-hub/giving";

import { COMMERCE_AUDIT } from "./audit.js";
import { audit } from "./record.js";

export const UNPAID_ORDER_HOURS = 7 * 24;
/** After an order is Completed or Cancelled. */
export const DETAIL_DAYS = 90;
/** After an order is paid, whatever its status. */
export const DETAIL_PAID_DAYS = 365;
/** The most unpaid orders one call erases. */
export const ERASE_LIMIT = 100;

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

interface Stub {
  readonly id: string;
  readonly version: number;
  readonly state: string;
  readonly status: string;
  readonly number: number;
  readonly total_cents: number;
  readonly gst_cents: number;
  readonly gst_included: boolean;
  readonly item_count: number;
  readonly payment_id: string | null;
  readonly person_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface Line {
  readonly id: string;
  readonly position: number;
  readonly product_id: string | null;
  readonly name: string;
  readonly sku: string | null;
  readonly price_cents: number;
  readonly quantity: number;
  readonly gst_free: boolean;
}

/**
 * The service may never change an order's name or email, so the row and its lines are deleted and
 * written again without the person, with the same ids, number, payment, amounts and dates. A
 * waiting order has no status changes and no waiting email.
 */
async function stubOrder(tx: AppTransaction, scope: Scope, id: string): Promise<boolean> {
  // Locked, and read again: an event may have placed it since it was listed.
  const [waiting] = await tx`
    select 1 from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid and state = 'waiting' and name is not null
    for update
  `;
  if (waiting === undefined) {
    return false;
  }
  const lines = await tx<Line[]>`
    delete from app.shop_order_items
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and order_id = ${id}::uuid
    returning id::text as id, position, product_id::text as product_id, name, sku, price_cents,
      quantity, gst_free
  `;
  const [order] = await tx<Stub[]>`
    delete from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
    returning id::text as id, version, state, status, number, total_cents, gst_cents,
      gst_included, item_count, payment_id::text as payment_id, person_id::text as person_id,
      created_at::text as created_at, updated_at::text as updated_at
  `;
  if (order === undefined) {
    return false;
  }
  await tx`
    insert into app.shop_orders
      (org_id, community_id, id, version, state, status, number, total_cents, gst_cents,
       gst_included, item_count, payment_id, person_id, created_at, updated_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${order.id}::uuid, ${order.version},
      ${order.state}, ${order.status}, ${order.number}, ${order.total_cents}, ${order.gst_cents},
      ${order.gst_included}, ${order.item_count}, ${order.payment_id}::uuid,
      ${order.person_id}::uuid, ${order.created_at}::text::timestamptz,
      ${order.updated_at}::text::timestamptz)
  `;
  for (const line of lines) {
    await tx`
      insert into app.shop_order_items
        (org_id, community_id, id, order_id, position, product_id, name, sku, price_cents,
         quantity, gst_free)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${line.id}::uuid, ${id}::uuid,
        ${line.position}, ${line.product_id}::uuid, ${line.name}, ${line.sku},
        ${line.price_cents}, ${line.quantity}, ${line.gst_free})
    `;
  }
  return true;
}

/** Erases the buyer of orders still unpaid after 7 days, and answers how many. */
export async function eraseUnpaidOrdersIn(
  tx: AppTransaction,
  scope: Scope,
  now: Date,
): Promise<number> {
  // One that still names its buyer: a stub is not written again.
  const old = await tx<{ id: string; payment_id: string | null }[]>`
    select id::text as id, payment_id::text as payment_id from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and state = 'waiting' and name is not null
      and created_at < ${new Date(now.getTime() - UNPAID_ORDER_HOURS * 3_600_000)}
    order by created_at, id
    limit ${ERASE_LIMIT}
  `;
  // The payments first, then the orders: the order the ledger's events lock them in. One that an
  // event holds now is left for the next pass.
  const unpaid = await lockUnpaidPaymentsIn(
    tx,
    scope,
    old.flatMap((row) => (row.payment_id === null ? [] : [row.payment_id])),
  );
  const erased: string[] = [];
  for (const { id, payment_id: paymentId } of old) {
    if (paymentId !== null && !unpaid.includes(paymentId)) {
      continue;
    }
    if (await stubOrder(tx, scope, id)) {
      erased.push(id);
    }
  }
  if (erased.length > 0) {
    await audit(tx, null, COMMERCE_AUDIT.orderDetailsErased, erased);
  }
  return erased.length;
}

/** Erases the phone and note 90 days after the end, or a year after payment, and answers how many. */
export async function eraseOldOrderDetailsIn(
  tx: AppTransaction,
  scope: Scope,
  now: Date,
): Promise<number> {
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 3_600_000);
  const erased = await tx<{ id: string }[]>`
    update app.shop_orders
    set phone = null, note = null, updated_at = ${now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and (phone is not null or note is not null)
      and (finished_at < ${ago(DETAIL_DAYS)} or paid_at < ${ago(DETAIL_PAID_DAYS)})
    returning id::text as id
  `;
  if (erased.length > 0) {
    await audit(
      tx,
      null,
      COMMERCE_AUDIT.orderDetailsErased,
      erased.map((row) => row.id),
    );
  }
  return erased.length;
}
