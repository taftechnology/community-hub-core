import type { Sql } from "postgres";

import { withAppTransaction } from "./app-transaction.js";
import type { AppTransaction } from "./tx.js";

/**
 * A tenant transaction that also sees and writes deleted items (ADR 0056). The row rule hides them
 * from every other transaction. Only deleting, the Deleted lists, Restore, Delete now and the timer
 * use this, and the transaction does nothing else. `deleted-transaction.test.ts` lists the callers.
 */
export async function withDeletedItemsTransaction<T>(
  sql: Sql,
  scope: { orgId: string; communityId: string },
  fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withAppTransaction(sql, scope, async (tx) => {
    await tx`select set_config('app.show_deleted', 'on', ${true})`;
    return fn(tx);
  });
}
