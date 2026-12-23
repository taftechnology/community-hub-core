import { type KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql } from "postgres";

import { eightDigitsFrom } from "../domain/digits.js";
import { normaliseEmail } from "../domain/email.js";
import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import { sweepExpiredEmailChanges } from "./email-change.js";
import {
  deriveIdentityEmailKeys,
  emailBlindIndex,
  findOrCreateUserByKeys,
} from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { createSession, type SessionTokens } from "./session.js";

export const TEN_MINUTES_MS = 10 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const CODES_PER_HOUR = 5;

export type OtpPurpose = "sign_in" | "operator_enrolment";

function eightDigits(): string {
  return eightDigitsFrom((bytes) => {
    crypto.getRandomValues(bytes);
  });
}

export async function startEmailOtp(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  mail: OtpMail,
  input: { email: string; now: Date; purpose?: OtpPurpose },
): Promise<void> {
  const email = normaliseEmail(input.email);
  const purpose = input.purpose ?? "sign_in";
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);
  const windowStart = new Date(input.now.getTime() - HOUR_MS + TEN_MINUTES_MS).toISOString();
  const code = eightDigits();
  const codeHash = await hmac(bidx, "identity.otp", new TextEncoder().encode(code));
  const challengeId = newId();
  const expiresAt = new Date(input.now.getTime() + TEN_MINUTES_MS).toISOString();
  const now = input.now.toISOString();
  const inserted = await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(hashtextextended('otp:' || encode(${emailBidx}, 'hex'), 0))
    `;
    await sweepExpiredEmailChanges(tx, input.now);
    const recent = await tx<{ n: number }[]>`
      select count(*)::int as n
      from identity.otp_challenges
      where email_bidx = ${emailBidx}
        and purpose = ${purpose}
        and expires_at > ${windowStart}::timestamptz
    `;
    if ((recent[0]?.n ?? 0) >= CODES_PER_HOUR) {
      return false;
    }
    await tx`
      update identity.otp_challenges
      set consumed_at = ${now}::timestamptz
      where email_bidx = ${emailBidx}
        and purpose = ${purpose}
        and consumed_at is null
    `;
    await tx`
      insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at, purpose)
      values (${challengeId}, ${emailBidx}, ${codeHash}, 0, ${expiresAt}::timestamptz, ${purpose})
    `;
    return true;
  });
  if (!inserted) {
    return;
  }
  try {
    await mail.send({ to: email, code, purpose });
  } catch (error) {
    await sql`delete from identity.otp_challenges where id = ${challengeId}`;
    throw error;
  }
}

export type ConsumeOtpInput = {
  emailBidx: Uint8Array;
  codeHash: Uint8Array;
  purpose: OtpPurpose | "member_sign_in";
  /** The community a `member_sign_in` code is bound to; null for every other purpose. */
  communityId: string | null;
  now: Date;
};

/**
 * Checks one code against the live challenge for the address, purpose and community. A match uses
 * the code up. A mismatch counts as one try, and the fifth uses the code up. The purpose and the
 * community are always part of the match, so a code never works for another purpose or community.
 */
export async function consumeOtp(sql: Sql, input: ConsumeOtpInput): Promise<boolean> {
  const now = input.now.toISOString();
  const decided = await sql<{ matched: boolean }[]>`
    update identity.otp_challenges
    set
      attempts = case
        when code_hash = ${input.codeHash} then attempts
        else attempts + 1
      end,
      consumed_at = case
        when code_hash = ${input.codeHash} then ${now}::timestamptz
        when attempts + 1 >= 5 then ${now}::timestamptz
        else consumed_at
      end
    where id = (
      select id
      from identity.otp_challenges
      where email_bidx = ${input.emailBidx}
        and purpose = ${input.purpose}
        and community_id is not distinct from ${input.communityId}::uuid
        and consumed_at is null
        and expires_at >= ${now}::timestamptz
        and attempts < 5
      limit 1
      for update
    )
    returning (code_hash = ${input.codeHash}) as matched
  `;
  return decided[0]?.matched === true;
}

export async function verifyEmailOtp(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { email: string; code: string; now: Date },
): Promise<SessionTokens | null> {
  let email: string;
  try {
    email = normaliseEmail(input.email);
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return null;
    }
    throw error;
  }
  if (!/^\d{8}$/.test(input.code)) {
    return null;
  }
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(keys.bidx, email);
  const codeHash = await hmac(keys.bidx, "identity.otp", new TextEncoder().encode(input.code));
  const matched = await consumeOtp(sql, {
    emailBidx,
    codeHash,
    purpose: "sign_in",
    communityId: null,
    now: input.now,
  });
  if (!matched) {
    return null;
  }
  const { userId } = await findOrCreateUserByKeys(sql, keys, email, emailBidx);
  return createSession(sql, kms, keyArn, { userId, now: input.now, kind: "second_factor" });
}

export type EmailOtpSecondFactorMethod = "totp" | "passkey" | "backup_code";

export type EmailOtpSecondFactorState = {
  secondFactor: "verify" | "setup";
  methods: EmailOtpSecondFactorMethod[];
  setupCodeRequired: boolean;
};

export async function readSecondFactorPrompt(
  sql: Sql,
  input: { userId: string; adminRpId: string | null },
): Promise<EmailOtpSecondFactorState> {
  const totpRows = await sql<{ id: string }[]>`
    select id
    from identity.totp_credentials
    where user_id = ${input.userId}
      and confirmed_at is not null
    limit 1
  `;
  const hasTotp = totpRows[0] !== undefined;

  const hasPasskey = input.adminRpId
    ? (
        await sql<{ id: string }[]>`
          select id
          from identity.passkey_credentials
          where user_id = ${input.userId}
            and user_verified = true
            and rp_id = ${input.adminRpId}
          limit 1
        `
      )[0] !== undefined
    : (
        await sql<{ id: string }[]>`
          select id
          from identity.passkey_credentials
          where user_id = ${input.userId}
            and user_verified = true
            and for_member = false
          limit 1
        `
      )[0] !== undefined;

  if (!hasTotp && !hasPasskey) {
    const userRows = await sql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at
      from identity.users
      where id = ${input.userId}
      limit 1
    `;
    return {
      secondFactor: "setup",
      methods: input.adminRpId ? ["totp", "passkey"] : ["totp"],
      setupCodeRequired: (userRows[0]?.setup_code_required_at ?? null) !== null,
    };
  }

  const backupRows = await sql<{ id: string }[]>`
    select id
    from identity.backup_codes
    where user_id = ${input.userId}
      and used_at is null
    limit 1
  `;
  const methods: EmailOtpSecondFactorMethod[] = [];
  if (hasTotp) {
    methods.push("totp");
  }
  if (input.adminRpId && hasPasskey) {
    methods.push("passkey");
  }
  if (backupRows[0] !== undefined) {
    methods.push("backup_code");
  }
  return {
    secondFactor: "verify",
    methods,
    setupCodeRequired: false,
  };
}
