import type { TransactionSql } from "postgres";

/** The key is the canonical (lower-case) text of the uuid, so any spelling of an id takes the same lock. */
export async function lockSecondFactor(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('2fa:' || ${userId}::uuid::text, 0))`;
}
