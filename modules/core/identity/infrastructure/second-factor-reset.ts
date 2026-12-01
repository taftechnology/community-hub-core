import type { KmsPort } from "@community-hub/crypto";
import type { Sql, TransactionSql } from "postgres";

import { normaliseEmail } from "../domain/email.js";
import { IdentityError } from "../domain/error.js";
import { appendOperatorEvent, lockOperatorUser } from "./operator.js";
import {
  appendSecondFactorEvent,
  consumeFreshFactorInTx,
  isSessionFresh,
  resolveSessionBeforeLock,
  sendFactorNotice,
  type SecondFactorNoticeDeps,
} from "./second-factor.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { sessionAccessHash, type SessionFactor, type SessionKind } from "./session.js";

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
  | { outcome: "reset" }
  | { outcome: "fresh_required" }
  | { outcome: "recovery_session" }
  | { outcome: "support_required" };

export type RunSupportResetS1Input = {
  operatorUserId: string;
  targetUserId: string;
  ticketReference: string;
  now: Date;
  requestId?: string | undefined;
};

export type RunSupportResetS1Result =
  { outcome: "recorded"; eventId: string } | { outcome: "operator_target" };

export type RunSupportResetS3Input = {
  operatorUserId: string;
  targetUserId: string;
  eventId: string;
  adminRpId: string | null;
  now: Date;
};

export type RunSupportResetS3Result = { outcome: "reset" } | { outcome: "operator_target" };

export type ResetNoticeKind = "reset_by_admin" | "reset_by_support";

export type SendResetNoticeInput = {
  userId: string;
  kind: ResetNoticeKind;
};

class ResetRollbackOutcome extends Error {
  readonly outcome: "fresh_required" | "recovery_session";

  constructor(outcome: "fresh_required" | "recovery_session") {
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

/** Runs identity transaction B for an admin-initiated second-factor reset under sorted 2fa locks and the target's operator lock. */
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
      const firstLockId =
        resolved.userId < input.targetUserId ? resolved.userId : input.targetUserId;
      const secondLockId =
        resolved.userId < input.targetUserId ? input.targetUserId : resolved.userId;

      await lockSecondFactor(tx, firstLockId);
      if (secondLockId !== firstLockId) {
        await lockSecondFactor(tx, secondLockId);
      }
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

      await clearTenantFactorsAndSessions(tx, {
        userId: input.targetUserId,
        adminRpId: input.adminRpId,
        now: input.now,
      });
      await appendSecondFactorEvent(tx, input.targetUserId, "reset_by_admin", input.now, {
        actorUserId: resolved.userId,
      });
      return { outcome: "reset" };
    });
  } catch (error) {
    if (error instanceof ResetRollbackOutcome) {
      return { outcome: error.outcome };
    }
    throw error;
  }
}

/** Records the operator event for step S1 of a support reset after checking that the target holds no live operator grant. */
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

/** Completes step S3 of a support reset by deleting tenant factors and tenant/second_factor sessions and recording reset_by_support. */
export async function runSupportResetS3(
  sql: Sql,
  input: RunSupportResetS3Input,
): Promise<RunSupportResetS3Result> {
  return sql.begin(async (tx) => {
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
    await appendSecondFactorEvent(tx, input.targetUserId, "reset_by_support", input.now, {
      actorUserId: input.operatorUserId,
      operatorEventId: input.eventId,
    });
    return { outcome: "reset" };
  });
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
