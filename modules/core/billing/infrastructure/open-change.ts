import type { Sql, TransactionSql } from "postgres";

import { openChange } from "../domain/special-pricing.js";

// One open change per organisation across both tables. The caller holds the billing account's row
// lock, so two requests cannot both pass this check.
export async function openChangeOf(
  tx: Sql | TransactionSql,
  organisationId: string,
): Promise<"special_price" | "price_move" | null> {
  const specials = await tx<{ state: string }[]>`
    select state from platform.special_prices where organisation_id = ${organisationId}::uuid
  `;
  const moves = await tx<{ state: string }[]>`
    select state from platform.price_moves where organisation_id = ${organisationId}::uuid
  `;
  return openChange({
    specialPriceStates: specials.map((row) => row.state),
    moveStates: moves.map((row) => row.state),
  });
}
