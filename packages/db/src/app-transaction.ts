import type { Sql, TransactionSql } from "postgres";

import type { AppTransaction } from "./tx.js";

export async function withAppTransaction<T>(
  sql: Sql,
  scope: { orgId: string; communityId: string },
  fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`select set_config('app.org_id', ${scope.orgId}, ${true})`;
    await tx`select set_config('app.community_id', ${scope.communityId}, ${true})`;
    return fn(tx as AppTransaction);
  }) as Promise<T>;
}

/** Opens an `app` transaction without setting `app.org_id` or `app.community_id`. */
export async function withUnscopedAppTransaction<T>(
  sql: Sql,
  fn: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => fn(tx)) as Promise<T>;
}
