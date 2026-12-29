// What a refund changes on an order. Every query names the organisation and community.
//
// Locks: the ledger's events lock the payment and then the order. Everything that needs both takes
// them in that order (the payment's id is read first without a lock, then the payment is locked,
// then the order, and the order is checked again), so that staff and an event never deadlock. Both
// callers here already hold the payment.

import { newId, type AppTransaction } from "@community-hub/db";
import { readOrderPaymentsIn } from "@community-hub/giving";

import { COMMERCE_AUDIT } from "./audit.js";
import { audit } from "./record.js";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

/**
 * A held order whose money is wholly refunded becomes placed and cancelled, with no email: it
 * leaves "Check the payment" and can be deleted. Anything else is left as it is.
 */
export async function cancelRefundedHeldIn(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly orderId: string;
    readonly paymentId: string;
    /** Null when Stripe's event tells of the refund. */
    readonly actorUserId: string | null;
    readonly now: Date;
  },
): Promise<void> {
  const [order] = await tx<{ state: string }[]>`
    select state from app.shop_orders
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${input.orderId}::uuid and payment_id = ${input.paymentId}::uuid
    for update
  `;
  if (order?.state !== "attention") {
    return;
  }
  const money = (await readOrderPaymentsIn(tx, scope, [input.paymentId])).get(input.paymentId);
  if (money === undefined || money.takenCents === null || money.refundedCents < money.takenCents) {
    return;
  }
  await tx`
    update app.shop_orders
    set version = version + 1, state = 'placed', status = 'cancelled',
      finished_at = ${input.now}, updated_at = ${input.now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${input.orderId}::uuid
  `;
  await tx`
    insert into app.shop_order_changes
      (org_id, community_id, id, order_id, status, changed_by, changed_at, email_requested)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid,
      ${input.orderId}::uuid, 'cancelled', ${input.actorUserId}::uuid, ${input.now}, false)
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.orderStatusChanged, [input.orderId]);
}
