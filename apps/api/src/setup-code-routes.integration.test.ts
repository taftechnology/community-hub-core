import { createHash, createHmac, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  firstFactorBackupCodesAnswer,
  passkeyRegisterOptionsAnswer,
  totpStartAnswer,
  verifyEmailOtpAnswer,
} from "@community-hub/contracts";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import {
  formatSetupCode,
  requireSetupCode,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { deriveIdentityEmailKeys } from "../../../modules/core/identity/infrastructure/email-lookup.js";
import { insertIdentityUser } from "../../../modules/core/identity/infrastructure/identity-user.js";
import {
  createSession,
  createSessionWithoutRecord,
  sessionAccessHash,
} from "../../../modules/core/identity/infrastructure/session.js";
import { writeSetupCodeTx } from "../../../modules/core/identity/infrastructure/setup-code.js";
import { authRoutes, type AuthDeps } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { secondFactorRoutes } from "./second-factor-routes.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(value: string): Uint8Array {
  const clean = value.replace(/=+$/u, "").toUpperCase();
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) {
      throw new Error("invalid base32");
    }
    buffer = (buffer << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function totpCodeAt(secretBase32: string, now: Date): string {
  const key = base32Decode(secretBase32);
  const step = Math.floor(now.getTime() / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(msg).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: Role): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const runtimeState = loadRuntime();
const identitySql = createPlaintextIdentitySql(roleUrl(runtimeState, "identity"));
const directSql = createPlaintextDirectSql(runtimeState.productOnlyUrl);

function checkout(role: Role, run: (sql: never) => Promise<unknown>): Promise<unknown> {
  if (role !== "identity") {
    throw new Error(`unexpected checkout role: ${role}`);
  }
  return run(identitySql as never);
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

class MemoryNotice implements SecondFactorNotice {
  sent: { to: string; kind: SecondFactorNoticeKind }[] = [];

  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.sent.push(input);
  }
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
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

function clientData(type: string, challenge: Uint8Array, origin = ADMIN_ORIGIN): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      type,
      challenge: b64(challenge),
      origin,
    }),
  );
}

function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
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

function authenticatorData(input: {
  rpId?: string;
  flags?: number;
  signCount: number;
  credentialId?: Uint8Array;
  cose?: Uint8Array;
}): Uint8Array {
  const rpIdHash = new Uint8Array(
    createHash("sha256")
      .update(input.rpId ?? ADMIN_RP_ID)
      .digest(),
  );
  const attested = input.credentialId !== undefined && input.cose !== undefined;
  const flags = input.flags ?? (attested ? 0x45 : 0x05);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, input.signCount);
  const parts = [rpIdHash, Uint8Array.of(flags), count];
  if (attested && input.credentialId && input.cose) {
    const length = new Uint8Array(2);
    new DataView(length.buffer).setUint16(0, input.credentialId.byteLength);
    parts.push(
      new Uint8Array(16),
      length,
      new Uint8Array(input.credentialId),
      new Uint8Array(input.cose),
    );
  }
  return concat(parts);
}

async function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    x: new Uint8Array(Buffer.from(jwk.x ?? "", "base64url")),
    y: new Uint8Array(Buffer.from(jwk.y ?? "", "base64url")),
    sign: (data: Uint8Array) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

function makePasskeyAttestation(
  challenge: Uint8Array,
  credentialId: Uint8Array,
  key: Awaited<ReturnType<typeof signer>>,
  rpId = ADMIN_RP_ID,
  origin = ADMIN_ORIGIN,
  flags = 0x45,
) {
  return {
    clientDataJSON: b64(clientData("webauthn.create", challenge, origin)),
    attestationObject: b64(
      encodeCbor(
        new Map<Cbor, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map<Cbor, Cbor>()],
          [
            "authData",
            authenticatorData({
              rpId,
              flags,
              signCount: 0,
              credentialId,
              cose: coseKey(key.x, key.y),
            }),
          ],
        ]),
      ),
    ),
  };
}

function makeHarness(
  options: {
    adminOrigin?: string | undefined;
    now?: () => Date;
    kms?: ReturnType<typeof createLocalKmsPort>;
  } = {},
) {
  const mail = new MemoryMail();
  const notice = new MemoryNotice();
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  let currentNow = new Date("2026-12-02T10:00:00.000Z");
  const now = options.now ?? (() => currentNow);
  const kms = options.kms ?? createLocalKmsPort();
  const deps: AuthDeps = {
    checkout: checkout as AuthDeps["checkout"],
    kms,
    keyArn: KEY_ARN,
    mail,
    notice,
    now,
    authHostname: AUTH_HOSTNAME,
    adminOrigin: options.adminOrigin,
    log: (message, fields) => {
      logs.push({ message, fields });
    },
  };
  const routes = [...authRoutes(deps), ...secondFactorRoutes(deps)];

  async function call(
    method: "GET" | "POST",
    pattern: string,
    body?: unknown,
    authorization?: string,
    hostname = AUTH_HOSTNAME,
    contentType = "application/json",
  ): Promise<Response> {
    const found = routes.find((r) => r.method === method && r.pattern === pattern);
    if (found === undefined) {
      throw new Error(`missing route ${method} ${pattern}`);
    }
    const headers = new Headers({ "x-community-hub-hostname": hostname });
    if (authorization !== undefined) {
      headers.set("authorization", authorization);
    }
    const init: RequestInit = { method, headers };
    if (method === "POST") {
      headers.set("content-type", contentType);
      init.body = JSON.stringify(body ?? {});
    }
    return withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        found.handle(new Request(`http://127.0.0.1${pattern}`, init), {
          billing: found.billing,
          pattern: found.pattern,
        }),
      ),
    );
  }

  return {
    kms,
    mail,
    notice,
    logs,
    routes,
    now,
    setNow: (next: Date) => {
      currentNow = next;
    },
    advanceMs: (ms: number) => {
      currentNow = new Date(currentNow.getTime() + ms);
      return currentNow;
    },
    call,
  };
}

type Harness = ReturnType<typeof makeHarness>;

async function cleanIdentity(): Promise<void> {
  await directSql`delete from identity.support_reset_records`;
  await directSql`delete from identity.second_factor_events`;
  await directSql`delete from identity.operator_events`;
  await directSql`delete from identity.operator_grants`;
  await identitySql`delete from identity.setup_codes`;
  await identitySql`delete from identity.backup_codes`;
  await identitySql`delete from identity.totp_credentials`;
  await identitySql`delete from identity.sessions`;
  await identitySql`delete from identity.passkey_credentials`;
  await identitySql`delete from identity.passkey_challenges`;
  await identitySql`delete from identity.otp_challenges`;
  await identitySql`delete from identity.invitation_emails`;
  await identitySql`delete from identity.users`;
  await identitySql`delete from identity.identity_keys`;
}

async function createMarkedUser(h: Harness, email: string): Promise<string> {
  const { userId } = await insertIdentityUser(identitySql, h.kms, KEY_ARN, { email });
  const result = await requireSetupCode(identitySql, { userId, now: h.now() });
  if (result.outcome !== "marked") {
    throw new Error(`expected marked, got ${result.outcome}`);
  }
  return userId;
}

async function seedCode(h: Harness, userId: string, issuedBy: string, now: Date): Promise<string> {
  const keys = await deriveIdentityEmailKeys(identitySql, h.kms, KEY_ARN);
  return identitySql.begin((tx) => writeSetupCodeTx(tx, keys, { userId, issuedBy, now }));
}

async function signInToPre2fa(h: Harness, email: string): Promise<Response> {
  const started = await h.call("POST", "/v1/auth/email-otp/start", { email });
  expect(started.status).toBe(204);
  return h.call("POST", "/v1/auth/email-otp/verify", {
    email,
    code: h.mail.last?.code ?? "",
  });
}

beforeAll(async () => {
  await applyProductMigrations(directSql);
});

afterAll(async () => {
  await cleanIdentity();
  await identitySql.end({ timeout: 1 });
  await directSql.end({ timeout: 1 });
});

describe("set-up code HTTP entry route, verify flag, and setup gates (ER)", () => {
  it("pin 28: the email-otp verify answer carries setupCodeRequired: true for a marked user with no factor and false otherwise", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });

    const markedEmail = `pin28-marked-${newId()}@example.test`;
    const markedId = await createMarkedUser(h, markedEmail);
    const markedVerifyRes = await signInToPre2fa(h, markedEmail);
    expect(markedVerifyRes.status).toBe(200);
    expect(markedVerifyRes.headers.get("cache-control")).toBe("no-store");
    const markedBody = verifyEmailOtpAnswer.parse(await markedVerifyRes.json());
    expect(markedBody.secondFactor).toBe("setup");
    expect(markedBody.setupCodeRequired).toBe(true);
    expect(markedBody.methods).toEqual(["totp", "passkey"]);
    expect(markedBody.passkeysAvailable).toBe(true);

    // Without ADMIN_ORIGIN, a marked user still receives setupCodeRequired: true.
    const noPasskeyHarness = makeHarness({ adminOrigin: undefined, kms: h.kms });
    noPasskeyHarness.setNow(h.now());
    const noPkVerifyRes = await signInToPre2fa(noPasskeyHarness, markedEmail);
    expect(noPkVerifyRes.status).toBe(200);
    const noPkBody = verifyEmailOtpAnswer.parse(await noPkVerifyRes.json());
    expect(noPkBody.secondFactor).toBe("setup");
    expect(noPkBody.setupCodeRequired).toBe(true);
    expect(noPkBody.methods).toEqual(["totp"]);
    expect(noPkBody.passkeysAvailable).toBe(false);

    // Unmarked user with no factor receives setupCodeRequired: false.
    const unmarkedEmail = `pin28-unmarked-${newId()}@example.test`;
    const unmarkedVerifyRes = await signInToPre2fa(h, unmarkedEmail);
    expect(unmarkedVerifyRes.status).toBe(200);
    const unmarkedBody = verifyEmailOtpAnswer.parse(await unmarkedVerifyRes.json());
    expect(unmarkedBody.secondFactor).toBe("setup");
    expect(unmarkedBody.setupCodeRequired).toBe(false);

    // User with a confirmed factor receives setupCodeRequired: false and secondFactor: "verify".
    const totpStart = totpStartAnswer.parse(
      await (
        await h.call(
          "POST",
          "/v1/auth/second-factor/totp/start",
          {},
          `Bearer ${unmarkedBody.accessToken}`,
        )
      ).json(),
    );
    const totpConfirm = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/confirm",
      { code: totpCodeAt(totpStart.secret, h.now()) },
      `Bearer ${unmarkedBody.accessToken}`,
    );
    expect(totpConfirm.status).toBe(200);

    h.advanceMs(60_000);
    const enrolledVerifyRes = await signInToPre2fa(h, unmarkedEmail);
    expect(enrolledVerifyRes.status).toBe(200);
    const enrolledBody = verifyEmailOtpAnswer.parse(await enrolledVerifyRes.json());
    expect(enrolledBody.secondFactor).toBe("verify");
    expect(enrolledBody.setupCodeRequired).toBe(false);

    // Even if a factor exists alongside a stale mark row, setupCodeRequired stays false.
    await identitySql`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()},
        ${markedId},
        ${crypto.getRandomValues(new Uint8Array(16))},
        ${crypto.getRandomValues(new Uint8Array(32))},
        0,
        ${ADMIN_RP_ID},
        true,
        ${h.now()}
      )
    `;
    const markedWithFactorRes = await signInToPre2fa(h, markedEmail);
    const markedWithFactorBody = verifyEmailOtpAnswer.parse(await markedWithFactorRes.json());
    expect(markedWithFactorBody.secondFactor).toBe("verify");
    expect(markedWithFactorBody.setupCodeRequired).toBe(false);
  });

  it("pin 27: POST /v1/auth/second-factor/setup-code answers 404 on the API host and leaves the code unconsumed", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
      email: `pin27-issuer-${newId()}@example.test`,
    });
    const email = `pin27-target-${newId()}@example.test`;
    const userId = await createMarkedUser(h, email);
    const code = await seedCode(h, userId, issuer.userId, h.now());

    const pre2fa = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, email)).json());

    const onApi = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code },
      `Bearer ${pre2fa.accessToken}`,
      API_HOSTNAME,
    );
    expect(onApi.status).toBe(404);
    expect(await onApi.text()).toBe("");

    // The code was not consumed and the session was not unlocked.
    expect(
      await identitySql`select user_id from identity.setup_codes where user_id = ${userId}`,
    ).toHaveLength(1);

    const onAuth = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code },
      `Bearer ${pre2fa.accessToken}`,
      AUTH_HOSTNAME,
    );
    expect(onAuth.status).toBe(204);
    expect(await onAuth.text()).toBe("");
  });

  it("POST /v1/auth/second-factor/setup-code accepts valid codes once (204), answers 400 on wrong/expired/missing codes, and refuses missing or tenant sessions", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
      email: `entry-issuer-${newId()}@example.test`,
    });
    const email = `entry-target-${newId()}@example.test`;
    const userId = await createMarkedUser(h, email);
    const wrongCode = "WXYZ".repeat(4);

    // 1. Marked user with no code seeded yet ("missing code" in DB) and malformed bodies -> 400.
    const pre1 = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, email)).json());
    for (const [body, contentType] of [
      [{}, "application/json"],
      [{ code: "" }, "application/json"],
      [{ code: wrongCode, extra: 1 }, "application/json"],
      [{ code: wrongCode }, "text/plain"],
      [{ code: wrongCode }, "application/json"],
    ] as const) {
      const res = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        body,
        `Bearer ${pre1.accessToken}`,
        AUTH_HOSTNAME,
        contentType,
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    }

    // 2. Missing or non-second_factor sessions -> 401.
    for (const auth of [undefined, "Basic abc", "Bearer", "Bearer not-a-session-token"]) {
      const res = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: wrongCode },
        auth,
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    }
    const tenantSession = await createSessionWithoutRecord(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "tenant",
      factor: "otp_totp",
    });
    const tenantRes = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: wrongCode },
      `Bearer ${tenantSession.accessToken}`,
    );
    expect(tenantRes.status).toBe(401);
    expect(await tenantRes.text()).toBe("");

    // 3. Valid code (grouped with lowercase and space) -> 204 empty body; second use -> 400.
    const issuedCode = await seedCode(h, userId, issuer.userId, h.now());
    const formatted = formatSetupCode(issuedCode).toLowerCase().replace("-", " ");
    const accepted = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: formatted },
      `Bearer ${pre1.accessToken}`,
    );
    expect(accepted.status).toBe(204);
    expect(await accepted.text()).toBe("");

    const sfHash = await sessionAccessHash(identitySql, h.kms, KEY_ARN, pre1.accessToken);
    const [sessionRow] = await identitySql<{ setup_code_accepted_at: Date | null }[]>`
      select setup_code_accepted_at from identity.sessions where access_hash = ${sfHash}
    `;
    expect(sessionRow?.setup_code_accepted_at).not.toBeNull();
    expect(
      await identitySql`select user_id from identity.setup_codes where user_id = ${userId}`,
    ).toHaveLength(0);

    const reused = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: issuedCode },
      `Bearer ${pre1.accessToken}`,
    );
    expect(reused.status).toBe(400);
    expect(await reused.text()).toBe("");

    // 4. Two concurrent HTTP entries on two sessions produce exactly one 204 and one 400.
    const raceCode = await seedCode(h, userId, issuer.userId, h.now());
    const sfA = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });
    const sfB = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });
    const [resA, resB] = await Promise.all([
      h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: raceCode },
        `Bearer ${sfA.accessToken}`,
      ),
      h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: raceCode },
        `Bearer ${sfB.accessToken}`,
      ),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([204, 400]);

    // 5. Expired code (7 days + 1 second) -> 400 empty body and deletes expired row.
    const issueTime = h.now();
    const expiringCode = await seedCode(h, userId, issuer.userId, issueTime);
    h.advanceMs(SEVEN_DAYS_MS + 1_000);
    const freshPre = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });
    const expiredRes = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: expiringCode },
      `Bearer ${freshPre.accessToken}`,
    );
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.text()).toBe("");
    expect(
      await identitySql`select user_id from identity.setup_codes where user_id = ${userId}`,
    ).toHaveLength(0);
  });

  it("POST /v1/auth/second-factor/setup-code enforces session and hourly limits with 429 and empty body", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
      email: `limit-issuer-${newId()}@example.test`,
    });
    const email = `limit-target-${newId()}@example.test`;
    const userId = await createMarkedUser(h, email);
    const wrongCode = "WXYZ".repeat(4);

    const code1 = await seedCode(h, userId, issuer.userId, h.now());
    const sf1 = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });

    // Five wrong entries on sf1 answer 400 and delete code1.
    for (let i = 0; i < 5; i += 1) {
      const res = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: wrongCode },
        `Bearer ${sf1.accessToken}`,
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    }
    expect(
      await identitySql`select user_id from identity.setup_codes where user_id = ${userId}`,
    ).toHaveLength(0);
    expect(code1).toMatch(/^[A-Z2-7]{16}$/);

    // A sixth entry on sf1 (even with a newly seeded valid code) answers 429 empty body.
    const code2 = await seedCode(h, userId, issuer.userId, h.now());
    const sixthOnSf1 = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: code2 },
      `Bearer ${sf1.accessToken}`,
    );
    expect(sixthOnSf1.status).toBe(429);
    expect(await sixthOnSf1.text()).toBe("");

    // Five more wrong entries on sf2 reach 10 verify_failed events in the hour.
    const sf2 = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });
    for (let i = 0; i < 5; i += 1) {
      const res = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: wrongCode },
        `Bearer ${sf2.accessToken}`,
      );
      expect(res.status).toBe(400);
    }

    // Re-seed a valid code and open a third session: hourly limit answers 429 and leaves the code row intact.
    const code3 = await seedCode(h, userId, issuer.userId, h.now());
    const sf3 = await createSession(identitySql, h.kms, KEY_ARN, {
      userId,
      now: h.now(),
      kind: "second_factor",
    });
    const hourlyBlocked = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: code3 },
      `Bearer ${sf3.accessToken}`,
    );
    expect(hourlyBlocked.status).toBe(429);
    expect(await hourlyBlocked.text()).toBe("");

    const remaining = await identitySql<{ failed_attempts: number }[]>`
      select failed_attempts from identity.setup_codes where user_id = ${userId}
    `;
    expect(remaining).toEqual([{ failed_attempts: 0 }]);
  });

  it("pin 29: POST /v1/auth/second-factor/totp/start answers 403 with an empty body for a marked session without an accepted code and writes nothing", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
      email: `pin29-issuer-${newId()}@example.test`,
    });
    const email = `pin29-target-${newId()}@example.test`;
    const userId = await createMarkedUser(h, email);
    const code = await seedCode(h, userId, issuer.userId, h.now());

    const pre2fa = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, email)).json());

    const refused = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/start",
      {},
      `Bearer ${pre2fa.accessToken}`,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("");
    expect(
      await identitySql`select id from identity.totp_credentials where user_id = ${userId}`,
    ).toHaveLength(0);
    expect(h.logs).toContainEqual({
      message: "second_factor",
      fields: {
        route: "/v1/auth/second-factor/totp/start",
        status: 403,
        reason: "setup_code_required",
      },
    });

    // After accepting the set-up code, TOTP start works.
    const entry = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code },
      `Bearer ${pre2fa.accessToken}`,
    );
    expect(entry.status).toBe(204);

    const allowed = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/start",
      {},
      `Bearer ${pre2fa.accessToken}`,
    );
    expect(allowed.status).toBe(200);
    const started = totpStartAnswer.parse(await allowed.json());
    expect(started.secret.length).toBeGreaterThan(0);
  });

  it("TOTP confirm, passkey register options and passkey register verify answer 403 with an empty body until a set-up code is accepted, then succeed and clear the mark", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
      email: `gates-issuer-${newId()}@example.test`,
    });

    // Part A: TOTP confirm (even with an existing pending credential) and passkey register options -> 403.
    const totpEmail = `gates-totp-${newId()}@example.test`;
    const preUnmarked = verifyEmailOtpAnswer.parse(
      await (await signInToPre2fa(h, totpEmail)).json(),
    );
    const seededStart = totpStartAnswer.parse(
      await (
        await h.call(
          "POST",
          "/v1/auth/second-factor/totp/start",
          {},
          `Bearer ${preUnmarked.accessToken}`,
        )
      ).json(),
    );
    const totpUserRows = await identitySql<{ user_id: string }[]>`
      select user_id from identity.totp_credentials
    `;
    const totpUserId = totpUserRows[0]!.user_id;
    // Plant the mark directly in SQL to verify totp/confirm checks the gate before confirming an existing pending secret.
    await identitySql`
      update identity.users set setup_code_required_at = ${h.now()} where id = ${totpUserId}
    `;
    const totpCode = await seedCode(h, totpUserId, issuer.userId, h.now());

    const confirmRefused = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/confirm",
      { code: totpCodeAt(seededStart.secret, h.now()) },
      `Bearer ${preUnmarked.accessToken}`,
    );
    expect(confirmRefused.status).toBe(403);
    expect(await confirmRefused.text()).toBe("");
    const pendingCred = await identitySql<{ confirmed_at: Date | null }[]>`
      select confirmed_at from identity.totp_credentials where user_id = ${totpUserId}
    `;
    expect(pendingCred[0]?.confirmed_at).toBeNull();
    expect(h.logs).toContainEqual({
      message: "second_factor",
      fields: {
        route: "/v1/auth/second-factor/totp/confirm",
        status: 403,
        reason: "setup_code_required",
      },
    });

    const pkOptionsRefused = await h.call(
      "POST",
      "/v1/auth/passkey/register/options",
      {},
      `Bearer ${preUnmarked.accessToken}`,
    );
    expect(pkOptionsRefused.status).toBe(403);
    expect(await pkOptionsRefused.text()).toBe("");
    expect(
      await identitySql`select id from identity.passkey_challenges where user_id = ${totpUserId}`,
    ).toHaveLength(0);
    expect(h.logs).toContainEqual({
      message: "second_factor",
      fields: {
        route: "/v1/auth/passkey/register/options",
        status: 403,
        reason: "setup_code_required",
      },
    });

    // Accept the code, confirm TOTP, and verify mark & notice.
    const entryA = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: totpCode },
      `Bearer ${preUnmarked.accessToken}`,
    );
    expect(entryA.status).toBe(204);

    const confirmOk = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/confirm",
      { code: totpCodeAt(seededStart.secret, h.now()) },
      `Bearer ${preUnmarked.accessToken}`,
    );
    expect(confirmOk.status).toBe(200);
    const confirmedBody = firstFactorBackupCodesAnswer.parse(await confirmOk.json());
    expect(confirmedBody.backupCodes).toHaveLength(10);
    const [clearedA] = await identitySql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${totpUserId}
    `;
    expect(clearedA?.setup_code_required_at).toBeNull();
    expect(h.notice.sent.map((n) => n.kind)).toEqual(["totp_set_up"]);

    // Part B: passkey/register/verify refuses with 403 (even with a pre-mark challenge), and
    // accepting in session 1 does not unlock session 2.
    const pkEmail = `gates-pk-${newId()}@example.test`;
    const pkUser = await insertIdentityUser(identitySql, h.kms, KEY_ARN, { email: pkEmail });
    const preMarkChallenge = crypto.getRandomValues(new Uint8Array(32));
    await identitySql`
      insert into identity.passkey_challenges (
        id, user_id, kind, challenge, expires_at, rp_id, user_verification
      ) values (
        ${newId()},
        ${pkUser.userId},
        'register',
        ${preMarkChallenge},
        ${new Date(h.now().getTime() + FIVE_MINUTES_MS)},
        ${ADMIN_RP_ID},
        'required'
      )
    `;
    await requireSetupCode(identitySql, { userId: pkUser.userId, now: h.now() });
    const pkCode = await seedCode(h, pkUser.userId, issuer.userId, h.now());

    const pkPre1 = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, pkEmail)).json());
    const pkPre2 = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, pkEmail)).json());
    const key = await signer();
    const credId = crypto.getRandomValues(new Uint8Array(16));

    const pkVerifyRefused = await h.call(
      "POST",
      "/v1/auth/passkey/register/verify",
      makePasskeyAttestation(preMarkChallenge, credId, key),
      `Bearer ${pkPre1.accessToken}`,
    );
    expect(pkVerifyRefused.status).toBe(403);
    expect(await pkVerifyRefused.text()).toBe("");
    expect(
      await identitySql`select id from identity.passkey_credentials where user_id = ${pkUser.userId}`,
    ).toHaveLength(0);
    expect(h.logs).toContainEqual({
      message: "second_factor",
      fields: {
        route: "/v1/auth/passkey/register/verify",
        status: 403,
        reason: "setup_code_required",
      },
    });

    // Session 1 enters the code; session 2 stays locked (403).
    const entryB = await h.call(
      "POST",
      "/v1/auth/second-factor/setup-code",
      { code: pkCode },
      `Bearer ${pkPre1.accessToken}`,
    );
    expect(entryB.status).toBe(204);

    const session2Refused = await h.call(
      "POST",
      "/v1/auth/passkey/register/options",
      {},
      `Bearer ${pkPre2.accessToken}`,
    );
    expect(session2Refused.status).toBe(403);
    expect(await session2Refused.text()).toBe("");

    // Session 1 completes passkey registration and clears the mark.
    const pkOptsRes = await h.call(
      "POST",
      "/v1/auth/passkey/register/options",
      {},
      `Bearer ${pkPre1.accessToken}`,
    );
    expect(pkOptsRes.status).toBe(200);
    const pkOpts = passkeyRegisterOptionsAnswer.parse(await pkOptsRes.json());
    const pkRegOk = await h.call(
      "POST",
      "/v1/auth/passkey/register/verify",
      makePasskeyAttestation(bytesFrom(pkOpts.challenge), credId, key),
      `Bearer ${pkPre1.accessToken}`,
    );
    expect(pkRegOk.status).toBe(200);
    firstFactorBackupCodesAnswer.parse(await pkRegOk.json());
    const [clearedB] = await identitySql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${pkUser.userId}
    `;
    expect(clearedB?.setup_code_required_at).toBeNull();
    expect(h.notice.sent.map((n) => n.kind)).toEqual(["totp_set_up", "passkey_added"]);
  });

  it("pin 30: no captured log line contains the code (plain or grouped) or the address on success or failure", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const consoleLines: string[] = [];
    const originalLog = console.log;
    console.log = (line: unknown) => {
      consoleLines.push(String(line));
    };

    try {
      const issuer = await insertIdentityUser(identitySql, h.kms, KEY_ARN, {
        email: `pin30-issuer-${newId()}@example.test`,
      });
      const email = `pin30-er-${newId()}@example.test`;
      const userId = await createMarkedUser(h, email);
      const issuedCode = await seedCode(h, userId, issuer.userId, h.now());
      const groupedIssued = formatSetupCode(issuedCode);
      const wrongPlain = "WXYZ".repeat(4);
      const wrongGrouped = formatSetupCode(wrongPlain);

      const pre2fa = verifyEmailOtpAnswer.parse(await (await signInToPre2fa(h, email)).json());

      const gated = await h.call(
        "POST",
        "/v1/auth/second-factor/totp/start",
        {},
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(gated.status).toBe(403);

      const badPlain = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: wrongPlain },
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(badPlain.status).toBe(400);

      const badGrouped = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: wrongGrouped },
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(badGrouped.status).toBe(400);

      const missingBody = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        {},
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(missingBody.status).toBe(400);

      const okRes = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: groupedIssued },
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(okRes.status).toBe(204);

      const reuseRes = await h.call(
        "POST",
        "/v1/auth/second-factor/setup-code",
        { code: issuedCode },
        `Bearer ${pre2fa.accessToken}`,
      );
      expect(reuseRes.status).toBe(400);

      const serialized = JSON.stringify({ logs: h.logs, consoleLines });
      for (const secret of [email, issuedCode, groupedIssued, wrongPlain, wrongGrouped]) {
        expect(serialized).not.toContain(secret);
      }
      expect(h.logs).toContainEqual({
        message: "second_factor",
        fields: {
          route: "/v1/auth/second-factor/totp/start",
          status: 403,
          reason: "setup_code_required",
        },
      });
    } finally {
      console.log = originalLog;
    }
  });

  it("an unmarked user completes sign-in and first-factor setup with setupCodeRequired: false and no code entry", async () => {
    await cleanIdentity();
    const h = makeHarness({ adminOrigin: ADMIN_ORIGIN });
    const email = `unmarked-flow-${newId()}@example.test`;

    const verifyRes = await signInToPre2fa(h, email);
    expect(verifyRes.status).toBe(200);
    const pre2fa = verifyEmailOtpAnswer.parse(await verifyRes.json());
    expect(pre2fa.secondFactor).toBe("setup");
    expect(pre2fa.setupCodeRequired).toBe(false);

    const startedRes = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/start",
      {},
      `Bearer ${pre2fa.accessToken}`,
    );
    expect(startedRes.status).toBe(200);
    const started = totpStartAnswer.parse(await startedRes.json());

    const confirmRes = await h.call(
      "POST",
      "/v1/auth/second-factor/totp/confirm",
      { code: totpCodeAt(started.secret, h.now()) },
      `Bearer ${pre2fa.accessToken}`,
    );
    expect(confirmRes.status).toBe(200);
    firstFactorBackupCodesAnswer.parse(await confirmRes.json());
  });
});
