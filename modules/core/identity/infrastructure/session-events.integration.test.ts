import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../domain/cbor.js";
import type { OtpMail } from "../domain/otp-mail.js";
import type { SecondFactorNotice, SecondFactorNoticeKind } from "../domain/second-factor-notice.js";
import { base32Decode, stepAt, totpCode } from "../domain/totp.js";
import {
  beginPasskeyAuthentication,
  beginTenantPasskeyRegistration,
  confirmTotpSetup,
  finishTenantPasskeyRegistration,
  startEmailOtp,
  startTotpSetup,
  verifyEmailOtp,
  verifySecondStep,
} from "../public/index.js";
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { insertIdentityUser } from "./identity-user.js";
import {
  beginOperatorAuthentication,
  beginOperatorPasskeyRegistration,
  finishOperatorAuthentication,
  finishOperatorPasskeyRegistration,
  grantOperator,
  startOperatorEnrolment,
  verifyOperatorEnrolment,
} from "./operator.js";
import { finishPasskeyAuthentication } from "./passkey.js";
import { createSession, createSessionInTransaction } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ADMIN_RP_ID = "admin.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const OPS_RP_ID = "ops.example.test";
const OPS_ORIGIN = "https://ops.example.test";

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
  await direct`delete from identity.session_events`;
  await direct`delete from identity.second_factor_events`;
  await direct`delete from identity.operator_events`;
  await direct`delete from identity.operator_grants`;
  await sql`delete from identity.setup_codes`;
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql<T>(run: (sql: Sql, direct: Sql) => Promise<T>): Promise<T> {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const sql = createPlaintextIdentitySql(identityUrl(runtime));
  try {
    await clearIdentity(direct, sql);
    return await run(sql, direct);
  } finally {
    await clearIdentity(direct, sql);
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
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

describe("session_events: tenant sign-ins", () => {
  const kms = createLocalKmsPort();

  // Pin 18
  it("b2 pin 18: sign-in and its session_events row share one transaction", async () => {
    const now = new Date("2026-12-07T09:00:00.000Z");
    const t1 = new Date("2026-12-07T09:05:00.000Z");
    const t2 = new Date("2026-12-07T09:10:00.000Z");
    await withSql(async (sql, direct) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "b2-pin18@example.test",
      });

      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const started = await beginTenantPasskeyRegistration(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now,
        adminRpId: ADMIN_RP_ID,
      });
      if (started.outcome !== "started") {
        throw new Error("expected started");
      }
      const key = await generatePasskeySigner();
      const credentialId = crypto.getRandomValues(new Uint8Array(16));
      const enrolled = await finishTenantPasskeyRegistration(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: sf.accessToken,
          now,
          adminRpId: ADMIN_RP_ID,
          clientDataJSON: clientDataBytes(
            "webauthn.create",
            started.options.challenge,
            ADMIN_ORIGIN,
          ),
          attestationObject: attestationObjectBytes(
            authenticatorDataBytes({
              rpId: ADMIN_RP_ID,
              signCount: 0,
              credentialId,
              cose: coseKeyBytes(key.x, key.y),
              flags: 0x45,
            }),
          ),
        },
        { notice: new MemoryNotice() },
      );
      expect(enrolled.outcome).toBe("enrolled");

      // Clear initial setup session/event so we isolate the sign-in under test
      await direct`delete from identity.session_events where user_id = ${userId}`;
      await sql`delete from identity.sessions where user_id = ${userId}`;

      const authOpts = await beginPasskeyAuthentication(sql, {
        rpId: ADMIN_RP_ID,
        now: t1,
        userVerification: "required",
      });
      const authData = authenticatorDataBytes({ rpId: ADMIN_RP_ID, signCount: 1, flags: 0x05 });
      const client = clientDataBytes("webauthn.get", authOpts.challenge, ADMIN_ORIGIN);
      const signature = await key.sign(concatBytes([authData, await sha256Bytes(client)]));

      await expect(
        finishPasskeyAuthentication(
          sql,
          kms,
          KEY_ARN,
          {
            rpId: ADMIN_RP_ID,
            now: t1,
            credentialId,
            clientDataJSON: client,
            authenticatorData: authData,
            signature,
            tenant: { adminRpId: ADMIN_RP_ID },
          },
          {
            writeSessionEvent: async () => {
              throw new Error("injected session_events failure");
            },
          },
        ),
      ).rejects.toThrow("injected session_events failure");

      expect(await sql`select id from identity.sessions where user_id = ${userId}`).toHaveLength(0);
      expect(
        await sql`select id from identity.session_events where user_id = ${userId}`,
      ).toHaveLength(0);

      // Direct createSessionInTransaction seam check as well
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      await expect(
        sql.begin((tx) =>
          createSessionInTransaction(tx, keys.bidx, {
            userId,
            now: t2,
            kind: "tenant",
            factor: "otp_totp",
            record: { method: "totp" },
            writeSessionEvent: async () => {
              throw new Error("injected tx failure");
            },
          }),
        ),
      ).rejects.toThrow("injected tx failure");

      expect(await sql`select id from identity.sessions where user_id = ${userId}`).toHaveLength(0);
      expect(
        await sql`select id from identity.session_events where user_id = ${userId}`,
      ).toHaveLength(0);
    });
  });

  // Pin 20
  it("b2 pin 20: email code alone writes nothing to session_events", async () => {
    const now = new Date("2026-12-07T10:00:00.000Z");
    await withSql(async (sql) => {
      const email = "b2-pin20@example.test";
      const mail = new MemoryMail();
      await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
      const tokens = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email,
        code: mail.last?.code ?? "",
        now,
      });
      expect(tokens).not.toBeNull();

      const sessions = await sql<{ kind: string }[]>`
        select kind from identity.sessions where user_id = ${tokens!.userId}
      `;
      expect(sessions).toEqual([{ kind: "second_factor" }]);

      const events = await sql<{ id: string }[]>`
        select id::text from identity.session_events where user_id = ${tokens!.userId}
      `;
      expect(events).toHaveLength(0);
    });
  });

  it("operator enrolment and operator sign-in write nothing to session_events", async () => {
    const now = new Date("2026-12-07T11:00:00.000Z");
    const t1 = new Date("2026-12-07T11:05:00.000Z");
    await withSql(async (sql) => {
      const email = "b2-ops-none@example.test";
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, { email });
      const enrolmentCode = "A".repeat(26);
      await grantOperator(sql, kms, KEY_ARN, {
        userId,
        roleKeys: ["platform_admin"],
        enrolmentCode,
        opsRpId: OPS_RP_ID,
        now,
      });

      const mail = new MemoryMail();
      await startOperatorEnrolment(sql, kms, KEY_ARN, mail, { email, now });
      const enrolled = await verifyOperatorEnrolment(sql, kms, KEY_ARN, {
        email,
        emailCode: mail.last?.code ?? "",
        enrolmentCode,
        opsRpId: OPS_RP_ID,
        now,
      });
      expect(enrolled).not.toBeNull();
      if (enrolled === null || enrolled.kind !== "enrolment") {
        throw new Error("expected enrolment session");
      }

      // Register two passkeys to activate operator grant
      const cred1Id = crypto.getRandomValues(new Uint8Array(16));
      const key1 = await generatePasskeySigner();
      for (const [idx, cred] of [
        { id: cred1Id, key: key1 },
        { id: crypto.getRandomValues(new Uint8Array(16)), key: await generatePasskeySigner() },
      ].entries()) {
        const regOpts = await beginOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
          accessToken: enrolled.session.accessToken,
          opsRpId: OPS_RP_ID,
          now,
        });
        expect(regOpts).not.toBeNull();
        const att = attestationObjectBytes(
          authenticatorDataBytes({
            rpId: OPS_RP_ID,
            signCount: 0,
            credentialId: cred.id,
            cose: coseKeyBytes(cred.key.x, cred.key.y),
            flags: 0x45,
          }),
        );
        const ok = await finishOperatorPasskeyRegistration(sql, kms, KEY_ARN, {
          accessToken: enrolled.session.accessToken,
          opsRpId: OPS_RP_ID,
          now,
          clientDataJSON: clientDataBytes("webauthn.create", regOpts!.challenge, OPS_ORIGIN),
          attestationObject: att,
        });
        expect(ok, `passkey ${idx + 1}`).toBe(true);
      }

      // Operator sign-in
      const authOpts = await beginOperatorAuthentication(sql, { opsRpId: OPS_RP_ID, now: t1 });
      const authData = authenticatorDataBytes({ rpId: OPS_RP_ID, signCount: 1, flags: 0x05 });
      const client = clientDataBytes("webauthn.get", authOpts.challenge, OPS_ORIGIN);
      const opTokens = await finishOperatorAuthentication(sql, kms, KEY_ARN, {
        opsRpId: OPS_RP_ID,
        now: t1,
        credentialId: cred1Id,
        clientDataJSON: client,
        authenticatorData: authData,
        signature: await key1.sign(concatBytes([authData, await sha256Bytes(client)])),
      });
      expect(opTokens).not.toBeNull();

      const events = await sql<{ id: string }[]>`
        select id::text from identity.session_events where user_id = ${userId}
      `;
      expect(events).toHaveLength(0);
    });
  });

  it("confirmTotpSetup during recovery window writes no signed_in row", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const t1 = new Date("2026-12-07T12:05:00.000Z");
    const t2 = new Date("2026-12-07T12:06:00.000Z");
    await withSql(async (sql) => {
      const email = "b2-recovery-setup@example.test";
      const mail = new MemoryMail();
      await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
      const pre1 = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email,
        code: mail.last?.code ?? "",
        now,
      });
      const start1 = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: pre1!.accessToken,
        now,
        adminRpId: ADMIN_RP_ID,
      });
      if (start1.outcome !== "started") {
        throw new Error("expected started");
      }
      const key1 = base32Decode(start1.secret)!;
      const conf1 = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: pre1!.accessToken,
          now,
          code: totpCode(key1, stepAt(now)),
          adminRpId: ADMIN_RP_ID,
        },
        { notice: new MemoryNotice() },
      );
      if (conf1.outcome !== "confirmed" || !conf1.backupCodes) {
        throw new Error("expected confirmed");
      }

      const pre2 = await createSession(sql, kms, KEY_ARN, {
        userId: pre1!.userId,
        now: t1,
        kind: "second_factor",
      });
      const recovery = await verifySecondStep(sql, kms, KEY_ARN, {
        accessToken: pre2.accessToken,
        now: t1,
        method: "backup_code",
        code: conf1.backupCodes[0]!,
      });
      if (recovery.outcome !== "verified") {
        throw new Error("expected verified");
      }

      const start2 = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: recovery.tokens.accessToken,
        now: t2,
        adminRpId: ADMIN_RP_ID,
      });
      if (start2.outcome !== "started") {
        throw new Error("expected replacement start");
      }
      const key2 = base32Decode(start2.secret)!;
      const conf2 = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: recovery.tokens.accessToken,
          now: t2,
          code: totpCode(key2, stepAt(t2)),
          adminRpId: ADMIN_RP_ID,
        },
        { notice: new MemoryNotice() },
      );
      expect(conf2).toEqual({ outcome: "confirmed" });

      const eventsAtT2 = await sql<{ id: string }[]>`
        select id::text
        from identity.session_events
        where user_id = ${pre1!.userId} and occurred_at = ${t2.toISOString()}::timestamptz
      `;
      expect(eventsAtT2).toHaveLength(0);
    });
  });

  it("inserted session_events row has only the six spec columns and matching values", async () => {
    const now = new Date("2026-12-07T13:00:00.000Z");
    await withSql(async (sql) => {
      const cols = await sql<{ column_name: string }[]>`
        select column_name
        from information_schema.columns
        where table_schema = 'identity' and table_name = 'session_events'
        order by ordinal_position
      `;
      expect(cols.map((c) => c.column_name)).toEqual([
        "id",
        "user_id",
        "action",
        "method",
        "refresh_family",
        "occurred_at",
      ]);

      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "b2-columns@example.test",
      });
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const tokens = await sql.begin((tx) =>
        createSessionInTransaction(tx, keys.bidx, {
          userId,
          now,
          kind: "tenant",
          factor: "otp_totp",
          record: { method: "totp" },
        }),
      );
      const [sessionRow] = await sql<{ refresh_family: string }[]>`
        select refresh_family::text
        from identity.sessions
        where user_id = ${tokens.userId}
      `;
      const rows = await sql<Record<string, unknown>[]>`
        select * from identity.session_events where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(Object.keys(row).sort()).toEqual([
        "action",
        "id",
        "method",
        "occurred_at",
        "refresh_family",
        "user_id",
      ]);
      expect(row).toEqual({
        id: expect.any(String),
        user_id: userId,
        action: "signed_in",
        method: "totp",
        refresh_family: sessionRow!.refresh_family,
        occurred_at: now,
      });
    });
  });
});
