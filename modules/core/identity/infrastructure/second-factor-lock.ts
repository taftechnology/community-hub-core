import type { TransactionSql } from "postgres";

/** The key is the canonical (lower-case) text of the uuid, so any spelling of an id takes the same lock. */
export async function lockSecondFactor(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('2fa:' || ${userId}::uuid::text, 0))`;
}

/**
 * Takes the `2fa:` locks of two users in sorted id order, so two calls naming the same pair in
 * opposite roles cannot deadlock. Internal to identity; never re-export from public/.
 */
export async function lockSecondFactorPair(
  tx: TransactionSql,
  firstUserId: string,
  secondUserId: string,
): Promise<void> {
  const first = firstUserId.toLowerCase();
  const second = secondUserId.toLowerCase();
  const lowId = first < second ? first : second;
  const highId = first < second ? second : first;
  await lockSecondFactor(tx, lowId);
  if (highId !== lowId) {
    await lockSecondFactor(tx, highId);
  }
}
