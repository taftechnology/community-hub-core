import type { KmsPort } from "@community-hub/crypto";
import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { generateSetupCode, normaliseSetupCode } from "../domain/setup-code.js";
import { deriveIdentityEmailKeys, type IdentityEmailKeys } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { appendOperatorEvent, lockOperatorUser } from "./operator.js";
import {
  appendSecondFactorEvent,
  consumeFreshFactorInTx,
  consumeSessionAttempt,
  hasReachedHourlyFailureLimit,
  hasSecondFactor,
  readActiveSessionInTx,
  resolveSessionBeforeLock,
  sendFactorNotice,
  type SecondFactorNoticeDeps,
} from "./second-factor.js";
import { lockSecondFactor, lockSecondFactorPair } from "./second-factor-lock.js";
import { endTenantSessions, hasLiveOperatorGrant } from "./second-factor-reset.js";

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

export type IssueSetupCodeInput = {
  accessToken: string;
  targetUserId: string;
  /** The route's `app.user_in_other_organisation` answer; identity never calls an `app.` function. */
  otherOrganisation: boolean;
  now: Date;
};

export type IssueSetupCodeResult =
  | { outcome: "issued"; code: string }
  | { outcome: "fresh_required" }
  | { outcome: "recovery_session" }
  | { outcome: "support_required" }
  | { outcome: "setup_code_not_required" };

export type DeleteSetupCodeInput = {
  targetUserId: string;
  /** The `now` the issue used: it is the row's `created_at`. */
  issuedAt: Date;
};

export type IssueSetupCodeBySupportInput = {
  operatorUserId: string;
  targetUserId: string;
  ticketReference: string;
  requestId?: string | undefined;
  now: Date;
};

export type IssueSetupCodeBySupportResult =
  | { outcome: "issued"; code: string; eventId: string }
  | { outcome: "operator_target" }
  | { outcome: "setup_code_not_required" };

export type IssueSetupCodeForProvisionInput = {
  userId: string;
  /** The set-up code the provisioning run chose; it is normalised and stored only as an HMAC. */
  code: string;
  now: Date;
};

export type IssueSetupCodeForProvisionResult =
  { outcome: "issued" } | { outcome: "setup_code_not_required" };

export type SendSetupCodeNoticeInput = {
  userId: string;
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
            and p.for_member = false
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
  const code = generateSetupCode();
  await storeSetupCodeTx(tx, keys, { ...input, code });
  return code;
}

/**
 * Stores a given set-up code: normalises it, takes its HMAC, replaces any earlier code for the
 * user and clears `setup_code_accepted_at` on their live `second_factor` sessions.
 * Caller must already hold `lockSecondFactor(tx, input.userId)` in the same transaction.
 */
// Internal helper; not exported from public/.
export async function storeSetupCodeTx(
  tx: TransactionSql,
  keys: Pick<IdentityEmailKeys, "bidx">,
  input: WriteSetupCodeInput & { code: string },
): Promise<void> {
  if (!UUID_REGEX.test(input.userId) || !UUID_REGEX.test(input.issuedBy)) {
    throw new IdentityError("invalid_input");
  }
  const normalised = normaliseSetupCode(input.code);
  if (normalised === null) {
    throw new IdentityError("invalid_input");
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

/**
 * True when the user is marked for a set-up code and holds no second factor. The caller holds
 * `lockSecondFactor(tx, userId)`, so a factor cannot land between this read and the write.
 */
async function isAwaitingSetupCodeInTx(tx: TransactionSql, userId: string): Promise<boolean> {
  const rows = await tx<{ setup_code_required_at: Date | null }[]>`
    select setup_code_required_at
    from identity.users
    where id = ${userId}
  `;
  const user = rows[0];
  if (user === undefined || user.setup_code_required_at === null) {
    return false;
  }
  return !(await hasSecondFactor(tx, userId, null));
}

/**
 * Issues a set-up code for a marked person with no factor, on behalf of a tenant issuer. One
 * transaction, in the order of `runAdminResetB`: the issuer's session is resolved before locking;
 * the `2fa:` locks of issuer and target are taken in sorted order, then the target's operator
 * lock; the issuer's fresh check is consumed (a refusal after that commits with only the fresh
 * check spent, so one fresh check gives at most one attempt); then `support_required` for another
 * organisation or a live operator grant, `setup_code_not_required` for an unmarked person or one
 * with a factor; else the code row and `setup_code_issued` with the issuer as actor. The plain
 * code is returned once and is stored only as an HMAC.
 */
export async function issueSetupCode(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: IssueSetupCodeInput,
): Promise<IssueSetupCodeResult> {
  if (!UUID_REGEX.test(input.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  const targetUserId = input.targetUserId.toLowerCase();
  const resolved = await resolveSessionBeforeLock(sql, kms, keyArn, input.accessToken);
  if (resolved === null) {
    return { outcome: "fresh_required" };
  }
  if (resolved.userId.toLowerCase() === targetUserId) {
    throw new IdentityError("invalid_input");
  }

  return sql.begin(async (tx): Promise<IssueSetupCodeResult> => {
    await lockSecondFactorPair(tx, resolved.userId, targetUserId);
    await lockOperatorUser(tx, targetUserId);

    const liveOperatorGrant = await hasLiveOperatorGrant(tx, targetUserId, input.now);

    const consumed = await consumeFreshFactorInTx(tx, {
      sessionId: resolved.sessionId,
      now: input.now,
    });
    if (consumed.outcome === "recovery") {
      return { outcome: "recovery_session" };
    }
    if (consumed.outcome === "not_fresh") {
      return { outcome: "fresh_required" };
    }

    if (input.otherOrganisation || liveOperatorGrant) {
      return { outcome: "support_required" };
    }
    if (!(await isAwaitingSetupCodeInTx(tx, targetUserId))) {
      return { outcome: "setup_code_not_required" };
    }

    const code = await writeSetupCodeTx(tx, resolved.keys, {
      userId: targetUserId,
      issuedBy: resolved.userId,
      now: input.now,
    });
    await appendSecondFactorEvent(tx, targetUserId, "setup_code_issued", input.now, {
      actorUserId: resolved.userId,
    });
    return { outcome: "issued", code };
  });
}

/**
 * The compensation step when the tenant audit row fails after `issueSetupCode` committed: deletes
 * the target's code row only if its `created_at` is `issuedAt`, so a later re-issue is not removed.
 */
export async function deleteSetupCode(sql: Sql, input: DeleteSetupCodeInput): Promise<void> {
  if (!UUID_REGEX.test(input.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  await sql`
    delete from identity.setup_codes
    where user_id = ${input.targetUserId}
      and created_at = ${input.issuedAt.toISOString()}::timestamptz
  `;
}

/**
 * Issues a set-up code on behalf of a `platform_security` operator, in one transaction under
 * `lockSecondFactor(target)` and `lockOperatorUser(target)`: the operator event
 * (`setup_code_issue`, target and ticket), the code row and `setup_code_issued_by_support`. A live
 * operator grant gives `operator_target`; an unmarked person or one with a factor gives
 * `setup_code_not_required`; both write nothing.
 */
export async function issueSetupCodeBySupport(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: IssueSetupCodeBySupportInput,
): Promise<IssueSetupCodeBySupportResult> {
  if (!UUID_REGEX.test(input.operatorUserId) || !UUID_REGEX.test(input.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);

  return sql.begin(async (tx): Promise<IssueSetupCodeBySupportResult> => {
    await lockSecondFactor(tx, input.targetUserId);
    await lockOperatorUser(tx, input.targetUserId);

    if (await hasLiveOperatorGrant(tx, input.targetUserId, input.now)) {
      return { outcome: "operator_target" };
    }
    if (!(await isAwaitingSetupCodeInTx(tx, input.targetUserId))) {
      return { outcome: "setup_code_not_required" };
    }

    const eventId = await appendOperatorEvent(tx, {
      userId: input.operatorUserId,
      action: "setup_code_issue",
      targetUserId: input.targetUserId,
      ticketReference: input.ticketReference,
      requestId: input.requestId,
      now: input.now,
    });
    const code = await writeSetupCodeTx(tx, keys, {
      userId: input.targetUserId,
      issuedBy: input.operatorUserId,
      now: input.now,
    });
    await appendSecondFactorEvent(
      tx,
      input.targetUserId,
      "setup_code_issued_by_support",
      input.now,
      { actorUserId: input.operatorUserId, operatorEventId: eventId },
    );
    return { outcome: "issued", code, eventId };
  });
}

/**
 * Stores a set-up code that the provisioning run chose, for a marked person with no factor. One
 * transaction under `lockSecondFactor(userId)`: `setup_code_not_required` for an unmarked person or
 * one with a factor (nothing written); else the code row (`issued_by` is the person) and
 * `setup_code_issued_by_provision`, which has no actor and no operator event. A code that fails
 * normalisation throws `invalid_input` before the transaction. The code is stored only as an HMAC.
 */
export async function issueSetupCodeForProvision(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: IssueSetupCodeForProvisionInput,
): Promise<IssueSetupCodeForProvisionResult> {
  if (!UUID_REGEX.test(input.userId) || normaliseSetupCode(input.code) === null) {
    throw new IdentityError("invalid_input");
  }
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);

  return sql.begin(async (tx): Promise<IssueSetupCodeForProvisionResult> => {
    await lockSecondFactor(tx, input.userId);
    if (!(await isAwaitingSetupCodeInTx(tx, input.userId))) {
      return { outcome: "setup_code_not_required" };
    }
    await storeSetupCodeTx(tx, keys, {
      userId: input.userId,
      code: input.code,
      issuedBy: input.userId,
      now: input.now,
    });
    await appendSecondFactorEvent(tx, input.userId, "setup_code_issued_by_provision", input.now);
    return { outcome: "issued" };
  });
}

/**
 * Decrypts the person's address inside identity and sends the `setup_code_issued` notice. The
 * notice never carries the code. A failure is logged with the kind only and never thrown.
 */
export async function sendSetupCodeNotice(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  deps: SecondFactorNoticeDeps,
  input: SendSetupCodeNoticeInput,
): Promise<void> {
  await sendFactorNotice(sql, kms, keyArn, input.userId, "setup_code_issued", deps);
}
