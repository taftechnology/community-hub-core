import type { webcrypto } from "node:crypto";
import type { KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { decodeCbor, decodeCoseEc2 } from "../domain/cbor.js";
import { IdentityError } from "../domain/error.js";
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { createSessionInTransaction, type SessionTokens } from "./session.js";
import type { SessionEventWriter } from "./session-events.js";

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const MAX_CREDENTIAL_ID_BYTES = 1023;
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

export type PasskeyRegistrationOptions = {
  challenge: Uint8Array;
  rp: { id: string };
  user: { id: Uint8Array; name: string; displayName: string };
  pubKeyCredParams: [{ type: "public-key"; alg: -7 }];
  attestation: "none";
  authenticatorSelection: { userVerification: "preferred" | "required"; residentKey: "required" };
  excludeCredentials?: { type: "public-key"; id: Uint8Array }[];
};

export type PasskeyAuthenticationOptions = {
  challenge: Uint8Array;
  rpId: string;
  userVerification?: "required";
};

export type PasskeyOnStored = (
  tx: TransactionSql,
  input: { userId: string; credentialId: Uint8Array },
) => Promise<void> | void;

export type PasskeyRegistrationOnStored = PasskeyOnStored;

export type PasskeyBeforeStore = (
  tx: TransactionSql,
  input: { userId: string },
) => Promise<void> | void;

/**
 * The name a device shows for a passkey: the account's own address, so the person can tell two
 * apart. It goes only into the options answered to that signed-in person. The user id is unchanged.
 */
export function withAccountLabel(
  options: PasskeyRegistrationOptions,
  email: string,
): PasskeyRegistrationOptions {
  return { ...options, user: { id: options.user.id, name: email, displayName: email } };
}

export async function beginPasskeyRegistration(
  sql: Sql | TransactionSql,
  input: {
    userId: string;
    rpId: string;
    now: Date;
    userVerification?: "preferred" | "required" | undefined;
    excludeExisting?: boolean | undefined;
    requireUserVerified?: boolean | undefined;
    // A parishioner's app passkeys, never staff ones (ADR 0045). Absent means staff and operators.
    forMember?: boolean | undefined;
  },
): Promise<PasskeyRegistrationOptions> {
  const users = await sql<{ id: string }[]>`
    select id from identity.users where id = ${input.userId}
  `;
  if (users[0] === undefined) {
    throw new IdentityError("invalid_ceremony");
  }
  const userVerification = input.userVerification ?? "preferred";
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const expiresAt = new Date(input.now.getTime() + FIVE_MINUTES_MS).toISOString();
  await sql`
    insert into identity.passkey_challenges (id, user_id, kind, challenge, expires_at, rp_id, user_verification)
    values (${newId()}, ${input.userId}, 'register', ${challenge}, ${expiresAt}::timestamptz, ${input.rpId}, ${userVerification})
  `;
  const options: PasskeyRegistrationOptions = {
    challenge,
    rp: { id: input.rpId },
    user: {
      id: uuidToBytes(input.userId),
      name: input.userId,
      displayName: input.userId,
    },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    attestation: "none",
    authenticatorSelection: { userVerification, residentKey: "required" },
  };
  if (input.excludeExisting) {
    const requireUserVerified = input.requireUserVerified ?? false;
    const existing = await sql<{ credential_id: Uint8Array }[]>`
      select credential_id
      from identity.passkey_credentials
      where user_id = ${input.userId}
        and rp_id = ${input.rpId}
        and for_member = ${input.forMember ?? false}
        and (not ${requireUserVerified} or user_verified)
    `;
    options.excludeCredentials = existing.map((c) => ({
      type: "public-key",
      id: new Uint8Array(c.credential_id),
    }));
  }
  return options;
}

export async function finishPasskeyRegistration(
  sql: Sql,
  input: {
    userId: string;
    rpId: string;
    now: Date;
    clientDataJSON: Uint8Array;
    attestationObject: Uint8Array;
    acceptLegacy?: boolean | undefined;
    requireUvFlag?: boolean | undefined;
    onStored?: PasskeyOnStored | undefined;
    beforeStore?: PasskeyBeforeStore | undefined;
    // Runs first in the transaction, before the challenge is used up: a lock the caller takes first.
    beforeConsume?: ((tx: TransactionSql) => Promise<void>) | undefined;
    // The only origins accepted, in place of `https://<rpId>`.
    origins?: readonly string[] | undefined;
    forMember?: boolean | undefined;
  },
): Promise<void> {
  const acceptLegacy = input.acceptLegacy ?? true;
  const client = readClientData(input.clientDataJSON);
  if (
    client.type !== "webauthn.create" ||
    !originMatches(client.origin, input.rpId, input.origins)
  ) {
    throw new IdentityError("invalid_ceremony");
  }
  const challenge = decodeBase64Url(client.challenge);
  const now = input.now.toISOString();
  const rows = await sql<{ id: string; user_verification: string }[]>`
    select id, user_verification from identity.passkey_challenges
    where user_id = ${input.userId}
      and kind = 'register'
      and challenge = ${challenge}
      and consumed_at is null
      and expires_at >= ${now}::timestamptz
      and (rp_id = ${input.rpId} or (rp_id is null and ${acceptLegacy}))
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new IdentityError("invalid_ceremony");
  }
  const attested = readAttestation(input.attestationObject);
  const auth = parseAuthenticatorData(attested);
  if ((auth.flags & UP) === 0 || (auth.flags & AT) === 0) {
    throw new IdentityError("invalid_ceremony");
  }
  if (
    (row.user_verification === "required" || input.requireUvFlag === true) &&
    (auth.flags & UV) === 0
  ) {
    throw new IdentityError("invalid_ceremony");
  }

  if (!sameBytes(auth.rpIdHash, await sha256(new TextEncoder().encode(input.rpId)))) {
    throw new IdentityError("invalid_ceremony");
  }
  const credentialId = auth.credentialId;
  const coseKey = auth.coseKey;
  if (credentialId === null || coseKey === null) {
    throw new IdentityError("invalid_ceremony");
  }
  if (credentialId.byteLength > MAX_CREDENTIAL_ID_BYTES) {
    throw new IdentityError("invalid_ceremony");
  }
  const point = decodeCoseEc2(coseKey);
  try {
    await importP256(point.x, point.y);
  } catch (error) {
    if (error instanceof IdentityError) {
      throw error;
    }
    throw new IdentityError("invalid_ceremony");
  }
  try {
    await sql.begin(async (tx) => {
      if (input.beforeConsume !== undefined) {
        await input.beforeConsume(tx);
      }
      const consumed = await tx<{ id: string }[]>`
        update identity.passkey_challenges
        set consumed_at = ${now}::timestamptz
        where id = ${row.id}
          and consumed_at is null
        returning id
      `;
      if (consumed[0] === undefined) {
        throw new IdentityError("invalid_ceremony");
      }
      if (input.beforeStore !== undefined) {
        await input.beforeStore(tx, { userId: input.userId });
      }
      await tx`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at,
          for_member
        )
        values (
          ${newId()},
          ${input.userId},
          ${credentialId},
          ${coseKey},
          ${auth.signCount},
          ${input.rpId},
          ${(auth.flags & UV) !== 0},
          ${now}::timestamptz,
          ${input.forMember ?? false}
        )
      `;
      if (input.onStored !== undefined) {
        await input.onStored(tx, { userId: input.userId, credentialId });
      }
    });
  } catch (error) {
    if (isCredentialConflict(error)) {
      throw new IdentityError("invalid_ceremony");
    }
    throw error;
  }
}

export type PasskeyBinding = { organisationId: string; communityId: string; ticket: string };

export async function beginPasskeyAuthentication(
  sql: Sql | TransactionSql,
  input: {
    rpId: string;
    now: Date;
    userVerification?: "preferred" | "required" | undefined;
    challengeUserId?: string | undefined;
    // An admin-session challenge is issued for one organisation, community and ticket, and only an
    // assertion that names the same three can use it (ADR 0034).
    binding?: PasskeyBinding | undefined;
  },
): Promise<PasskeyAuthenticationOptions> {
  const userVerification = input.userVerification ?? "preferred";
  const challengeUserId = input.challengeUserId ?? null;
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const expiresAt = new Date(input.now.getTime() + FIVE_MINUTES_MS).toISOString();
  await sql`
    insert into identity.passkey_challenges (
      id, user_id, kind, challenge, expires_at, rp_id, user_verification,
      bound_organisation_id, bound_community_id, bound_ticket
    )
    values (
      ${newId()}, ${challengeUserId}, 'authenticate', ${challenge}, ${expiresAt}::timestamptz,
      ${input.rpId}, ${userVerification},
      ${input.binding?.organisationId ?? null}, ${input.binding?.communityId ?? null},
      ${input.binding?.ticket ?? null}
    )
  `;
  const options: PasskeyAuthenticationOptions = { challenge, rpId: input.rpId };
  if (userVerification === "required") {
    options.userVerification = "required";
  }
  return options;
}

export type VerifyPasskeyAssertionInput = {
  rpId: string;
  now: Date;
  credentialId: Uint8Array;
  clientDataJSON: Uint8Array;
  authenticatorData: Uint8Array;
  signature: Uint8Array;
  acceptLegacy?: boolean | undefined;
  requireUvFlag?: boolean | undefined;
  requireUserVerified?: boolean | undefined;
  challengeUserId?: string | undefined;
  expectedUserId?: string | undefined;
  // The organisation, community and ticket the challenge must have been issued for. Without it, a
  // challenge that was issued for a binding is refused.
  expectedBinding?: PasskeyBinding | undefined;
  // The only origins accepted, in place of `https://<rpId>`.
  origins?: readonly string[] | undefined;
  // Look the credential up among app passkeys. Absent means staff and operator passkeys only.
  forMember?: boolean | undefined;
};

type CredentialLookupRow = {
  id: string;
  user_id: string;
  cose_key: Uint8Array;
  sign_count: number | string;
};

async function findPasskeyCredential(
  db: Sql | TransactionSql,
  input: {
    credentialId: Uint8Array;
    rpId: string;
    acceptLegacy: boolean;
    requireUserVerified: boolean;
    forMember?: boolean | undefined;
  },
): Promise<CredentialLookupRow[]> {
  return db<CredentialLookupRow[]>`
    select id, user_id, cose_key, sign_count
    from identity.passkey_credentials
    where credential_id = ${input.credentialId}
      and (rp_id = ${input.rpId} or (rp_id is null and ${input.acceptLegacy}))
      and for_member = ${input.forMember ?? false}
      and (not ${input.requireUserVerified} or user_verified)
  `;
}

type CheckedAssertion = {
  credentialRowId: string;
  userId: string;
  challengeId: string;
  signCount: number;
  nowIso: string;
};

async function checkPasskeyAssertion(
  db: Sql | TransactionSql,
  input: VerifyPasskeyAssertionInput,
): Promise<CheckedAssertion | null> {
  if (input.credentialId.byteLength > MAX_CREDENTIAL_ID_BYTES) {
    return null;
  }
  const acceptLegacy = input.acceptLegacy ?? true;
  const requireUserVerified = input.requireUserVerified ?? false;
  try {
    const credentials = await findPasskeyCredential(db, {
      credentialId: input.credentialId,
      rpId: input.rpId,
      acceptLegacy,
      requireUserVerified,
      forMember: input.forMember,
    });
    const credential = credentials[0];
    if (credential === undefined) {
      return null;
    }
    const client = readClientData(input.clientDataJSON);
    if (
      client.type !== "webauthn.get" ||
      !originMatches(client.origin, input.rpId, input.origins)
    ) {
      return null;
    }
    const challenge = decodeBase64Url(client.challenge);
    const now = input.now.toISOString();
    const challengeUserId = input.challengeUserId ?? null;
    const binding = input.expectedBinding;
    const bindingFilter =
      binding === undefined
        ? db`and bound_organisation_id is null`
        : db`and bound_organisation_id = ${binding.organisationId}::uuid
              and bound_community_id = ${binding.communityId}::uuid
              and bound_ticket = ${binding.ticket}`;
    const rows =
      challengeUserId === null
        ? await db<{ id: string; user_verification: string }[]>`
            select id, user_verification from identity.passkey_challenges
            where user_id is null
              and kind = 'authenticate'
              and challenge = ${challenge}
              and consumed_at is null
              and expires_at >= ${now}::timestamptz
              and (rp_id = ${input.rpId} or (rp_id is null and ${acceptLegacy}))
              ${bindingFilter}
          `
        : await db<{ id: string; user_verification: string }[]>`
            select id, user_verification from identity.passkey_challenges
            where user_id = ${challengeUserId}
              and kind = 'authenticate'
              and challenge = ${challenge}
              and consumed_at is null
              and expires_at >= ${now}::timestamptz
              and (rp_id = ${input.rpId} or (rp_id is null and ${acceptLegacy}))
              ${bindingFilter}
          `;
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    const auth = parseAuthenticatorData(input.authenticatorData);
    if ((auth.flags & UP) === 0 || (auth.flags & AT) !== 0) {
      return null;
    }
    if (
      (row.user_verification === "required" || input.requireUvFlag === true) &&
      (auth.flags & UV) === 0
    ) {
      return null;
    }

    if (!sameBytes(auth.rpIdHash, await sha256(new TextEncoder().encode(input.rpId)))) {
      return null;
    }
    const clientHash = await sha256(input.clientDataJSON);
    const signed = concat([input.authenticatorData, clientHash]);
    const verified = await verifyEs256(credential.cose_key, signed, input.signature);
    if (!verified) {
      return null;
    }
    const stored = Number(credential.sign_count);
    if (!signCountAccepted(stored, auth.signCount)) {
      return null;
    }
    if (input.expectedUserId !== undefined && credential.user_id !== input.expectedUserId) {
      return null;
    }
    return {
      credentialRowId: credential.id,
      userId: credential.user_id,
      challengeId: row.id,
      signCount: auth.signCount,
      nowIso: now,
    };
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_ceremony") {
      return null;
    }
    throw error;
  }
}

async function consumeAssertionInTx(
  tx: TransactionSql,
  checked: CheckedAssertion,
): Promise<{ userId: string; credentialRowId: string } | null> {
  const updated = await tx<{ id: string }[]>`
    update identity.passkey_challenges
    set consumed_at = ${checked.nowIso}::timestamptz
    where id = ${checked.challengeId}
      and consumed_at is null
    returning id
  `;
  if (updated[0] === undefined) {
    return null;
  }
  await tx`
    update identity.passkey_credentials
    set sign_count = ${checked.signCount}
    where id = ${checked.credentialRowId}
  `;
  return { userId: checked.userId, credentialRowId: checked.credentialRowId };
}

export async function verifyPasskeyAssertion(
  sql: Sql,
  input: VerifyPasskeyAssertionInput,
): Promise<{ userId: string } | null> {
  const checked = await checkPasskeyAssertion(sql, input);
  if (checked === null) {
    return null;
  }
  const consumed = await sql.begin((tx) => consumeAssertionInTx(tx, checked));
  return consumed === null ? null : { userId: consumed.userId };
}

// Internal helper; not exported from public/.
export async function verifyPasskeyAssertionInTx(
  tx: TransactionSql,
  input: VerifyPasskeyAssertionInput,
): Promise<{ userId: string; credentialRowId: string } | null> {
  const checked = await checkPasskeyAssertion(tx, input);
  if (checked === null) {
    return null;
  }
  return consumeAssertionInTx(tx, checked);
}

class TenantAuthRefusedError extends Error {}

// The tenant passkey sign-in, and the only function in this file that creates a session. It has
// no other mode: the credential must be a user-verified passkey of the admin host, the assertion
// must carry the user-verified flag, and the session it creates always has its factor and a
// fresh factor set.
export async function finishPasskeyAuthentication(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: {
    rpId: string;
    now: Date;
    credentialId: Uint8Array;
    clientDataJSON: Uint8Array;
    authenticatorData: Uint8Array;
    signature: Uint8Array;
    tenant: { adminRpId: string };
  },
  deps?: { writeSessionEvent?: SessionEventWriter | undefined },
): Promise<SessionTokens | null> {
  // The type requires `tenant`. A caller that gets round the type is refused, never given a session.
  if (!input.tenant || input.rpId !== input.tenant.adminRpId) {
    return null;
  }
  if (input.credentialId.byteLength > MAX_CREDENTIAL_ID_BYTES) {
    return null;
  }
  const adminRpId = input.tenant.adminRpId;
  const initialRows = await findPasskeyCredential(sql, {
    credentialId: input.credentialId,
    rpId: input.rpId,
    acceptLegacy: false,
    requireUserVerified: true,
  });
  const initial = initialRows[0];
  if (initial === undefined) {
    return null;
  }

  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  try {
    return await sql.begin(async (tx) => {
      await lockSecondFactor(tx, initial.user_id);
      const verified = await verifyPasskeyAssertionInTx(tx, {
        rpId: input.rpId,
        now: input.now,
        credentialId: input.credentialId,
        clientDataJSON: input.clientDataJSON,
        authenticatorData: input.authenticatorData,
        signature: input.signature,
        acceptLegacy: false,
        requireUvFlag: true,
        requireUserVerified: true,
      });
      if (verified === null) {
        return null;
      }
      const rechecked = await findPasskeyCredential(tx, {
        credentialId: input.credentialId,
        rpId: adminRpId,
        acceptLegacy: false,
        requireUserVerified: true,
      });
      const recheckRow = rechecked[0];
      if (
        recheckRow === undefined ||
        recheckRow.id !== verified.credentialRowId ||
        recheckRow.user_id !== verified.userId
      ) {
        throw new TenantAuthRefusedError();
      }
      return createSessionInTransaction(tx, keys.bidx, {
        userId: verified.userId,
        now: input.now,
        kind: "tenant",
        factor: "passkey_uv",
        freshFactorAt: input.now,
        record: { method: "passkey" },
        writeSessionEvent: deps?.writeSessionEvent,
      });
    });
  } catch (error) {
    if (error instanceof TenantAuthRefusedError) {
      return null;
    }
    throw error;
  }
}

function originMatches(origin: string, rpId: string, origins?: readonly string[]): boolean {
  return origins === undefined ? origin === `https://${rpId}` : origins.includes(origin);
}

function signCountAccepted(stored: number, next: number): boolean {
  if (stored === 0) {
    return next >= 0;
  }
  return next > stored;
}

function readClientData(bytes: Uint8Array): { type: string; challenge: string; origin: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new IdentityError("invalid_ceremony");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new IdentityError("invalid_ceremony");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.type !== "string" ||
    typeof record.challenge !== "string" ||
    typeof record.origin !== "string"
  ) {
    throw new IdentityError("invalid_ceremony");
  }
  return { type: record.type, challenge: record.challenge, origin: record.origin };
}

function readAttestation(bytes: Uint8Array): Uint8Array {
  const value = decodeCbor(bytes);
  if (!(value instanceof Map)) {
    throw new IdentityError("invalid_ceremony");
  }
  const fmt = value.get("fmt");
  const attStmt = value.get("attStmt");
  const authData = value.get("authData");
  if (fmt !== "none" || !(attStmt instanceof Map) || attStmt.size !== 0) {
    throw new IdentityError("invalid_ceremony");
  }
  if (!(authData instanceof Uint8Array)) {
    throw new IdentityError("invalid_ceremony");
  }
  return authData;
}

function parseAuthenticatorData(bytes: Uint8Array): {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  credentialId: Uint8Array | null;
  coseKey: Uint8Array | null;
} {
  if (bytes.byteLength < 37) {
    throw new IdentityError("invalid_ceremony");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rpIdHash = bytes.slice(0, 32);
  const flags = bytes[32] ?? 0;
  const signCount = view.getUint32(33);
  if ((flags & AT) === 0) {
    if (bytes.byteLength !== 37) {
      throw new IdentityError("invalid_ceremony");
    }
    return { rpIdHash, flags, signCount, credentialId: null, coseKey: null };
  }
  if (bytes.byteLength < 55) {
    throw new IdentityError("invalid_ceremony");
  }
  const credentialLength = view.getUint16(53);
  if (credentialLength > MAX_CREDENTIAL_ID_BYTES) {
    throw new IdentityError("invalid_ceremony");
  }
  const credentialStart = 55;
  const credentialEnd = credentialStart + credentialLength;
  if (credentialEnd > bytes.byteLength) {
    throw new IdentityError("invalid_ceremony");
  }
  return {
    rpIdHash,
    flags,
    signCount,
    credentialId: bytes.slice(credentialStart, credentialEnd),
    coseKey: bytes.slice(credentialEnd),
  };
}

async function importP256(x: Uint8Array, y: Uint8Array): Promise<webcrypto.CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(x).toString("base64url"),
      y: Buffer.from(y).toString("base64url"),
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

async function verifyEs256(
  coseKey: Uint8Array,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const raw = derSignatureToRaw(signature);
  if (raw === null) {
    return false;
  }
  const { x, y } = decodeCoseEc2(coseKey);
  let key: webcrypto.CryptoKey;
  try {
    key = await importP256(x, y);
  } catch {
    return false;
  }
  try {
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      copyBytes(raw),
      copyBytes(data),
    );
  } catch {
    return false;
  }
}

function derSignatureToRaw(signature: Uint8Array): Uint8Array | null {
  if (signature.byteLength < 8 || signature[0] !== 0x30) {
    return null;
  }
  const sequenceLength = signature[1];
  if (sequenceLength === undefined || sequenceLength >= 0x80) {
    return null;
  }
  if (signature.byteLength !== 2 + sequenceLength) {
    return null;
  }
  const r = readDerInteger(signature, 2);
  if (r === null) {
    return null;
  }
  const s = readDerInteger(signature, r.next);
  if (s === null || s.next !== 2 + sequenceLength) {
    return null;
  }
  const raw = new Uint8Array(64);
  raw.set(r.value, 32 - r.value.byteLength);
  raw.set(s.value, 64 - s.value.byteLength);
  return raw;
}

function readDerInteger(
  bytes: Uint8Array,
  offset: number,
): { value: Uint8Array; next: number } | null {
  if (bytes[offset] !== 0x02) {
    return null;
  }
  const length = bytes[offset + 1];
  if (length === undefined || length === 0 || length >= 0x80) {
    return null;
  }
  const start = offset + 2;
  const end = start + length;
  if (end > bytes.byteLength) {
    return null;
  }
  let value = bytes.subarray(start, end);
  if (value[0] === 0x00) {
    value = value.subarray(1);
    if (value.byteLength === 0 || (value[0] ?? 0) < 0x80) {
      return null;
    }
  } else if ((value[0] ?? 0) >= 0x80) {
    return null;
  }
  if (value.byteLength > 32) {
    return null;
  }
  return { value, next: end };
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copyBytes(bytes)));
}

function copyBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out;
}

function decodeBase64Url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function isCredentialConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      "code" in current &&
      current.code === "23505" &&
      "constraint_name" in current &&
      current.constraint_name === "passkey_credentials_credential_id_unique"
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}
