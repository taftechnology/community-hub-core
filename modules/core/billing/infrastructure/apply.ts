import { assignPlan, currentPlan } from "@community-hub/entitlements";
import { listCommunityIds } from "@community-hub/tenancy";
import type { Sql, TransactionSql } from "postgres";

import type { StripeBilling, StripeSubscription } from "../domain/port.js";
import { transition } from "../domain/transition.js";
import { readAccount } from "./accounts.js";
import { currentSettings } from "./settings.js";
import { readOpenSpecialPrice } from "./special-pricing.js";

export interface ApplySubscriptionHooks {
  afterLock?: () => Promise<void>;
}

export type ApplySubscriptionResult = "applied" | "unlinked" | "unknown_price";

type LockedAccountRow = {
  organisation_id: string;
  mode: string;
  stripe_status: string | null;
  unpaid_since: Date | null;
  grace_until: Date | null;
  trial_used_at: Date | null;
  stripe_schedule_id: string | null;
};

type ResolvedPlan = { key: string; stripeLookupKey: string | null };

const TAGGED_PLAN_KEYS: ReadonlySet<string> = new Set(["starter", "growth"]);

// The plan comes from the Price's `ch_plan_key` tag first (it survives a lookup
// key moving to a newer Price), then from the lookup key. `setup_fee` never
// names a plan.
async function resolvePlan(
  tx: TransactionSql,
  planKeyTag: string | null,
  lookupKey: string | null,
): Promise<ResolvedPlan | null> {
  if (planKeyTag !== null && TAGGED_PLAN_KEYS.has(planKeyTag)) {
    const rows = await tx<{ key: string; stripe_lookup_key: string | null }[]>`
      select key, stripe_lookup_key from platform.plans where key = ${planKeyTag} limit 1
    `;
    if (rows[0]) {
      return { key: rows[0].key, stripeLookupKey: rows[0].stripe_lookup_key };
    }
  }
  if (lookupKey) {
    const rows = await tx<{ key: string; stripe_lookup_key: string | null }[]>`
      select key, stripe_lookup_key from platform.plans
      where stripe_lookup_key = ${lookupKey} limit 1
    `;
    if (rows[0]) {
      return { key: rows[0].key, stripeLookupKey: rows[0].stripe_lookup_key };
    }
  }
  return null;
}

// Moves a special price and a price move along from what the subscription shows now, and clears a
// schedule id Stripe has released (the schedule ended, or was removed in the Dashboard). Called with
// the billing account row locked, from the subscription Stripe just returned.
export async function advanceChanges(
  tx: TransactionSql,
  organisationId: string,
  recordedScheduleId: string | null,
  sub: StripeSubscription,
  now: Date,
): Promise<void> {
  const trialing =
    sub.status === "trialing" || (sub.trialEnd !== null && sub.trialEnd.getTime() > now.getTime());

  const special = await readOpenSpecialPrice(tx, organisationId);
  if (special !== null && special.state !== "waiting") {
    const inEffect =
      special.kind === "custom_price"
        ? special.stripePriceId !== null && sub.priceId === special.stripePriceId
        : special.stripeCouponId !== null &&
          (sub.discounts ?? []).some((d) => d.couponId === special.stripeCouponId);
    // The states follow the special price's own window, recorded from the schedule phase or coupon
    // period written to Stripe, and what Stripe reports of the subscription. A `once` coupon is gone
    // from the subscription after its invoice, so its absence alone says nothing about the start.
    const startedByClock = special.startsAt !== null && now.getTime() >= special.startsAt.getTime();
    const endedByClock = special.endsAt !== null && now.getTime() >= special.endsAt.getTime();
    let state: string = special.state;
    if (
      state === "scheduled" &&
      startedByClock &&
      !trialing &&
      (special.kind !== "custom_price" || inEffect || endedByClock)
    ) {
      state = "active";
      await tx`
        update platform.special_prices set state = 'active'
        where id = ${special.id}::uuid and state = 'scheduled'
      `;
    }
    // Over once its last period is past and Stripe no longer applies it. One with no end ends when
    // Stripe stops applying it (removed in the Dashboard, or an early end took effect).
    const over = special.endsAt === null ? !inEffect : endedByClock && !inEffect;
    if ((state === "active" || state === "ending") && over) {
      await tx`
        update platform.special_prices set state = 'ended'
        where id = ${special.id}::uuid and state in ('active', 'ending')
      `;
    }
  }

  if (sub.priceId !== null) {
    await tx`
      update platform.price_moves set state = 'applied'
      where organisation_id = ${organisationId}::uuid
        and state = 'scheduled' and to_stripe_price_id = ${sub.priceId}
    `;
  }

  if (recordedScheduleId !== null && (sub.scheduleId ?? null) === null) {
    await tx`
      update platform.billing_accounts set stripe_schedule_id = null
      where organisation_id = ${organisationId}::uuid and stripe_schedule_id = ${recordedScheduleId}
    `;
  }
}

export async function applySubscription(
  sql: Sql,
  port: Pick<StripeBilling, "retrieveSubscription">,
  subscriptionId: string,
  now: Date,
  hooks?: ApplySubscriptionHooks,
): Promise<ApplySubscriptionResult> {
  const runTx =
    typeof sql.begin === "function"
      ? sql.begin.bind(sql)
      : (sql as unknown as TransactionSql).savepoint.bind(sql);

  const txResult = await runTx(async (tx) => {
    const rows = await tx<LockedAccountRow[]>`
      select
        organisation_id,
        mode,
        stripe_status,
        unpaid_since,
        grace_until,
        trial_used_at,
        stripe_schedule_id
      from platform.billing_accounts
      where stripe_subscription_id = ${subscriptionId}
      for update
    `;

    if (rows.length === 0 || !rows[0]) {
      return { outcome: "unlinked" as const };
    }

    const account = rows[0];

    await hooks?.afterLock?.();

    const settings = await currentSettings(tx);
    if (!settings) {
      throw new Error("BILLING_SETTINGS_MISSING");
    }
    const sub = await port.retrieveSubscription(subscriptionId);

    const graceDays = settings.graceDays;
    const trans = transition(
      {
        stripeStatus: account.stripe_status,
        unpaidSince: account.unpaid_since,
        graceUntil: account.grace_until,
      },
      sub.status,
      now,
      graceDays,
    );

    const plan = await resolvePlan(tx, sub.planKeyTag, sub.lookupKey);

    const isTrial = sub.status === "trialing" || sub.trialEnd !== null;

    await tx`
      update platform.billing_accounts
      set
        stripe_customer_id = coalesce(${sub.customerId}, stripe_customer_id),
        stripe_subscription_id = ${subscriptionId},
        stripe_status = ${sub.status},
        plan_lookup_key = ${plan ? plan.stripeLookupKey : tx`plan_lookup_key`},
        stripe_price_id = ${sub.priceId},
        quantity = ${sub.quantity},
        current_period_end = ${sub.currentPeriodEnd},
        trial_end = ${sub.trialEnd},
        trial_used_at = ${isTrial ? tx`coalesce(trial_used_at, ${now})` : tx`trial_used_at`},
        unpaid_since = ${trans.unpaidSince},
        grace_until = ${trans.graceUntil},
        tax_rate_id = ${sub.taxRateId},
        synced_at = ${now}
      where organisation_id = ${account.organisation_id}::uuid
    `;

    await advanceChanges(tx, account.organisation_id, account.stripe_schedule_id, sub, now);

    return {
      outcome: "committed" as const,
      organisationId: account.organisation_id,
      mode: account.mode,
      planKey: plan ? plan.key : null,
    };
  });

  if (txResult.outcome === "unlinked") {
    return "unlinked";
  }

  if (txResult.mode === "self_serve") {
    if (!txResult.planKey) {
      return "unknown_price";
    }

    const current = await currentPlan(sql, txResult.organisationId);
    if (!current || current.key !== txResult.planKey) {
      await assignPlan(sql, {
        organisationId: txResult.organisationId,
        planKey: txResult.planKey,
        now,
      });
    }
  }

  return "applied";
}

export async function syncQuantity(
  sql: Sql,
  port: Pick<StripeBilling, "updateQuantity">,
  orgId: string,
  idempotencyKey: string,
): Promise<void> {
  const account = await readAccount(sql, orgId);
  if (!account || !account.stripeSubscriptionId) {
    throw new Error("BILLING_NOT_LINKED");
  }

  const communityIds = await listCommunityIds(sql, orgId);
  await port.updateQuantity({
    subscriptionId: account.stripeSubscriptionId,
    quantity: communityIds.length,
    scheduleId: account.stripeScheduleId,
    prorationBehavior: "create_prorations",
    idempotencyKey,
  });
}
