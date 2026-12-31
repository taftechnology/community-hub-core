import type { Sql } from "postgres";

// A code is of no use after an hour; the rows stay 30 days to look into a problem (spec
// 2026-12-31-automatic-deletion, R4). The hourly limits read only the last hour.
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH = 500;

/**
 * Deletes, at most 500 of each a call, the sign-in codes and email changes that expired 30 days
 * before `now` or earlier. Rows another transaction holds are skipped.
 */
export async function purgeOldChallenges(
  sql: Sql,
  now: Date,
): Promise<{ otpChallenges: number; emailChanges: number }> {
  const cutoff = new Date(now.getTime() - KEPT_MS).toISOString();
  const codes = await sql`
    delete from identity.otp_challenges
    where id in (
      select id from identity.otp_challenges
      where expires_at <= ${cutoff}::timestamptz
      order by id
      limit ${BATCH}
      for update skip locked
    )
  `;
  const changes = await sql`
    delete from identity.email_changes
    where id in (
      select id from identity.email_changes
      where expires_at <= ${cutoff}::timestamptz
      order by id
      limit ${BATCH}
      for update skip locked
    )
  `;
  return { otpChallenges: codes.count, emailChanges: changes.count };
}
