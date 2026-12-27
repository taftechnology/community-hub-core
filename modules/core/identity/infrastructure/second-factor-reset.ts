import type { KmsPort } from "@community-hub/crypto";
import type { Sql, TransactionSql } from "postgres";

import { normaliseEmail } from "../domain/email.js";
import { IdentityError } from "../domain/error.js";
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { appendOperatorEvent, lockOperatorUser } from "./operator.js";
import {
  appendSecondFactorEvent,
  consumeFreshFactorInTx,
  isSessionFresh,
  resolveSessionBeforeLock,
  sendFactorNotice,
  type SecondFactorNoticeDeps,
} from "./second-factor.js";
import { lockSecondFactor, lockSecondFactorPair } from "./second-factor-lock.js";
import { sessionAccessHash, type SessionFactor, type SessionKind } from "./session.js";
import { markUserForSetupCodeInTx, writeSetupCodeTx } from "./setup-code.js";

export type ReadSessionFreshnessInput = {
  accessToken: string;
  now: Date;
};

export type ReadSessionFreshnessResult = {
  fresh: boolean;
  recovery: boolean;
};

export type RunAdminResetBInput = {
  accessToken: string;
  targetUserId: string;
  otherOrganisation: boolean;
  adminRpId: string | null;
  now: Date;
};

export type RunAdminResetBResult =
  | { outcome: "reset"; code: string }
  | { outcome: "fresh_required" }
  | { outcome: "recovery_session" }
  | { outcome: "support_required" };

export type RunSupportResetS1Input = {
  operatorUserId: string;
  targetUserId: string;
  ticketReference: string;
  adminRpId: string | null;
  now: Date;
  requestId?: string | undefined;
};

export type RunSupportResetS1Result =
  | { outcome: "recorded"; eventId: string }
  | { outcome: "operator_target" }
  | { outcome: "other_passkey_remains" };

export type RunSupportResetS3Input = {
  operatorUserId: string;
  targetUserId: string;
  eventId: string;
  adminRpId: string | null;
  now: Date;
};

export type RunSupportResetS3Result =
  | { outcome: "reset"; code: string }
  | { outcome: "operator_target" }
  | { outcome: "factor_remains" };

export type ResetNoticeKind = "reset_by_admin" | "reset_by_support";

export type SendResetNoticeInput = {
  userId: string;
  kind: ResetNoticeKind;
};

class ResetRollbackOutcome extends Error {
  readonly outcome: "fresh_required" | "recovery_session" | "factor_remains";

  constructor(outcome: "fresh_required" | "recovery_session" | "factor_remains") {
    super(outcome);
    this.outcome = outcome;
  }
}

type FreshnessSessionRow = {
  id: string;
  user_id: string;
  kind: SessionKind;
  factor: SessionFactor | null;
  revoked_at: Date | null;
  access_expires_at: Date;
  fresh_factor_at: Date | null;
  recovery_until: Date | null;
  second_factor_attempts: number;
};

// Internal helper; not exported from public/.
export async function hasLiveOperatorGrant(
  tx: TransactionSql,
  userId: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx<{ id: string }[]>`
    select id
    from identity.operator_grants
    where user_id = ${userId}
      and revoked_at is null
      and (activated_at is not null or enrolment_expires_at > ${now.toISOString()}::timestamptz)
    limit 1
  `;
  return rows[0] !== undefined;
}

// Internal helper; not exported from public/.
export async function endTenantSessions(
  tx: TransactionSql,
  userId: string,
  now: Date,
): Promise<void> {
  await tx`
    update identity.sessions
    set revoked_at = ${now.toISOString()}::timestamptz
    where user_id = ${userId}
      and kind in ('tenant', 'second_factor')
      and revoked_at is null
  `;
}

async function clearTenantFactorsAndSessions(
  tx: TransactionSql,
  input: { userId: string; adminRpId: string | null; now: Date },
): Promise<void> {
  if (input.adminRpId === null || input.adminRpId.length === 0) {
    throw new IdentityError("invalid_input");
  }
  const adminRpId = input.adminRpId;

  await tx`
    delete from identity.totp_credentials
    where user_id = ${input.userId}
  `;
  await tx`
    delete from identity.passkey_credentials
    where user_id = ${input.userId}
      and (rp_id = ${adminRpId} or rp_id is null)
  `;
  await tx`
    delete from identity.backup_codes
    where user_id = ${input.userId}
  `;
  await endTenantSessions(tx, input.userId, input.now);
}

/**
 * Whether the person holds a user-verified staff passkey on an `rp_id` other than the admin's. A
 * reset does not delete it, and marking refuses a person who holds a factor, so a reset would
 * leave them with no gate. App passkeys are not counted.
 */
async function hasLeftoverPasskey(
  tx: TransactionSql,
  userId: string,
  adminRpId: string | null,
): Promise<boolean> {
  if (adminRpId === null || adminRpId.length === 0) {
    throw new IdentityError("invalid_input");
  }
  const rows = await tx<{ id: string }[]>`
    select id
    from identity.passkey_credentials
    where user_id = ${userId}
      and user_verified = true
      and for_member = false
      and rp_id is not null
      and rp_id <> ${adminRpId}
    limit 1
  `;
  return rows[0] !== undefined;
}

/** Reads whether the caller's active tenant session holds a fresh second factor or is a recovery session, without locking. */
export async function readSessionFreshness(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: ReadSessionFreshnessInput,
): Promise<ReadSessionFreshnessResult> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return { fresh: false, recovery: false };
  }

  const rows = await sql<FreshnessSessionRow[]>`
    select
      id,
      user_id,
      kind,
      factor,
      revoked_at,
      access_expires_at,
      fresh_factor_at,
      recovery_until,
      second_factor_attempts
    from identity.sessions
    where access_hash = ${accessHash}
    limit 1
  `;
  const session = rows[0];
  if (
    session === undefined ||
    session.revoked_at !== null ||
    session.access_expires_at.getTime() <= input.now.getTime() ||
    session.kind !== "tenant" ||
    session.factor === null
  ) {
    return { fresh: false, recovery: false };
  }

  const recovery = session.recovery_until !== null || session.factor === "otp_backup_code";
  return {
    fresh: isSessionFresh(session, input.now),
    recovery,
  };
}

/**
 * Runs identity transaction B for an admin-initiated second-factor reset under sorted 2fa locks and
 * the target's operator lock. One transaction removes the factors, ends the sessions, marks the
 * person and writes their set-up code, so they are never without both a factor and the mark. A
 * leftover passkey on another site answers `support_required` before anything is deleted. The plain
 * code is returned once.
 */
export async function runAdminResetB(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: RunAdminResetBInput,
): Promise<RunAdminResetBResult> {
  const resolved = await resolveSessionBeforeLock(sql, kms, keyArn, input.accessToken);
  if (resolved === null) {
    return { outcome: "fresh_required" };
  }
  if (resolved.userId === input.targetUserId) {
    throw new IdentityError("invalid_input");
  }

  try {
    return await sql.begin(async (tx): Promise<RunAdminResetBResult> => {
      await lockSecondFactorPair(tx, resolved.userId, input.targetUserId);
      await lockOperatorUser(tx, input.targetUserId);

      const liveOperatorGrant = await hasLiveOperatorGrant(tx, input.targetUserId, input.now);

      const consumed = await consumeFreshFactorInTx(tx, {
        sessionId: resolved.sessionId,
        now: input.now,
      });
      if (consumed.outcome === "recovery") {
        throw new ResetRollbackOutcome("recovery_session");
      }
      if (consumed.outcome === "not_fresh") {
        throw new ResetRollbackOutcome("fresh_required");
      }

      if (input.otherOrganisation || liveOperatorGrant) {
        return { outcome: "support_required" };
      }
      if (await hasLeftoverPasskey(tx, input.targetUserId, input.adminRpId)) {
        return { outcome: "support_required" };
      }

      await clearTenantFactorsAndSessions(tx, {
        userId: input.targetUserId,
        adminRpId: input.adminRpId,
        now: input.now,
      });
      const marked = await markUserForSetupCodeInTx(tx, {
        userId: input.targetUserId,
        now: input.now,
      });
      if (marked === "in_use") {
        // Not reachable: a factor that survives the delete is a leftover, refused above.
        throw new IdentityError("invalid_ceremony");
      }
      const code = await writeSetupCodeTx(tx, resolved.keys, {
        userId: input.targetUserId,
        issuedBy: resolved.userId,
        now: input.now,
      });
      await appendSecondFactorEvent(tx, input.targetUserId, "reset_by_admin", input.now, {
        actorUserId: resolved.userId,
      });
      await appendSecondFactorEvent(tx, input.targetUserId, "setup_code_issued", input.now, {
        actorUserId: resolved.userId,
      });
      return { outcome: "reset", code };
    });
  } catch (error) {
    if (error instanceof ResetRollbackOutcome && error.outcome !== "factor_remains") {
      return { outcome: error.outcome };
    }
    throw error;
  }
}

/**
 * Records the operator event for step S1 of a support reset, after checking that the target holds no
 * live operator grant and no leftover passkey on another site. A refusal writes nothing.
 */
export async function runSupportResetS1(
  sql: Sql,
  input: RunSupportResetS1Input,
): Promise<RunSupportResetS1Result> {
  return sql.begin(async (tx) => {
    await lockSecondFactor(tx, input.targetUserId);
    await lockOperatorUser(tx, input.targetUserId);

    if (await hasLiveOperatorGrant(tx, input.targetUserId, input.now)) {
      return { outcome: "operator_target" };
    }
    if (await hasLeftoverPasskey(tx, input.targetUserId, input.adminRpId)) {
      return { outcome: "other_passkey_remains" };
    }

    const eventId = await appendOperatorEvent(tx, {
      userId: input.operatorUserId,
      action: "second_factor_reset",
      targetUserId: input.targetUserId,
      ticketReference: input.ticketReference,
      requestId: input.requestId,
      now: input.now,
    });
    return { outcome: "recorded", eventId };
  });
}

/**
 * Completes step S3 of a support reset in one transaction: deletes the tenant factors and the
 * tenant/second_factor sessions, marks the person, writes their set-up code and records
 * `reset_by_support` and `setup_code_issued_by_support` with S1's operator event. If the mark is
 * refused because a factor remains, everything here rolls back (`factor_remains`). The plain code is
 * returned once.
 */
export async function runSupportResetS3(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: RunSupportResetS3Input,
): Promise<RunSupportResetS3Result> {
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  try {
    return await sql.begin(async (tx): Promise<RunSupportResetS3Result> => {
      await lockSecondFactor(tx, input.targetUserId);
      await lockOperatorUser(tx, input.targetUserId);

      if (await hasLiveOperatorGrant(tx, input.targetUserId, input.now)) {
        return { outcome: "operator_target" };
      }

      await clearTenantFactorsAndSessions(tx, {
        userId: input.targetUserId,
        adminRpId: input.adminRpId,
        now: input.now,
      });
      const marked = await markUserForSetupCodeInTx(tx, {
        userId: input.targetUserId,
        now: input.now,
      });
      if (marked === "in_use") {
        throw new ResetRollbackOutcome("factor_remains");
      }
      const code = await writeSetupCodeTx(tx, keys, {
        userId: input.targetUserId,
        issuedBy: input.operatorUserId,
        now: input.now,
      });
      const actor = { actorUserId: input.operatorUserId, operatorEventId: input.eventId };
      await appendSecondFactorEvent(tx, input.targetUserId, "reset_by_support", input.now, actor);
      await appendSecondFactorEvent(
        tx,
        input.targetUserId,
        "setup_code_issued_by_support",
        input.now,
        actor,
      );
      return { outcome: "reset", code };
    });
  } catch (error) {
    if (error instanceof ResetRollbackOutcome && error.outcome === "factor_remains") {
      return { outcome: error.outcome };
    }
    throw error;
  }
}

export type CheckEmailFormatResult = { ok: true; email: string } | { ok: false };

/** Normalises an email address or returns `{ ok: false }` without throwing. */
export function checkEmailFormat(email: string): CheckEmailFormatResult {
  try {
    return { ok: true, email: normaliseEmail(email) };
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return { ok: false };
    }
    throw error;
  }
}

/** Decrypts the user's email inside identity and sends a reset notice, logging only the kind on failure without throwing. */
export async function sendResetNotice(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  deps: SecondFactorNoticeDeps,
  input: SendResetNoticeInput,
): Promise<void> {
  await sendFactorNotice(sql, kms, keyArn, input.userId, input.kind, deps);
}
