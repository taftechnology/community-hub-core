import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { GivingError, PAYMENT_NOT_SUCCEEDED } from "../domain/error.js";
import type { RefundRecord } from "./donations.js";
import type { LedgerScope } from "./ledger.js";

/**
 * The provider's own codes that mean "no, and nothing was done": the refund row is marked failed.
 * A timeout, a 5xx, a request still running and a rate limit are not in the list: the refund may
 * have been made, so the row stays pending and the retry sends the same key.
 */
const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  "amount_too_large",
  "already_refunded",
  "not_found",
  "account_not_ready",
  "invalid_text",
  "invalid_url",
  "key_mode_mismatch",
  "fee_not_supported",
]);

/** The provider may forget a key after 24 hours, so an older refund is checked before a retry. */
const CHECK_AFTER_MS = 23 * 60 * 60 * 1000;

export interface RefundProvider {
  refund(
    accountRef: string,
    providerRef: string,
    refundId: string,
    amountMinor?: number,
  ): Promise<{ readonly refundId: string }>;
  getPayment(
    accountRef: string,
    providerRef: string,
  ): Promise<{ readonly status: string; readonly amountRefundedMinor: number }>;
}

export interface RefundDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly provider: RefundProvider;
}

/** A payment whose row the caller has locked and found refundable. */
export interface RefundablePayment {
  readonly paymentId: string;
  readonly paymentIntentId: string;
  readonly accountId: string;
  readonly amountCents: number;
  readonly refundedCents: number;
}

export interface RefundResult {
  readonly refundId: string;
  readonly paymentId: string;
  readonly amountCents: number;
  readonly refundedCents: number;
  readonly status: "refunded" | "partly_refunded";
}

function paymentErrorCode(error: unknown): string | null {
  if (error instanceof Error && error.name === "PaymentError") {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

export async function refundRecords(
  tx: AppTransaction,
  scope: LedgerScope,
  paymentId: string,
): Promise<RefundRecord[]> {
  const rows = await tx<
    { id: string; amount_cents: number; status: RefundRecord["status"]; created_at: Date }[]
  >`
    select id, amount_cents, status, created_at from app.payment_refunds
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and payment_id = ${paymentId}::uuid
    order by created_at, id
  `;
  return rows.map((r) => ({
    id: r.id,
    amountCents: r.amount_cents,
    status: r.status,
    createdAt: r.created_at,
  }));
}

/** What is already refunded in core's ledger: the larger of Stripe's total and the done rows. */
export function refundedSoFar(refundedCents: number, refunds: readonly RefundRecord[]): number {
  const done = refunds.filter((r) => r.status === "done").reduce((n, r) => n + r.amountCents, 0);
  return Math.max(refundedCents, done);
}

/**
 * The provider's total for a payment that succeeded. Any failure reads as "did not answer", and
 * travels as the cause so that the request's log line can name it.
 */
async function providerRefunded(
  provider: RefundProvider,
  accountRef: string,
  providerRef: string,
): Promise<number> {
  let read;
  try {
    read = await provider.getPayment(accountRef, providerRef);
  } catch (cause) {
    throw new GivingError("provider_unavailable", { cause });
  }
  if (read.status !== "succeeded") {
    throw new GivingError("provider_unavailable", { cause: PAYMENT_NOT_SUCCEEDED });
  }
  return read.amountRefundedMinor;
}

/**
 * The three steps of every refund: a pending row under the payment's lock, the provider call with
 * no transaction open, then the result. A retry of a pending refund reuses its row and key; an old
 * one is first checked with the provider, and closed without sending if it already went through.
 * `amountCents` of `null` is all that is left. `lock` locks the payment's row and throws for one
 * that can't be refunded; `onCommitting` runs in the last transaction.
 */
export async function runRefund(
  deps: RefundDeps,
  scope: LedgerScope,
  input: { readonly amountCents: number | null; readonly requestedBy: string },
  lock: (tx: AppTransaction) => Promise<RefundablePayment>,
  onCommitting?: (
    tx: AppTransaction,
    done: { readonly refundId: string; readonly refundedCents: number } & RefundablePayment,
  ) => Promise<void>,
): Promise<RefundResult> {
  const opened = await withAppTransaction(deps.sql, scope, async (tx) => {
    const payment = await lock(tx);
    const refunds = await refundRecords(tx, scope, payment.paymentId);
    const pending = refunds.find((r) => r.status === "pending");
    if (pending !== undefined) {
      // A retry of the same refund reuses its row and key. Another amount waits.
      if (input.amountCents !== null && pending.amountCents !== input.amountCents) {
        throw new GivingError("refund_pending");
      }
      return {
        ...payment,
        refundId: pending.id,
        amount: pending.amountCents,
        knownCents: refundedSoFar(payment.refundedCents, refunds),
        check: deps.now().getTime() - pending.createdAt.getTime() >= CHECK_AFTER_MS,
      };
    }
    const knownCents = refundedSoFar(payment.refundedCents, refunds);
    const available = payment.amountCents - knownCents;
    if (available <= 0) {
      throw new GivingError("already_refunded");
    }
    const amount = input.amountCents ?? available;
    if (amount > available) {
      throw new GivingError("amount_too_large");
    }
    const refundId = newId();
    await tx`
      insert into app.payment_refunds (
        org_id, community_id, id, payment_id, amount_cents, status, requested_by, created_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${refundId}::uuid,
        ${payment.paymentId}::uuid, ${amount}, 'pending',
        ${input.requestedBy}::uuid, ${deps.now()}
      )
    `;
    return { ...payment, refundId, amount, knownCents, check: false };
  });

  const providerCents = opened.check
    ? await providerRefunded(deps.provider, opened.accountId, opened.paymentIntentId)
    : 0;
  // The check doesn't say which refund it was, so a refund closed by it names itself.
  const covered = opened.check && providerCents >= opened.knownCents + opened.amount;

  let made: { readonly refundId: string };
  try {
    made = covered
      ? { refundId: `checked:${opened.refundId}` }
      : await deps.provider.refund(
          opened.accountId,
          opened.paymentIntentId,
          opened.refundId,
          opened.amount,
        );
  } catch (error) {
    const code = paymentErrorCode(error);
    if (code !== null && DEFINITE_REFUSALS.has(code)) {
      await withAppTransaction(
        deps.sql,
        scope,
        (tx) => tx`
          update app.payment_refunds set status = 'failed'
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${opened.refundId}::uuid and status = 'pending'
        `,
      );
      if (code === "amount_too_large" || code === "already_refunded") {
        throw new GivingError(code);
      }
    }
    // A timeout or a 5xx leaves the row pending for the retry.
    throw error;
  }

  return withAppTransaction(deps.sql, scope, async (tx) => {
    const payment = await tx<{ amount_cents: number; refunded_cents: number }[]>`
      select amount_cents, refunded_cents from app.payments
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${opened.paymentId}::uuid
      for update
    `;
    const head = payment[0];
    if (head === undefined) {
      throw new GivingError("not_found");
    }
    await tx`
      update app.payment_refunds
      set status = 'done', provider_refund_id = ${made.refundId}
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${opened.refundId}::uuid and status = 'pending'
    `;
    const refunds = await refundRecords(tx, scope, opened.paymentId);
    const total = Math.min(
      head.amount_cents,
      Math.max(refundedSoFar(head.refunded_cents, refunds), covered ? providerCents : 0),
    );
    await tx`
      update app.payments set refunded_cents = ${total}
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${opened.paymentId}::uuid
    `;
    await onCommitting?.(tx, { ...opened, refundedCents: total });
    return {
      refundId: opened.refundId,
      paymentId: opened.paymentId,
      amountCents: opened.amount,
      refundedCents: total,
      status: total >= head.amount_cents ? "refunded" : "partly_refunded",
    } as const;
  });
}
