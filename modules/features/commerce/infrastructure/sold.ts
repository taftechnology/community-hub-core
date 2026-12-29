// How many of each product were sold: nobody types it.

import type { AppTransaction } from "@community-hub/db";
import { reversedOrderPaymentsIn } from "@community-hub/giving";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

/**
 * The quantities of the lines of placed orders that are not cancelled, without those whose payment
 * was wholly refunded or lost in a dispute. A deleted order counts: it was sold.
 */
export async function soldCountsIn(
  tx: AppTransaction,
  scope: Scope,
  productIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (productIds.length === 0) {
    return counts;
  }
  const rows = await tx<{ product_id: string; payment_id: string | null; quantity: number }[]>`
    select i.product_id::text as product_id, o.payment_id::text as payment_id,
      sum(i.quantity)::int as quantity
    from app.shop_order_items i
    join app.shop_orders o
      on o.org_id = i.org_id and o.community_id = i.community_id and o.id = i.order_id
    where i.org_id = current_setting('app.org_id')::uuid
      and i.community_id = current_setting('app.community_id')::uuid
      and i.product_id = any(${[...productIds]}::uuid[])
      and o.state = 'placed' and o.status <> 'cancelled'
    group by i.product_id, o.payment_id
  `;
  const paid = rows.flatMap((row) => (row.payment_id === null ? [] : [row.payment_id]));
  const reversed = await reversedOrderPaymentsIn(tx, scope, [...new Set(paid)]);
  for (const row of rows) {
    if (row.payment_id === null || !reversed.has(row.payment_id)) {
      counts.set(row.product_id, (counts.get(row.product_id) ?? 0) + row.quantity);
    }
  }
  return counts;
}
