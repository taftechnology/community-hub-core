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
 * What staff do with a payment another module owns: a membership's or an order's. Every function
 * takes the rows of its own purpose only, so a gift's payment, or the other module's, can't be
 * read, finished or refunded through it. The purpose is fixed by the function a module calls and
 * never comes from a request.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type OwnedPurpose = "membership" | "order";

/** The smallest part a refund can be, and the column's largest amount. */
const REFUND_MAX_CENTS = 10_000_000;

export interface PurposePaymentMoney {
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

export type MembershipPaymentMoney = PurposePaymentMoney;
export type OrderPaymentMoney = PurposePaymentMoney;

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
): Promise<PurposePaymentMoney> {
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
  purpose: OwnedPurpose,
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
      and purpose = ${purpose} and id = any(${[...paymentIds]}::uuid[])
    order by id
    ${lock ? tx`for update` : tx``}
  `;
}

async function readPaymentsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  purpose: OwnedPurpose,
  paymentIds: readonly string[],
): Promise<Map<string, PurposePaymentMoney>> {
  const found = new Map<string, PurposePaymentMoney>();
  for (const row of await rowsOf(tx, scope, purpose, paymentIds, false)) {
    found.set(row.id, await moneyOf(tx, scope, row));
  }
  return found;
}

export function readMembershipPaymentsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentIds: readonly string[],
): Promise<Map<string, MembershipPaymentMoney>> {
  return readPaymentsIn(tx, scope, "membership", paymentIds);
}

export function readOrderPaymentsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentIds: readonly string[],
): Promise<Map<string, OrderPaymentMoney>> {
  return readPaymentsIn(tx, scope, "order", paymentIds);
}

async function lockPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  purpose: OwnedPurpose,
  paymentId: string,
): Promise<PurposePaymentMoney | undefined> {
  const [row] = await rowsOf(tx, scope, purpose, [paymentId], true);
  return row === undefined ? undefined : moneyOf(tx, scope, row);
}

/** The same, with the payment's row locked until the caller's transaction ends. */
export function lockMembershipPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<MembershipPaymentMoney | undefined> {
  return lockPaymentIn(tx, scope, "membership", paymentId);
}

export function lockOrderPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<OrderPaymentMoney | undefined> {
  return lockPaymentIn(tx, scope, "order", paymentId);
}

async function settleReviewedPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  purpose: OwnedPurpose,
  paymentId: string,
): Promise<void> {
  assertIds(scope, [paymentId]);
  await tx`
    update app.payments set status = 'paid', review_reason = null
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${paymentId}::uuid and purpose = ${purpose} and status = 'review'
      and settled_at is not null
  `;
}

/** A held payment that staff accepted as what it is: it becomes paid. */
export function settleReviewedMembershipPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<void> {
  return settleReviewedPaymentIn(tx, scope, "membership", paymentId);
}

export function settleReviewedOrderPaymentIn(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<void> {
  return settleReviewedPaymentIn(tx, scope, "order", paymentId);
}

export interface PurposeRefundInput {
  readonly paymentId: string;
  readonly amountCents?: number;
  readonly requestedBy: string;
}

export type PurposeRefundCommit = (
  tx: AppTransaction,
  done: {
    readonly paymentId: string;
    readonly refundId: string;
    /** The refunds so far, and what the payment took. */
    readonly refundedCents: number;
    readonly takenCents: number;
  },
) => Promise<void>;

function refundPayment(
  deps: RefundDeps,
  scope: LedgerScope,
  purpose: OwnedPurpose,
  input: PurposeRefundInput,
  onCommitting?: PurposeRefundCommit,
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
      const [row] = await rowsOf(tx, scope, purpose, [input.paymentId], true);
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

/**
 * Refunds a membership payment, whole (`amountCents` left out) or part, by the same steps as a
 * gift's. A paid payment, or one held for review whose taken amount is known.
 */
export function refundMembershipPayment(
  deps: RefundDeps,
  scope: LedgerScope,
  input: PurposeRefundInput,
  onCommitting?: PurposeRefundCommit,
): Promise<RefundResult> {
  return refundPayment(deps, scope, "membership", input, onCommitting);
}

/** The same for an order's payment. Who may refund is checked in the route. */
export function refundOrderPayment(
  deps: RefundDeps,
  scope: LedgerScope,
  input: PurposeRefundInput,
  onCommitting?: PurposeRefundCommit,
): Promise<RefundResult> {
  return refundPayment(deps, scope, "order", input, onCommitting);
}
