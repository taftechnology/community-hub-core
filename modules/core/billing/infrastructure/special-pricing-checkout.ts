// Special pricing and the setup fee override at Checkout, and the schedule the webhook attaches once
// the subscription exists (spec "Checkout (tenant)"). The notice for a waiting special price was sent
// when it was set, so nothing here sends email.

import { planByLookupKey } from "@community-hub/entitlements";
import type { Sql, TransactionSql } from "postgres";

import { BillingUnavailable, type StripeBilling, type StripeSubscription } from "../domain/port.js";
import { movePhases, sydneyStartOfDay } from "../domain/schedule-phases.js";
import {
  billingDateAfterPeriods,
  sydneyDate,
  type SpecialPriceStart,
} from "../domain/special-pricing.js";
import { readAccount } from "./accounts.js";
import { latestPlanPrice } from "./plan-prices.js";
import {
  checkSubscription,
  communityCount,
  createAndRecordSchedule,
  isPlanKey,
  phaseContext,
  stripeFailureOf,
  transact,
} from "./schedule-support.js";
import {
  ensureStripeObjects,
  failRow,
  readOpenSpecialPrice,
  readSetupFeeOverride,
  writeSpecialPrice,
  type SpecialPriceRecord,
} from "./special-pricing.js";
import { productFor } from "./stripe-products.js";

export interface CheckoutSpecialPricing {
  // A coupon for the session's `discounts`. Never set for a trial (S5).
  readonly discountCouponId?: string;
  // The client's custom Price, in place of the plan's list Price.
  readonly recurringPriceId?: string;
}

/**
 * A waiting price whose start date has begun is due now, so it is handled as "from the next
 * invoice": Stripe takes no schedule phase that ends before it starts. The stored row keeps its date.
 */
export function asDue<
  T extends { readonly starts: SpecialPriceStart; readonly startsOn: string | null },
>(record: T, now: Date): T {
  return record.starts === "on_date" &&
    record.startsOn !== null &&
    sydneyStartOfDay(record.startsOn).getTime() <= now.getTime()
    ? { ...record, starts: "next_invoice", startsOn: null }
    : record;
}

/**
 * What a waiting special price puts on a Checkout session. A coupon goes on only when there is no
 * trial (S5); a custom Price goes on whatever the trial, because a trial invoice is nil. A special
 * price against another plan, or one whose start date is still ahead, adds nothing: the webhook
 * attaches it after the subscription exists. A Stripe failure throws, so the Checkout is refused rather than
 * created at the list price.
 */
export async function checkoutSpecialPricing(
  deps: { sql: Sql | TransactionSql; stripe: StripeBilling; now: Date },
  input: { organisationId: string; planKey: string; trialing: boolean },
): Promise<CheckoutSpecialPricing> {
  const record = await readOpenSpecialPrice(deps.sql, input.organisationId);
  if (
    record === null ||
    record.state !== "waiting" ||
    record.planKey !== input.planKey ||
    asDue(record, deps.now).starts !== "next_invoice"
  ) {
    return {};
  }
  const objects = await ensureStripeObjects(deps, record);
  if (!objects.ok) {
    throw new BillingUnavailable("BILLING_UNKNOWN_PRICE");
  }
  if (record.kind === "custom_price") {
    return objects.priceId === null ? {} : { recurringPriceId: objects.priceId };
  }
  return input.trialing || objects.couponId === null ? {} : { discountCouponId: objects.couponId };
}

/**
 * The Price of the setup fee line for one Checkout while the fee is unpaid: `null` when the fee is
 * waived, an organisation Price when it is reduced, otherwise `undefined` (the list fee). A waiver
 * is never recorded as paid, so it keeps applying until an operator clears it.
 */
export async function checkoutSetupFeePrice(
  deps: { sql: Sql | TransactionSql; stripe: StripeBilling },
  organisationId: string,
): Promise<
  | { readonly kind: "list" }
  | { readonly kind: "waived" }
  | { readonly kind: "priced"; priceId: string }
> {
  const override = await readSetupFeeOverride(deps.sql, organisationId);
  if (override.amountMinor === null) {
    return { kind: "list" };
  }
  if (override.amountMinor === 0) {
    return { kind: "waived" };
  }
  const product = await productFor(deps.sql, "setup_fee");
  if (product === null) {
    throw new BillingUnavailable("BILLING_UNKNOWN_PRICE");
  }
  const price = await deps.stripe.createSetupFeePrice({
    organisationId,
    productId: product.stripeProductId,
    amountMinor: override.amountMinor,
    idempotencyKey: `setupfee:${organisationId}:${override.amountMinor}`,
  });
  return { kind: "priced", priceId: price.id };
}

export type AttachResult =
  | "unlinked"
  | "none"
  // Already attached: a replay, or a retry after the first run finished.
  | "replay"
  // Applied at Checkout already; nothing was written to Stripe, or only a return schedule.
  | "applied"
  | "scheduled"
  | "plan_changed"
  | "failed"
  // Stripe or the database failed part way; the caller throws so the webhook is retried.
  | "retry";

async function planKeyOf(
  sql: Sql | TransactionSql,
  sub: StripeSubscription,
): Promise<"starter" | "growth" | null> {
  if (isPlanKey(sub.planKeyTag)) {
    return sub.planKeyTag;
  }
  if (sub.lookupKey !== null) {
    const found = await planByLookupKey(sql as Sql, sub.lookupKey);
    return isPlanKey(found?.key) ? found.key : null;
  }
  return null;
}

function appliedAtCheckout(record: SpecialPriceRecord, sub: StripeSubscription): boolean {
  if (record.starts !== "next_invoice") {
    return false;
  }
  if (record.kind === "custom_price") {
    return record.stripePriceId !== null && sub.priceId === record.stripePriceId;
  }
  return (
    record.stripeCouponId !== null &&
    (sub.discounts ?? []).some((d) => d.chManaged && d.couponId === record.stripeCouponId)
  );
}

function months(record: SpecialPriceRecord): number | null {
  if (record.duration === "forever") {
    return null;
  }
  return record.duration === "once" ? 1 : record.durationMonths;
}

/**
 * After the subscription is linked: writes a waiting special price to Stripe where Checkout did not
 * already apply it (a trial, a start date, a custom price that must return to the list Price). It
 * holds the billing account's row lock, so two deliveries of the webhook cannot both write, and it
 * reads the special price's state under that lock, so a replay finds it already attached and writes
 * nothing (idempotency keys only last a day; Stripe retries for longer).
 */
export async function attachWaitingSpecialPrice(
  deps: { sql: Sql | TransactionSql; stripe: StripeBilling; now: Date },
  subscriptionId: string,
  sub: StripeSubscription,
): Promise<AttachResult> {
  return transact(deps.sql, async (tx) => {
    const rows = await tx<{ organisation_id: string }[]>`
      select organisation_id from platform.billing_accounts
      where stripe_subscription_id = ${subscriptionId}
      for update
    `;
    const found = rows[0];
    const account =
      found === undefined ? null : await readAccount(tx as unknown as Sql, found.organisation_id);
    if (account === null) {
      return "unlinked" as const;
    }
    const record = await readOpenSpecialPrice(tx, account.organisationId);
    if (record === null) {
      return "none" as const;
    }
    if (record.state !== "waiting") {
      return "replay" as const;
    }

    const planKey = await planKeyOf(tx, sub);
    if (planKey === null) {
      return "none" as const;
    }
    if (planKey !== record.planKey) {
      await failRow(tx, record.id, "plan_changed");
      return "plan_changed" as const;
    }
    const listPrice = await latestPlanPrice(tx, planKey);
    const checked = checkSubscription(sub, account.stripeScheduleId);
    if (listPrice === null || !checked.ok) {
      await failRow(tx, record.id, checked.ok ? "no_plan_price" : checked.error);
      return "failed" as const;
    }
    const quantity = await communityCount(tx, account.organisationId);
    const trialing = sub.trialEnd !== null && sub.trialEnd.getTime() > deps.now.getTime();

    const due = asDue(record, deps.now);

    try {
      if (appliedAtCheckout(due, sub)) {
        const n = months(record);
        // The first paid invoice: the one just paid, or the one at the end of the trial.
        const startsAt = trialing && sub.trialEnd !== null ? sub.trialEnd : checked.anchor;
        let endsOn: string | null = null;
        let endsAt: Date | null = null;
        if (n !== null) {
          // The months count from the first paid invoice: the invoice just paid, or the one at the
          // end of the trial.
          const periods = n + (trialing ? 1 : 0);
          const endAt = billingDateAfterPeriods(checked.anchor, checked.currentPeriodEnd, periods);
          endsOn = sydneyDate(endAt);
          endsAt = endAt;
          if (record.kind === "custom_price") {
            await returnToListPrice(
              { sql: tx, stripe: deps.stripe, now: deps.now },
              record,
              sub,
              {
                organisationId: account.organisationId,
                stripeScheduleId: account.stripeScheduleId,
                quantity,
              },
              {
                anchor: checked.anchor,
                currentPeriodEnd: checked.currentPeriodEnd,
                endAt,
                periods,
                listPriceId: listPrice.stripePriceId,
              },
            );
          }
        }
        await tx`
          update platform.special_prices
          set state = 'scheduled', ends_on = ${endsOn}::date,
              starts_at = ${startsAt}, ends_at = ${endsAt}
          where id = ${record.id}::uuid and state = 'waiting'
        `;
        return "applied" as const;
      }

      const written = await writeSpecialPrice(
        { sql: tx, stripe: deps.stripe, now: deps.now },
        due,
        sub,
        {
          organisationId: account.organisationId,
          stripeScheduleId: account.stripeScheduleId,
          quantity,
        },
        listPrice.stripePriceId,
      );
      if (!written.ok) {
        await failRow(tx, record.id, written.error);
        return "failed" as const;
      }
      await tx`
        update platform.special_prices set state = 'scheduled'
        where id = ${record.id}::uuid and state = 'waiting'
      `;
      return "scheduled" as const;
    } catch (thrown) {
      if (stripeFailureOf(thrown) === null) {
        throw thrown;
      }
      // Committed as it is: a schedule recorded before the failure stays recorded, so the retry
      // treats it as our own (ADR 0036, decision 3).
      return "retry" as const;
    }
  });
}

// A custom Price for a set number of months, already on the subscription from Checkout: a schedule
// that keeps it until the end date and then returns to the plan's current list Price.
async function returnToListPrice(
  deps: { sql: Sql | TransactionSql; stripe: StripeBilling; now: Date },
  record: SpecialPriceRecord,
  sub: StripeSubscription,
  account: { organisationId: string; stripeScheduleId: string | null; quantity: number },
  input: {
    anchor: Date;
    currentPeriodEnd: Date;
    endAt: Date;
    periods: number;
    listPriceId: string;
  },
): Promise<void> {
  const schedule = await createAndRecordSchedule(deps, {
    organisationId: record.organisationId,
    changeId: record.id,
    subscriptionId: sub.id,
    recordedScheduleId: account.stripeScheduleId,
    record: async (scheduleId) => {
      await deps.sql`
        update platform.special_prices set stripe_schedule_id = ${scheduleId}
        where id = ${record.id}::uuid
      `;
    },
  });
  const context = phaseContext({
    schedule,
    sub,
    quantity: account.quantity,
    returnPriceId: input.listPriceId,
    now: deps.now,
  });
  const phases = movePhases(context, {
    anchor: input.anchor,
    currentPeriodEnd: input.currentPeriodEnd,
    startsAt: input.endAt,
    periods: input.periods,
    toPriceId: input.listPriceId,
    now: deps.now,
  });
  await deps.stripe.updateSchedulePhases({
    scheduleId: schedule.id,
    organisationId: record.organisationId,
    phases,
    changeId: record.id,
    recordedScheduleId: schedule.id,
    idempotencyKey: `schedule:${record.organisationId}:${record.id}:phases:${account.quantity}`,
  });
}
