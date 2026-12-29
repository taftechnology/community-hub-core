// How a payment becomes an order: the commerce module's side of Giving's ledger. Every call runs in
// the event's own transaction, so a throw keeps neither the event nor the payment's change and the
// provider sends it again. A contact the people rules would refuse every time leaves the order
// unlinked; any other failure (the database, a key) aborts, so that the next delivery can do it
// properly. No error here carries a name, an email, a phone or an amount.
//
// Locks, in this order: the payment (held by the ledger), the order, then the contact (FOR SHARE).

import type { AppTransaction } from "@community-hub/db";
import type { OrderPaid, OrderPayments } from "@community-hub/giving";
import { PeopleError, recordPersonActivity, visiblePersonIds } from "@community-hub/people";

import { ORDER_LABELS, splitName } from "../domain/checkout.js";
import { CommerceError } from "../domain/error.js";
import type { OrderState } from "../domain/values.js";
import { COMMERCE_AUDIT } from "./audit.js";
import type { ShopSealer } from "./checkout.js";
import { cancelRefundedHeldIn } from "./order-money.js";
import { audit } from "./record.js";

/** The contact of a buyer, found or made as the other public forms do. Null leaves them unlinked. */
export type ResolveBuyerContact = (
  tx: AppTransaction,
  input: {
    readonly orgId: string;
    readonly communityId: string;
    readonly orderId: string;
    readonly givenName: string;
    readonly familyName: string;
    readonly email: string;
    readonly phone: string | null;
  },
) => Promise<string | null>;

export interface OrderPaymentsDeps {
  readonly sealer: ShopSealer;
  readonly resolveContact: ResolveBuyerContact;
  readonly now: () => Date;
}

/** What the people rules say of a typed detail, the same way every time. */
const REFUSED_CONTACT: readonly string[] = [
  "invalid_name",
  "invalid_email",
  "invalid_phone",
  "duplicate_email",
  "duplicate_phone",
  "duplicate_deleted",
];

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

interface Waiting {
  readonly state: OrderState;
  readonly number: number;
  /** Null, with the email, once the buyer was erased unpaid. */
  readonly name: Uint8Array | null;
  readonly email: Uint8Array | null;
  readonly phone: Uint8Array | null;
}

/** The adult contact of the order's buyer, locked until the event ends, or null. */
async function buyerIn(
  tx: AppTransaction,
  deps: OrderPaymentsDeps,
  scope: Scope,
  orderId: string,
  sealed: {
    readonly name: Uint8Array;
    readonly email: Uint8Array;
    readonly phone: Uint8Array | null;
  },
): Promise<string | null> {
  const session = await deps.sealer.openExisting(tx);
  if (session === null) {
    throw new CommerceError("unavailable");
  }
  const open = (label: string, bytes: Uint8Array) =>
    session.open({ label, rowId: orderId, bytes: new Uint8Array(bytes) });
  const names = splitName(await open(ORDER_LABELS.name, sealed.name));
  if (names === null) {
    return null;
  }
  const email = await open(ORDER_LABELS.email, sealed.email);
  const phone = sealed.phone === null ? null : await open(ORDER_LABELS.phone, sealed.phone);
  let personId: string | null;
  try {
    personId = await deps.resolveContact(tx, {
      orgId: scope.orgId,
      communityId: scope.communityId,
      orderId,
      givenName: names.given,
      familyName: names.family,
      email,
      phone,
    });
  } catch (error) {
    if (error instanceof PeopleError && REFUSED_CONTACT.includes(error.code)) {
      return null;
    }
    throw error;
  }
  if (personId === null) {
    return null;
  }
  // A child, or a contact deleted since it was found, is never linked.
  const adult = await visiblePersonIds(tx, [personId], { childView: "presence", lock: "share" });
  return adult.length === 1 ? personId : null;
}

/**
 * Stripe took the money: the order exists for staff. It is honoured with the lines it saved,
 * whatever happened to its products, its parish or a switch since. A held payment, or one that
 * arrives after the buyer was erased, goes to "Check the payment" instead of New.
 */
async function paid(
  tx: AppTransaction,
  deps: OrderPaymentsDeps,
  scope: Scope,
  event: OrderPaid,
): Promise<void> {
  const [order] = await tx<Waiting[]>`
    select state, number, name, email, phone from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${event.orderId}::uuid and payment_id = ${event.paymentId}::uuid
    for update
  `;
  if (order === undefined) {
    throw new CommerceError("not_found");
  }
  if (order.state !== "waiting") {
    return;
  }
  const { name, email, phone } = order;
  const personId =
    name === null || email === null
      ? null
      : await buyerIn(tx, deps, scope, event.orderId, { name, email, phone });
  const placed = name !== null && !event.held;
  // Staff hear of every paid order; the buyer's receipt waits until the order is placed.
  const receipt = placed ? "pending" : null;
  await tx`
    update app.shop_orders
    set version = version + 1, state = ${placed ? "placed" : "attention"},
      paid_at = ${event.paidAt}, updated_at = ${event.paidAt}, person_id = ${personId},
      receipt_status = ${receipt}, receipt_next_at = ${placed ? event.paidAt : null},
      alert_status = 'pending', alert_next_at = ${event.paidAt}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${event.orderId}::uuid
  `;
  await audit(tx, null, COMMERCE_AUDIT.orderPlaced, [event.orderId]);
  if (personId !== null) {
    await recordPersonActivity(tx, {
      personId,
      kind: "order_placed",
      actorUserId: null,
      now: event.paidAt,
      detail: { orderId: event.orderId, number: order.number },
    });
  }
}

/**
 * The port the ledger is always given, whatever a switch, the package or read-only say: the money
 * was taken.
 */
export function createOrderPayments(deps: OrderPaymentsDeps): OrderPayments {
  return {
    paid: (tx, scope, event) => paid(tx, deps, scope, event),
    // Refunds and disputes are the ledger's own record: staff read them from there. Only a held
    // order whose money is wholly gone changes, also when the refund was made in Stripe.
    moneyChanged: async (tx, scope, change) => {
      if (change.change === "refunded" || change.change === "dispute_lost") {
        await cancelRefundedHeldIn(tx, scope, {
          orderId: change.orderId,
          paymentId: change.paymentId,
          actorUserId: null,
          now: deps.now(),
        });
      }
    },
    // An order nobody paid stays as it is until the 7 days that erase its buyer.
    ended: async () => {},
  };
}
