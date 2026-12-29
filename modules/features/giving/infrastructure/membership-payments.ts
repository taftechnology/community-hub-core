import type { AppTransaction } from "@community-hub/db";

import { GivingError } from "../domain/error.js";
import type { LedgerScope } from "./ledger.js";
import {
  refundedSoFar,
  refundRecords,
  runRefund,
  type RefundDeps,
  type RefundResult,
} from "./refunds.js";

/**
 * What staff do with a membership's payment. Every function takes `purpose = 'membership'` rows
 * only, so a gift's payment can't be read, finished or refunded through here.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The smallest part a refund can be, and the column's largest amount. */
const REFUND_MAX_CENTS = 10_000_000;

export interface MembershipPaymentMoney {
  readonly paymentId: string;
  readonly status: string;
  /** What was taken. `null` when core doesn't know it, and for a payment that took nothing. */
  readonly takenCents: number | null;
  readonly refundedCents: number;
  /** What a refund may still take back. */
  readonly refundableCents: number;
  /** A refund asked and not yet answered. */
  readonly pendingRefundCents: number | null;
  readonly disputed: boolean;
  readonly paidAt: Date | null;
}

interface Row {
  readonly id: string;
  readonly status: string;
  readonly amount_cents: number;
  readonly refunded_cents: number;
  readonly settled_at: Date | null;
  readonly payment_intent_id: string | null;
  readonly provider_account_id: string;
}

/**
 * A held payment has `settled_at` only when what was taken is in `amount_cents` (see the ledger's
 * `settle`): without it the amount taken is unknown.
 */
function takenOf(row: Row): number | null {
  if (row.status === "paid" || row.status === "disputed" || row.status === "dispute_lost") {
    return row.amount_cents;
  }
  return row.status === "review" && row.settled_at !== null ? row.amount_cents : null;
}

async function moneyOf(
  tx: AppTransaction,
  scope: LedgerScope,
  row: Row,
): Promise<MembershipPaymentMoney> {
  const refunds = await refundRecords(tx, scope, row.id);
  const taken = takenOf(row);
  const refunded = refundedSoFar(row.refunded_cents, refunds);
  const open = row.status === "paid" || row.status === "review";
  return {
    paymentId: row.id,
    status: row.status,
    takenCents: taken,
    refundedCents: refunded,
    refundableCents: open && taken !== null ? Math.max(0, taken - refunded) : 0,
    pendingRefundCents: refunds.find((r) => r.status === "pending")?.amountCents ?? null,
    disputed: row.status === "disputed" || row.status === "dispute_lost",
    paidAt: taken === null ? null : row.settled_at,
  };
}

function assertIds(scope: LedgerScope, ids: readonly string[]): void {
  if (![scope.orgId, scope.communityId, ...ids].every((id) => UUID_RE.test(id))) {
    throw new GivingError("invalid_input");
  }
}

async function rowsOf(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentIds: readonly string[],
  lock: boolean,
): Promise<Row[]> {
  assertIds(scope, paymentIds);
  if (paymentIds.length === 0) {
    return [];
  }
  return tx<Row[]>`
    select id::text as id, status, amount_cents, refunded_cents, settled_at, payment_intent_id,
      provider_account_id
    from app.payments
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and purpose = 'membership' and id = any(${[...paymentIds]}::uuid[])
    order by id
    ${lock ? tx`for update` : tx``}
  `;
}

export async function readMembershipPaymentsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentIds: readonly string[],
): Promise<Map<string, MembershipPaymentMoney>> {
  const found = new Map<string, MembershipPaymentMoney>();
  for (const row of await rowsOf(tx, scope, paymentIds, false)) {
    found.set(row.id, await moneyOf(tx, scope, row));
  }
  return found;
}

/** The same, with the payment's row locked until the caller's transaction ends. */
export async function lockMembershipPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<MembershipPaymentMoney | undefined> {
  const [row] = await rowsOf(tx, scope, [paymentId], true);
  return row === undefined ? undefined : moneyOf(tx, scope, row);
}

/** A held payment that staff accepted as what it is: it becomes paid. */
export async function settleReviewedMembershipPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<void> {
  assertIds(scope, [paymentId]);
  await tx`
    update app.payments set status = 'paid', review_reason = null
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${paymentId}::uuid and purpose = 'membership' and status = 'review'
      and settled_at is not null
  `;
}

/**
 * Refunds a membership payment, whole (`amountCents` left out) or part, by the same steps as a
 * gift's. A paid payment, or one held for review whose taken amount is known.
 */
export function refundMembershipPayment(
  deps: RefundDeps,
  scope: LedgerScope,
  input: {
    readonly paymentId: string;
    readonly amountCents?: number;
    readonly requestedBy: string;
  },
  onCommitting?: (
    tx: AppTransaction,
    done: {
      readonly paymentId: string;
      readonly refundId: string;
      /** The refunds so far, and what the payment took. */
      readonly refundedCents: number;
      readonly takenCents: number;
    },
  ) => Promise<void>,
): Promise<RefundResult> {
  assertIds(scope, [input.paymentId, input.requestedBy]);
  const amount = input.amountCents ?? null;
  if (amount !== null && !(Number.isInteger(amount) && amount >= 1 && amount <= REFUND_MAX_CENTS)) {
    throw new GivingError("invalid_input");
  }
  return runRefund(
    deps,
    scope,
    { amountCents: amount, requestedBy: input.requestedBy },
    async (tx) => {
      const [row] = await rowsOf(tx, scope, [input.paymentId], true);
      if (row === undefined) {
        throw new GivingError("not_found");
      }
      const open = row.status === "paid" || row.status === "review";
      if (!open || takenOf(row) === null || row.payment_intent_id === null) {
        throw new GivingError("not_refundable");
      }
      return {
        paymentId: row.id,
        paymentIntentId: row.payment_intent_id,
        accountId: row.provider_account_id,
        amountCents: row.amount_cents,
        refundedCents: row.refunded_cents,
      };
    },
    onCommitting === undefined
      ? undefined
      : (tx, done) =>
          onCommitting(tx, {
            paymentId: done.paymentId,
            refundId: done.refundId,
            refundedCents: done.refundedCents,
            takenCents: done.amountCents,
          }),
  );
}
