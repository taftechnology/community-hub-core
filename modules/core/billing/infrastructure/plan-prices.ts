import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

export type PlanPriceKey = "starter" | "growth" | "setup_fee";
export type PlanPriceReason = "tagged" | "created" | "changed" | "synced";

export interface PlanPrice {
  readonly id: string;
  readonly priceKey: PlanPriceKey;
  // Integer minor units (AUD cents).
  readonly amountMinor: number;
  readonly currency: "AUD";
  readonly stripePriceId: string;
  readonly previousStripePriceId: string | null;
  readonly reason: PlanPriceReason;
  readonly operatorUserId: string;
  readonly createdAt: Date;
}

export interface AppendPlanPriceInput {
  readonly id?: string;
  readonly priceKey: PlanPriceKey;
  readonly amountMinor: number;
  readonly stripePriceId: string;
  readonly previousStripePriceId: string | null;
  readonly reason: PlanPriceReason;
  readonly operatorUserId: string;
  readonly createdAt?: Date;
}

type PlanPriceRow = {
  id: string;
  price_key: string;
  amount_minor: number;
  currency: string;
  stripe_price_id: string;
  previous_stripe_price_id: string | null;
  reason: string;
  operator_user_id: string;
  created_at: Date;
};

function toPlanPrice(row: PlanPriceRow): PlanPrice {
  return {
    id: row.id,
    priceKey: row.price_key as PlanPriceKey,
    amountMinor: row.amount_minor,
    currency: "AUD",
    stripePriceId: row.stripe_price_id,
    previousStripePriceId: row.previous_stripe_price_id,
    reason: row.reason as PlanPriceReason,
    operatorUserId: row.operator_user_id,
    createdAt: row.created_at,
  };
}

/** Append-only: the platform role has no UPDATE or DELETE on this table. */
export async function appendPlanPrice(
  tx: Sql | TransactionSql,
  input: AppendPlanPriceInput,
): Promise<PlanPrice> {
  const rows = await tx<PlanPriceRow[]>`
    insert into platform.plan_prices (
      id, price_key, amount_minor, currency, stripe_price_id,
      previous_stripe_price_id, reason, operator_user_id, created_at
    ) values (
      ${input.id ?? newId()}::uuid,
      ${input.priceKey},
      ${input.amountMinor},
      'AUD',
      ${input.stripePriceId},
      ${input.previousStripePriceId},
      ${input.reason},
      ${input.operatorUserId}::uuid,
      ${input.createdAt ?? new Date()}
    )
    returning id, price_key, amount_minor, currency, stripe_price_id,
      previous_stripe_price_id, reason, operator_user_id, created_at
  `;
  return toPlanPrice(rows[0]!);
}

export async function latestPlanPrice(
  tx: Sql | TransactionSql,
  priceKey: PlanPriceKey,
): Promise<PlanPrice | null> {
  const rows = await planPriceHistory(tx, priceKey, 1);
  return rows[0] ?? null;
}

/** Newest first: `created_at desc, id desc`. */
export async function planPriceHistory(
  sql: Sql | TransactionSql,
  priceKey: PlanPriceKey,
  limit: number,
): Promise<readonly PlanPrice[]> {
  const rows = await sql<PlanPriceRow[]>`
    select id, price_key, amount_minor, currency, stripe_price_id,
      previous_stripe_price_id, reason, operator_user_id, created_at
    from platform.plan_prices
    where price_key = ${priceKey}
    order by created_at desc, id desc
    limit ${limit}
  `;
  return rows.map(toPlanPrice);
}

/**
 * `self_serve` accounts on this plan whose recorded Price is not the latest one.
 * Accounts with no recorded Price are not counted. The setup fee is a one-time
 * Price and no subscription is on it, so it is always 0.
 */
export async function subscriptionsOnOlderPrice(
  sql: Sql | TransactionSql,
  priceKey: PlanPriceKey,
): Promise<number> {
  if (priceKey === "setup_fee") {
    return 0;
  }
  const latest = await latestPlanPrice(sql, priceKey);
  if (latest === null) {
    return 0;
  }
  const rows = await sql<{ count: string }[]>`
    select count(*)::text as count
    from platform.billing_accounts a
    join platform.plans p on p.stripe_lookup_key = a.plan_lookup_key
    where p.key = ${priceKey}
      and a.mode = 'self_serve'
      and a.stripe_price_id is not null
      and a.stripe_price_id <> ${latest.stripePriceId}
  `;
  return Number(rows[0]!.count);
}

/**
 * `self_serve` accounts on this plan that have no recorded Price yet. Their Price is learned from
 * their next subscription webhook, so the console shows them apart from the older-Price count.
 */
export async function subscriptionsWithUnknownPrice(
  sql: Sql | TransactionSql,
  priceKey: PlanPriceKey,
): Promise<number> {
  if (priceKey === "setup_fee") {
    return 0;
  }
  const rows = await sql<{ count: string }[]>`
    select count(*)::text as count
    from platform.billing_accounts a
    join platform.plans p on p.stripe_lookup_key = a.plan_lookup_key
    where p.key = ${priceKey}
      and a.mode = 'self_serve'
      and a.stripe_price_id is null
  `;
  return Number(rows[0]!.count);
}

/** The history row that recorded this Stripe Price, or null when none did. */
export async function planPriceByStripeId(
  sql: Sql | TransactionSql,
  stripePriceId: string,
): Promise<PlanPrice | null> {
  const rows = await sql<PlanPriceRow[]>`
    select id, price_key, amount_minor, currency, stripe_price_id,
      previous_stripe_price_id, reason, operator_user_id, created_at
    from platform.plan_prices
    where stripe_price_id = ${stripePriceId}
    order by created_at desc, id desc
    limit 1
  `;
  return rows[0] ? toPlanPrice(rows[0]) : null;
}
