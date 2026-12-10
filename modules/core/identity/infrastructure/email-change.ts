import { decrypt, encrypt, type KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { eightDigitsFrom } from "../domain/digits.js";
import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import type { SecondFactorNotice } from "../domain/second-factor-notice.js";
import {
  deriveIdentityEmailKeys,
  emailBlindIndex,
  isUsersEmailConflict,
  uuidToBytes,
} from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { closeInvitationEmailsForAddress } from "./invitation-email.js";
import { lockOperatorUser } from "./operator.js";
import {
  consumeFreshFactorInTx,
  type SecondFactorNoticeDeps,
  type SecondFactorNoticeLogFields,
} from "./second-factor.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { checkEmailFormat } from "./second-factor-reset.js";
import { endOtherSessions } from "./session.js";
import { recordSessionEvent } from "./session-events.js";

const TEN_MINUTES_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const EMAIL_CHANGES_PER_HOUR = 3;
const EMAIL_CHANGE_CODE_LABEL = "identity.email_change";
const EMAIL_CHANGE_AAD_LABEL = "identity.email_changes.new_email";
const USER_EMAIL_AAD_LABEL = "identity.users.email";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EmailChangeMailLogFields = {
  event: "email_change_mail_failed";
  kind: "email_change";
};

export type EmailChangeMailDeps = {
  mail: OtpMail;
  log?: ((fields: EmailChangeMailLogFields) => void) | undefined;
};

export type StartEmailChangeInput = {
  userId: string;
  sessionId: string;
  newEmail: string;
  now: Date;
};

export type StartEmailChangeResult =
  | { outcome: "sent" }
  | { outcome: "fresh_required" }
  | { outcome: "recovery_session" }
  | { outcome: "operator_account" };

export type CancelEmailChangeInput = {
  userId: string;
  now: Date;
};

export type ConfirmEmailChangeInput = {
  userId: string;
  keepSessionId: string;
  code: string;
  now: Date;
};

export type ConfirmEmailChangeResult =
  | { outcome: "changed"; email: string }
  | { outcome: "unchanged"; email: string }
  | { outcome: "code_invalid" }
  | { outcome: "email_unavailable" }
  | { outcome: "operator_account" };

export type ConfirmEmailChangeHooks = {
  beforeSavepoint?: (() => Promise<void>) | undefined;
};

class EmailChangeRollbackOutcome extends Error {
  readonly outcome: "fresh_required" | "recovery_session";

  constructor(outcome: "fresh_required" | "recovery_session") {
    super(outcome);
    this.outcome = outcome;
  }
}

function assertValidUuid(value: string): void {
  if (typeof value !== "string" || !UUID_REGEX.test(value)) {
    throw new IdentityError("invalid_input");
  }
}

function eightDigits(): string {
  return eightDigitsFrom((bytes) => {
    crypto.getRandomValues(bytes);
  });
}

async function hasUnrevokedOperatorGrant(
  sql: Sql | TransactionSql,
  userId: string,
): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    select id
    from identity.operator_grants
    where user_id = ${userId}
      and revoked_at is null
    limit 1
  `;
  return rows[0] !== undefined;
}

function resolveMailDeps(mailOrDeps: OtpMail | EmailChangeMailDeps): EmailChangeMailDeps {
  return "send" in mailOrDeps ? { mail: mailOrDeps } : mailOrDeps;
}

function resolveNoticeDeps(noticeOrDeps: SecondFactorNotice | SecondFactorNoticeDeps): {
  notice: SecondFactorNotice;
  log?: ((fields: SecondFactorNoticeLogFields) => void) | undefined;
} {
  return "send" in noticeOrDeps ? { notice: noticeOrDeps } : noticeOrDeps;
}

/**
 * Clears `new_email` and `new_email_bidx` on expired `identity.email_changes` rows
 * in deterministic id order using `for update skip locked`.
 * Internal helper; not exported from public/.
 */
export async function sweepExpiredEmailChanges(tx: TransactionSql, now: Date): Promise<void> {
  const nowIso = now.toISOString();
  await tx`
    with to_erase as (
      select id
      from identity.email_changes
      where expires_at < ${nowIso}::timestamptz
        and (new_email is not null or new_email_bidx is not null)
      order by id asc
      limit 500
      for update skip locked
    )
    update identity.email_changes
    set new_email = null,
        new_email_bidx = null
    where id in (select id from to_erase)
  `;
}

/**
 * Starts a sign-in email change: checks format and operator grants, consumes a fresh
 * second factor in the same transaction that records the challenge, and emails an
 * 8-digit confirmation code to the new address. Never exposes address availability or
 * mail-provider refusal.
 */
export async function startEmailChange(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  mailOrDeps: OtpMail | EmailChangeMailDeps,
  input: StartEmailChangeInput,
): Promise<StartEmailChangeResult> {
  assertValidUuid(input.userId);
  assertValidUuid(input.sessionId);
  const formatted = checkEmailFormat(input.newEmail);
  if (!formatted.ok) {
    throw new IdentityError("invalid_input");
  }
  const newEmail = formatted.email;

  if (await hasUnrevokedOperatorGrant(sql, input.userId)) {
    return { outcome: "operator_account" };
  }

  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const newEmailBidx = await emailBlindIndex(keys.bidx, newEmail);
  const code = eightDigits();
  const codeHash = await hmac(keys.bidx, EMAIL_CHANGE_CODE_LABEL, new TextEncoder().encode(code));
  const rowId = newId();
  const encryptedNewEmail = await encrypt(
    keys.enc,
    new TextEncoder().encode(newEmail),
    uuidToBytes(keys.keyId),
    {
      tag: "chub/field-identity/v1",
      label: EMAIL_CHANGE_AAD_LABEL,
      rowId: uuidToBytes(rowId),
      region: "au",
    },
  );
  // A tagged template cannot take the branded ciphertext. The insert stores the bytes.
  const newEmailBytes: Uint8Array = encryptedNewEmail;
  const nowIso = input.now.toISOString();
  const expiresAtIso = new Date(input.now.getTime() + TEN_MINUTES_MS).toISOString();
  const hourAgoIso = new Date(input.now.getTime() - HOUR_MS).toISOString();

  let txOutcome: "inserted" | "rate_limited" | "operator_account";
  try {
    txOutcome = await sql.begin(async (tx) => {
      await lockSecondFactor(tx, input.userId);
      await lockOperatorUser(tx, input.userId);
      await sweepExpiredEmailChanges(tx, input.now);

      if (await hasUnrevokedOperatorGrant(tx, input.userId)) {
        return "operator_account";
      }

      const recent = await tx<{ n: number }[]>`
        select count(*)::int as n
        from identity.email_changes
        where user_id = ${input.userId}
          and created_at > ${hourAgoIso}::timestamptz
      `;
      if ((recent[0]?.n ?? 0) >= EMAIL_CHANGES_PER_HOUR) {
        return "rate_limited";
      }

      await tx`
        update identity.email_changes
        set consumed_at = ${nowIso}::timestamptz,
            new_email = null,
            new_email_bidx = null
        where user_id = ${input.userId}
          and consumed_at is null
      `;

      const sessionOwners = await tx<{ user_id: string }[]>`
        select user_id
        from identity.sessions
        where id = ${input.sessionId}
        limit 1
      `;
      if (sessionOwners[0] === undefined || sessionOwners[0].user_id !== input.userId) {
        throw new EmailChangeRollbackOutcome("fresh_required");
      }

      const consumed = await consumeFreshFactorInTx(tx, {
        sessionId: input.sessionId,
        now: input.now,
      });
      if (consumed.outcome === "recovery") {
        throw new EmailChangeRollbackOutcome("recovery_session");
      }
      if (consumed.outcome === "not_fresh") {
        throw new EmailChangeRollbackOutcome("fresh_required");
      }

      await tx`
        insert into identity.email_changes (
          id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
        )
        values (
          ${rowId},
          ${input.userId},
          ${newEmailBytes},
          ${newEmailBidx},
          ${codeHash},
          0,
          ${expiresAtIso}::timestamptz,
          null,
          ${nowIso}::timestamptz
        )
      `;
      return "inserted";
    });
  } catch (error) {
    if (error instanceof EmailChangeRollbackOutcome) {
      return { outcome: error.outcome };
    }
    throw error;
  }

  if (txOutcome === "operator_account") {
    return { outcome: "operator_account" };
  }
  if (txOutcome === "rate_limited") {
    return { outcome: "sent" };
  }

  const { mail, log } = resolveMailDeps(mailOrDeps);
  try {
    await mail.send({ to: newEmail, code, purpose: "email_change" });
  } catch {
    await sql.begin(async (tx) => {
      await lockSecondFactor(tx, input.userId);
      await tx`
        update identity.email_changes
        set consumed_at = ${nowIso}::timestamptz,
            new_email = null,
            new_email_bidx = null
        where id = ${rowId}
          and consumed_at is null
      `;
    });
    log?.({ event: "email_change_mail_failed", kind: "email_change" });
  }

  return { outcome: "sent" };
}

/**
 * Spends and clears any live email-change row for the user.
 */
export async function cancelEmailChange(sql: Sql, input: CancelEmailChangeInput): Promise<void> {
  assertValidUuid(input.userId);
  const nowIso = input.now.toISOString();
  await sql.begin(async (tx) => {
    await lockSecondFactor(tx, input.userId);
    await tx`
      update identity.email_changes
      set consumed_at = ${nowIso}::timestamptz,
          new_email = null,
          new_email_bidx = null
      where user_id = ${input.userId}
        and consumed_at is null
    `;
  });
}

type ConfirmTxOutcome =
  | { outcome: "changed"; email: string; oldEmail: string }
  | { outcome: "unchanged"; email: string }
  | { outcome: "code_invalid" }
  | { outcome: "email_unavailable" }
  | { outcome: "operator_account" };

/**
 * Internal implementation supporting deterministic savepoint race testing; not exported from public/.
 */
export async function confirmEmailChangeWithHooks(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  noticeOrDeps: SecondFactorNotice | SecondFactorNoticeDeps,
  input: ConfirmEmailChangeInput,
  hooks?: ConfirmEmailChangeHooks,
): Promise<ConfirmEmailChangeResult> {
  assertValidUuid(input.userId);
  assertValidUuid(input.keepSessionId);
  if (!/^\d{8}$/.test(input.code)) {
    return { outcome: "code_invalid" };
  }

  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const codeHash = await hmac(
    keys.bidx,
    EMAIL_CHANGE_CODE_LABEL,
    new TextEncoder().encode(input.code),
  );
  const nowIso = input.now.toISOString();

  const txResult = await sql.begin(async (tx): Promise<ConfirmTxOutcome> => {
    await lockSecondFactor(tx, input.userId);
    await lockOperatorUser(tx, input.userId);
    await sweepExpiredEmailChanges(tx, input.now);

    if (await hasUnrevokedOperatorGrant(tx, input.userId)) {
      return { outcome: "operator_account" };
    }

    const decidedRows = await tx<
      {
        matched: boolean;
        id: string;
        new_email: Uint8Array | null;
        new_email_bidx: Uint8Array | null;
      }[]
    >`
      with target as (
        select id, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${input.userId}
          and consumed_at is null
          and expires_at >= ${nowIso}::timestamptz
          and attempts < 5
        limit 1
        for update
      ),
      decided as (
        update identity.email_changes ec
        set
          attempts = case
            when ec.code_hash = ${codeHash} then ec.attempts
            else ec.attempts + 1
          end,
          consumed_at = case
            when ec.code_hash = ${codeHash} then ${nowIso}::timestamptz
            when ec.attempts + 1 >= 5 then ${nowIso}::timestamptz
            else ec.consumed_at
          end,
          new_email = case
            when ec.code_hash = ${codeHash} or ec.attempts + 1 >= 5 then null
            else ec.new_email
          end,
          new_email_bidx = case
            when ec.code_hash = ${codeHash} or ec.attempts + 1 >= 5 then null
            else ec.new_email_bidx
          end
        from target
        where ec.id = target.id
        returning (ec.code_hash = ${codeHash}) as matched
      )
      select
        decided.matched,
        target.id,
        target.new_email,
        target.new_email_bidx
      from decided
      join target on true
    `;

    const decided = decidedRows[0];
    if (decided?.matched !== true) {
      return { outcome: "code_invalid" };
    }
    if (decided.new_email === null || decided.new_email_bidx === null) {
      throw new Error("email_changes row payload missing");
    }

    const userRows = await tx<{ email: Uint8Array; email_bidx: Uint8Array }[]>`
      select email, email_bidx
      from identity.users
      where id = ${input.userId}
      limit 1
    `;
    const userRow = userRows[0];
    if (userRow === undefined) {
      return { outcome: "code_invalid" };
    }

    const oldEmailBytes = await decrypt(userRow.email as never, () => keys.enc, {
      tag: "chub/field-identity/v1",
      label: USER_EMAIL_AAD_LABEL,
      rowId: uuidToBytes(input.userId),
      region: "au",
    });
    const oldEmail = new TextDecoder().decode(oldEmailBytes);

    const newEmailBytes = await decrypt(decided.new_email as never, () => keys.enc, {
      tag: "chub/field-identity/v1",
      label: EMAIL_CHANGE_AAD_LABEL,
      rowId: uuidToBytes(decided.id),
      region: "au",
    });
    const newEmail = new TextDecoder().decode(newEmailBytes);

    if (Buffer.from(decided.new_email_bidx).equals(Buffer.from(userRow.email_bidx))) {
      return { outcome: "unchanged", email: oldEmail };
    }

    const existingOther = await tx<{ id: string }[]>`
      select id
      from identity.users
      where email_bidx = ${decided.new_email_bidx}
        and id <> ${input.userId}
      limit 1
    `;
    if (existingOther[0] !== undefined) {
      return { outcome: "email_unavailable" };
    }

    if (hooks?.beforeSavepoint !== undefined) {
      await hooks.beforeSavepoint();
    }

    const reencryptedUserEmail = await encrypt(
      keys.enc,
      new TextEncoder().encode(newEmail),
      uuidToBytes(keys.keyId),
      {
        tag: "chub/field-identity/v1",
        label: USER_EMAIL_AAD_LABEL,
        rowId: uuidToBytes(input.userId),
        region: "au",
      },
    );
    // A tagged template cannot take the branded ciphertext. The update stores the bytes.
    const reencryptedBytes: Uint8Array = reencryptedUserEmail;

    try {
      await tx.savepoint("email_change_user_update", async (sp) => {
        await sp`
          update identity.users
          set email = ${reencryptedBytes},
              email_bidx = ${decided.new_email_bidx}
          where id = ${input.userId}
        `;
      });
    } catch (error) {
      if (isUsersEmailConflict(error)) {
        return { outcome: "email_unavailable" };
      }
      throw error;
    }

    const revoked = await endOtherSessions(tx, input.userId, input.keepSessionId, input.now);
    const families = new Set(revoked.map((row) => row.refreshFamily));
    for (const refreshFamily of families) {
      await recordSessionEvent(tx, {
        userId: input.userId,
        action: "signed_out",
        refreshFamily,
        occurredAt: input.now,
      });
    }

    await closeInvitationEmailsForAddress(tx, userRow.email_bidx, input.now);

    return { outcome: "changed", email: newEmail, oldEmail };
  });

  if (txResult.outcome !== "changed") {
    return txResult;
  }

  const { notice, log } = resolveNoticeDeps(noticeOrDeps);
  try {
    await notice.send({ to: txResult.oldEmail, kind: "email_changed" });
  } catch {
    log?.({ event: "second_factor_notice_failed", kind: "email_changed" });
  }

  return { outcome: "changed", email: txResult.email };
}

/**
 * Confirms an email change using the 8-digit code sent to the new address,
 * atomically swapping the user's email and blind index, ending other sessions,
 * closing pending invitations for the old address, and notifying the old address.
 */
export async function confirmEmailChange(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  noticeOrDeps: SecondFactorNotice | SecondFactorNoticeDeps,
  input: ConfirmEmailChangeInput,
): Promise<ConfirmEmailChangeResult> {
  return confirmEmailChangeWithHooks(sql, kms, keyArn, noticeOrDeps, input);
}
