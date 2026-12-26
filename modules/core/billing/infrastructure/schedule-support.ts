// What special pricing (Task 5), the Checkout and webhook attach (Task 6) and price moves (Task 7)
// share: reading an organisation's billing context, the schedule steps, and the Stripe failures.

import { currentPlan, planByLookupKey } from "@community-hub/entitlements";
import { listCommunityIds } from "@community-hub/tenancy";
import type { Sql, TransactionSql } from "postgres";

import {
  BillingUnavailable,
  type StripeBilling,
  type StripeSchedule,
  type StripeSubscription,
} from "../domain/port.js";
import type { PhaseContext } from "../domain/schedule-phases.js";
import { readAccount, type BillingAccount } from "./accounts.js";
import { latestPlanPrice, type PlanPrice } from "./plan-prices.js";

export type PlanKey = "starter" | "growth";

// A send claim older than this is stale: its sender may have crashed, so a retry sends again.
export const SEND_CLAIM_STALE_MS = 10 * 60_000;

export async function transact<T>(
  sql: Sql | TransactionSql,
  fn: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  if ("savepoint" in sql) {
    return (await sql.savepoint(fn as never)) as T;
  }
  return (await sql.begin(fn as never)) as T;
}

export interface BillingContext {
  readonly account: BillingAccount;
  readonly planKey: PlanKey | null;
  // The plan's current list Price.
  readonly listPrice: PlanPrice | null;
}

export function isPlanKey(value: string | null | undefined): value is PlanKey {
  return value === "starter" || value === "growth";
}

// Starter, Growth: the plan's name in a notice.
export function planName(planKey: string): string {
  return planKey.charAt(0).toUpperCase() + planKey.slice(1);
}

export async function loadBillingContext(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<BillingContext | null> {
  const account = await readAccount(sql as Sql, organisationId);
  if (account === null) {
    return null;
  }
  const byLookup =
    account.planLookupKey === null
      ? null
      : await planByLookupKey(sql as Sql, account.planLookupKey);
  const key = byLookup?.key ?? (await currentPlan(sql as Sql, organisationId))?.key ?? null;
  const planKey = isPlanKey(key) ? key : null;
  const listPrice = planKey === null ? null : await latestPlanPrice(sql, planKey);
  return { account, planKey, listPrice };
}

// A subscription Stripe still bills.
export function hasLiveSubscription(account: BillingAccount): boolean {
  return (
    account.stripeSubscriptionId !== null &&
    account.stripeStatus !== "canceled" &&
    account.stripeStatus !== "incomplete_expired"
  );
}

// What a schedule or a notice is written with: the number of communities, suspended ones included
// (stripe-billing D1), and never under one. billing_accounts.quantity is not used: the webhook
// refreshes it, so it is behind just after a community is added.
export async function communityCount(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<number> {
  return Math.max((await listCommunityIds(sql as Sql, organisationId)).length, 1);
}

// The same, read once the billing account row is free, so a reconcile in flight finishes first. For
// the count a Stripe write is about to carry.
export async function lockedCommunityCount(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<number> {
  return transact(sql, async (tx) => {
    await tx`
      select 1 from platform.billing_accounts
      where organisation_id = ${organisationId}::uuid for update
    `;
    return communityCount(tx, organisationId);
  });
}

export type StripeFailureCode =
  "stripe_unavailable" | "stripe_schedule_foreign" | "stripe_discount_foreign";

// What a thrown Stripe failure means to the caller.
export function stripeFailureOf(thrown: unknown): StripeFailureCode | null {
  if (!(thrown instanceof BillingUnavailable)) {
    return null;
  }
  if (thrown.code === "STRIPE_SCHEDULE_FOREIGN") {
    return "stripe_schedule_foreign";
  }
  if (thrown.code === "STRIPE_DISCOUNT_FOREIGN") {
    return "stripe_discount_foreign";
  }
  return "stripe_unavailable";
}

// A subscription the schedule and discount steps can be written for, or why not.
export type SubscriptionCheck =
  | {
      readonly ok: true;
      readonly anchor: Date;
      readonly currentPeriodEnd: Date;
      readonly priceId: string;
    }
  | { readonly ok: false; readonly error: StripeFailureCode };

// Community Hub writes only to a schedule it owns, and only beside a discount it owns (spec
// "Empty, error and offline states"). Checked before anything is written.
export function checkSubscription(
  sub: StripeSubscription,
  recordedScheduleId: string | null,
): SubscriptionCheck {
  if (
    sub.scheduleId !== null &&
    sub.scheduleId !== undefined &&
    sub.scheduleId !== recordedScheduleId
  ) {
    return { ok: false, error: "stripe_schedule_foreign" };
  }
  if ((sub.discounts ?? []).some((discount) => !discount.chManaged)) {
    return { ok: false, error: "stripe_discount_foreign" };
  }
  if (
    sub.billingCycleAnchor === null ||
    sub.billingCycleAnchor === undefined ||
    sub.currentPeriodEnd === null ||
    sub.priceId === null
  ) {
    // Without the anchor, the period end and the Price no billing date can be worked out.
    return { ok: false, error: "stripe_unavailable" };
  }
  return {
    ok: true,
    anchor: sub.billingCycleAnchor,
    currentPeriodEnd: sub.currentPeriodEnd,
    priceId: sub.priceId,
  };
}

// True when the change has begun as far as Stripe shows: the schedule is no longer active, or a
// phase after the first (or any phase on the new Price) has started.
export function newPhaseHasBegun(
  schedule: StripeSchedule,
  now: Date,
  newPriceId: string | null,
): boolean {
  if (schedule.status !== undefined && schedule.status !== "active") {
    return true;
  }
  return schedule.phases.some(
    (phase, index) =>
      phase.startDate.getTime() <= now.getTime() &&
      (index >= 1 || (newPriceId !== null && phase.priceId === newPriceId)),
  );
}

// The start of the phase that is current now.
export function currentPhaseStart(schedule: StripeSchedule, now: Date): Date {
  const started = schedule.phases.filter((phase) => phase.startDate.getTime() <= now.getTime());
  const phase = started[started.length - 1] ?? schedule.phases[0];
  if (phase === undefined) {
    throw new BillingUnavailable("STRIPE_API");
  }
  return phase.startDate;
}

export function phaseContext(input: {
  schedule: StripeSchedule;
  sub: StripeSubscription;
  quantity: number;
  returnPriceId: string;
  now: Date;
}): PhaseContext {
  const trialing =
    input.sub.trialEnd !== null && input.sub.trialEnd.getTime() > input.now.getTime();
  return {
    phaseStart: currentPhaseStart(input.schedule, input.now),
    quantity: input.quantity,
    taxRateId: input.sub.taxRateId,
    currentPriceId: input.sub.priceId ?? "",
    returnPriceId: input.returnPriceId,
    trialEnd: trialing ? input.sub.trialEnd : null,
  };
}

// Creates the schedule from the subscription and records its id on the billing account BEFORE any
// phase is written, so a crash after this point leaves a schedule the next try treats as our own
// (ADR 0036, decision 3). `record` also stores it on the change.
export async function createAndRecordSchedule(
  deps: {
    sql: Sql | TransactionSql;
    stripe: StripeBilling;
  },
  input: {
    organisationId: string;
    changeId: string;
    subscriptionId: string;
    recordedScheduleId: string | null;
    record: (scheduleId: string) => Promise<void>;
  },
): Promise<StripeSchedule> {
  const schedule = await deps.stripe.createScheduleFromSubscription({
    subscriptionId: input.subscriptionId,
    organisationId: input.organisationId,
    changeId: input.changeId,
    step: "create",
    recordedScheduleId: input.recordedScheduleId,
    idempotencyKey: `schedule:${input.organisationId}:${input.changeId}:create`,
  });
  await deps.sql`
    update platform.billing_accounts
    set stripe_schedule_id = ${schedule.id}
    where organisation_id = ${input.organisationId}::uuid
  `;
  await input.record(schedule.id);
  // Only now, with the id recorded, is the marker set. A crash before this leaves a schedule known
  // by its recorded id; the next try finds it and marks it.
  return deps.stripe.markSchedule({
    scheduleId: schedule.id,
    organisationId: input.organisationId,
    changeId: input.changeId,
    recordedScheduleId: schedule.id,
    idempotencyKey: `schedule:${input.organisationId}:${input.changeId}:mark`,
  });
}
