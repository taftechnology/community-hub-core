// The shop's waiting emails: the receipt, the order's latest status and the alert to staff. Each is
// a status, a count of tries and a time on the order itself. One is claimed, sent and finished, each
// in its own transaction, so that two tasks never send it twice and a crash loses nothing. Every
// query names the organisation and community. Nothing here logs.

import type { AppTransaction } from "@community-hub/db";
import { readReceiptIdentityIn } from "@community-hub/giving";

import { ORDER_LABELS } from "../domain/checkout.js";
import { CommerceError } from "../domain/error.js";
import type { ReceiptLine } from "../domain/emails.js";
import type { OrderEmailKind, OrderState } from "../domain/values.js";
import type { ShopSealer } from "./checkout.js";

export const SHOP_EMAIL_ATTEMPTS = 5;
export const SHOP_EMAIL_RETRY_MINUTES = 15;
/** A status email or an alert that waited longer than this is dropped, not sent late. */
export const SHOP_EMAIL_LATE_HOURS = 48;

export type ShopEmail = "receipt" | "status" | "alert";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

/** One claimed email. The tries, the time and the kind tell a later claim or change apart. */
export interface ShopEmailClaim {
  readonly email: ShopEmail;
  readonly id: string;
  readonly attempts: number;
  readonly nextAt: string;
  /** The status email's kind, as claimed. */
  readonly kind: OrderEmailKind | null;
}

const COLUMNS = {
  receipt: ["receipt_status", "receipt_attempts", "receipt_next_at"],
  status: ["email_status", "email_attempts", "email_next_at"],
  alert: ["alert_status", "alert_attempts", "alert_next_at"],
} as const;

/** Fails what has no try left, and drops what waited too long to be worth sending. */
async function tidyIn(tx: AppTransaction, scope: Scope, email: ShopEmail, now: Date) {
  const [status, attempts, nextAt] = COLUMNS[email];
  await tx`
    update app.shop_orders
    set ${tx(status)} = 'failed', ${tx(nextAt)} = null, updated_at = ${now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and ${tx(status)} = 'pending' and ${tx(attempts)} >= ${SHOP_EMAIL_ATTEMPTS}
      and ${tx(nextAt)} <= ${now}
  `;
  const late = new Date(now.getTime() - SHOP_EMAIL_LATE_HOURS * 3_600_000);
  if (email === "status") {
    // It was queued by the staff change that asked for it.
    await tx`
      update app.shop_orders o
      set email_kind = null, email_status = null, email_next_at = null, updated_at = ${now}
      where o.org_id = ${scope.orgId}::uuid and o.community_id = ${scope.communityId}::uuid
        and o.email_status = 'pending' and o.email_next_at <= ${now} and not exists (
          select 1 from app.shop_order_changes c
          where c.org_id = o.org_id and c.community_id = o.community_id and c.order_id = o.id
            and c.status = o.email_kind and c.email_requested and c.changed_at >= ${late}
        )
    `;
  } else if (email === "alert") {
    // It was queued when the order was paid.
    await tx`
      update app.shop_orders
      set alert_status = null, alert_next_at = null, updated_at = ${now}
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and alert_status = 'pending' and alert_next_at <= ${now} and paid_at < ${late}
    `;
  }
}

/** The next email of this sort that is due, its try counted, or null. */
export async function claimShopEmailIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly email: ShopEmail; readonly now: Date },
): Promise<ShopEmailClaim | null> {
  const { email, now } = input;
  await tidyIn(tx, scope, email, now);
  const [status, attempts, nextAt] = COLUMNS[email];
  const until = new Date(now.getTime() + SHOP_EMAIL_RETRY_MINUTES * 60_000);
  const [claimed] = await tx<
    { id: string; attempts: number; next_at: string; kind: OrderEmailKind | null }[]
  >`
    update app.shop_orders
    set ${tx(attempts)} = ${tx(attempts)} + 1, ${tx(nextAt)} = ${until}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = (
        select id from app.shop_orders
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and ${tx(status)} = 'pending' and ${tx(nextAt)} <= ${now} and deleted_at is null
        order by ${tx(nextAt)}, id
        limit 1
        for update skip locked
      )
    returning id::text as id, ${tx(attempts)} as attempts, ${tx(nextAt)}::text as next_at,
      email_kind as kind
  `;
  return claimed === undefined
    ? null
    : {
        email,
        id: claimed.id,
        attempts: claimed.attempts,
        nextAt: claimed.next_at,
        kind: email === "status" ? claimed.kind : null,
      };
}

/** True of the row only while it is still the claim's: not changed, claimed again or deleted. */
function claimed(tx: AppTransaction, scope: Scope, claim: ShopEmailClaim) {
  const [status, attempts, nextAt] = COLUMNS[claim.email];
  return tx`
    org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    and id = ${claim.id}::uuid and deleted_at is null
    and ${tx(status)} = 'pending' and ${tx(attempts)} = ${claim.attempts}
    and ${tx(nextAt)} = ${claim.nextAt}::text::timestamptz
    ${claim.email === "status" ? tx`and email_kind = ${claim.kind}` : tx``}
  `;
}

export type PreparedShopEmail =
  | {
      readonly email: "receipt";
      readonly to: string;
      readonly number: number;
      readonly paidAt: Date;
      readonly lines: readonly ReceiptLine[];
      readonly totalCents: number;
      readonly gstCents: number;
      readonly gstIncluded: boolean;
      readonly pickupText: string | null;
      readonly legalName: string | null;
      readonly abn: string | null;
    }
  | {
      readonly email: "status";
      readonly to: string;
      readonly kind: OrderEmailKind;
      readonly number: number;
      readonly pickupText: string | null;
    }
  | { readonly email: "alert"; readonly number: number; readonly held: boolean };

interface Claimed {
  readonly number: number;
  readonly state: OrderState;
  readonly email: Uint8Array | null;
  readonly paid_at: Date;
  readonly total_cents: number;
  readonly gst_cents: number;
  readonly gst_included: boolean;
}

/**
 * What the claimed email says, read now. Null when there is nothing to send any more: the order
 * changed since the claim, or it has no buyer to write to, and then the email is dropped.
 */
export async function prepareShopEmailIn(
  tx: AppTransaction,
  sealer: ShopSealer,
  scope: Scope,
  claim: ShopEmailClaim,
): Promise<PreparedShopEmail | null> {
  const [order] = await tx<Claimed[]>`
    select number, state, email, paid_at, total_cents, gst_cents, gst_included
    from app.shop_orders where ${claimed(tx, scope, claim)}
  `;
  if (order === undefined) {
    return null;
  }
  if (claim.email === "alert") {
    return { email: "alert", number: order.number, held: order.state === "attention" };
  }
  if (order.email === null) {
    await dropShopEmailIn(tx, scope, claim);
    return null;
  }
  const session = await sealer.openExisting(tx);
  if (session === null) {
    throw new CommerceError("unavailable");
  }
  const to = await session.open({
    label: ORDER_LABELS.email,
    rowId: claim.id,
    bytes: new Uint8Array(order.email),
  });
  const [settings] = await tx<{ pickup_text: string | null }[]>`
    select pickup_text from app.shop_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  const pickupText = settings?.pickup_text ?? null;
  if (claim.email === "status") {
    return { email: "status", to, kind: claim.kind!, number: order.number, pickupText };
  }
  const lines = await tx<
    { name: string; quantity: number; price_cents: number; gst_free: boolean }[]
  >`
    select name, quantity, price_cents, gst_free from app.shop_order_items
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and order_id = ${claim.id}::uuid
    order by position
  `;
  return {
    email: "receipt",
    to,
    number: order.number,
    paidAt: order.paid_at,
    lines: lines.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      priceCents: line.price_cents,
      gstFree: line.gst_free,
    })),
    totalCents: order.total_cents,
    gstCents: order.gst_cents,
    gstIncluded: order.gst_included,
    pickupText,
    ...(await readReceiptIdentityIn(tx, scope)),
  };
}

export async function finishShopEmailIn(
  tx: AppTransaction,
  scope: Scope,
  claim: ShopEmailClaim,
  now: Date,
): Promise<void> {
  const [status, , nextAt] = COLUMNS[claim.email];
  await tx`
    update app.shop_orders
    set ${tx(status)} = 'sent', ${tx(nextAt)} = null, updated_at = ${now}
      ${claim.email === "receipt" ? tx`, receipt_sent_at = ${now}` : tx``}
    where ${claimed(tx, scope, claim)}
  `;
}

/** The claimed email is not owed after all: nothing was sent and nothing is retried. */
export async function dropShopEmailIn(
  tx: AppTransaction,
  scope: Scope,
  claim: ShopEmailClaim,
): Promise<void> {
  const [status, attempts, nextAt] = COLUMNS[claim.email];
  await tx`
    update app.shop_orders
    set ${tx(status)} = null, ${tx(attempts)} = 0, ${tx(nextAt)} = null
      ${claim.email === "status" ? tx`, email_kind = null` : tx``}
    where ${claimed(tx, scope, claim)}
  `;
}

/** A send that failed. It waits for its next try, and after the last one it is failed. */
export async function failShopEmailIn(
  tx: AppTransaction,
  scope: Scope,
  claim: ShopEmailClaim,
): Promise<void> {
  if (claim.attempts < SHOP_EMAIL_ATTEMPTS) {
    return;
  }
  const [status, , nextAt] = COLUMNS[claim.email];
  await tx`
    update app.shop_orders
    set ${tx(status)} = 'failed', ${tx(nextAt)} = null
    where ${claimed(tx, scope, claim)}
  `;
}

/** The users who asked for the "new order" email. Whether each may still get it is not told here. */
export async function listOrderAlertUsersIn(tx: AppTransaction, scope: Scope): Promise<string[]> {
  const rows = await tx<{ user_id: string }[]>`
    select user_id::text as user_id from app.shop_order_alerts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return rows.map((row) => row.user_id);
}
