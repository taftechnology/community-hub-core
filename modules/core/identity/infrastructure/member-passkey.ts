import type { KmsPort } from "@community-hub/crypto";
import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import type { MemberAccountMail } from "../domain/member-account-mail.js";
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  finishPasskeyRegistration,
  verifyPasskeyAssertionInTx,
  type PasskeyAuthenticationOptions,
  type PasskeyRegistrationOptions,
} from "./passkey.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { appendSecondFactorEvent } from "./second-factor.js";
import { MEMBER_SESSION_MS, sessionAccessHash } from "./session.js";
import { readUserEmails } from "./user-emails.js";

// A parishioner's second step (ADR 0045): a passkey with user verification that opens one member
// session for 5 minutes. The passkeys are marked `for_member`, and no staff check reads them.
const STEP_MS = 5 * 60 * 1000;
// How long after signing in with an email code the first passkey may be set up.
const RECENT_SIGN_IN_MS = 10 * 60 * 1000;
const MAX_MEMBER_PASSKEYS = 5;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MemberPasskeyConfig = {
  /** The passkey's domain: the platform's apex. */
  rpId: string;
  /** The app's own origins: `https://<apex>` and one per Android signing certificate. */
  origins: readonly string[];
};

export type MemberStepInput = { accessToken: string; communityId: string; now: Date };

export type MemberPasskeyLogFields = {
  event: "member_passkey_notice_failed";
  kind: "member_passkey_added" | "member_passkey_reset";
};

export type MemberPasskeyDeps = {
  mail: MemberAccountMail;
  log?: ((fields: MemberPasskeyLogFields) => void) | undefined;
};

/** `refused`: the token is not a live member session of this community. */
type Refused = { outcome: "refused" };
type SetUpRefusal = {
  outcome: "sign_in_again" | "second_step_required" | "too_many_passkeys";
};

export type MemberStepStateResult =
  Refused | { outcome: "ok"; setUp: boolean; openUntil: Date | null; canSetUp: boolean };

export type BeginMemberPasskeySetUpResult =
  Refused | SetUpRefusal | { outcome: "started"; options: PasskeyRegistrationOptions };

export type FinishMemberPasskeySetUpInput = MemberStepInput & {
  config: MemberPasskeyConfig;
  clientDataJSON: Uint8Array;
  attestationObject: Uint8Array;
};

export type FinishMemberPasskeySetUpResult =
  Refused | SetUpRefusal | { outcome: "not_confirmed" } | { outcome: "set_up"; openUntil: Date };

export type MemberPasskeyConfirmOptions = PasskeyAuthenticationOptions & {
  allowCredentials: { type: "public-key"; id: Uint8Array }[];
};

export type BeginMemberPasskeyConfirmResult =
  | Refused
  | { outcome: "not_set_up" }
  | { outcome: "started"; options: MemberPasskeyConfirmOptions };

export type FinishMemberPasskeyConfirmInput = MemberStepInput & {
  config: MemberPasskeyConfig;
  credentialId: Uint8Array;
  clientDataJSON: Uint8Array;
  authenticatorData: Uint8Array;
  signature: Uint8Array;
};

export type FinishMemberPasskeyConfirmResult =
  | Refused
  | { outcome: "not_set_up" }
  | { outcome: "not_confirmed" }
  | { outcome: "confirmed"; openUntil: Date };

export type ResetMemberPasskeysInput = {
  userId: string;
  orgId: string;
  actorUserId: string;
  now: Date;
};

type MemberSession = {
  id: string;
  user_id: string;
  access_expires_at: Date;
  fresh_factor_at: Date | null;
};

async function readMemberSession(
  db: Sql | TransactionSql,
  accessHash: Uint8Array,
  input: MemberStepInput,
): Promise<MemberSession | null> {
  if (!UUID_REGEX.test(input.communityId)) {
    return null;
  }
  const rows = await db<MemberSession[]>`
    select id, user_id, access_expires_at, fresh_factor_at
    from identity.sessions
    where access_hash = ${accessHash}
      and kind = 'member'
      and member_community_id = ${input.communityId}::uuid
      and revoked_at is null
      and access_expires_at > ${input.now.toISOString()}::timestamptz
  `;
  return rows[0] ?? null;
}

/** The session and the token's hash, read before any lock. */
async function resolve(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: MemberStepInput,
): Promise<{ accessHash: Uint8Array; session: MemberSession } | null> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return null;
  }
  const session = await readMemberSession(sql, accessHash, input);
  return session === null ? null : { accessHash, session };
}

function openUntil(session: MemberSession, now: Date): Date | null {
  if (session.fresh_factor_at === null) {
    return null;
  }
  const until = new Date(session.fresh_factor_at.getTime() + STEP_MS);
  return now.getTime() <= until.getTime() ? until : null;
}

async function countMemberPasskeys(db: Sql | TransactionSql, userId: string): Promise<number> {
  const rows = await db<{ n: number }[]>`
    select count(*)::int as n
    from identity.passkey_credentials
    where user_id = ${userId}
      and for_member = true
  `;
  return rows[0]?.n ?? 0;
}

// The first passkey needs an email code from the last 10 minutes, so that a copied 30-day token
// cannot set one up. Another needs the step open.
function setUpRefusal(held: number, session: MemberSession, now: Date): SetUpRefusal | null {
  if (held === 0) {
    const signedInAt = session.access_expires_at.getTime() - MEMBER_SESSION_MS;
    return now.getTime() - signedInAt <= RECENT_SIGN_IN_MS ? null : { outcome: "sign_in_again" };
  }
  if (openUntil(session, now) === null) {
    return { outcome: "second_step_required" };
  }
  return held < MAX_MEMBER_PASSKEYS ? null : { outcome: "too_many_passkeys" };
}

async function openStep(tx: TransactionSql, sessionId: string, now: Date): Promise<void> {
  await tx`
    update identity.sessions
    set fresh_factor_at = ${now.toISOString()}::timestamptz
    where id = ${sessionId}
      and kind = 'member'
      and revoked_at is null
  `;
}

// Sent after commit. A failure is logged by kind only and undoes nothing.
async function sendNotice(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  userId: string,
  kind: MemberPasskeyLogFields["kind"],
  deps: MemberPasskeyDeps,
): Promise<void> {
  try {
    const to = (await readUserEmails(sql, kms, keyArn, [userId])).get(userId);
    if (to === undefined) {
      deps.log?.({ event: "member_passkey_notice_failed", kind });
      return;
    }
    await (kind === "member_passkey_added"
      ? deps.mail.sendPasskeyAdded({ to })
      : deps.mail.sendPasskeyReset({ to }));
  } catch {
    deps.log?.({ event: "member_passkey_notice_failed", kind });
  }
}

export async function memberStepState(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: MemberStepInput,
): Promise<MemberStepStateResult> {
  const resolved = await resolve(sql, kms, keyArn, input);
  if (resolved === null) {
    return { outcome: "refused" };
  }
  const { session } = resolved;
  const held = await countMemberPasskeys(sql, session.user_id);
  return {
    outcome: "ok",
    setUp: held > 0,
    openUntil: openUntil(session, input.now),
    canSetUp: setUpRefusal(held, session, input.now) === null,
  };
}

/** Whether the account has an app passkey. A staff passkey never counts. */
export async function hasMemberPasskey(sql: Sql, userId: string): Promise<boolean> {
  return (await countMemberPasskeys(sql, userId)) > 0;
}

export async function isMemberStepOpen(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: MemberStepInput,
): Promise<boolean> {
  const resolved = await resolve(sql, kms, keyArn, input);
  return resolved !== null && openUntil(resolved.session, input.now) !== null;
}

export async function beginMemberPasskeySetUp(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: MemberStepInput & { config: MemberPasskeyConfig },
): Promise<BeginMemberPasskeySetUpResult> {
  const resolved = await resolve(sql, kms, keyArn, input);
  if (resolved === null) {
    return { outcome: "refused" };
  }
  const { session } = resolved;
  const held = await countMemberPasskeys(sql, session.user_id);
  const refusal = setUpRefusal(held, session, input.now);
  if (refusal !== null) {
    return refusal;
  }
  const email = (await readUserEmails(sql, kms, keyArn, [session.user_id])).get(session.user_id);
  if (email === undefined) {
    return { outcome: "refused" };
  }
  const options = await beginPasskeyRegistration(sql, {
    userId: session.user_id,
    rpId: input.config.rpId,
    now: input.now,
    userVerification: "required",
    excludeExisting: true,
    forMember: true,
  });
  // The label on the phone is the account's own address, so the parent can recognise it.
  return {
    outcome: "started",
    options: { ...options, user: { id: options.user.id, name: email, displayName: email } },
  };
}

class SetUpRefused extends Error {
  constructor(readonly result: Refused | SetUpRefusal) {
    super("set_up_refused");
  }
}

export async function finishMemberPasskeySetUp(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: FinishMemberPasskeySetUpInput,
  deps: MemberPasskeyDeps,
): Promise<FinishMemberPasskeySetUpResult> {
  const resolved = await resolve(sql, kms, keyArn, input);
  if (resolved === null) {
    return { outcome: "refused" };
  }
  const userId = resolved.session.user_id;
  const early = setUpRefusal(await countMemberPasskeys(sql, userId), resolved.session, input.now);
  if (early !== null) {
    return early;
  }
  try {
    await finishPasskeyRegistration(sql, {
      userId,
      rpId: input.config.rpId,
      origins: input.config.origins,
      now: input.now,
      clientDataJSON: input.clientDataJSON,
      attestationObject: input.attestationObject,
      acceptLegacy: false,
      requireUvFlag: true,
      forMember: true,
      // The rules are read again under the lock, so two set-ups at once cannot both pass them.
      beforeConsume: async (tx) => {
        await lockSecondFactor(tx, userId);
        const session = await readMemberSession(tx, resolved.accessHash, input);
        if (session === null) {
          throw new SetUpRefused({ outcome: "refused" });
        }
        const refusal = setUpRefusal(await countMemberPasskeys(tx, userId), session, input.now);
        if (refusal !== null) {
          throw new SetUpRefused(refusal);
        }
      },
      onStored: async (tx) => {
        await appendSecondFactorEvent(tx, userId, "member_passkey_added", input.now);
        await openStep(tx, resolved.session.id, input.now);
      },
    });
  } catch (error) {
    if (error instanceof SetUpRefused) {
      return error.result;
    }
    if (error instanceof IdentityError && error.code === "invalid_ceremony") {
      return { outcome: "not_confirmed" };
    }
    throw error;
  }
  await sendNotice(sql, kms, keyArn, userId, "member_passkey_added", deps);
  return { outcome: "set_up", openUntil: new Date(input.now.getTime() + STEP_MS) };
}

async function memberCredentialIds(
  db: Sql | TransactionSql,
  userId: string,
  rpId: string,
): Promise<Uint8Array[]> {
  const rows = await db<{ credential_id: Uint8Array }[]>`
    select credential_id
    from identity.passkey_credentials
    where user_id = ${userId}
      and rp_id = ${rpId}
      and for_member = true
    order by created_at, id
  `;
  return rows.map((row) => new Uint8Array(row.credential_id));
}

export async function beginMemberPasskeyConfirm(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: MemberStepInput & { config: MemberPasskeyConfig },
): Promise<BeginMemberPasskeyConfirmResult> {
  const resolved = await resolve(sql, kms, keyArn, input);
  if (resolved === null) {
    return { outcome: "refused" };
  }
  const userId = resolved.session.user_id;
  const ids = await memberCredentialIds(sql, userId, input.config.rpId);
  if (ids.length === 0) {
    return { outcome: "not_set_up" };
  }
  const options = await beginPasskeyAuthentication(sql, {
    rpId: input.config.rpId,
    now: input.now,
    userVerification: "required",
    challengeUserId: userId,
  });
  return {
    outcome: "started",
    options: { ...options, allowCredentials: ids.map((id) => ({ type: "public-key", id })) },
  };
}

export async function finishMemberPasskeyConfirm(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: FinishMemberPasskeyConfirmInput,
): Promise<FinishMemberPasskeyConfirmResult> {
  const resolved = await resolve(sql, kms, keyArn, input);
  if (resolved === null) {
    return { outcome: "refused" };
  }
  const userId = resolved.session.user_id;
  return sql.begin(async (tx): Promise<FinishMemberPasskeyConfirmResult> => {
    // The signature count is a write to the passkey, so the account's lock comes first.
    await lockSecondFactor(tx, userId);
    const session = await readMemberSession(tx, resolved.accessHash, input);
    if (session === null) {
      return { outcome: "refused" };
    }
    if ((await memberCredentialIds(tx, userId, input.config.rpId)).length === 0) {
      return { outcome: "not_set_up" };
    }
    const verified = await verifyPasskeyAssertionInTx(tx, {
      rpId: input.config.rpId,
      origins: input.config.origins,
      now: input.now,
      credentialId: input.credentialId,
      clientDataJSON: input.clientDataJSON,
      authenticatorData: input.authenticatorData,
      signature: input.signature,
      acceptLegacy: false,
      requireUvFlag: true,
      requireUserVerified: true,
      forMember: true,
      challengeUserId: userId,
      expectedUserId: userId,
    });
    if (verified === null) {
      return { outcome: "not_confirmed" };
    }
    await openStep(tx, session.id, input.now);
    return { outcome: "confirmed", openUntil: new Date(input.now.getTime() + STEP_MS) };
  });
}

/**
 * The admin's "Reset app passkey" (ADR 0045 point 6): deletes every app passkey of the account,
 * wherever it was set up, and ends its app sessions in this organisation. Because the passkeys go
 * everywhere, it also closes a second step open on the account's other app sessions. Staff
 * passkeys, authenticator, backup codes and sessions are left alone. The caller authorises it.
 * A caller that holds its own transaction open passes `notice_by_caller` and sends the email
 * itself, with `sendMemberPasskeyResetNotice`, once that transaction has committed.
 */
export async function resetMemberPasskeys(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: ResetMemberPasskeysInput,
  deps: MemberPasskeyDeps | "notice_by_caller",
): Promise<{ removed: number }> {
  if (![input.userId, input.orgId, input.actorUserId].every((id) => UUID_REGEX.test(id))) {
    throw new IdentityError("invalid_input");
  }
  const removed = await sql.begin(async (tx) => {
    await lockSecondFactor(tx, input.userId);
    const deleted = await tx<{ id: string }[]>`
      delete from identity.passkey_credentials
      where user_id = ${input.userId}
        and for_member = true
      returning id
    `;
    await tx`
      update identity.sessions
      set revoked_at = ${input.now.toISOString()}::timestamptz
      where user_id = ${input.userId}
        and kind = 'member'
        and member_org_id = ${input.orgId}::uuid
        and revoked_at is null
    `;
    await tx`
      update identity.sessions
      set fresh_factor_at = null
      where user_id = ${input.userId}
        and kind = 'member'
        and fresh_factor_at is not null
    `;
    await appendSecondFactorEvent(tx, input.userId, "member_passkey_reset", input.now, {
      actorUserId: input.actorUserId,
    });
    return deleted.length;
  });
  if (deps !== "notice_by_caller") {
    await sendMemberPasskeyResetNotice(sql, kms, keyArn, input.userId, deps);
  }
  return { removed };
}

/** The reset email, to the account's own address. A failure is logged by kind and nothing else. */
export async function sendMemberPasskeyResetNotice(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  userId: string,
  deps: MemberPasskeyDeps,
): Promise<void> {
  await sendNotice(sql, kms, keyArn, userId, "member_passkey_reset", deps);
}
