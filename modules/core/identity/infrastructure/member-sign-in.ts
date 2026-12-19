import type { KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql } from "postgres";

import { sixDigitsFrom } from "../domain/digits.js";
import { normaliseEmail } from "../domain/email.js";
import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import { sweepExpiredEmailChanges } from "./email-change.js";
import { CODES_PER_HOUR, consumeOtp, HOUR_MS, TEN_MINUTES_MS } from "./email-otp.js";
import {
  deriveIdentityEmailKeys,
  emailBlindIndex,
  findOrCreateUserByKeys,
} from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { bidxKey, computeSessionExpiries, insertSession, mintWithBidx } from "./session.js";
import { recordSessionEvent } from "./session-events.js";

// The sign-in code of a parishioner (ADR 0039): six digits, bound to one community, with 5 tries a
// code, 5 codes an hour, and a lockout after 10 wrong tries an hour for one address and community.
export const MEMBER_WRONG_TRIES_PER_HOUR = 10;
const PURPOSE = "member_sign_in" as const;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sixDigits(): string {
  return sixDigitsFrom((bytes) => {
    crypto.getRandomValues(bytes);
  });
}

function assertCommunity(communityId: string): void {
  if (!UUID_REGEX.test(communityId)) {
    throw new IdentityError("invalid_input");
  }
}

export type StartMemberSignInInput = {
  email: string;
  communityId: string;
  /** Whether the address may sign in to this community. The caller decides it (spec: Who may sign in). */
  eligible: boolean;
  siteTitle: string;
  now: Date;
  /**
   * The HMAC of a fixed code, for the App Store review account (review-account.ts). When it is
   * given, the challenge stores it in place of a random code's hash and nothing is sent. The tries,
   * the hourly cap and the lockout are the same.
   */
  fixedCodeHash?: Uint8Array;
};

export type StartMemberSignInResult = {
  /**
   * The email to send, or null when nothing is to be sent (an ineligible address, the hourly cap,
   * or a lockout). The caller runs it after it has answered, and catches its failure.
   */
  send: (() => Promise<void>) | null;
};

/**
 * Stores a code for an eligible address and returns the send, which it does not run. An ineligible
 * address goes through the same reads and stores nothing, so the caller cannot tell the two apart.
 * A new code makes the previous one for the address and community unusable.
 */
export async function startMemberSignIn(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  mail: OtpMail,
  input: StartMemberSignInInput,
): Promise<StartMemberSignInResult> {
  assertCommunity(input.communityId);
  const email = normaliseEmail(input.email);
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);
  const windowStart = new Date(input.now.getTime() - HOUR_MS + TEN_MINUTES_MS).toISOString();
  const code = input.fixedCodeHash === undefined ? sixDigits() : null;
  const codeHash =
    input.fixedCodeHash ?? (await hmac(bidx, "identity.otp", new TextEncoder().encode(code ?? "")));
  const challengeId = newId();
  const expiresAt = new Date(input.now.getTime() + TEN_MINUTES_MS).toISOString();
  const now = input.now.toISOString();
  const stored = await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(
        hashtextextended('otp:' || encode(${emailBidx}, 'hex') || ':' || ${input.communityId}::text, 0)
      )
    `;
    await sweepExpiredEmailChanges(tx, input.now);
    const recent = await tx<{ codes: number; wrong: number }[]>`
      select count(*)::int as codes, coalesce(sum(attempts), 0)::int as wrong
      from identity.otp_challenges
      where email_bidx = ${emailBidx}
        and purpose = ${PURPOSE}
        and community_id = ${input.communityId}::uuid
        and expires_at > ${windowStart}::timestamptz
    `;
    const codes = recent[0]?.codes ?? 0;
    const wrong = recent[0]?.wrong ?? 0;
    if (!input.eligible || codes >= CODES_PER_HOUR || wrong >= MEMBER_WRONG_TRIES_PER_HOUR) {
      return false;
    }
    await tx`
      update identity.otp_challenges
      set consumed_at = ${now}::timestamptz
      where email_bidx = ${emailBidx}
        and purpose = ${PURPOSE}
        and community_id = ${input.communityId}::uuid
        and consumed_at is null
    `;
    await tx`
      insert into identity.otp_challenges (
        id, email_bidx, code_hash, attempts, expires_at, purpose, community_id
      )
      values (
        ${challengeId}, ${emailBidx}, ${codeHash}, 0, ${expiresAt}::timestamptz, ${PURPOSE},
        ${input.communityId}::uuid
      )
    `;
    return true;
  });
  if (!stored || code === null) {
    return { send: null };
  }
  return {
    send: () => mail.send({ to: email, code, purpose: PURPOSE, siteTitle: input.siteTitle }),
  };
}

export type VerifyMemberSignInInput = {
  email: string;
  code: string;
  communityId: string;
  now: Date;
};

/**
 * Checks a six-digit code for the address and community. A code that is not six digits is refused
 * without a try. After 10 wrong tries in an hour, across codes, it refuses without looking at the
 * code. A match finds or makes the account for the address and returns it with the normalised
 * address. It makes no session.
 */
export async function verifyMemberSignIn(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: VerifyMemberSignInInput,
): Promise<{ userId: string; email: string } | null> {
  assertCommunity(input.communityId);
  let email: string;
  try {
    email = normaliseEmail(input.email);
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return null;
    }
    throw error;
  }
  if (!/^\d{6}$/.test(input.code)) {
    return null;
  }
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(keys.bidx, email);
  const codeHash = await hmac(keys.bidx, "identity.otp", new TextEncoder().encode(input.code));
  const windowStart = new Date(input.now.getTime() - HOUR_MS + TEN_MINUTES_MS).toISOString();
  // The count of wrong tries and the try itself are one step under the lock a start takes for the
  // same address and community, so concurrent wrong codes cannot each pass the check at nine and
  // together go past ten.
  const matched = await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(
        hashtextextended('otp:' || encode(${emailBidx}, 'hex') || ':' || ${input.communityId}::text, 0)
      )
    `;
    const wrong = await tx<{ wrong: number }[]>`
      select coalesce(sum(attempts), 0)::int as wrong
      from identity.otp_challenges
      where email_bidx = ${emailBidx}
        and purpose = ${PURPOSE}
        and community_id = ${input.communityId}::uuid
        and expires_at > ${windowStart}::timestamptz
    `;
    if ((wrong[0]?.wrong ?? 0) >= MEMBER_WRONG_TRIES_PER_HOUR) {
      return false;
    }
    return consumeOtp(tx as unknown as Sql, {
      emailBidx,
      codeHash,
      purpose: PURPOSE,
      communityId: input.communityId,
      now: input.now,
    });
  });
  if (!matched) {
    return null;
  }
  const found = await findOrCreateUserByKeys(sql, keys, email, emailBidx);
  return { userId: found.userId, email };
}

export type MemberSessionTokens = {
  userId: string;
  accessToken: string;
  /** Seconds the token lasts: 30 days. */
  expiresIn: number;
};

/**
 * Makes a member session (ADR 0039) bound to one organisation and community, and writes its
 * `signed_in` row in the same transaction. The refresh hash it stores is of a value nobody is
 * given, so the session cannot refresh. It lasts 30 days.
 */
export async function createMemberSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { userId: string; orgId: string; communityId: string; now: Date },
): Promise<MemberSessionTokens> {
  if (
    !UUID_REGEX.test(input.userId) ||
    !UUID_REGEX.test(input.orgId) ||
    !UUID_REGEX.test(input.communityId)
  ) {
    throw new IdentityError("invalid_input");
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const { kind, accessExpiresAt, refreshExpiresAt, absoluteExpiresAt } = computeSessionExpiries({
    now: input.now,
    kind: "member",
  });
  const minted = await mintWithBidx(bidx);
  const refreshFamily = newId();
  await sql.begin(async (tx) => {
    await insertSession(tx, {
      id: newId(),
      userId: input.userId,
      refreshFamily,
      accessHash: minted.accessHash,
      refreshHash: minted.refreshHash,
      accessExpiresAt,
      refreshExpiresAt,
      kind,
      absoluteExpiresAt,
      factor: null,
      freshFactorAt: null,
      recoveryUntil: null,
      member: { orgId: input.orgId, communityId: input.communityId },
    });
    await recordSessionEvent(tx, {
      userId: input.userId,
      action: "signed_in",
      method: "member_email_code",
      refreshFamily,
      occurredAt: input.now,
    });
  });
  return {
    userId: input.userId,
    accessToken: minted.accessToken,
    expiresIn: Math.floor((accessExpiresAt.getTime() - input.now.getTime()) / 1000),
  };
}

/**
 * Ends the account's live member sessions: those of one community, those of one organisation, or
 * every community when neither is given. Returns how many it ended.
 */
export async function endMemberSessions(
  sql: Sql,
  input: {
    userId: string;
    communityId?: string | undefined;
    orgId?: string | undefined;
    now: Date;
  },
): Promise<number> {
  if (!UUID_REGEX.test(input.userId)) {
    throw new IdentityError("invalid_input");
  }
  if (input.communityId !== undefined) {
    assertCommunity(input.communityId);
  }
  if (input.orgId !== undefined && !UUID_REGEX.test(input.orgId)) {
    throw new IdentityError("invalid_input");
  }
  const communityId = input.communityId ?? null;
  const orgId = input.orgId ?? null;
  const ended = await sql<{ id: string }[]>`
    update identity.sessions
    set revoked_at = ${input.now.toISOString()}::timestamptz
    where user_id = ${input.userId}
      and kind = 'member'
      and revoked_at is null
      and (${communityId}::uuid is null or member_community_id = ${communityId}::uuid)
      and (${orgId}::uuid is null or member_org_id = ${orgId}::uuid)
    returning id
  `;
  return ended.length;
}
