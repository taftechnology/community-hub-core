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
import type { SecondFactorNotice, SecondFactorNoticeKind } from "../domain/second-factor-notice.js";
import { base32Decode, stepAt, totpCode } from "../domain/totp.js";
import {
  beginFreshPasskey,
  beginTenantPasskeyRegistration,
  confirmTotpSetup,
  consumeFreshFactor,
  finishTenantPasskeyRegistration,
  freshCheckTotp,
  refreshSession,
  removePasskey,
  startEmailOtp,
  startTotpSetup,
  verifyEmailOtp,
  verifyFreshPasskey,
  verifySecondStep,
} from "../public/index.js";
import { insertIdentityUser } from "./identity-user.js";
import { consumeFreshFactorInTx } from "./second-factor.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { createSession, createSessionWithoutRecord, sessionAccessHash } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ADMIN_RP_ID = "admin.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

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

async function enrolTotpForFcTest(
  sql: Sql,
  kms: KmsPort,
  email: string,
  now: Date,
): Promise<{ userId: string; key: Uint8Array; backupCodes: string[] }> {
  const mail = new MemoryMail();
  await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
  const verifiedEmail = await verifyEmailOtp(sql, kms, KEY_ARN, {
    email,
    code: mail.last?.code ?? "",
    now,
  });
  if (verifiedEmail === null) {
    throw new Error("expected verifiedEmail");
  }
  const pre2fa = await createSession(sql, kms, KEY_ARN, {
    userId: verifiedEmail.userId,
    now,
    kind: "second_factor",
  });
  const started = await startTotpSetup(sql, kms, KEY_ARN, {
    accessToken: pre2fa.accessToken,
    now,
    adminRpId: ADMIN_RP_ID,
  });
  if (started.outcome !== "started") {
    throw new Error("expected started");
  }
  const key = base32Decode(started.secret)!;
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
  if (confirmed.outcome !== "confirmed" || !confirmed.backupCodes) {
    throw new Error("expected confirmed");
  }
  return { userId: verifiedEmail.userId, key, backupCodes: confirmed.backupCodes };
}

async function registerPasskeyForFcTest(
  sql: Sql,
  kms: KmsPort,
  userId: string,
  now: Date,
): Promise<{
  credentialId: Uint8Array;
  key: Awaited<ReturnType<typeof generatePasskeySigner>>;
  accessToken: string;
}> {
  const sf = await createSession(sql, kms, KEY_ARN, { userId, now, kind: "second_factor" });
  const started = await beginTenantPasskeyRegistration(sql, kms, KEY_ARN, {
    accessToken: sf.accessToken,
    now,
    adminRpId: ADMIN_RP_ID,
  });
  if (started.outcome !== "started") {
    throw new Error("expected passkey start");
  }
  const key = await generatePasskeySigner();
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const authData = authenticatorDataBytes({
    rpId: ADMIN_RP_ID,
    signCount: 0,
    credentialId,
    cose: coseKeyBytes(key.x, key.y),
    flags: 0x45,
  });
  const enrolled = await finishTenantPasskeyRegistration(
    sql,
    kms,
    KEY_ARN,
    {
      accessToken: sf.accessToken,
      now,
      adminRpId: ADMIN_RP_ID,
      clientDataJSON: clientDataBytes("webauthn.create", started.options.challenge, ADMIN_ORIGIN),
      attestationObject: attestationObjectBytes(authData),
    },
    { notice: new MemoryNotice() },
  );
  if (enrolled.outcome !== "enrolled" || !enrolled.tokens) {
    throw new Error("expected passkey enrolled");
  }
  return { credentialId, key, accessToken: enrolled.tokens.accessToken };
}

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

async function clearIdentity(direct: Sql, sql: Sql): Promise<void> {
  await direct`delete from identity.second_factor_events`;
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

async function sessionIdForToken(sql: Sql, kms: KmsPort, accessToken: string): Promise<string> {
  const accessHash = await sessionAccessHash(sql, kms, KEY_ARN, accessToken);
  const rows = await sql<{ id: string }[]>`
    select id
    from identity.sessions
    where access_hash = ${accessHash}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("session row missing");
  }
  return row.id;
}

async function waitForAdvisoryLockWaiter(
  observer: Sql,
  userId: string,
  holderPid: number,
  isSettled: () => boolean,
): Promise<boolean> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (isSettled()) {
      return false;
    }
    const waitingRows = await observer<{ pid: number }[]>`
      with lock_key as (
        select hashtextextended('2fa:' || ${userId}::text, 0) as key
      )
      select l.pid
      from pg_locks l, lock_key
      where l.locktype = 'advisory'
        and l.objsubid = 1
        and not l.granted
        and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
        and l.objid::bigint = (lock_key.key & 4294967295::bigint)
        and l.pid <> ${holderPid}
    `;
    if (waitingRows.length > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

async function waitForRowLockWaiter(
  observer: Sql,
  holderPid: number,
  isSettled: () => boolean,
): Promise<boolean> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (isSettled()) {
      return false;
    }
    const blockingRows = await observer<{ pid: number }[]>`
      select pid
      from pg_stat_activity
      where ${holderPid} = any(pg_blocking_pids(pid))
    `;
    if (blockingRows.length > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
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

describe("consumeFreshFactor", () => {
  const kms = createLocalKmsPort();

  // Pin 1
  it("a second consume after one success answers not_fresh", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin1@example.test",
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });

      const first = await consumeFreshFactor({
        sql,
        kms,
        keyArn: KEY_ARN,
        accessToken: session.accessToken,
        now,
      });
      expect(first).toEqual({ outcome: "consumed" });

      const second = await consumeFreshFactor({
        sql,
        kms,
        keyArn: KEY_ARN,
        accessToken: session.accessToken,
        now,
      });
      expect(second).toEqual({ outcome: "not_fresh" });

      const sessionId = await sessionIdForToken(sql, kms, session.accessToken);
      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toBeNull();

      // Exact five-minute boundary is still valid and consumed once
      const atBoundary = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "passkey_uv",
        freshFactorAt: now,
      });
      const fiveMinutesLater = new Date(now.getTime() + FIVE_MINUTES_MS);
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: atBoundary.accessToken,
          now: fiveMinutesLater,
        }),
      ).resolves.toEqual({ outcome: "consumed" });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: atBoundary.accessToken,
          now: fiveMinutesLater,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });
    });
  });

  // Pin 2
  it("two concurrent consumeFreshFactorInTx calls allow only one consume without an advisory lock", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql1 = postgres(identityUrl(runtime), {
      max: 1,
      prepare: true,
      onnotice: () => undefined,
    });
    const sql2 = postgres(identityUrl(runtime), {
      max: 1,
      prepare: true,
      onnotice: () => undefined,
    });
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseTx1: () => void = () => undefined;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });
    let markTx1Done: () => void = () => undefined;
    const tx1Consumed = new Promise<void>((resolve) => {
      markTx1Done = resolve;
    });
    let tx1Pid = 0;
    let tx2Settled = false;
    let tx1Promise: Promise<{ outcome: string }> | undefined;
    let tx2Promise: Promise<{ outcome: string }> | undefined;

    try {
      await clearIdentity(direct, sql1);
      const { userId } = await insertIdentityUser(sql1, kms, KEY_ARN, {
        email: "fc-pin2@example.test",
      });
      const session = await createSessionWithoutRecord(sql1, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });
      const sessionId = await sessionIdForToken(sql1, kms, session.accessToken);

      tx1Promise = sql1.begin(async (tx1) => {
        const pidRows = await tx1<{ pid: number }[]>`select pg_backend_pid() as pid`;
        tx1Pid = pidRows[0]!.pid;
        const result = await consumeFreshFactorInTx(tx1, { sessionId, now });
        markTx1Done();
        await tx1Gate;
        return result;
      });
      await Promise.race([tx1Consumed, tx1Promise]);

      tx2Promise = sql2
        .begin((tx2) => consumeFreshFactorInTx(tx2, { sessionId, now }))
        .finally(() => {
          tx2Settled = true;
        });

      const waiterFound = await waitForRowLockWaiter(observer, tx1Pid, () => tx2Settled);
      expect(waiterFound).toBe(true);
      expect(tx2Settled).toBe(false);

      releaseTx1();
      expect(await tx1Promise).toEqual({ outcome: "consumed" });
      expect(await tx2Promise).toEqual({ outcome: "not_fresh" });
    } finally {
      releaseTx1();
      await tx2Promise?.catch(() => undefined);
      await tx1Promise?.catch(() => undefined);
      await clearIdentity(direct, sql1);
      await observer.end({ timeout: 1 });
      await sql2.end({ timeout: 1 });
      await sql1.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }, 15_000);

  // Pin 2b
  it("consumeFreshFactor waits for the user's second-factor advisory lock", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const holder = createPlaintextIdentitySql(identityUrl(runtime));
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseHolder: () => void = () => undefined;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockAcquiredNotify: () => void = () => undefined;
    const lockAcquired = new Promise<void>((resolve) => {
      lockAcquiredNotify = resolve;
    });
    let holderPid = 0;
    let settled = false;
    let holderPromise: Promise<void> | undefined;
    let consumePromise: ReturnType<typeof consumeFreshFactor> | undefined;

    try {
      await clearIdentity(direct, sql);
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin2b@example.test",
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });

      holderPromise = holder.begin(async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        holderPid = pidRows[0]!.pid;
        await lockSecondFactor(tx, userId);
        lockAcquiredNotify();
        await holderGate;
      });
      await Promise.race([lockAcquired, holderPromise]);

      consumePromise = consumeFreshFactor({
        sql,
        kms,
        keyArn: KEY_ARN,
        accessToken: session.accessToken,
        now,
      }).finally(() => {
        settled = true;
      });

      const waiterFound = await waitForAdvisoryLockWaiter(
        observer,
        userId,
        holderPid,
        () => settled,
      );
      expect(waiterFound).toBe(true);
      expect(settled).toBe(false);

      releaseHolder();
      await holderPromise;
      const result = await consumePromise;
      expect(settled).toBe(true);
      expect(result).toEqual({ outcome: "consumed" });
    } finally {
      releaseHolder();
      await consumePromise?.catch(() => undefined);
      await holderPromise?.catch(() => undefined);
      await clearIdentity(direct, sql);
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }, 15_000);

  // Pin 3
  it("a recovery session answers recovery, never not_fresh or consumed", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin3@example.test",
      });

      const recovery = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: null,
        recoveryUntil: new Date(now.getTime() + TEN_MINUTES_MS),
      });

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: recovery.accessToken,
          now: new Date(now.getTime() + 60_000),
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      // Even after the 10-minute recovery window ends, recovery_until stays set
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: recovery.accessToken,
          now: new Date(now.getTime() + TEN_MINUTES_MS + 1),
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      // Even if a recovery session row carried a fresh timestamp, recovery is answered first
      const recoveryWithFresh = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: now,
        recoveryUntil: new Date(now.getTime() + TEN_MINUTES_MS),
      });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: recoveryWithFresh.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      const sessionId = await sessionIdForToken(sql, kms, recoveryWithFresh.accessToken);
      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toEqual(now);
    });
  });

  // Pin 4
  it("a second_factor session with a fresh time answers not_fresh", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin4@example.test",
      });

      const pre2fa = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
        freshFactorAt: now,
      });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: pre2fa.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      const pre2faId = await sessionIdForToken(sql, kms, pre2fa.accessToken);
      const [pre2faRow] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${pre2faId}
      `;
      expect(pre2faRow?.fresh_factor_at).toEqual(now);

      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: new Date(now.getTime() + HOUR_MS),
        freshFactorAt: now,
      });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: opSession.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      const enrolSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
        freshFactorAt: now,
      });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: enrolSession.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });
    });
  });

  // Pin 5
  it("a revoked session answers not_fresh", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin5@example.test",
      });
      const revoked = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });
      const sessionId = await sessionIdForToken(sql, kms, revoked.accessToken);
      await sql`
        update identity.sessions
        set revoked_at = ${now.toISOString()}::timestamptz
        where id = ${sessionId}
      `;

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: revoked.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toEqual(now);
    });
  });

  // Pin 6
  it("a check 5 minutes and 1 second old answers not_fresh", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin6@example.test",
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });

      const expiredAt = new Date(now.getTime() + FIVE_MINUTES_MS + 1000);
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: session.accessToken,
          now: expiredAt,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      const sessionId = await sessionIdForToken(sql, kms, session.accessToken);
      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toEqual(now);
    });
  });

  // Pin 122
  it("a session whose access token has expired answers not_fresh and keeps its fresh check", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin122@example.test",
      });

      // Two identical rows. Each one gets a fresh check that is one minute old at the moment its
      // access token expires, so the expiry is the only reason the second row can be refused.
      async function sessionWithFreshCheckBeforeExpiry(): Promise<{
        accessToken: string;
        sessionId: string;
        accessExpiresAt: Date;
        freshFactorAt: Date;
      }> {
        const created = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "tenant",
          factor: "otp_totp",
          freshFactorAt: now,
        });
        const sessionId = await sessionIdForToken(sql, kms, created.accessToken);
        const [row] = await sql<{ access_expires_at: Date; fresh_factor_at: Date }[]>`
          update identity.sessions
          set fresh_factor_at = access_expires_at - interval '1 minute'
          where id = ${sessionId}
          returning access_expires_at, fresh_factor_at
        `;
        if (row === undefined) {
          throw new Error("session row missing");
        }
        return {
          accessToken: created.accessToken,
          sessionId,
          accessExpiresAt: row.access_expires_at,
          freshFactorAt: row.fresh_factor_at,
        };
      }

      // Control: one millisecond before the expiry the same kind of row is consumed.
      const control = await sessionWithFreshCheckBeforeExpiry();
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: control.accessToken,
          now: new Date(control.accessExpiresAt.getTime() - 1),
        }),
      ).resolves.toEqual({ outcome: "consumed" });

      // At the expiry instant and after it, the fresh check is still inside its window and is
      // still not consumed.
      const expired = await sessionWithFreshCheckBeforeExpiry();
      for (const at of [
        expired.accessExpiresAt,
        new Date(expired.accessExpiresAt.getTime() + 1000),
      ]) {
        await expect(
          consumeFreshFactor({
            sql,
            kms,
            keyArn: KEY_ARN,
            accessToken: expired.accessToken,
            now: at,
          }),
        ).resolves.toEqual({ outcome: "not_fresh" });
      }

      const [after] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${expired.sessionId}
      `;
      expect(after?.fresh_factor_at).toEqual(expired.freshFactorAt);
    });
  });

  // Pin 123
  it("a tenant session with no factor answers not_fresh and keeps its fresh check", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-pin123@example.test",
      });

      // Control: a tenant session with a factor and a fresh check is consumed.
      const control = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: control.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "consumed" });

      // A tenant row with no factor is what an image from before the second factor left behind.
      // The service no longer mints one, so the test clears the factor of a fresh session.
      const factorless = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: now,
      });
      const factorlessId = await sessionIdForToken(sql, kms, factorless.accessToken);
      await sql`update identity.sessions set factor = null where id = ${factorlessId}`;

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: factorless.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      const [row] = await sql<
        { kind: string; factor: string | null; fresh_factor_at: Date | null }[]
      >`
        select kind, factor, fresh_factor_at from identity.sessions where id = ${factorlessId}
      `;
      expect(row?.kind).toBe("tenant");
      expect(row?.factor).toBeNull();
      expect(row?.fresh_factor_at).toEqual(now);
    });
  });

  it("answers not_fresh for a missing check or unknown token and consumes a sign-in second step once", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    await withSql(async (sql) => {
      const email = "fc-signin@example.test";
      const mail = new MemoryMail();
      await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
      const verifiedEmail = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email,
        code: mail.last?.code ?? "",
        now,
      });
      if (verifiedEmail === null) {
        throw new Error("expected verifiedEmail");
      }
      const pre2fa = await createSession(sql, kms, KEY_ARN, {
        userId: verifiedEmail.userId,
        now,
        kind: "second_factor",
      });
      const started = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: pre2fa.accessToken,
        now,
        adminRpId: ADMIN_RP_ID,
      });
      if (started.outcome !== "started") {
        throw new Error("expected started");
      }
      const key = base32Decode(started.secret)!;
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
      if (confirmed.outcome !== "confirmed" || !confirmed.tokens) {
        throw new Error("expected confirmed");
      }

      // First setup has no fresh check
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: confirmed.tokens.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      // Invalid/unknown token
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: "not-a-valid-token",
          now,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });

      // Sign-in second step by TOTP counts as fresh and is consumed once
      const t1 = new Date(now.getTime() + 30_000);
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: verifiedEmail.userId,
        now: t1,
        kind: "second_factor",
      });
      const signedIn = await verifySecondStep(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now: t1,
        method: "totp",
        code: totpCode(key, stepAt(t1)),
      });
      if (signedIn.outcome !== "verified") {
        throw new Error("expected verified");
      }

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: signedIn.tokens.accessToken,
          now: t1,
        }),
      ).resolves.toEqual({ outcome: "consumed" });
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: signedIn.tokens.accessToken,
          now: t1,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });
    });
  });

  // Spec test 1
  it("a refreshed backup-code session after TOTP setup stays in recovery for freshCheckTotp and consumeFreshFactor", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    const t3 = new Date(t2.getTime() + 30_000);
    const t4 = new Date(t3.getTime() + 30_000);
    await withSql(async (sql) => {
      const enrolled = await enrolTotpForFcTest(sql, kms, "fc-spec1@example.test", now);
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: enrolled.userId,
        now: t1,
        kind: "second_factor",
      });
      const recovery = await verifySecondStep(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now: t1,
        method: "backup_code",
        code: enrolled.backupCodes[0]!,
      });
      if (recovery.outcome !== "verified") {
        throw new Error("expected recovery");
      }

      const started = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: recovery.tokens.accessToken,
        now: t2,
        adminRpId: ADMIN_RP_ID,
      });
      if (started.outcome !== "started") {
        throw new Error("expected started");
      }
      const newKey = base32Decode(started.secret)!;
      const confirmed = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: recovery.tokens.accessToken,
          now: t2,
          code: totpCode(newKey, stepAt(t2)),
          adminRpId: ADMIN_RP_ID,
        },
        { notice: new MemoryNotice() },
      );
      expect(confirmed).toEqual({ outcome: "confirmed" });

      const preId = await sessionIdForToken(sql, kms, recovery.tokens.accessToken);
      const [preRow] = await sql<{ recovery_until: Date | null; second_factor_attempts: number }[]>`
        select recovery_until, second_factor_attempts
        from identity.sessions
        where id = ${preId}
      `;

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: recovery.tokens.refreshToken,
        now: t3,
      });
      expect(refreshed).not.toBeNull();

      const succId = await sessionIdForToken(sql, kms, refreshed!.accessToken);
      const [succRow] = await sql<
        {
          recovery_until: Date | null;
          second_factor_attempts: number;
          fresh_factor_at: Date | null;
        }[]
      >`
        select recovery_until, second_factor_attempts, fresh_factor_at
        from identity.sessions
        where id = ${succId}
      `;
      expect(succRow?.recovery_until).toEqual(preRow?.recovery_until);
      expect(succRow?.second_factor_attempts).toBe(preRow?.second_factor_attempts);
      expect(succRow?.fresh_factor_at).toBeNull();

      await expect(
        freshCheckTotp(sql, kms, KEY_ARN, {
          accessToken: refreshed!.accessToken,
          now: t4,
          code: totpCode(newKey, stepAt(t4)),
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: refreshed!.accessToken,
          now: t4,
        }),
      ).resolves.toEqual({ outcome: "recovery" });
    });
  });

  // Pin 3 (Staff 2FA recovery)
  it("pin 3: freshCheckTotp gives recovery for a session with recovery_until set and factor otp_totp", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    await withSql(async (sql) => {
      const enrolled = await enrolTotpForFcTest(sql, kms, "fc-recovery-pin3@example.test", now);
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: enrolled.userId,
        now: t1,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: null,
        recoveryUntil: new Date(t1.getTime() + TEN_MINUTES_MS),
      });

      await expect(
        freshCheckTotp(sql, kms, KEY_ARN, {
          accessToken: session.accessToken,
          now: t2,
          code: totpCode(enrolled.key, stepAt(t2)),
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      const sessionId = await sessionIdForToken(sql, kms, session.accessToken);
      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toBeNull();
    });
  });

  // Pin 4 (Staff 2FA recovery)
  it("pin 4: removePasskey refuses an otp_backup_code session with null recovery_until and recent fresh_factor_at", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    await withSql(async (sql) => {
      const enrolled = await enrolTotpForFcTest(sql, kms, "fc-recovery-pin4@example.test", now);
      const passkeyId = newId();
      await sql`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${passkeyId}, ${enrolled.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
          ${crypto.getRandomValues(new Uint8Array(32))}, 0, ${ADMIN_RP_ID}, true, ${now}
        )
      `;
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: enrolled.userId,
        now: t1,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: t1,
        recoveryUntil: null,
      });

      await expect(
        removePasskey(
          sql,
          kms,
          KEY_ARN,
          { accessToken: session.accessToken, now: t1, adminRpId: ADMIN_RP_ID, passkeyId },
          { notice: new MemoryNotice() },
        ),
      ).resolves.toEqual({ outcome: "refused" });

      const rows = await sql<{ id: string }[]>`
        select id from identity.passkey_credentials where id = ${passkeyId}
      `;
      expect(rows).toHaveLength(1);
    });
  });

  // Pin 5 (Staff 2FA recovery)
  it("pin 5: consumeFreshFactor gives recovery and keeps fresh_factor_at for otp_backup_code with null recovery_until", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-recovery-pin5@example.test",
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: now,
        recoveryUntil: null,
      });

      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: session.accessToken,
          now,
        }),
      ).resolves.toEqual({ outcome: "recovery" });

      const sessionId = await sessionIdForToken(sql, kms, session.accessToken);
      const [row] = await sql<{ fresh_factor_at: Date | null }[]>`
        select fresh_factor_at from identity.sessions where id = ${sessionId}
      `;
      expect(row?.fresh_factor_at).toEqual(now);
    });
  });

  // Pin 6 (Staff 2FA recovery)
  it("pin 6: verifyFreshPasskey gives recovery for otp_backup_code with null recovery_until and recent fresh_factor_at", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-recovery-pin6@example.test",
      });
      const pk = await registerPasskeyForFcTest(sql, kms, userId, now);
      const opts = await beginFreshPasskey(sql, kms, KEY_ARN, {
        accessToken: pk.accessToken,
        now: t1,
        adminRpId: ADMIN_RP_ID,
      });
      if (opts.outcome !== "started") {
        throw new Error("expected started");
      }
      const authData = authenticatorDataBytes({ rpId: ADMIN_RP_ID, signCount: 1, flags: 0x05 });
      const client = clientDataBytes("webauthn.get", opts.options.challenge, ADMIN_ORIGIN);
      const signature = await pk.key.sign(concatBytes([authData, await sha256Bytes(client)]));

      const backupSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t1,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: t1,
        recoveryUntil: null,
      });

      await expect(
        verifyFreshPasskey(sql, kms, KEY_ARN, {
          accessToken: backupSession.accessToken,
          now: t1,
          adminRpId: ADMIN_RP_ID,
          credentialId: pk.credentialId,
          clientDataJSON: client,
          authenticatorData: authData,
          signature,
        }),
      ).resolves.toEqual({ outcome: "recovery" });
    });
  });

  // Pin 49 (Staff 2FA recovery)
  it("pin 49: freshCheckTotp with a valid code gives recovery for otp_backup_code with null recovery_until and recent fresh_factor_at", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    await withSql(async (sql) => {
      const enrolled = await enrolTotpForFcTest(sql, kms, "fc-recovery-pin49@example.test", now);
      const backupSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: enrolled.userId,
        now: t1,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: t1,
        recoveryUntil: null,
      });

      await expect(
        freshCheckTotp(sql, kms, KEY_ARN, {
          accessToken: backupSession.accessToken,
          now: t2,
          code: totpCode(enrolled.key, stepAt(t2)),
        }),
      ).resolves.toEqual({ outcome: "recovery" });
    });
  });

  // Pin 50 (Staff 2FA recovery)
  it("pin 50: beginFreshPasskey gives recovery for otp_backup_code with null recovery_until and recent fresh_factor_at", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "fc-recovery-pin50@example.test",
      });
      await registerPasskeyForFcTest(sql, kms, userId, now);
      const backupSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t1,
        kind: "tenant",
        factor: "otp_backup_code",
        freshFactorAt: t1,
        recoveryUntil: null,
      });

      await expect(
        beginFreshPasskey(sql, kms, KEY_ARN, {
          accessToken: backupSession.accessToken,
          now: t1,
          adminRpId: ADMIN_RP_ID,
        }),
      ).resolves.toEqual({ outcome: "recovery" });
    });
  });
});
