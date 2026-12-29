// An order as the website's checkout writes it, before the buyer is sent to the payment page, and
// as the page they come back to reads it. Core works out every amount. Every query names the
// organisation and community.

import { newId, type AppTransaction } from "@community-hub/db";

import { ORDER_LABELS, ORDER_MAX_CENTS, type BuyerDetails } from "../domain/checkout.js";
import { orderTotals } from "../domain/totals.js";
import type { OrderState } from "../domain/values.js";
import { lockSettings } from "./settings.js";

/** The buyer's details are sealed under the community key, opened once per transaction. */
export interface ShopSealSession {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
  blind(input: { purpose: string; value: string }): Promise<Uint8Array>;
}

export interface ShopSealer {
  openOrCreate(tx: AppTransaction): Promise<ShopSealSession>;
  openExisting(tx: AppTransaction): Promise<ShopSealSession | null>;
}

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface BasketLine {
  readonly productId: string;
  readonly quantity: number;
}

export interface ChangedLine {
  readonly productId: string;
  /** Null, with the price, for a product the website doesn't show. */
  readonly name: string | null;
  readonly priceCents: number | null;
  readonly available: boolean;
}

export interface PendingShopPayment {
  readonly paymentId: string;
  readonly reference: string;
  readonly providerAccountId: string;
}

export type OpenShopOrderResult<P extends PendingShopPayment> =
  /** No pick-up text: the shop takes no orders. */
  | { readonly kind: "closed" }
  | {
      readonly kind: "basket_changed";
      readonly items: ChangedLine[];
      readonly totalCents: number;
    }
  /** Over A$10,000 in all. */
  | { readonly kind: "too_much" }
  | {
      readonly kind: "order";
      readonly orderId: string;
      readonly number: number;
      readonly totalCents: number;
      readonly payment: P;
    };

async function settingsIn(tx: AppTransaction, scope: Scope) {
  const [row] = await tx<{ pickup_text: string | null; prices_include_gst: boolean }[]>`
    select pickup_text, prices_include_gst from app.shop_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return row === undefined || row.pickup_text === null ? null : row;
}

/**
 * One order with its lines and its pending payment, in the caller's transaction, at today's
 * prices. Nothing is written unless every product can be bought and the total is the one the buyer
 * saw. The number comes from the community's settings row, under its lock, which product and
 * settings saves take too: an order that is never paid leaves a gap.
 */
export async function openShopOrderIn<P extends PendingShopPayment>(
  tx: AppTransaction,
  deps: { readonly sealer: ShopSealer; readonly now: Date },
  scope: Scope,
  input: {
    readonly lines: readonly BasketLine[];
    /** Only compared. */
    readonly expectedTotalCents: number;
    readonly buyer: BuyerDetails;
  },
  openPayment: (order: { readonly orderId: string; readonly amountCents: number }) => Promise<P>,
): Promise<OpenShopOrderResult<P>> {
  // Before the lock, which makes the row: a parish with no pick-up text gets nothing written.
  if ((await settingsIn(tx, scope)) === null) {
    return { kind: "closed" };
  }
  await lockSettings(tx);
  const settings = await settingsIn(tx, scope);
  if (settings === null) {
    return { kind: "closed" };
  }
  const lines = input.lines.map((line) => ({
    productId: line.productId.toLowerCase(),
    quantity: line.quantity,
  }));
  const rows = await tx<
    {
      id: string;
      name: string;
      sku: string | null;
      price_cents: number;
      gst_free: boolean;
      status: string;
    }[]
  >`
    select id::text as id, name, sku, price_cents, gst_free, status
    from app.shop_products
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = any(${lines.map((line) => line.productId)}::uuid[])
      and deleted_at is null and status in ('active', 'sold_out')
  `;
  const shown = new Map(rows.map((row) => [row.id, row]));
  const basket = lines.map((line) => ({ ...line, product: shown.get(line.productId) }));
  const bought = basket.flatMap((line) =>
    line.product?.status === "active" ? [{ ...line, product: line.product }] : [],
  );
  const totals = orderTotals(
    bought.map((line) => ({
      priceCents: line.product.price_cents,
      quantity: line.quantity,
      gstFree: line.product.gst_free,
    })),
    settings.prices_include_gst,
  );
  if (bought.length !== basket.length || totals.totalCents !== input.expectedTotalCents) {
    return {
      kind: "basket_changed",
      items: basket.map((line) => ({
        productId: line.productId,
        name: line.product?.name ?? null,
        priceCents: line.product?.price_cents ?? null,
        available: line.product?.status === "active",
      })),
      totalCents: totals.totalCents,
    };
  }
  if (totals.totalCents > ORDER_MAX_CENTS) {
    return { kind: "too_much" };
  }

  const orderId = newId();
  const payment = await openPayment({ orderId, amountCents: totals.totalCents });
  const [next] = await tx<{ number: number }[]>`
    update app.shop_settings set next_number = next_number + 1
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    returning next_number - 1 as number
  `;
  const number = next!.number;
  const session = await deps.sealer.openOrCreate(tx);
  const seal = (label: string, value: string) => session.seal({ label, rowId: orderId, value });
  const { buyer } = input;
  const name = await seal(ORDER_LABELS.name, buyer.name);
  const email = await seal(ORDER_LABELS.email, buyer.email);
  const emailBidx = await session.blind({ purpose: ORDER_LABELS.email, value: buyer.email });
  const phone = buyer.phone === null ? null : await seal(ORDER_LABELS.phone, buyer.phone);
  const note = buyer.note === null ? null : await seal(ORDER_LABELS.note, buyer.note);
  await tx`
    insert into app.shop_orders
      (org_id, community_id, id, version, state, status, number, total_cents, gst_cents,
       gst_included, item_count, payment_id, name, email, email_bidx, phone, note, created_at,
       updated_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${orderId}::uuid, 1, 'waiting', 'new',
      ${number}, ${totals.totalCents}, ${totals.gstCents}, ${settings.prices_include_gst},
      ${totals.itemCount}, ${payment.paymentId}::uuid, ${name}, ${email}, ${emailBidx}, ${phone},
      ${note}, ${deps.now}, ${deps.now})
  `;
  for (const [position, line] of bought.entries()) {
    await tx`
      insert into app.shop_order_items
        (org_id, community_id, id, order_id, position, product_id, name, sku, price_cents,
         quantity, gst_free)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid, ${orderId}::uuid,
        ${position}, ${line.productId}::uuid, ${line.product.name}, ${line.product.sku},
        ${line.product.price_cents}, ${line.quantity}, ${line.product.gst_free})
    `;
  }
  return { kind: "order", orderId, number, totalCents: totals.totalCents, payment };
}

export interface ReturnOrder {
  readonly number: number;
  readonly state: OrderState;
  readonly totalCents: number;
  readonly items: {
    readonly name: string;
    readonly priceCents: number;
    readonly quantity: number;
  }[];
  readonly pickupText: string | null;
}

/**
 * An order as the page its buyer comes back to shows it: nothing about the person. A deleted order
 * is shown to nobody.
 */
export async function readReturnOrderIn(
  tx: AppTransaction,
  scope: Scope,
  orderId: string,
): Promise<ReturnOrder | null> {
  const [order] = await tx<{ number: number; state: OrderState; total_cents: number }[]>`
    select number, state, total_cents from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${orderId}::uuid and deleted_at is null
  `;
  if (order === undefined) {
    return null;
  }
  const items = await tx<{ name: string; price_cents: number; quantity: number }[]>`
    select name, price_cents, quantity from app.shop_order_items
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and order_id = ${orderId}::uuid
    order by position
  `;
  const [settings] = await tx<{ pickup_text: string | null }[]>`
    select pickup_text from app.shop_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return {
    number: order.number,
    state: order.state,
    totalCents: order.total_cents,
    items: items.map((item) => ({
      name: item.name,
      priceCents: item.price_cents,
      quantity: item.quantity,
    })),
    pickupText: settings?.pickup_text ?? null,
  };
}
