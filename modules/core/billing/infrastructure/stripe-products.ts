import type { Sql, TransactionSql } from "postgres";

import type { PlanPriceKey } from "./plan-prices.js";

export interface StripeProductRow {
  readonly priceKey: PlanPriceKey;
  readonly stripeProductId: string;
  readonly createdAt: Date;
}

type Row = { price_key: string; stripe_product_id: string; created_at: Date };

function toRow(row: Row): StripeProductRow {
  return {
    priceKey: row.price_key as PlanPriceKey,
    stripeProductId: row.stripe_product_id,
    createdAt: row.created_at,
  };
}

export async function productFor(
  tx: Sql | TransactionSql,
  priceKey: PlanPriceKey,
): Promise<StripeProductRow | null> {
  const rows = await tx<Row[]>`
    select price_key, stripe_product_id, created_at
    from platform.stripe_products
    where price_key = ${priceKey}
  `;
  return rows[0] ? toRow(rows[0]) : null;
}

/** Insert only. A conflicting insert changes nothing and returns the existing row. */
export async function recordProduct(
  tx: Sql | TransactionSql,
  priceKey: PlanPriceKey,
  stripeProductId: string,
): Promise<StripeProductRow> {
  const inserted = await tx<Row[]>`
    insert into platform.stripe_products (price_key, stripe_product_id, created_at)
    values (${priceKey}, ${stripeProductId}, ${new Date()})
    on conflict (price_key) do nothing
    returning price_key, stripe_product_id, created_at
  `;
  if (inserted[0]) {
    return toRow(inserted[0]);
  }
  const existing = await productFor(tx, priceKey);
  return existing!;
}
