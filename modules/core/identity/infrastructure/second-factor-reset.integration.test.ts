import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres, { type Sql } from "postgres";
import { type KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../domain/cbor.js";
import type { OtpMail } from "../domain/otp-mail.js";
import {
  rejectingSecondFactorNotice,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "../domain/second-factor-notice.js";
import { base32Decode, stepAt, totpCode } from "../domain/totp.js";
import * as identityPublic from "../public/index.js";
import {
  IdentityError,
  beginOperatorAuthentication,
  beginOperatorPasskeyRegistration,
  beginTenantPasskeyRegistration,
  checkEmailFormat,
  confirmTotpSetup,
  consumeFreshFactor,
  finishOperatorAuthentication,
  finishOperatorPasskeyRegistration,
  finishTenantPasskeyRegistration,
  freshCheckTotp,
  grantOperator,
  readSecondFactorPrompt,
  readSessionFreshness,
  readSessionWithKind,
  refreshSession,
  readSetupCodeStatus,
  runAdminResetB,
  runSupportResetS1,
  runSupportResetS3,
  sendResetNotice,
  startEmailOtp,
  startOperatorEnrolment,
  startTotpSetup,
  verifyEmailOtp,
  verifyOperatorEnrolment,
  verifySecondStep,
  type SecondFactorNoticeLogFields,
} from "../public/index.js";
import { deriveIdentityEmailKeys, emailBlindIndex } from "./email-lookup.js";
import { insertIdentityUser } from "./identity-user.js";
import { lockOperatorUser } from "./operator.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { createSession, createSessionWithoutRecord, type SessionTokens } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ADMIN_RP_ID = "admin.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const OPS_RP_ID = "ops.example.test";
const OPS_ORIGIN = "https://ops.example.test";
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const ENROLMENT_CODE = "A".repeat(26);

type Runtime = {
  productOnlyUrl: string;
  passwords: { identity: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function identityUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.identity);
  return `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];

  send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
}

function clientDataBytes(type: string, challenge: Uint8Array, origin: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      type,
      challenge: Buffer.from(challenge).toString("base64url"),
      origin,
    }),
  );
}

function coseKeyBytes(x: Uint8Array, y: Uint8Array): Uint8Array {
  return encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
}

function authenticatorDataBytes(input: {
  rpId: string;
  signCount: number;
  credentialId?: Uint8Array;
  cose?: Uint8Array;
  flags?: number;
}): Uint8Array {
  const rpIdHash = new Uint8Array(createHash("sha256").update(Buffer.from(input.rpId)).digest());
  const attested = input.credentialId !== undefined && input.cose !== undefined;
  const flags = input.flags ?? (attested ? 0x45 : 0x05);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, input.signCount);
  const parts: Uint8Array[] = [rpIdHash, Uint8Array.of(flags), count];
  if (attested && input.credentialId && input.cose) {
    const length = new Uint8Array(2);
    new DataView(length.buffer).setUint16(0, input.credentialId.byteLength);
    parts.push(new Uint8Array(16), length, input.credentialId, input.cose);
  }
  return concatBytes(parts);
}

function attestationObjectBytes(authData: Uint8Array): Uint8Array {
  return encodeCbor(
    new Map<Cbor, Cbor>([
      ["fmt", "none"],
      ["attStmt", new Map<Cbor, Cbor>()],
      ["authData", authData],
    ]),
  );
}

async function generatePasskeySigner(): Promise<{
  x: Uint8Array;
  y: Uint8Array;
  sign: (data: Uint8Array) => Promise<Uint8Array>;
}> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    x: new Uint8Array(Buffer.from(jwk.x ?? "", "base64url")),
    y: new Uint8Array(Buffer.from(jwk.y ?? "", "base64url")),
    sign: async (data) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

async function clearIdentity(direct: Sql, sql: Sql): Promise<void> {
  await direct`delete from identity.support_reset_records`;
  await direct`delete from identity.second_factor_events`;
  await direct`delete from identity.operator_events`;
  await direct`delete from identity.operator_grants`;
  await direct`delete from identity.setup_codes`;
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql<T>(
  run: (sql: Sql, direct: Sql) => Promise<T>,
  options?: { max?: number },
): Promise<T> {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const sql =
    options?.max !== undefined
      ? postgres(identityUrl(runtime), {
          max: options.max,
          prepare: true,
          onnotice: () => undefined,
        })
      : createPlaintextIdentitySql(identityUrl(runtime));
  try {
    await clearIdentity(direct, sql);
    return await run(sql, direct);
  } finally {
    await clearIdentity(direct, sql);
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

async function enrolTotpAndPasskey(
  sql: Sql,
  kms: KmsPort,
  email: string,
  now: Date,
): Promise<{
  userId: string;
  key: Uint8Array;
  backupCodes: string[];
  tenantTokens: SessionTokens;
  secondFactorTokens: SessionTokens;
  passkeyCredentialId: Uint8Array;
  readyAt: Date;
}> {
  const mail = new MemoryMail();
  await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
  const pre2fa = await verifyEmailOtp(sql, kms, KEY_ARN, {
    email,
    code: mail.last?.code ?? "",
    now,
  });
  if (pre2fa === null) {
    throw new Error("expected verifyEmailOtp to succeed");
  }
  const startedTotp = await startTotpSetup(sql, kms, KEY_ARN, {
    accessToken: pre2fa.accessToken,
    now,
    adminRpId: ADMIN_RP_ID,
  });
  if (startedTotp.outcome !== "started") {
    throw new Error("expected startTotpSetup to start");
  }
  const key = base32Decode(startedTotp.secret);
  if (key === null) {
    throw new Error("expected base32 TOTP key");
  }
  const confirmed = await confirmTotpSetup(
    sql,
    kms,
    KEY_ARN,
    {
      accessToken: pre2fa.accessToken,
      now,
      code: totpCode(key, stepAt(now)),
      adminRpId: ADMIN_RP_ID,
    },
    { notice: new MemoryNotice() },
  );
  if (confirmed.outcome !== "confirmed" || !confirmed.tokens || !confirmed.backupCodes) {
    throw new Error("expected confirmTotpSetup to confirm");
  }

  // First factor confirmation creates a non-fresh tenant session; pass a fresh check at the next TOTP step.
  const readyAt = new Date(now.getTime() + 30_000);
  const fresh = await freshCheckTotp(sql, kms, KEY_ARN, {
    accessToken: confirmed.tokens.accessToken,
    now: readyAt,
    code: totpCode(key, stepAt(readyAt)),
  });
  if (fresh.outcome !== "fresh") {
    throw new Error("expected freshCheckTotp to succeed");
  }

  // Register a tenant passkey under the fresh tenant session.
  const startedPk = await beginTenantPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: confirmed.tokens.accessToken,
    now: readyAt,
    adminRpId: ADMIN_RP_ID,
  });
  if (startedPk.outcome !== "started") {
    throw new Error("expected beginTenantPasskeyRegistration to start");
  }
  const pkSigner = await generatePasskeySigner();
  const passkeyCredentialId = crypto.getRandomValues(new Uint8Array(16));
  const pkAuthData = authenticatorDataBytes({
    rpId: ADMIN_RP_ID,
    signCount: 0,
    credentialId: passkeyCredentialId,
    cose: coseKeyBytes(pkSigner.x, pkSigner.y),
    flags: 0x45,
  });
  const enrolledPk = await finishTenantPasskeyRegistration(
    sql,
    kms,
    KEY_ARN,
    {
      accessToken: confirmed.tokens.accessToken,
      now: readyAt,
      adminRpId: ADMIN_RP_ID,
      clientDataJSON: clientDataBytes("webauthn.create", startedPk.options.challenge, ADMIN_ORIGIN),
      attestationObject: attestationObjectBytes(pkAuthData),
    },
    { notice: new MemoryNotice() },
  );
  if (enrolledPk.outcome !== "enrolled") {
    throw new Error("expected finishTenantPasskeyRegistration to succeed");
  }

  // Also open a second_factor pre-auth session for P.
  const mail2 = new MemoryMail();
  const t2 = new Date(readyAt.getTime() + 1000);
  await startEmailOtp(sql, kms, KEY_ARN, mail2, { email, now: t2 });
  const secondFactorTokens = await verifyEmailOtp(sql, kms, KEY_ARN, {
    email,
    code: mail2.last?.code ?? "",
    now: t2,
  });
  if (secondFactorTokens === null) {
    throw new Error("expected second verifyEmailOtp to succeed");
  }

  return {
    userId: confirmed.tokens.userId,
    key,
    backupCodes: confirmed.backupCodes,
    tenantTokens: confirmed.tokens,
    secondFactorTokens,
    passkeyCredentialId,
    readyAt,
  };
}

async function enrolOperatorAndSignIn(
  sql: Sql,
  kms: KmsPort,
  input: { userId: string; email: string; now: Date },
): Promise<{
  operatorTokens: SessionTokens;
  opsCredentialIds: [Uint8Array, Uint8Array];
}> {
  await grantOperator(sql, kms, KEY_ARN, {
    userId: input.userId,
    roleKeys: ["platform_security"],
    enrolmentCode: ENROLMENT_CODE,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  const mail = new MemoryMail();
  await startOperatorEnrolment(sql, kms, KEY_ARN, mail, { email: input.email, now: input.now });
  const verified = await verifyOperatorEnrolment(sql, kms, KEY_ARN, {
    email: input.email,
    emailCode: mail.last?.code ?? "",
    enrolmentCode: ENROLMENT_CODE,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  if (verified?.kind !== "enrolment") {
    throw new Error("expected operator enrolment session");
  }

  const s1 = await generatePasskeySigner();
  const c1 = crypto.getRandomValues(new Uint8Array(32));
  const opts1 = await beginOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  if (opts1 === null) {
    throw new Error("expected ops registration options 1");
  }
  const reg1 = await finishOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
    clientDataJSON: clientDataBytes("webauthn.create", opts1.challenge, OPS_ORIGIN),
    attestationObject: attestationObjectBytes(
      authenticatorDataBytes({
        rpId: OPS_RP_ID,
        signCount: 0,
        credentialId: c1,
        cose: coseKeyBytes(s1.x, s1.y),
        flags: 0x45,
      }),
    ),
  });
  if (!reg1) {
    throw new Error("expected ops passkey 1 registered");
  }

  const s2 = await generatePasskeySigner();
  const c2 = crypto.getRandomValues(new Uint8Array(32));
  const opts2 = await beginOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  if (opts2 === null) {
    throw new Error("expected ops registration options 2");
  }
  const reg2 = await finishOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
    clientDataJSON: clientDataBytes("webauthn.create", opts2.challenge, OPS_ORIGIN),
    attestationObject: attestationObjectBytes(
      authenticatorDataBytes({
        rpId: OPS_RP_ID,
        signCount: 0,
        credentialId: c2,
        cose: coseKeyBytes(s2.x, s2.y),
        flags: 0x45,
      }),
    ),
  });
  if (!reg2) {
    throw new Error("expected ops passkey 2 registered");
  }

  const authOpts = await beginOperatorAuthentication(sql, {
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  const authClient = clientDataBytes("webauthn.get", authOpts.challenge, OPS_ORIGIN);
  const authData = authenticatorDataBytes({ rpId: OPS_RP_ID, signCount: 1, flags: 0x05 });
  const sig = await s1.sign(concatBytes([authData, await sha256Bytes(authClient)]));
  const operatorTokens = await finishOperatorAuthentication(sql, kms, KEY_ARN, {
    opsRpId: OPS_RP_ID,
    now: input.now,
    credentialId: c1,
    clientDataJSON: authClient,
    authenticatorData: authData,
    signature: sig,
  });
  if (operatorTokens === null) {
    throw new Error("expected operator sign-in to succeed");
  }

  return { operatorTokens, opsCredentialIds: [c1, c2] };
}

async function startOperatorEnrolmentSession(
  sql: Sql,
  kms: KmsPort,
  input: { userId: string; email: string; now: Date },
): Promise<{ enrolmentTokens: SessionTokens; opsCredentialId: Uint8Array }> {
  await grantOperator(sql, kms, KEY_ARN, {
    userId: input.userId,
    roleKeys: ["platform_support"],
    enrolmentCode: ENROLMENT_CODE,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  const mail = new MemoryMail();
  await startOperatorEnrolment(sql, kms, KEY_ARN, mail, { email: input.email, now: input.now });
  const verified = await verifyOperatorEnrolment(sql, kms, KEY_ARN, {
    email: input.email,
    emailCode: mail.last?.code ?? "",
    enrolmentCode: ENROLMENT_CODE,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  if (verified?.kind !== "enrolment") {
    throw new Error("expected enrolment session");
  }

  const s1 = await generatePasskeySigner();
  const c1 = crypto.getRandomValues(new Uint8Array(32));
  const opts1 = await beginOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
  });
  if (opts1 === null) {
    throw new Error("expected ops registration options 1");
  }
  const ok = await finishOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: verified.session.accessToken,
    opsRpId: OPS_RP_ID,
    now: input.now,
    clientDataJSON: clientDataBytes("webauthn.create", opts1.challenge, OPS_ORIGIN),
    attestationObject: attestationObjectBytes(
      authenticatorDataBytes({
        rpId: OPS_RP_ID,
        signCount: 0,
        credentialId: c1,
        cose: coseKeyBytes(s1.x, s1.y),
        flags: 0x45,
      }),
    ),
  });
  if (!ok) {
    throw new Error("expected single ops passkey registration to succeed");
  }
  return { enrolmentTokens: verified.session, opsCredentialId: c1 };
}

async function expectInvalidInput(run: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(IdentityError);
  expect((caught as IdentityError).code).toBe("invalid_input");
}

async function readUserFactorSnapshot(sql: Sql, userId: string) {
  const totp = await sql<{ id: string }[]>`
    select id from identity.totp_credentials where user_id = ${userId} order by id
  `;
  const passkeys = await sql<{ id: string; rp_id: string | null }[]>`
    select id, rp_id from identity.passkey_credentials where user_id = ${userId} order by id
  `;
  const backupCodes = await sql<{ id: string }[]>`
    select id from identity.backup_codes where user_id = ${userId} order by id
  `;
  const sessions = await sql<{ id: string; kind: string; revoked_at: Date | null }[]>`
    select id, kind, revoked_at from identity.sessions where user_id = ${userId} order by id
  `;
  return { totp, passkeys, backupCodes, sessions };
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(direct);
  } finally {
    await direct.end({ timeout: 1 });
  }
});

afterAll(async () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const sql = createPlaintextIdentitySql(identityUrl(runtime));
  try {
    await clearIdentity(direct, sql);
  } finally {
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

describe("identity second-factor reset (SR)", () => {
  const kms = createLocalKmsPort();

  it("does not export internal lock, session-resolve, consume, or event helpers from public/", () => {
    const exportedNames = Object.keys(identityPublic);
    for (const forbidden of [
      "lockSecondFactor",
      "lockOperatorUser",
      "resolveSessionBeforeLock",
      "consumeFreshFactorInTx",
      "endTenantSessions",
      "hasLiveOperatorGrant",
      "appendOperatorEvent",
      "appendSecondFactorEvent",
      "sendFactorNotice",
      "isFreshFactor",
    ]) {
      expect(exportedNames).not.toContain(forbidden);
    }
  });

  describe("readSessionFreshness", () => {
    it("returns fresh/recovery booleans for tenant sessions, enforces 5m + backup-code guard, and takes no lock", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const enrolled = await enrolTotpAndPasskey(sql, kms, "freshness@example.test", now);
        const ready = enrolled.readyAt;

        // Fresh right after fresh check.
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: enrolled.tenantTokens.accessToken,
            now: ready,
          }),
        ).resolves.toEqual({ fresh: true, recovery: false });

        // Exactly at 5 minutes -> still fresh; 1 ms past -> not fresh.
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: enrolled.tenantTokens.accessToken,
            now: new Date(ready.getTime() + FIVE_MINUTES_MS),
          }),
        ).resolves.toEqual({ fresh: true, recovery: false });
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: enrolled.tenantTokens.accessToken,
            now: new Date(ready.getTime() + FIVE_MINUTES_MS + 1),
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });

        // Takes no 2fa: advisory lock — succeeds while another connection holds lockSecondFactor.
        let releaseLock!: () => void;
        const holdLock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        let locked = false;
        const holder = direct.begin(async (tx) => {
          await lockSecondFactor(tx, enrolled.userId);
          locked = true;
          await holdLock;
        });
        try {
          const waitStart = Date.now();
          while (!locked && Date.now() - waitStart < 3_000) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(locked).toBe(true);
          await expect(
            readSessionFreshness(sql, kms, KEY_ARN, {
              accessToken: enrolled.tenantTokens.accessToken,
              now: ready,
            }),
          ).resolves.toEqual({ fresh: true, recovery: false });
        } finally {
          releaseLock();
          await holder;
        }

        // Non-tenant sessions -> { fresh: false, recovery: false }.
        const afterSf = new Date(ready.getTime() + 2000);
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: enrolled.secondFactorTokens.accessToken,
            now: afterSf,
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });

        // Missing or invalid token -> { fresh: false, recovery: false }.
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: "invalid-token",
            now: afterSf,
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });

        // Backup-code sign-in -> { fresh: false, recovery: true } both inside and past recovery window.
        const backupSignIn = await verifySecondStep(sql, kms, KEY_ARN, {
          accessToken: enrolled.secondFactorTokens.accessToken,
          now: afterSf,
          method: "backup_code",
          code: enrolled.backupCodes[0]!,
        });
        if (backupSignIn.outcome !== "verified") {
          throw new Error("expected backup code verify");
        }
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: backupSignIn.tokens.accessToken,
            now: new Date(afterSf.getTime() + 1000),
          }),
        ).resolves.toEqual({ fresh: false, recovery: true });
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: backupSignIn.tokens.accessToken,
            now: new Date(afterSf.getTime() + TEN_MINUTES_MS + 10_000),
          }),
        ).resolves.toEqual({ fresh: false, recovery: true });

        // Backup-code factor with recovery_until = null and recent fresh_factor_at -> still recovery and not fresh.
        const handBackup = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
          userId: enrolled.userId,
          now: afterSf,
          kind: "tenant",
          factor: "otp_backup_code",
          freshFactorAt: afterSf,
          recoveryUntil: null,
        });
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: handBackup.accessToken,
            now: afterSf,
          }),
        ).resolves.toEqual({ fresh: false, recovery: true });

        // Operator / enrolment / legacy null-factor tenant sessions -> { fresh: false, recovery: false }.
        const opSession = await createSession(sql, kms, KEY_ARN, {
          userId: enrolled.userId,
          now: afterSf,
          kind: "operator",
          absoluteExpiresAt: new Date(afterSf.getTime() + 60 * 60 * 1000),
        });
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: opSession.accessToken,
            now: afterSf,
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });

        const legacyNoFactor = await createSession(sql, kms, KEY_ARN, {
          userId: enrolled.userId,
          now: afterSf,
          kind: "second_factor",
        });
        await direct`
          update identity.sessions
          set kind = 'tenant', factor = null, fresh_factor_at = ${afterSf.toISOString()}::timestamptz
          where user_id = ${enrolled.userId} and kind = 'second_factor'
        `;
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: legacyNoFactor.accessToken,
            now: afterSf,
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });
      });
    });
  });

  describe("runAdminResetB pins and behaviour", () => {
    it("pin 25: an unactivated operator grant with an open enrolment window counts as live in runAdminResetB", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin25@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin25@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);

        await grantOperator(sql, kms, KEY_ARN, {
          userId: target.userId,
          roleKeys: ["platform_support"],
          enrolmentCode: ENROLMENT_CODE,
          opsRpId: OPS_RP_ID,
          now: actionNow,
        });

        const before = await readUserFactorSnapshot(sql, target.userId);
        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: new Date(actionNow.getTime() + 1000),
        });

        expect(result).toEqual({ outcome: "support_required" });
        expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);

        // Fresh check on R was consumed by the 409/support_required commit.
        const [rRow] = await sql<{ fresh_factor_at: Date | null }[]>`
          select fresh_factor_at from identity.sessions
          where user_id = ${resetter.userId} and kind = 'tenant'
        `;
        expect(rRow?.fresh_factor_at).toBeNull();
      });
    });

    it("pin 26: P's operator session survives runAdminResetB when grant was revoked so no live grant remains", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin26@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin26@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);
        const op = await enrolOperatorAndSignIn(sql, kms, {
          userId: target.userId,
          email: "p-pin26@example.test",
          now: actionNow,
        });

        // Revoke only the operator grant row so no live grant remains, keeping the operator session.
        await direct`
          update identity.operator_grants
          set revoked_at = ${actionNow.toISOString()}::timestamptz
          where user_id = ${target.userId}
        `;

        // A user-verified one would be a leftover and refuse the reset; this test is about what
        // the delete spares.
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${target.userId} and rp_id = ${OPS_RP_ID}
        `;

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: new Date(actionNow.getTime() + 1000),
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        // Tenant and second_factor sessions of P are revoked.
        const checkAt = new Date(actionNow.getTime() + 2000);
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: target.tenantTokens.accessToken,
            now: checkAt,
            kinds: ["tenant", "second_factor"],
          }),
        ).resolves.toBeNull();
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: target.secondFactorTokens.accessToken,
            now: checkAt,
            kinds: ["tenant", "second_factor"],
          }),
        ).resolves.toBeNull();

        // P's operator session survives intact.
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: op.operatorTokens.accessToken,
            now: checkAt,
            kinds: ["operator"],
          }),
        ).resolves.toEqual({ userId: target.userId, kind: "operator" });
      });
    });

    it("pin 27: P's ops-rp_id passkey survives runAdminResetB while tenant passkey is deleted", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin27@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin27@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);
        const op = await enrolOperatorAndSignIn(sql, kms, {
          userId: target.userId,
          email: "p-pin27@example.test",
          now: actionNow,
        });
        await direct`
          update identity.operator_grants
          set revoked_at = ${actionNow.toISOString()}::timestamptz
          where user_id = ${target.userId}
        `;

        // A user-verified one would be a leftover and refuse the reset; this test is about what
        // the delete spares.
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${target.userId} and rp_id = ${OPS_RP_ID}
        `;

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: new Date(actionNow.getTime() + 1000),
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        const remaining = await sql<{ rp_id: string | null; credential_id: Uint8Array }[]>`
          select rp_id, credential_id
          from identity.passkey_credentials
          where user_id = ${target.userId}
          order by id
        `;
        expect(remaining).toHaveLength(2);
        expect(remaining.every((r) => r.rp_id === OPS_RP_ID)).toBe(true);
        const remainingHex = remaining.map((r) => Buffer.from(r.credential_id).toString("hex"));
        expect(remainingHex).toContain(Buffer.from(op.opsCredentialIds[0]).toString("hex"));
        expect(remainingHex).toContain(Buffer.from(op.opsCredentialIds[1]).toString("hex"));
        expect(remainingHex).not.toContain(Buffer.from(target.passkeyCredentialId).toString("hex"));
      });
    });

    it("pin 28: P's null-rp_id legacy passkey is deleted by runAdminResetB", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin28@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin28@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);

        const legacyCredId = crypto.getRandomValues(new Uint8Array(32));
        await direct`
          insert into identity.passkey_credentials (
            id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
          ) values (
            ${newId()}, ${target.userId}, ${legacyCredId},
            ${crypto.getRandomValues(new Uint8Array(32))}, 0, null, false, ${actionNow}
          )
        `;

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: actionNow,
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        const remaining = await sql<{ id: string }[]>`
          select id from identity.passkey_credentials where user_id = ${target.userId}
        `;
        expect(remaining).toHaveLength(0);
      });
    });

    it("pin 55: P has no TOTP row and no backup code after runAdminResetB", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin55@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin55@example.test", now);

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: new Date(resetter.readyAt.getTime() + 5000),
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        const totpRows = await sql<{ id: string }[]>`
          select id from identity.totp_credentials where user_id = ${target.userId}
        `;
        const backupRows = await sql<{ id: string }[]>`
          select id from identity.backup_codes where user_id = ${target.userId}
        `;
        expect(totpRows).toHaveLength(0);
        expect(backupRows).toHaveLength(0);
      });
    });

    it("pin 56: after runAdminResetB succeeds, R's fresh_factor_at is null", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin56@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin56@example.test", now);

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: new Date(resetter.readyAt.getTime() + 5000),
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        const [rSession] = await sql<{ fresh_factor_at: Date | null; revoked_at: Date | null }[]>`
          select fresh_factor_at, revoked_at from identity.sessions
          where user_id = ${resetter.userId} and kind = 'tenant'
        `;
        expect(rSession?.fresh_factor_at).toBeNull();
        expect(rSession?.revoked_at).toBeNull();
      });
    });

    it("pin 57: R with no fresh check or mid-flight spent check gets fresh_required with P unchanged", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin57@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin57@example.test", now);
        const before = await readUserFactorSnapshot(sql, target.userId);

        // Case 1: check expired (past 5 minutes), even with otherOrganisation: true.
        const staleNow = new Date(resetter.readyAt.getTime() + FIVE_MINUTES_MS + 1);
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: target.userId,
            otherOrganisation: true,
            adminRpId: ADMIN_RP_ID,
            now: staleNow,
          }),
        ).resolves.toEqual({ outcome: "fresh_required" });
        expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);

        // Case 2 (Spec test 10 / P8): fresh check spent by another call between readSessionFreshness and runAdminResetB.
        const midNow = new Date(resetter.readyAt.getTime() + 5000);
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            now: midNow,
          }),
        ).resolves.toEqual({ fresh: true, recovery: false });

        await expect(
          consumeFreshFactor({
            sql,
            kms,
            keyArn: KEY_ARN,
            accessToken: resetter.tenantTokens.accessToken,
            now: midNow,
          }),
        ).resolves.toEqual({ outcome: "consumed" });

        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: target.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: midNow,
          }),
        ).resolves.toEqual({ outcome: "fresh_required" });

        expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);
        const events = await sql<{ id: string }[]>`
          select id from identity.second_factor_events
          where user_id = ${target.userId} and event = 'reset_by_admin'
        `;
        expect(events).toHaveLength(0);
      });
    });

    it("pin 58: R on a backup-code session gets recovery_session with P unchanged", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin58@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin58@example.test", now);
        const before = await readUserFactorSnapshot(sql, target.userId);

        const mail = new MemoryMail();
        const signInTime = new Date(resetter.readyAt.getTime() + 10_000);
        await startEmailOtp(sql, kms, KEY_ARN, mail, {
          email: "r-pin58@example.test",
          now: signInTime,
        });
        const pre2fa = await verifyEmailOtp(sql, kms, KEY_ARN, {
          email: "r-pin58@example.test",
          code: mail.last?.code ?? "",
          now: signInTime,
        });
        const backupSignIn = await verifySecondStep(sql, kms, KEY_ARN, {
          accessToken: pre2fa!.accessToken,
          now: signInTime,
          method: "backup_code",
          code: resetter.backupCodes[0]!,
        });
        if (backupSignIn.outcome !== "verified") {
          throw new Error("expected backup-code sign-in");
        }

        // The backup-code session is never renewed (ADR 0049), and R refuses it as it is.
        const refreshed = await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: backupSignIn.tokens.refreshToken,
          now: new Date(signInTime.getTime() + 1000),
        });
        expect(refreshed).toBeNull();

        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: backupSignIn.tokens.accessToken,
            targetUserId: target.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(signInTime.getTime() + 2000),
          }),
        ).resolves.toEqual({ outcome: "recovery_session" });

        // Also backup-code factor with recovery_until = null and recent fresh_factor_at.
        const handBackup = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
          userId: resetter.userId,
          now: signInTime,
          kind: "tenant",
          factor: "otp_backup_code",
          freshFactorAt: signInTime,
          recoveryUntil: null,
        });
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: handBackup.accessToken,
            targetUserId: target.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(signInTime.getTime() + 2000),
          }),
        ).resolves.toEqual({ outcome: "recovery_session" });

        expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);
      });
    });

    it("runAdminResetB marks the person and returns a set-up code stored for them by the resetter", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-code@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-code@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: actionNow,
        });
        expect(result).toEqual({
          outcome: "reset",
          code: expect.stringMatching(/^[A-Z2-7]{16}$/),
        });

        await expect(readSetupCodeStatus(sql, [target.userId])).resolves.toEqual([
          { userId: target.userId, awaitingSetupCode: true },
        ]);
        const codes = await sql<{ issued_by: string; created_at: Date }[]>`
          select issued_by, created_at from identity.setup_codes where user_id = ${target.userId}
        `;
        expect(codes).toEqual([{ issued_by: resetter.userId, created_at: actionNow }]);
      });
    });

    it("runAdminResetB refuses a leftover staff passkey on another rp_id as support_required", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-left@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-left@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);
        await direct`
          insert into identity.passkey_credentials (
            id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
          ) values (
            ${newId()}, ${target.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
            ${crypto.getRandomValues(new Uint8Array(32))}, 0, ${"other.example.test"}, true,
            ${actionNow}
          )
        `;
        const before = await readUserFactorSnapshot(sql, target.userId);

        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: actionNow,
        });

        expect(result).toEqual({ outcome: "support_required" });
        await expect(readUserFactorSnapshot(sql, target.userId)).resolves.toEqual(before);
        await expect(
          sql`select 1 from identity.setup_codes where user_id = ${target.userId}`,
        ).resolves.toHaveLength(0);
      });
    });

    it("spec test 11 (identity level): reset creates no session/challenge/code for P and P's next email sign-in gives a restricted session only", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-spec11@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-spec11@example.test", now);
        const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
        const targetBidx = await emailBlindIndex(bidx, "p-spec11@example.test");

        const [sessionsBefore] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.sessions where user_id = ${target.userId}
        `;
        const [pkChallengesBefore] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.passkey_challenges where user_id = ${target.userId}
        `;
        const [otpBefore] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.otp_challenges where email_bidx = ${targetBidx}
        `;

        const resetNow = new Date(resetter.readyAt.getTime() + 5000);
        const result = await runAdminResetB(sql, kms, KEY_ARN, {
          accessToken: resetter.tenantTokens.accessToken,
          targetUserId: target.userId,
          otherOrganisation: false,
          adminRpId: ADMIN_RP_ID,
          now: resetNow,
        });
        expect(result).toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        // Factors gone, live tenant/second_factor sessions gone, no new session/challenge/code created.
        const snapshotAfter = await readUserFactorSnapshot(sql, target.userId);
        expect(snapshotAfter.totp).toHaveLength(0);
        expect(snapshotAfter.passkeys).toHaveLength(0);
        expect(snapshotAfter.backupCodes).toHaveLength(0);
        expect(
          snapshotAfter.sessions.filter(
            (s) => s.revoked_at === null && (s.kind === "tenant" || s.kind === "second_factor"),
          ),
        ).toHaveLength(0);

        const [sessionsAfter] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.sessions where user_id = ${target.userId}
        `;
        const [pkChallengesAfter] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.passkey_challenges where user_id = ${target.userId}
        `;
        const [otpAfter] = await sql<{ n: number }[]>`
          select count(*)::int as n from identity.otp_challenges where email_bidx = ${targetBidx}
        `;
        expect(sessionsAfter?.n).toBe(sessionsBefore?.n);
        expect(pkChallengesAfter?.n).toBe(pkChallengesBefore?.n);
        expect(otpAfter?.n).toBe(otpBefore?.n);

        // Event row written with actor_user_id = R and operator_event_id = null.
        const events = await sql<
          { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
        >`
          select event, actor_user_id, operator_event_id
          from identity.second_factor_events
          where user_id = ${target.userId} and event = 'reset_by_admin'
        `;
        expect(events).toEqual([
          { event: "reset_by_admin", actor_user_id: resetter.userId, operator_event_id: null },
        ]);

        // P's next email sign-in gives a restricted second_factor session in setup mode.
        const signInTime = new Date(resetNow.getTime() + 5000);
        const mail = new MemoryMail();
        await startEmailOtp(sql, kms, KEY_ARN, mail, {
          email: "p-spec11@example.test",
          now: signInTime,
        });
        const nextTokens = await verifyEmailOtp(sql, kms, KEY_ARN, {
          email: "p-spec11@example.test",
          code: mail.last?.code ?? "",
          now: signInTime,
        });
        expect(nextTokens).not.toBeNull();
        expect(nextTokens?.userId).toBe(target.userId);

        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: nextTokens!.accessToken,
            now: signInTime,
            kinds: ["tenant"],
          }),
        ).resolves.toBeNull();
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: nextTokens!.accessToken,
            now: signInTime,
            kinds: ["second_factor"],
          }),
        ).resolves.toEqual({ userId: target.userId, kind: "second_factor" });

        await expect(
          readSecondFactorPrompt(sql, { userId: target.userId, adminRpId: ADMIN_RP_ID }),
        ).resolves.toEqual({
          secondFactor: "setup",
          methods: ["totp", "passkey"],
          setupCodeRequired: true,
        });
      });
    });

    it("handles otherOrganisation, activated/revoked/expired grants, enrolment sessions, no-factor users, and mutual concurrent resets without deadlock", async () => {
      const now = new Date("2026-11-30T01:00:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-misc@example.test", now);

        // 1. otherOrganisation: true consumes R's check and leaves P untouched.
        const pOtherOrg = await enrolTotpAndPasskey(sql, kms, "p-otherorg@example.test", now);
        const beforeOther = await readUserFactorSnapshot(sql, pOtherOrg.userId);
        const t0 = new Date(resetter.readyAt.getTime() + 1000);
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: pOtherOrg.userId,
            otherOrganisation: true,
            adminRpId: ADMIN_RP_ID,
            now: t0,
          }),
        ).resolves.toEqual({ outcome: "support_required" });
        expect(await readUserFactorSnapshot(sql, pOtherOrg.userId)).toEqual(beforeOther);
        await expect(
          readSessionFreshness(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            now: t0,
          }),
        ).resolves.toEqual({ fresh: false, recovery: false });

        // Re-fresh R's session via TOTP for the next check.
        const t1 = new Date(resetter.readyAt.getTime() + 30_000);
        await expect(
          freshCheckTotp(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            now: t1,
            code: totpCode(resetter.key, stepAt(t1)),
          }),
        ).resolves.toEqual({ outcome: "fresh" });

        // 2. Activated operator grant -> support_required, P untouched.
        const pActiveOp = await enrolTotpAndPasskey(sql, kms, "p-activeop@example.test", t1);
        await enrolOperatorAndSignIn(sql, kms, {
          userId: pActiveOp.userId,
          email: "p-activeop@example.test",
          now: pActiveOp.readyAt,
        });
        const beforeActive = await readUserFactorSnapshot(sql, pActiveOp.userId);
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: pActiveOp.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(pActiveOp.readyAt.getTime() + 1000),
          }),
        ).resolves.toEqual({ outcome: "support_required" });
        expect(await readUserFactorSnapshot(sql, pActiveOp.userId)).toEqual(beforeActive);

        // 3. Spec test 12 (admin): enrolment session, ops passkey, and expired/revoked operator grant survive.
        const t2 = new Date(t1.getTime() + 60_000);
        await expect(
          freshCheckTotp(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            now: t2,
            code: totpCode(resetter.key, stepAt(t2)),
          }),
        ).resolves.toEqual({ outcome: "fresh" });

        const pEnrol = await enrolTotpAndPasskey(sql, kms, "p-enrol@example.test", t2);
        const enrol = await startOperatorEnrolmentSession(sql, kms, {
          userId: pEnrol.userId,
          email: "p-enrol@example.test",
          now: pEnrol.readyAt,
        });
        await direct`
          update identity.operator_grants
          set revoked_at = ${pEnrol.readyAt.toISOString()}::timestamptz
          where user_id = ${pEnrol.userId}
        `;
        // A user-verified one would be a leftover and refuse the reset; this test is about what
        // the delete spares.
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${pEnrol.userId} and rp_id = ${OPS_RP_ID}
        `;
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: pEnrol.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(pEnrol.readyAt.getTime() + 1000),
          }),
        ).resolves.toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: enrol.enrolmentTokens.accessToken,
            now: new Date(pEnrol.readyAt.getTime() + 2000),
            kinds: ["enrolment"],
          }),
        ).resolves.toEqual({ userId: pEnrol.userId, kind: "enrolment" });
        const grantsLeft = await sql<{ id: string }[]>`
          select id from identity.operator_grants where user_id = ${pEnrol.userId}
        `;
        expect(grantsLeft).toHaveLength(1);
        const opsCredsLeft = await sql<{ rp_id: string | null }[]>`
          select rp_id from identity.passkey_credentials where user_id = ${pEnrol.userId}
        `;
        expect(opsCredsLeft).toEqual([{ rp_id: OPS_RP_ID }]);

        // 4. Unactivated grant past enrolment_expires_at counts as non-live -> reset succeeds, and no-factor user's sessions end.
        const t3 = new Date(t2.getTime() + 60_000);
        await expect(
          freshCheckTotp(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            now: t3,
            code: totpCode(resetter.key, stepAt(t3)),
          }),
        ).resolves.toEqual({ outcome: "fresh" });

        const pNoFactor = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "p-nofactor@example.test",
        });
        const mailNoFactor = new MemoryMail();
        await startEmailOtp(sql, kms, KEY_ARN, mailNoFactor, {
          email: "p-nofactor@example.test",
          now: t3,
        });
        const pNoFactorSession = await verifyEmailOtp(sql, kms, KEY_ARN, {
          email: "p-nofactor@example.test",
          code: mailNoFactor.last?.code ?? "",
          now: t3,
        });
        await grantOperator(sql, kms, KEY_ARN, {
          userId: pNoFactor.userId,
          roleKeys: ["platform_admin"],
          enrolmentCode: ENROLMENT_CODE,
          opsRpId: OPS_RP_ID,
          now: new Date(t3.getTime() - 25 * 60 * 60 * 1000),
        });
        await expect(
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: pNoFactor.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: t3,
          }),
        ).resolves.toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: pNoFactorSession!.accessToken,
            now: t3,
            kinds: ["second_factor"],
          }),
        ).resolves.toBeNull();

        // 5. Mutual concurrent resets (A resets B while B resets A) serialize without deadlock.
        const t4 = new Date(t3.getTime() + 30_000);
        const adminA = await enrolTotpAndPasskey(sql, kms, "admin-a@example.test", t4);
        const adminB = await enrolTotpAndPasskey(sql, kms, "admin-b@example.test", t4);
        const [resA, resB] = await Promise.all([
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: adminA.tenantTokens.accessToken,
            targetUserId: adminB.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(adminA.readyAt.getTime() + 1000),
          }),
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: adminB.tenantTokens.accessToken,
            targetUserId: adminA.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: new Date(adminB.readyAt.getTime() + 1000),
          }),
        ]);
        expect([resA.outcome, resB.outcome].sort()).toEqual(["fresh_required", "reset"]);
      });
    });
  });

  describe("runSupportResetS1 and runSupportResetS3", () => {
    it("runSupportResetS1 refuses live grants (activated and open enrolment) and records for non-live/non-operator targets", async () => {
      const now = new Date("2026-11-30T02:00:00.000Z");
      await withSql(async (sql, direct) => {
        const opUser = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "op-s1@example.test",
        });

        // Activated grant -> operator_target, no event written.
        const pActivated = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "p-s1-act@example.test",
        });
        await enrolOperatorAndSignIn(sql, kms, {
          userId: pActivated.userId,
          email: "p-s1-act@example.test",
          now,
        });
        await expect(
          runSupportResetS1(sql, {
            adminRpId: ADMIN_RP_ID,
            operatorUserId: opUser.userId,
            targetUserId: pActivated.userId,
            ticketReference: "SUP-101",
            now,
          }),
        ).resolves.toEqual({ outcome: "operator_target" });

        // Unactivated grant with open window -> operator_target, no event written.
        const pOpen = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "p-s1-open@example.test",
        });
        await grantOperator(sql, kms, KEY_ARN, {
          userId: pOpen.userId,
          roleKeys: ["platform_admin"],
          enrolmentCode: ENROLMENT_CODE,
          opsRpId: OPS_RP_ID,
          now,
        });
        await expect(
          runSupportResetS1(sql, {
            adminRpId: ADMIN_RP_ID,
            operatorUserId: opUser.userId,
            targetUserId: pOpen.userId,
            ticketReference: "SUP-102",
            now: new Date(now.getTime() + 60_000),
          }),
        ).resolves.toEqual({ outcome: "operator_target" });

        const refusedEvents = await direct<{ id: string }[]>`
          select id from identity.operator_events
          where user_id = ${opUser.userId} and action = 'second_factor_reset'
        `;
        expect(refusedEvents).toHaveLength(0);

        // Revoked grant -> recorded.
        const pRevoked = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "p-s1-rev@example.test",
        });
        await enrolOperatorAndSignIn(sql, kms, {
          userId: pRevoked.userId,
          email: "p-s1-rev@example.test",
          now,
        });
        await direct`
          update identity.operator_grants
          set revoked_at = ${now.toISOString()}::timestamptz
          where user_id = ${pRevoked.userId}
        `;
        // A user-verified one would be a leftover and refuse the reset; this test is about what
        // the delete spares.
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${pRevoked.userId} and rp_id = ${OPS_RP_ID}
        `;
        const reqId = newId();
        const revResult = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: pRevoked.userId,
          ticketReference: "SUP-103",
          now,
          requestId: reqId,
        });
        expect(revResult).toEqual({ outcome: "recorded", eventId: expect.any(String) });
        if (revResult.outcome !== "recorded") {
          throw new Error("expected recorded");
        }

        // Expired unactivated grant (window passed) -> recorded.
        const pExpired = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "p-s1-exp@example.test",
        });
        await grantOperator(sql, kms, KEY_ARN, {
          userId: pExpired.userId,
          roleKeys: ["platform_support"],
          enrolmentCode: ENROLMENT_CODE,
          opsRpId: OPS_RP_ID,
          now: new Date(now.getTime() - 25 * 60 * 60 * 1000),
        });
        const expResult = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: pExpired.userId,
          ticketReference: "SUP-104",
          now,
        });
        expect(expResult).toEqual({ outcome: "recorded", eventId: expect.any(String) });
        if (expResult.outcome !== "recorded") {
          throw new Error("expected recorded");
        }

        const recordedEvents = await direct<
          {
            id: string;
            user_id: string;
            action: string;
            role_key: string | null;
            target_user_id: string | null;
            ticket_reference: string | null;
            request_id: string | null;
          }[]
        >`
          select id, user_id, action, role_key, target_user_id, ticket_reference, request_id
          from identity.operator_events
          where user_id = ${opUser.userId} and action = 'second_factor_reset'
          order by ticket_reference asc
        `;
        expect(recordedEvents).toEqual([
          {
            id: revResult.eventId,
            user_id: opUser.userId,
            action: "second_factor_reset",
            role_key: null,
            target_user_id: pRevoked.userId,
            ticket_reference: "SUP-103",
            request_id: reqId,
          },
          {
            id: expResult.eventId,
            user_id: opUser.userId,
            action: "second_factor_reset",
            role_key: null,
            target_user_id: pExpired.userId,
            ticket_reference: "SUP-104",
            request_id: null,
          },
        ]);
      });
    });

    it("runSupportResetS3 refuses live grants and deletes only tenant factors/sessions for non-live targets, preserving ops state (spec test 12)", async () => {
      const now = new Date("2026-11-30T03:00:00.000Z");
      await withSql(async (sql, direct) => {
        const opUser = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "op-s3@example.test",
        });

        // Seed an operator event id that S3 can link to when succeeding.
        const dummyTarget = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "dummy-s3@example.test",
        });
        const s1Dummy = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: dummyTarget.userId,
          ticketReference: "SUP-200",
          now,
        });
        if (s1Dummy.outcome !== "recorded") {
          throw new Error("expected recorded");
        }

        // 1. Live activated grant -> operator_target, factors untouched.
        const pActive = await enrolTotpAndPasskey(sql, kms, "p-s3-act@example.test", now);
        await enrolOperatorAndSignIn(sql, kms, {
          userId: pActive.userId,
          email: "p-s3-act@example.test",
          now,
        });
        const activeBefore = await readUserFactorSnapshot(sql, pActive.userId);
        await expect(
          runSupportResetS3(sql, kms, KEY_ARN, {
            operatorUserId: opUser.userId,
            targetUserId: pActive.userId,
            eventId: s1Dummy.eventId,
            adminRpId: ADMIN_RP_ID,
            now,
          }),
        ).resolves.toEqual({ outcome: "operator_target" });
        expect(await readUserFactorSnapshot(sql, pActive.userId)).toEqual(activeBefore);

        // 2. Live unactivated grant with open window -> operator_target, factors untouched.
        const pOpen = await enrolTotpAndPasskey(sql, kms, "p-s3-open@example.test", now);
        await grantOperator(sql, kms, KEY_ARN, {
          userId: pOpen.userId,
          roleKeys: ["platform_admin"],
          enrolmentCode: ENROLMENT_CODE,
          opsRpId: OPS_RP_ID,
          now,
        });
        const openBefore = await readUserFactorSnapshot(sql, pOpen.userId);
        await expect(
          runSupportResetS3(sql, kms, KEY_ARN, {
            operatorUserId: opUser.userId,
            targetUserId: pOpen.userId,
            eventId: s1Dummy.eventId,
            adminRpId: ADMIN_RP_ID,
            now: new Date(now.getTime() + 60_000),
          }),
        ).resolves.toEqual({ outcome: "operator_target" });
        expect(await readUserFactorSnapshot(sql, pOpen.userId)).toEqual(openBefore);

        // 3. Revoked grant (with operator session + ops passkeys + legacy null-rp_id passkey) -> reset succeeds.
        const pRev = await enrolTotpAndPasskey(sql, kms, "p-s3-rev@example.test", now);
        await direct`
          insert into identity.passkey_credentials (
            id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
          ) values (
            ${newId()}, ${pRev.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
            ${crypto.getRandomValues(new Uint8Array(32))}, 0, null, false, ${now}
          )
        `;
        const opPRev = await enrolOperatorAndSignIn(sql, kms, {
          userId: pRev.userId,
          email: "p-s3-rev@example.test",
          now,
        });
        await direct`
          update identity.operator_grants
          set revoked_at = ${now.toISOString()}::timestamptz
          where user_id = ${pRev.userId}
        `;
        // A user-verified one would be a leftover and refuse the reset; this test is about what
        // the delete spares.
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${pRev.userId} and rp_id = ${OPS_RP_ID}
        `;
        const s1Rev = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: pRev.userId,
          ticketReference: "SUP-201",
          now,
        });
        if (s1Rev.outcome !== "recorded") {
          throw new Error("expected recorded");
        }

        await expect(
          runSupportResetS3(sql, kms, KEY_ARN, {
            operatorUserId: opUser.userId,
            targetUserId: pRev.userId,
            eventId: s1Rev.eventId,
            adminRpId: ADMIN_RP_ID,
            now: new Date(pRev.readyAt.getTime() + 5000),
          }),
        ).resolves.toEqual({
          outcome: "reset",
          code: expect.stringMatching(/^[A-Z2-7]{16}$/),
        });

        // TOTP, tenant passkey, null-rp_id passkey, backup codes, tenant & second_factor sessions all gone;
        // ops passkeys, operator grant, and operator session survive.
        const revTotp = await sql<{ id: string }[]>`
          select id from identity.totp_credentials where user_id = ${pRev.userId}
        `;
        const revBackup = await sql<{ id: string }[]>`
          select id from identity.backup_codes where user_id = ${pRev.userId}
        `;
        const revPasskeys = await sql<{ rp_id: string | null }[]>`
          select rp_id from identity.passkey_credentials where user_id = ${pRev.userId}
        `;
        const revGrants = await sql<{ id: string }[]>`
          select id from identity.operator_grants where user_id = ${pRev.userId}
        `;
        expect(revTotp).toHaveLength(0);
        expect(revBackup).toHaveLength(0);
        expect(revPasskeys).toEqual([{ rp_id: OPS_RP_ID }, { rp_id: OPS_RP_ID }]);
        expect(revGrants).toHaveLength(1);
        const revCheckAt = new Date(pRev.readyAt.getTime() + 6000);
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: pRev.tenantTokens.accessToken,
            now: revCheckAt,
            kinds: ["tenant", "second_factor"],
          }),
        ).resolves.toBeNull();
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: pRev.secondFactorTokens.accessToken,
            now: revCheckAt,
            kinds: ["tenant", "second_factor"],
          }),
        ).resolves.toBeNull();
        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: opPRev.operatorTokens.accessToken,
            now: revCheckAt,
            kinds: ["operator"],
          }),
        ).resolves.toEqual({ userId: pRev.userId, kind: "operator" });

        const s3Events = await sql<
          { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
        >`
          select event, actor_user_id, operator_event_id
          from identity.second_factor_events
          where user_id = ${pRev.userId} and event = 'reset_by_support'
        `;
        expect(s3Events).toEqual([
          {
            event: "reset_by_support",
            actor_user_id: opUser.userId,
            operator_event_id: s1Rev.eventId,
          },
        ]);

        // 4. Expired unactivated grant with enrolment session -> reset succeeds, enrolment session & ops passkey survive.
        const pExp = await enrolTotpAndPasskey(sql, kms, "p-s3-exp@example.test", now);
        const enrolPExp = await startOperatorEnrolmentSession(sql, kms, {
          userId: pExp.userId,
          email: "p-s3-exp@example.test",
          now,
        });
        await direct`
          update identity.operator_grants
          set revoked_at = ${now.toISOString()}::timestamptz,
              enrolment_expires_at = ${new Date(now.getTime() - 1000).toISOString()}::timestamptz
          where user_id = ${pExp.userId}
        `;
        await direct`
          update identity.passkey_credentials set user_verified = false
          where user_id = ${pExp.userId} and rp_id = ${OPS_RP_ID}
        `;
        const s1Exp = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: pExp.userId,
          ticketReference: "SUP-202",
          now,
        });
        if (s1Exp.outcome !== "recorded") {
          throw new Error("expected recorded");
        }
        await expect(
          runSupportResetS3(sql, kms, KEY_ARN, {
            operatorUserId: opUser.userId,
            targetUserId: pExp.userId,
            eventId: s1Exp.eventId,
            adminRpId: ADMIN_RP_ID,
            now: new Date(pExp.readyAt.getTime() + 5000),
          }),
        ).resolves.toMatchObject({ outcome: "reset" });

        await expect(
          readSessionWithKind(sql, kms, KEY_ARN, {
            accessToken: enrolPExp.enrolmentTokens.accessToken,
            now: new Date(pExp.readyAt.getTime() + 6000),
            kinds: ["enrolment"],
          }),
        ).resolves.toEqual({ userId: pExp.userId, kind: "enrolment" });
        const expPasskeys = await sql<{ rp_id: string | null }[]>`
          select rp_id from identity.passkey_credentials where user_id = ${pExp.userId}
        `;
        expect(expPasskeys).toEqual([{ rp_id: OPS_RP_ID }]);
      });
    });

    it("pin 69: with adminRpId null or empty, runAdminResetB and runSupportResetS3 throw invalid_input with factors, sessions, and R's fresh check unchanged", async () => {
      const now = new Date("2026-11-30T03:30:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin69@example.test", now);
        const target = await enrolTotpAndPasskey(sql, kms, "p-pin69@example.test", now);
        const opUser = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "op-pin69@example.test",
        });
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);

        const s1 = await runSupportResetS1(sql, {
          adminRpId: ADMIN_RP_ID,
          operatorUserId: opUser.userId,
          targetUserId: target.userId,
          ticketReference: "SUP-PIN69",
          now: actionNow,
        });
        if (s1.outcome !== "recorded") {
          throw new Error("expected recorded");
        }

        const before = await readUserFactorSnapshot(sql, target.userId);
        expect(before.totp).toHaveLength(1);
        expect(before.passkeys).toEqual([{ id: expect.any(String), rp_id: ADMIN_RP_ID }]);
        expect(before.backupCodes).toHaveLength(10);
        expect(before.sessions.filter((s) => s.revoked_at === null)).toHaveLength(2);

        const [rSessionBefore] = await sql<{ fresh_factor_at: Date | null }[]>`
          select fresh_factor_at from identity.sessions
          where user_id = ${resetter.userId} and kind = 'tenant'
        `;
        expect(rSessionBefore?.fresh_factor_at).not.toBeNull();

        for (const badRpId of [null, ""]) {
          await expectInvalidInput(() =>
            runAdminResetB(sql, kms, KEY_ARN, {
              accessToken: resetter.tenantTokens.accessToken,
              targetUserId: target.userId,
              otherOrganisation: false,
              adminRpId: badRpId,
              now: actionNow,
            }),
          );
          expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);

          const [rSessionAfter] = await sql<{ fresh_factor_at: Date | null }[]>`
            select fresh_factor_at from identity.sessions
            where user_id = ${resetter.userId} and kind = 'tenant'
          `;
          expect(rSessionAfter?.fresh_factor_at?.getTime()).toBe(
            rSessionBefore?.fresh_factor_at?.getTime(),
          );

          await expectInvalidInput(() =>
            runSupportResetS3(sql, kms, KEY_ARN, {
              operatorUserId: opUser.userId,
              targetUserId: target.userId,
              eventId: s1.eventId,
              adminRpId: badRpId,
              now: actionNow,
            }),
          );
          expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);
        }

        const resetEvents = await sql<{ id: string }[]>`
          select id from identity.second_factor_events
          where user_id = ${target.userId} and event in ('reset_by_admin', 'reset_by_support')
        `;
        expect(resetEvents).toHaveLength(0);
      });
    });

    it("pin 70: with R as the target, runAdminResetB throws invalid_input and R's factors and fresh check are unchanged", async () => {
      const now = new Date("2026-11-30T03:45:00.000Z");
      await withSql(async (sql) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-pin70@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);
        const before = await readUserFactorSnapshot(sql, resetter.userId);
        const [rSessionBefore] = await sql<{ fresh_factor_at: Date | null }[]>`
          select fresh_factor_at from identity.sessions
          where user_id = ${resetter.userId} and kind = 'tenant'
        `;
        expect(rSessionBefore?.fresh_factor_at).not.toBeNull();

        await expectInvalidInput(() =>
          runAdminResetB(sql, kms, KEY_ARN, {
            accessToken: resetter.tenantTokens.accessToken,
            targetUserId: resetter.userId,
            otherOrganisation: false,
            adminRpId: ADMIN_RP_ID,
            now: actionNow,
          }),
        );

        expect(await readUserFactorSnapshot(sql, resetter.userId)).toEqual(before);
        const [rSessionAfter] = await sql<{ fresh_factor_at: Date | null }[]>`
          select fresh_factor_at from identity.sessions
          where user_id = ${resetter.userId} and kind = 'tenant'
        `;
        expect(rSessionAfter?.fresh_factor_at?.getTime()).toBe(
          rSessionBefore?.fresh_factor_at?.getTime(),
        );
        const resetEvents = await sql<{ id: string }[]>`
          select id from identity.second_factor_events
          where user_id = ${resetter.userId} and event = 'reset_by_admin'
        `;
        expect(resetEvents).toHaveLength(0);
      });
    });

    it("runAdminResetB refuses a self reset before acquiring any lock or writing", async () => {
      const now = new Date("2026-11-30T03:50:00.000Z");
      await withSql(async (sql, direct) => {
        const resetter = await enrolTotpAndPasskey(sql, kms, "r-self-nolock@example.test", now);
        const actionNow = new Date(resetter.readyAt.getTime() + 5000);

        let releaseLock!: () => void;
        const holdLock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        let locked = false;
        const holder = direct.begin(async (tx) => {
          await lockSecondFactor(tx, resetter.userId);
          locked = true;
          await holdLock;
        });
        try {
          const waitStart = Date.now();
          while (!locked && Date.now() - waitStart < 3_000) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(locked).toBe(true);

          await expectInvalidInput(() =>
            runAdminResetB(sql, kms, KEY_ARN, {
              accessToken: resetter.tenantTokens.accessToken,
              targetUserId: resetter.userId,
              otherOrganisation: false,
              adminRpId: ADMIN_RP_ID,
              now: actionNow,
            }),
          );
        } finally {
          releaseLock();
          await holder;
        }
      });
    });
  });

  describe("canonical advisory lock keys", () => {
    it("pin 73: lockSecondFactor and lockOperatorUser take the same lock for an upper-case id as for the lower-case one", async () => {
      await withSql(async (_sql, direct) => {
        const userId = newId();
        expect(userId).toBe(userId.toLowerCase());
        // The holder keeps the one connection of `direct`, so the probe has its own.
        const prober = createPlaintextDirectSql(loadRuntime().productOnlyUrl);

        try {
          const cases = [
            { name: "lockSecondFactor", take: lockSecondFactor, prefix: "2fa:" },
            { name: "lockOperatorUser", take: lockOperatorUser, prefix: "operator:" },
          ] as const;
          for (const { name, take, prefix } of cases) {
            let releaseLock!: () => void;
            const holdLock = new Promise<void>((resolve) => {
              releaseLock = resolve;
            });
            let locked = false;
            const holder = direct.begin(async (tx) => {
              await take(tx, userId.toUpperCase());
              locked = true;
              await holdLock;
            });
            try {
              const waitStart = Date.now();
              while (!locked && Date.now() - waitStart < 3_000) {
                await new Promise((r) => setTimeout(r, 15));
              }
              expect(locked, name).toBe(true);

              // The lock the lower-case spelling takes is held: a try-lock on another
              // connection does not get it.
              const probe = await prober.begin(async (tx) => {
                const rows = await tx<{ got: boolean }[]>`
                select pg_try_advisory_xact_lock(hashtextextended(${prefix + userId}, 0)) as got
              `;
                return rows[0]?.got;
              });
              expect(probe, name).toBe(false);
            } finally {
              releaseLock();
              await holder;
            }
          }
        } finally {
          await prober.end({ timeout: 1 });
        }
      });
    });
  });

  describe("checkEmailFormat and sendResetNotice", () => {
    it("checkEmailFormat returns { ok: true, email } for valid addresses and { ok: false } without throwing", () => {
      expect(checkEmailFormat("Ada@Example.Test")).toEqual({
        ok: true,
        email: "ada@example.test",
      });
      expect(checkEmailFormat("  staff.1+tag@parish.example.test  ")).toEqual({
        ok: true,
        email: "staff.1+tag@parish.example.test",
      });

      for (const bad of [
        "",
        "not-an-email",
        "a@@example.test",
        "ada@example",
        "ada@-example.test",
        "a da@example.test",
        "ada@example.test\n",
        "@example.test",
      ]) {
        expect(checkEmailFormat(bad)).toEqual({ ok: false });
      }
    });

    it("sendResetNotice sends decrypted address for both kinds and logs only the kind on failure without throwing", async () => {
      await withSql(async (sql) => {
        const address = "notice-target@example.test";
        const user = await insertIdentityUser(sql, kms, KEY_ARN, { email: address });

        const notice = new MemoryNotice();
        const logs: SecondFactorNoticeLogFields[] = [];
        await sendResetNotice(
          sql,
          kms,
          KEY_ARN,
          { notice, log: (fields) => logs.push(fields) },
          { userId: user.userId, kind: "reset_by_admin" },
        );
        await sendResetNotice(
          sql,
          kms,
          KEY_ARN,
          { notice, log: (fields) => logs.push(fields) },
          { userId: user.userId, kind: "reset_by_support" },
        );

        expect(notice.calls).toEqual([
          { to: address, kind: "reset_by_admin" },
          { to: address, kind: "reset_by_support" },
        ]);
        expect(logs).toEqual([]);

        // Failure with rejecting port -> logs kind only, does not throw, no address in log payload.
        const failLogs: SecondFactorNoticeLogFields[] = [];
        await expect(
          sendResetNotice(
            sql,
            kms,
            KEY_ARN,
            { notice: rejectingSecondFactorNotice, log: (fields) => failLogs.push(fields) },
            { userId: user.userId, kind: "reset_by_admin" },
          ),
        ).resolves.toBeUndefined();
        await expect(
          sendResetNotice(
            sql,
            kms,
            KEY_ARN,
            {
              notice: {
                send() {
                  return Promise.reject(new Error(`smtp failed for ${address}`));
                },
              },
              log: (fields) => failLogs.push(fields),
            },
            { userId: user.userId, kind: "reset_by_support" },
          ),
        ).resolves.toBeUndefined();

        expect(failLogs).toEqual([
          { event: "second_factor_notice_failed", kind: "reset_by_admin" },
          { event: "second_factor_notice_failed", kind: "reset_by_support" },
        ]);
        expect(JSON.stringify(failLogs)).not.toContain(address);
        expect(JSON.stringify(failLogs)).not.toContain(user.userId);

        // Unknown user -> logs kind only, does not throw.
        const missingLogs: SecondFactorNoticeLogFields[] = [];
        await expect(
          sendResetNotice(
            sql,
            kms,
            KEY_ARN,
            { notice, log: (fields) => missingLogs.push(fields) },
            { userId: newId(), kind: "reset_by_admin" },
          ),
        ).resolves.toBeUndefined();
        expect(missingLogs).toEqual([
          { event: "second_factor_notice_failed", kind: "reset_by_admin" },
        ]);
      });
    });
  });
});

describe("the support reset marks and gives a set-up code", () => {
  const kms = createLocalKmsPort();

  async function recordedEvent(
    sql: Sql,
    operatorUserId: string,
    targetUserId: string,
    now: Date,
  ): Promise<string> {
    const s1 = await runSupportResetS1(sql, {
      adminRpId: ADMIN_RP_ID,
      operatorUserId,
      targetUserId,
      ticketReference: "SUP-400",
      now,
    });
    if (s1.outcome !== "recorded") {
      throw new Error("expected recorded");
    }
    return s1.eventId;
  }

  async function readMark(sql: Sql, userId: string): Promise<Date | null | undefined> {
    const rows = await sql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${userId}
    `;
    return rows[0]?.setup_code_required_at;
  }

  async function signInToSecondFactor(sql: Sql, email: string, now: Date): Promise<SessionTokens> {
    const mail = new MemoryMail();
    await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
    const tokens = await verifyEmailOtp(sql, kms, KEY_ARN, {
      email,
      code: mail.last?.code ?? "",
      now,
    });
    if (tokens === null) {
      throw new Error("expected an email sign-in");
    }
    return tokens;
  }

  it("does not export the set-up code internals from public/", () => {
    const exportedNames = Object.keys(identityPublic);
    for (const forbidden of [
      "writeSetupCodeTx",
      "markUserForSetupCodeInTx",
      "lockSecondFactorPair",
      "lockSecondFactor",
      "lockOperatorUser",
    ]) {
      expect(exportedNames).not.toContain(forbidden);
    }
  });

  it("pin 37: the factor deletes and the mark commit in one transaction", async () => {
    const now = new Date("2026-12-02T06:00:00.000Z");
    await withSql(async (sql, direct) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-pin37@example.test",
      });
      const target = await enrolTotpAndPasskey(sql, kms, "p-pin37@example.test", now);
      const eventId = await recordedEvent(sql, operator.userId, target.userId, now);

      await direct`drop table if exists identity.test_pin37_txids`;
      await direct`create table identity.test_pin37_txids (tag text not null, txid bigint not null)`;
      await direct`grant insert on identity.test_pin37_txids to identity`;
      await direct`
        create or replace function identity.test_pin37_record() returns trigger
        language plpgsql as $$
        begin
          insert into identity.test_pin37_txids (tag, txid) values (TG_ARGV[0], txid_current());
          return null;
        end;
        $$
      `;
      await direct`
        create trigger test_pin37_totp after delete on identity.totp_credentials
        for each row execute function identity.test_pin37_record('totp')
      `;
      await direct`
        create trigger test_pin37_passkey after delete on identity.passkey_credentials
        for each row execute function identity.test_pin37_record('passkey')
      `;
      await direct`
        create trigger test_pin37_user after update of setup_code_required_at on identity.users
        for each row execute function identity.test_pin37_record('user')
      `;

      try {
        await expect(
          runSupportResetS3(sql, kms, KEY_ARN, {
            operatorUserId: operator.userId,
            targetUserId: target.userId,
            eventId,
            adminRpId: ADMIN_RP_ID,
            now: new Date(now.getTime() + 60_000),
          }),
        ).resolves.toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });

        const rows = await direct<{ tag: string; txid: string }[]>`
          select tag, txid::text as txid from identity.test_pin37_txids order by tag
        `;
        expect(new Set(rows.map((row) => row.tag))).toEqual(new Set(["totp", "passkey", "user"]));
        expect(new Set(rows.map((row) => row.txid)).size).toBe(1);
      } finally {
        await direct`drop trigger if exists test_pin37_totp on identity.totp_credentials`;
        await direct`drop trigger if exists test_pin37_passkey on identity.passkey_credentials`;
        await direct`drop trigger if exists test_pin37_user on identity.users`;
        await direct`drop function if exists identity.test_pin37_record()`;
        await direct`drop table if exists identity.test_pin37_txids`;
      }

      expect(await readMark(sql, target.userId)).not.toBeNull();
      const snapshot = await readUserFactorSnapshot(sql, target.userId);
      expect(snapshot.totp).toEqual([]);
      expect(snapshot.passkeys).toEqual([]);
      expect(snapshot.backupCodes).toEqual([]);
      expect(snapshot.sessions.every((s) => s.kind === "operator" || s.revoked_at !== null)).toBe(
        true,
      );
      const events = await sql<{ event: string; operator_event_id: string | null }[]>`
        select event, operator_event_id from identity.second_factor_events
        where user_id = ${target.userId} and event = 'reset_by_support'
      `;
      expect(events).toEqual([{ event: "reset_by_support", operator_event_id: eventId }]);
    });
  });

  it("a surviving non-admin passkey refuses the mark: S3 writes nothing, not even the factor removal", async () => {
    const now = new Date("2026-12-02T06:10:00.000Z");
    await withSql(async (sql, direct) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-pin38@example.test",
      });
      const target = await enrolTotpAndPasskey(sql, kms, "p-pin38@example.test", now);
      const eventId = await recordedEvent(sql, operator.userId, target.userId, now);
      // It appears after S1, which would have refused it.
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${target.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
          ${crypto.getRandomValues(new Uint8Array(32))}, 0, ${OPS_RP_ID}, true, ${now}
        )
      `;
      const before = await readUserFactorSnapshot(sql, target.userId);

      await expect(
        runSupportResetS3(sql, kms, KEY_ARN, {
          operatorUserId: operator.userId,
          targetUserId: target.userId,
          eventId,
          adminRpId: ADMIN_RP_ID,
          now: new Date(now.getTime() + 60_000),
        }),
      ).resolves.toEqual({ outcome: "factor_remains" });

      expect(await readMark(sql, target.userId)).toBeNull();
      expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);
      expect(
        await sql`
          select id from identity.second_factor_events
          where user_id = ${target.userId} and event <> 'totp_enrolled'
            and operator_event_id = ${eventId}
        `,
      ).toHaveLength(0);
      expect(
        await sql`select 1 from identity.setup_codes where user_id = ${target.userId}`,
      ).toHaveLength(0);
    });
  });

  it("S1 refuses a leftover passkey before it writes the operator event", async () => {
    const now = new Date("2026-12-02T06:20:00.000Z");
    await withSql(async (sql, direct) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-s1-left@example.test",
      });
      const target = await enrolTotpAndPasskey(sql, kms, "p-s1-left@example.test", now);
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${target.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
          ${crypto.getRandomValues(new Uint8Array(32))}, 0, ${"other.example.test"}, true, ${now}
        )
      `;

      await expect(
        runSupportResetS1(sql, {
          operatorUserId: operator.userId,
          targetUserId: target.userId,
          ticketReference: "SUP-400",
          adminRpId: ADMIN_RP_ID,
          now,
        }),
      ).resolves.toEqual({ outcome: "other_passkey_remains" });

      expect(
        await sql`select id from identity.operator_events where target_user_id = ${target.userId}`,
      ).toHaveLength(0);
    });
  });

  it("writes reset_by_support and setup_code_issued_by_support on the reset's operator event, and a code by the operator", async () => {
    const now = new Date("2026-12-02T06:25:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-events@example.test",
      });
      const target = await enrolTotpAndPasskey(sql, kms, "p-events@example.test", now);
      const eventId = await recordedEvent(sql, operator.userId, target.userId, now);

      await runSupportResetS3(sql, kms, KEY_ARN, {
        operatorUserId: operator.userId,
        targetUserId: target.userId,
        eventId,
        adminRpId: ADMIN_RP_ID,
        now: new Date(now.getTime() + 60_000),
      });

      const events = await sql<
        { event: string; actor_user_id: string; operator_event_id: string }[]
      >`
        select event, actor_user_id, operator_event_id from identity.second_factor_events
        where user_id = ${target.userId} and operator_event_id is not null
        order by event
      `;
      expect(events).toEqual([
        { event: "reset_by_support", actor_user_id: operator.userId, operator_event_id: eventId },
        {
          event: "setup_code_issued_by_support",
          actor_user_id: operator.userId,
          operator_event_id: eventId,
        },
      ]);
      await expect(
        sql`select issued_by from identity.setup_codes where user_id = ${target.userId}`,
      ).resolves.toEqual([{ issued_by: operator.userId }]);
    });
  });

  it("spec check 12: after a support reset a sign-in cannot start set-up without a code", async () => {
    const now = new Date("2026-12-02T06:30:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-check12@example.test",
      });
      const marked = await enrolTotpAndPasskey(sql, kms, "p-check12-marked@example.test", now);
      const resetAt = new Date(now.getTime() + 60_000);

      await runSupportResetS3(sql, kms, KEY_ARN, {
        operatorUserId: operator.userId,
        targetUserId: marked.userId,
        eventId: await recordedEvent(sql, operator.userId, marked.userId, now),
        adminRpId: ADMIN_RP_ID,
        now: resetAt,
      });

      const signInAt = new Date(resetAt.getTime() + 60_000);
      const markedSession = await signInToSecondFactor(
        sql,
        "p-check12-marked@example.test",
        signInAt,
      );
      await expect(
        startTotpSetup(sql, kms, KEY_ARN, {
          accessToken: markedSession.accessToken,
          now: signInAt,
          adminRpId: ADMIN_RP_ID,
        }),
      ).resolves.toEqual({ outcome: "setup_code_required" });
      expect(
        await sql`select id from identity.totp_credentials where user_id = ${marked.userId}`,
      ).toHaveLength(0);
    });
  });

  it("marks a target that had no factor to begin with", async () => {
    const now = new Date("2026-12-02T06:40:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-nofactor@example.test",
      });
      const target = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "p-nofactor@example.test",
      });
      await expect(
        runSupportResetS3(sql, kms, KEY_ARN, {
          operatorUserId: operator.userId,
          targetUserId: target.userId,
          eventId: await recordedEvent(sql, operator.userId, target.userId, now),
          adminRpId: ADMIN_RP_ID,
          now: new Date(now.getTime() + 60_000),
        }),
      ).resolves.toEqual({ outcome: "reset", code: expect.stringMatching(/^[A-Z2-7]{16}$/) });
      expect(await readMark(sql, target.userId)).not.toBeNull();
    });
  });

  it("a live operator grant is still refused with operator_target and nothing is marked", async () => {
    const now = new Date("2026-12-02T06:50:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "op-opt@example.test",
      });
      const target = await enrolTotpAndPasskey(sql, kms, "p-opt@example.test", now);
      const eventId = await recordedEvent(sql, operator.userId, target.userId, now);
      await grantOperator(sql, kms, KEY_ARN, {
        userId: target.userId,
        roleKeys: ["platform_support"],
        enrolmentCode: ENROLMENT_CODE,
        opsRpId: OPS_RP_ID,
        now,
      });
      const before = await readUserFactorSnapshot(sql, target.userId);
      await expect(
        runSupportResetS3(sql, kms, KEY_ARN, {
          operatorUserId: operator.userId,
          targetUserId: target.userId,
          eventId,
          adminRpId: ADMIN_RP_ID,
          now: new Date(now.getTime() + 60_000),
        }),
      ).resolves.toEqual({ outcome: "operator_target" });
      expect(await readMark(sql, target.userId)).toBeNull();
      expect(await readUserFactorSnapshot(sql, target.userId)).toEqual(before);
    });
  });
});
