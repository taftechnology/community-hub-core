import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { hasSecondFactor } from "./second-factor.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { endTenantSessions } from "./second-factor-reset.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RequireSetupCodeInput = {
  userId: string;
  now: Date;
};

export type RequireSetupCodeResult = { outcome: "marked" } | { outcome: "in_use" };

export type SetupCodeStatusRow = {
  userId: string;
  awaitingSetupCode: boolean;
};

/**
 * Marks a user as requiring a set-up code when they hold no second factor, and removes any
 * unconfirmed TOTP credential, backup codes, and tenant/second_factor sessions.
 * Caller must already hold `lockSecondFactor(tx, input.userId)` in the same transaction.
 */
// Internal helper; not exported from public/.
export async function markUserForSetupCodeInTx(
  tx: TransactionSql,
  input: { userId: string; now: Date },
): Promise<"marked" | "in_use"> {
  if (!UUID_REGEX.test(input.userId)) {
    throw new IdentityError("invalid_input");
  }
  const userRows = await tx<{ id: string; setup_code_required_at: Date | null }[]>`
    select id, setup_code_required_at
    from identity.users
    where id = ${input.userId}
  `;
  const user = userRows[0];
  if (user === undefined) {
    throw new IdentityError("invalid_input");
  }
  if (await hasSecondFactor(tx, input.userId, null)) {
    return "in_use";
  }
  if (user.setup_code_required_at === null) {
    await tx`
      update identity.users
      set setup_code_required_at = ${input.now.toISOString()}::timestamptz
      where id = ${input.userId}
        and setup_code_required_at is null
    `;
  }
  await tx`
    delete from identity.totp_credentials
    where user_id = ${input.userId}
      and confirmed_at is null
  `;
  await tx`
    delete from identity.backup_codes
    where user_id = ${input.userId}
  `;
  await endTenantSessions(tx, input.userId, input.now);
  return "marked";
}

/**
 * Marks an identity user as requiring a set-up code under `lockSecondFactor(userId)`.
 * Returns `in_use` without changes if the user already has a confirmed TOTP credential or a
 * verified passkey on any `rp_id`.
 */
export async function requireSetupCode(
  sql: Sql,
  input: RequireSetupCodeInput,
): Promise<RequireSetupCodeResult> {
  if (!UUID_REGEX.test(input.userId)) {
    throw new IdentityError("invalid_input");
  }
  const outcome = await sql.begin(async (tx) => {
    await lockSecondFactor(tx, input.userId);
    return markUserForSetupCodeInTx(tx, input);
  });
  return { outcome };
}

/**
 * Returns whether each user is marked for a set-up code and currently holds no second factor.
 */
export async function readSetupCodeStatus(
  sql: Sql,
  userIds: readonly string[],
): Promise<SetupCodeStatusRow[]> {
  if (userIds.length === 0) {
    return [];
  }
  if (userIds.length > 500) {
    throw new IdentityError("invalid_input");
  }
  for (const id of userIds) {
    if (typeof id !== "string" || !UUID_REGEX.test(id)) {
      throw new IdentityError("invalid_input");
    }
  }

  const rows = await sql<{ id: string; awaiting_setup_code: boolean }[]>`
    select
      u.id,
      (
        u.setup_code_required_at is not null
        and not exists (
          select 1
          from identity.totp_credentials t
          where t.user_id = u.id
            and t.confirmed_at is not null
        )
        and not exists (
          select 1
          from identity.passkey_credentials p
          where p.user_id = u.id
            and p.user_verified = true
        )
      ) as awaiting_setup_code
    from identity.users u
    where u.id = any(${userIds}::uuid[])
  `;

  const byUser = new Map<string, boolean>();
  for (const row of rows) {
    byUser.set(row.id.toLowerCase(), row.awaiting_setup_code);
  }
  return userIds.map((userId) => ({
    userId,
    awaitingSetupCode: byUser.get(userId.toLowerCase()) ?? false,
  }));
}
