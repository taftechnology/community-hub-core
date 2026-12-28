// What a member's record shows of the payments made online, and ending a membership that still has
// a repeating payment. Every query names the organisation and community.

import type { AppTransaction } from "@community-hub/db";
import { readMembershipPaymentsIn } from "@community-hub/giving";

import { MembershipError } from "../domain/error.js";
import { canSetStatus } from "../domain/membership.js";
import type { ReceiptStatus, SubscriptionStatus } from "../domain/values.js";
import { lockMembership } from "./memberships.js";
import { uncancelledRepeatsIn, type CancellableRepeat } from "./repeats.js";

export interface TermPayment {
  /** The request's id, which a refund names. */
  readonly requestId: string;
  readonly paidAt: Date | null;
  readonly takenCents: number | null;
  readonly refundedCents: number;
  readonly disputed: boolean;
  readonly refundableCents: number;
  readonly receiptStatus: ReceiptStatus | null;
}

export interface OnlinePayments {
  /** By term id, for the terms paid online. */
  readonly terms: ReadonlyMap<string, TermPayment>;
  readonly repeat: {
    readonly amountCents: number;
    readonly nextPaymentAt: Date | null;
    readonly status: SubscriptionStatus;
    /** A cancel is waiting for the provider to confirm it. */
    readonly cancelPending: boolean;
  } | null;
}

export async function onlinePaymentsIn(
  tx: AppTransaction,
  scope: { readonly orgId: string; readonly communityId: string },
  membershipId: string,
): Promise<OnlinePayments> {
  const rows = await tx<
    {
      id: string;
      term_id: string;
      payment_id: string;
      receipt_status: ReceiptStatus | null;
    }[]
  >`
    select id::text as id, term_id::text as term_id, payment_id::text as payment_id, receipt_status
    from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${membershipId}::uuid and term_id is not null and payment_id is not null
  `;
  const money = await readMembershipPaymentsIn(
    tx,
    scope,
    rows.map((row) => row.payment_id),
  );
  const terms = new Map<string, TermPayment>();
  for (const row of rows) {
    const paid = money.get(row.payment_id);
    if (paid !== undefined) {
      terms.set(row.term_id, {
        requestId: row.id,
        paidAt: paid.paidAt,
        takenCents: paid.takenCents,
        refundedCents: paid.refundedCents,
        disputed: paid.disputed,
        refundableCents: paid.refundableCents,
        receiptStatus: row.receipt_status,
      });
    }
  }
  // The one still taking money, then one waiting to be cancelled, then the last one cancelled.
  const [repeat] = await tx<
    {
      amount_cents: number;
      next_payment_at: Date | null;
      status: SubscriptionStatus;
      cancel_pending: boolean;
    }[]
  >`
    select amount_cents, next_payment_at, status,
      (cancel_requested_at is not null and cancelled_at is null) as cancel_pending
    from app.membership_subscriptions
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${membershipId}::uuid
    order by (cancelled_at is not null), (cancel_requested_at is not null), cancelled_at desc, id
    limit 1
  `;
  return {
    terms,
    repeat:
      repeat === undefined
        ? null
        : {
            amountCents: repeat.amount_cents,
            nextPaymentAt: repeat.next_payment_at,
            status: repeat.status,
            cancelPending: repeat.cancel_pending,
          },
  };
}

export type MembershipEnd = "inactive" | "delete";

/**
 * Locks the membership, checks that it may be ended this way, and answers its repeat that is still
 * to take money, which must be cancelled first.
 */
export async function prepareEndIn(
  tx: AppTransaction,
  input: { readonly id: string; readonly today: string; readonly end: MembershipEnd },
): Promise<CancellableRepeat | null> {
  const row = await lockMembership(tx, input.id);
  if (
    input.end === "inactive" &&
    !canSetStatus(row.status, "inactive", row.terms.at(-1)!, input.today)
  ) {
    throw new MembershipError("invalid_status");
  }
  const [live] = await uncancelledRepeatsIn(tx, { membershipId: row.id, live: true });
  return live ?? null;
}

/**
 * What a staff cancel of this membership has to ask of the provider: its repeats not yet
 * cancelled. `not_found` when there is no such membership, or it never had a repeat.
 */
export async function repeatsToCancelIn(
  tx: AppTransaction,
  membershipId: string,
): Promise<CancellableRepeat[]> {
  const row = await lockMembership(tx, membershipId);
  const [any] = await tx`
    select 1 from app.membership_subscriptions
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${row.id}::uuid
    limit 1
  `;
  if (any === undefined) {
    throw new MembershipError("not_found");
  }
  return uncancelledRepeatsIn(tx, { membershipId: row.id });
}
