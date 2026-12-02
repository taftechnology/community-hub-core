import type { KmsPort } from "@community-hub/crypto";
import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { generateSetupCode, normaliseSetupCode } from "../domain/setup-code.js";
import type { IdentityEmailKeys } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import {
  appendSecondFactorEvent,
  consumeSessionAttempt,
  hasReachedHourlyFailureLimit,
  hasSecondFactor,
  readActiveSessionInTx,
  resolveSessionBeforeLock,
} from "./second-factor.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { endTenantSessions } from "./second-factor-reset.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SETUP_CODE_LABEL = "identity.setup_code";
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CODE_FAILED_ATTEMPTS = 5;

export type RequireSetupCodeInput = {
  userId: string;
  now: Date;
};

export type RequireSetupCodeResult = { outcome: "marked" } | { outcome: "in_use" };

export type SetupCodeStatusRow = {
  userId: string;
  awaitingSetupCode: boolean;
};

export type WriteSetupCodeInput = {
  userId: string;
  issuedBy: string;
  now: Date;
};

export type EnterSetupCodeInput = {
  accessToken: string;
  code: string;
  now: Date;
};

export type EnterSetupCodeResult =
  | { outcome: "accepted" }
  | { outcome: "invalid" }
  | { outcome: "limited" }
  | { outcome: "refused" };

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

/**
 * Replaces any existing set-up code for `userId` with a fresh 7-day HMAC-hashed code and clears
 * `setup_code_accepted_at` on the user's live `second_factor` sessions.
 * Caller must already hold `lockSecondFactor(tx, input.userId)` in the same transaction.
 */
// Internal helper; not exported from public/.
export async function writeSetupCodeTx(
  tx: TransactionSql,
  keys: Pick<IdentityEmailKeys, "bidx">,
  input: WriteSetupCodeInput,
): Promise<string> {
  if (!UUID_REGEX.test(input.userId) || !UUID_REGEX.test(input.issuedBy)) {
    throw new IdentityError("invalid_input");
  }
  const code = generateSetupCode();
  const normalised = normaliseSetupCode(code);
  if (normalised === null) {
    throw new Error("generated setup code failed normalisation");
  }
  const codeHash = await hmac(keys.bidx, SETUP_CODE_LABEL, new TextEncoder().encode(normalised));
  const nowIso = input.now.toISOString();
  const expiresAtIso = new Date(input.now.getTime() + SEVEN_DAYS_MS).toISOString();

  await tx`
    delete from identity.setup_codes
    where user_id = ${input.userId}
  `;
  await tx`
    insert into identity.setup_codes (
      user_id, code_hash, issued_by, expires_at, failed_attempts, created_at
    ) values (
      ${input.userId},
      ${codeHash},
      ${input.issuedBy},
      ${expiresAtIso}::timestamptz,
      0,
      ${nowIso}::timestamptz
    )
  `;
  await tx`
    update identity.sessions
    set setup_code_accepted_at = null
    where user_id = ${input.userId}
      and kind = 'second_factor'
      and revoked_at is null
      and setup_code_accepted_at is not null
  `;
  return code;
}

/**
 * Verifies a user-supplied set-up code for an active `second_factor` session under
 * `lockSecondFactor(userId)`, enforcing hourly and per-session attempt limits before comparing.
 */
export async function enterSetupCode(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: EnterSetupCodeInput,
): Promise<EnterSetupCodeResult> {
  const resolved = await resolveSessionBeforeLock(sql, kms, keyArn, input.accessToken);
  if (resolved === null) {
    return { outcome: "refused" };
  }

  return sql.begin(async (tx): Promise<EnterSetupCodeResult> => {
    await lockSecondFactor(tx, resolved.userId);
    const session = await readActiveSessionInTx(tx, resolved.sessionId, input.now);
    if (session === null || session.kind !== "second_factor") {
      return { outcome: "refused" };
    }

    if (await hasReachedHourlyFailureLimit(tx, session.user_id, input.now)) {
      return { outcome: "limited" };
    }

    const attempts = await consumeSessionAttempt(tx, session.id);
    if (attempts === null) {
      return { outcome: "limited" };
    }

    const nowIso = input.now.toISOString();
    const normalised = normaliseSetupCode(input.code);
    if (normalised !== null) {
      const codeHash = await hmac(
        resolved.keys.bidx,
        SETUP_CODE_LABEL,
        new TextEncoder().encode(normalised),
      );
      const deleted = await tx<{ user_id: string }[]>`
        delete from identity.setup_codes
        where user_id = ${session.user_id}
          and code_hash = ${codeHash}
          and expires_at > ${nowIso}::timestamptz
        returning user_id
      `;
      if (deleted[0] !== undefined) {
        await tx`
          update identity.sessions
          set setup_code_accepted_at = ${nowIso}::timestamptz
          where id = ${session.id}
            and revoked_at is null
        `;
        await appendSecondFactorEvent(tx, session.user_id, "setup_code_accepted", input.now);
        return { outcome: "accepted" };
      }
    }

    await tx`
      delete from identity.setup_codes
      where user_id = ${session.user_id}
        and expires_at <= ${nowIso}::timestamptz
    `;
    const incremented = await tx<{ failed_attempts: number }[]>`
      update identity.setup_codes
      set failed_attempts = failed_attempts + 1
      where user_id = ${session.user_id}
        and expires_at > ${nowIso}::timestamptz
        and failed_attempts < ${MAX_CODE_FAILED_ATTEMPTS}
      returning failed_attempts
    `;
    if ((incremented[0]?.failed_attempts ?? 0) >= MAX_CODE_FAILED_ATTEMPTS) {
      await tx`
        delete from identity.setup_codes
        where user_id = ${session.user_id}
      `;
    }
    await appendSecondFactorEvent(tx, session.user_id, "verify_failed", input.now);
    return { outcome: "invalid" };
  });
}
