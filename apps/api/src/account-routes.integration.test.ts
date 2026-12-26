import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  firstFactorBackupCodesAnswer,
  secondFactorVerifyAnswer,
  totpStartAnswer,
  verifyEmailOtpAnswer,
} from "@community-hub/contracts";
import {
  ACCOUNT_ERROR_CODES,
  accountErrorBody,
  confirmEmailChangeResponse,
  readAccountProfileResponse,
  startEmailChangeResponse,
  updateAccountNameResponse,
} from "@community-hub/contracts/account";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import {
  grantOperator,
  type OtpMail,
  type OtpMailPurpose,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { accountRoutes, type AccountDeps } from "./account-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const OPS_HOSTNAME = "ops.au.example.test";
const BASE_NOW = new Date("2026-12-09T10:00:00.000Z");
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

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

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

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

function syntheticEnrolmentCode(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => BASE32_ALPHABET[b % 32]).join("");
}

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME,
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME,
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return { ...read.env, PORT: 0 };
}

class MemoryMail implements OtpMail {
  calls: { to: string; code: string; purpose: OtpMailPurpose }[] = [];
  get last() {
    return this.calls.at(-1);
  }
  get changeCount(): number {
    return this.calls.filter((call) => call.purpose === "email_change").length;
  }
  send(input: { to: string; code: string; purpose: OtpMailPurpose }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];
  failing = false;
  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    if (this.failing) {
      throw new Error("notice_send_refused");
    }
    this.calls.push(input);
  }
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("account routes integration", () => {
  const runtime = loadRuntime();
  const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  const identitySql = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();
  const notice = new MemoryNotice();
  const clock = { now: new Date(BASE_NOW) };
  const routeLogs: { message: string; fields: Record<string, unknown> }[] = [];
  const consoleLogs: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  let server: Server;
  let origin = "";

  const checkout = async <T>(_role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    run(identitySql as never);

  const accountDeps: AccountDeps = {
    checkout,
    kms,
    keyArn: KEY_ARN,
    now: () => clock.now,
    apiHostname: API_HOSTNAME,
    mail,
    notice,
    log: (message, fields) => {
      routeLogs.push({ message, fields });
    },
  };

  async function cleanAll(): Promise<void> {
    await directSql`delete from identity.email_changes`;
    await directSql`delete from identity.invitation_emails`;
    await directSql`delete from identity.session_events`;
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
    await identitySql`delete from identity.users`;
    await identitySql`delete from identity.identity_keys`;
  }

  async function post(
    hostname: string,
    pathname: string,
    body: unknown,
    bearer?: string,
    rawBody?: string,
    contentType = "application/json",
  ): Promise<Response> {
    const headers = new Headers({
      "x-community-hub-hostname": hostname,
    });
    if (contentType !== "") {
      headers.set("content-type", contentType);
    }
    if (bearer !== undefined) {
      headers.set("authorization", `Bearer ${bearer}`);
    }
    return fetch(`${origin}${pathname}`, {
      method: "POST",
      headers,
      body: rawBody ?? JSON.stringify(body),
    });
  }

  function apiPost(pathname: string, body: unknown, accessToken?: string): Promise<Response> {
    return post(API_HOSTNAME, pathname, body, accessToken);
  }

  function authPost(pathname: string, body: unknown, accessToken?: string): Promise<Response> {
    return post(AUTH_HOSTNAME, pathname, body, accessToken);
  }

  async function signUpTotp(email: string): Promise<{
    userId: string;
    email: string;
    accessToken: string;
    refreshToken: string;
    secret: string;
    backupCodes: string[];
  }> {
    const startRes = await authPost("/v1/auth/email-otp/start", { email });
    expect(startRes.status).toBe(204);
    const verifyRes = await authPost("/v1/auth/email-otp/verify", {
      email,
      code: mail.last?.code ?? "",
    });
    expect(verifyRes.status).toBe(200);
    const pre = verifyEmailOtpAnswer.parse(await verifyRes.json());
    const totpStartRes = await authPost("/v1/auth/second-factor/totp/start", {}, pre.accessToken);
    expect(totpStartRes.status).toBe(200);
    const started = totpStartAnswer.parse(await totpStartRes.json());
    const confirmRes = await authPost(
      "/v1/auth/second-factor/totp/confirm",
      { code: totpCodeAt(started.secret, clock.now) },
      pre.accessToken,
    );
    expect(confirmRes.status).toBe(200);
    const confirmed = firstFactorBackupCodesAnswer.parse(await confirmRes.json());
    return {
      userId: confirmed.userId,
      email,
      accessToken: confirmed.accessToken,
      refreshToken: confirmed.refreshToken,
      secret: started.secret,
      backupCodes: confirmed.backupCodes,
    };
  }

  async function signInAgain(
    email: string,
    method: "totp" | "backup_code",
    codeOrSecret: string,
  ): Promise<{ userId: string; accessToken: string; refreshToken: string }> {
    clock.now = new Date(clock.now.getTime() + 31_000);
    const startRes = await authPost("/v1/auth/email-otp/start", { email });
    expect(startRes.status).toBe(204);
    const verifyRes = await authPost("/v1/auth/email-otp/verify", {
      email,
      code: mail.last?.code ?? "",
    });
    expect(verifyRes.status).toBe(200);
    const pre = verifyEmailOtpAnswer.parse(await verifyRes.json());
    const stepCode = method === "totp" ? totpCodeAt(codeOrSecret, clock.now) : codeOrSecret;
    const stepRes = await authPost(
      "/v1/auth/second-factor/verify",
      { method, code: stepCode },
      pre.accessToken,
    );
    expect(stepRes.status).toBe(200);
    const done = secondFactorVerifyAnswer.parse(await stepRes.json());
    return {
      userId: done.userId,
      accessToken: done.accessToken,
      refreshToken: done.refreshToken,
    };
  }

  async function passFreshCheck(accessToken: string, secret: string): Promise<void> {
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await authPost(
      "/v1/auth/second-factor/fresh",
      { code: totpCodeAt(secret, clock.now) },
      accessToken,
    );
    expect(res.status).toBe(204);
  }

  async function expectNoStoreError(
    res: Response,
    status: number,
    code?: (typeof ACCOUNT_ERROR_CODES)[number],
  ): Promise<void> {
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    if (code === undefined) {
      expect(text).toBe("");
    } else {
      const parsed = accountErrorBody.safeParse(JSON.parse(text));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({ error: code });
      }
    }
  }

  beforeAll(async () => {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          consoleLogs.push(args.map((arg) => String(arg)).join(" "));
        }),
      );
    }
    const authDeps = {
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail,
      notice,
      now: () => clock.now,
      authHostname: AUTH_HOSTNAME,
      log: () => undefined,
    };
    server = startServer({
      env: envFor(18496),
      routes: [
        ...authRoutes(authDeps),
        ...secondFactorRoutes(authDeps),
        ...accountRoutes(accountDeps),
      ],
    });
    if (!server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", () => resolve());
        server.once("error", reject);
      });
    }
    const addr = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await cleanAll();
    await identitySql.end({ timeout: 1 });
    await directSql.end({ timeout: 1 });
  });

  beforeEach(async () => {
    clock.now = new Date(BASE_NOW);
    mail.calls.length = 0;
    notice.calls.length = 0;
    notice.failing = false;
    routeLogs.length = 0;
    consoleLogs.length = 0;
    await cleanAll();
  });

  const ACCOUNT_PATHS: ReadonlyArray<{ pattern: string; validBody: Record<string, unknown> }> = [
    { pattern: "/v1/account/profile/read", validBody: {} },
    { pattern: "/v1/account/profile/update", validBody: { name: "Ada" } },
    { pattern: "/v1/account/email/start", validBody: { newEmail: "next@example.test" } },
    { pattern: "/v1/account/email/confirm", validBody: { code: "12345678" } },
    { pattern: "/v1/account/email/cancel", validBody: {} },
    { pattern: "/v1/account/sessions/end-all", validBody: {} },
  ];

  // Pin 28
  it("profile-settings pin 28: each account route rejects no bearer and a second_factor session with 401", async () => {
    const email = `pin28-${newId().slice(-8)}@example.test`;
    await signUpTotp(email);
    clock.now = new Date(clock.now.getTime() + 31_000);
    await authPost("/v1/auth/email-otp/start", { email });
    const verifyRes = await authPost("/v1/auth/email-otp/verify", {
      email,
      code: mail.last?.code ?? "",
    });
    expect(verifyRes.status).toBe(200);
    const secondFactorToken = verifyEmailOtpAnswer.parse(await verifyRes.json()).accessToken;

    for (const { pattern, validBody } of ACCOUNT_PATHS) {
      await expectNoStoreError(await apiPost(pattern, validBody), 401);
      await expectNoStoreError(await apiPost(pattern, validBody, secondFactorToken), 401);
    }
  });

  // Pin 29
  it("profile-settings pin 29: each account route returns 404 on a foreign host", async () => {
    const email = `pin29-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);

    for (const { pattern, validBody } of ACCOUNT_PATHS) {
      for (const host of [AUTH_HOSTNAME, OPS_HOSTNAME, "other.example.test"]) {
        const res = await post(host, pattern, validBody, user.accessToken);
        await expectNoStoreError(res, 404);
      }
    }
  });

  // Pin 34
  it("profile-settings pin 34: each account route rejects a body with an extra userId with 400 invalid_request", async () => {
    const email = `pin34-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    for (const { pattern, validBody } of ACCOUNT_PATHS) {
      const extraRes = await apiPost(
        pattern,
        { ...validBody, userId: user.userId },
        user.accessToken,
      );
      await expectNoStoreError(extraRes, 400, "invalid_request");

      const malformedRes = await post(
        API_HOSTNAME,
        pattern,
        undefined,
        user.accessToken,
        "{not-json",
      );
      await expectNoStoreError(malformedRes, 400, "invalid_request");

      const wrongTypeRes = await post(
        API_HOSTNAME,
        pattern,
        validBody,
        user.accessToken,
        undefined,
        "text/plain",
      );
      await expectNoStoreError(wrongTypeRes, 400, "invalid_request");
    }
  });

  it("profile/read and profile/update read, validate, trim, and persist the account name", async () => {
    const email = `prof-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);

    const initial = await apiPost("/v1/account/profile/read", {}, user.accessToken);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(readAccountProfileResponse.parse(await initial.json())).toEqual({
      name: null,
      email,
    });

    const updated = await apiPost(
      "/v1/account/profile/update",
      { name: "  Ada Lovelace  " },
      user.accessToken,
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.get("cache-control")).toBe("no-store");
    expect(updateAccountNameResponse.parse(await updated.json())).toEqual({
      name: "Ada Lovelace",
    });

    const after = await apiPost("/v1/account/profile/read", {}, user.accessToken);
    expect(readAccountProfileResponse.parse(await after.json())).toEqual({
      name: "Ada Lovelace",
      email,
    });

    for (const badName of ["", "   ", "a".repeat(256), "Ada\nLovelace"]) {
      const badRes = await apiPost(
        "/v1/account/profile/update",
        { name: badName },
        user.accessToken,
      );
      await expectNoStoreError(badRes, 400, "name_invalid");
    }

    const unchanged = await apiPost("/v1/account/profile/read", {}, user.accessToken);
    expect(readAccountProfileResponse.parse(await unchanged.json())).toEqual({
      name: "Ada Lovelace",
      email,
    });
  });

  // Pin 33
  it("profile-settings pin 33: email/start validates format before spending the fresh factor", async () => {
    const email = `pin33-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    const sendsBefore = mail.changeCount;
    for (const badEmail of ["not-an-email", "", "a@b", "@example.test"]) {
      const badRes = await apiPost(
        "/v1/account/email/start",
        { newEmail: badEmail },
        user.accessToken,
      );
      await expectNoStoreError(badRes, 400, "email_invalid");
    }
    expect(mail.changeCount).toBe(sendsBefore);

    const okRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin33-ok-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    expect(okRes.status).toBe(202);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(startEmailChangeResponse.parse(await okRes.json())).toEqual({});
    expect(mail.changeCount).toBe(sendsBefore + 1);
  });

  // Pin 30
  it("profile-settings pin 30: email/start returns 403 fresh_required when session lacks a fresh factor", async () => {
    const email = `pin30-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    const sendsBefore = mail.changeCount;

    const staleRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin30-new-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    await expectNoStoreError(staleRes, 403, "fresh_required");
    expect(mail.changeCount).toBe(sendsBefore);

    await passFreshCheck(user.accessToken, user.secret);
    const freshRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin30-new-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    expect(freshRes.status).toBe(202);
    expect(freshRes.headers.get("cache-control")).toBe("no-store");
  });

  // Pin 31
  it("profile-settings pin 31: email/start returns 403 recovery_session for backup-code and recovery sessions", async () => {
    const email = `pin31-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);

    // 1. Backup-code sign-in session
    const backupSession = await signInAgain(email, "backup_code", user.backupCodes[0]!);
    const sendsBefore = mail.changeCount;
    const backupRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin31-b-${newId().slice(-8)}@example.test` },
      backupSession.accessToken,
    );
    await expectNoStoreError(backupRes, 403, "recovery_session");
    expect(mail.changeCount).toBe(sendsBefore);

    // 2. Recovery session (recovery_until set even when factor is totp and fresh_factor_at is recent)
    const totpSession = await signInAgain(email, "totp", user.secret);
    const recoveryUntil = new Date(clock.now.getTime() + 10 * 60_000).toISOString();
    await directSql`
      update identity.sessions
      set recovery_until = ${recoveryUntil}::timestamptz,
          fresh_factor_at = ${clock.now.toISOString()}::timestamptz
      where user_id = ${user.userId}::uuid
        and kind = 'tenant'
        and revoked_at is null
    `;
    const recoveryRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin31-r-${newId().slice(-8)}@example.test` },
      totpSession.accessToken,
    );
    await expectNoStoreError(recoveryRes, 403, "recovery_session");
    expect(mail.changeCount).toBe(sendsBefore);
  });

  // Pin 32
  it("profile-settings pin 32: a second email/start without a new fresh factor returns 403 fresh_required", async () => {
    const email = `pin32-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    const first = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin32-1-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    expect(first.status).toBe(202);
    const sendsAfterFirst = mail.changeCount;

    const second = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin32-2-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    await expectNoStoreError(second, 403, "fresh_required");
    expect(mail.changeCount).toBe(sendsAfterFirst);
  });

  // Pin 46 (API side)
  it("profile-settings pin 46: fresh factor is spent atomically with email/start row creation so a refused start does not invalidate a live code", async () => {
    const email = `pin46-${newId().slice(-8)}@example.test`;
    const targetEmail1 = `pin46-1-${newId().slice(-8)}@example.test`;
    const targetEmail2 = `pin46-2-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    const firstStart = await apiPost(
      "/v1/account/email/start",
      { newEmail: targetEmail1 },
      user.accessToken,
    );
    expect(firstStart.status).toBe(202);
    const firstCode = mail.last?.code ?? "";
    expect(firstCode).toMatch(/^\d{8}$/);

    // Fresh factor is spent now; second start must roll back and leave firstCode live.
    const secondStart = await apiPost(
      "/v1/account/email/start",
      { newEmail: targetEmail2 },
      user.accessToken,
    );
    await expectNoStoreError(secondStart, 403, "fresh_required");

    const confirmRes = await apiPost(
      "/v1/account/email/confirm",
      { code: firstCode },
      user.accessToken,
    );
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.headers.get("cache-control")).toBe("no-store");
    expect(confirmEmailChangeResponse.parse(await confirmRes.json())).toEqual({
      email: targetEmail1,
    });
  });

  // Pin 27 (API side)
  it("profile-settings pin 27: email/start and email/confirm return 409 operator_account for a pending or active operator grant", async () => {
    const email = `pin27-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    // Start one live change before becoming an operator so confirm can also be tested.
    const preStart = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin27-pre-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    expect(preStart.status).toBe(202);
    const liveCode = mail.last?.code ?? "";

    await grantOperator(identitySql, kms, KEY_ARN, {
      userId: user.userId,
      roleKeys: ["platform_support"],
      enrolmentCode: syntheticEnrolmentCode(),
      opsRpId: OPS_HOSTNAME,
      now: clock.now,
    });

    await passFreshCheck(user.accessToken, user.secret);
    const sendsBefore = mail.changeCount;
    const pendingStart = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin27-new-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    await expectNoStoreError(pendingStart, 409, "operator_account");
    expect(mail.changeCount).toBe(sendsBefore);

    const confirmWithGrant = await apiPost(
      "/v1/account/email/confirm",
      { code: liveCode },
      user.accessToken,
    );
    await expectNoStoreError(confirmWithGrant, 409, "operator_account");

    // Active operator grant
    await directSql`
      update identity.operator_grants
      set activated_at = ${clock.now.toISOString()}::timestamptz
      where user_id = ${user.userId}::uuid and revoked_at is null
    `;
    const activeStart = await apiPost(
      "/v1/account/email/start",
      { newEmail: `pin27-act-${newId().slice(-8)}@example.test` },
      user.accessToken,
    );
    await expectNoStoreError(activeStart, 409, "operator_account");
    expect(mail.changeCount).toBe(sendsBefore);
  });

  it("email/start, email/confirm, and email/cancel handle confirmation, wrong codes, cancellation, taken addresses, and same address", async () => {
    const emailA = `flow-a-${newId().slice(-8)}@example.test`;
    const emailB = `flow-b-${newId().slice(-8)}@example.test`;
    const newEmailA = `flow-a-new-${newId().slice(-8)}@example.test`;
    const userA = await signUpTotp(emailA);
    await signUpTotp(emailB);
    const otherSessionA = await signInAgain(emailA, "totp", userA.secret);
    const activeSessionA = await signInAgain(emailA, "totp", userA.secret);

    // Confirm with no live challenge
    await expectNoStoreError(
      await apiPost("/v1/account/email/confirm", { code: "00000000" }, activeSessionA.accessToken),
      400,
      "code_invalid",
    );

    // Start then cancel
    const startCancel = await apiPost(
      "/v1/account/email/start",
      { newEmail: newEmailA },
      activeSessionA.accessToken,
    );
    expect(startCancel.status).toBe(202);
    expect(mail.last).toMatchObject({ to: newEmailA, purpose: "email_change" });
    const cancelledCode = mail.last?.code ?? "";

    const cancelRes = await apiPost("/v1/account/email/cancel", {}, activeSessionA.accessToken);
    expect(cancelRes.status).toBe(204);
    expect(cancelRes.headers.get("cache-control")).toBe("no-store");
    expect(await cancelRes.text()).toBe("");

    await expectNoStoreError(
      await apiPost(
        "/v1/account/email/confirm",
        { code: cancelledCode },
        activeSessionA.accessToken,
      ),
      400,
      "code_invalid",
    );

    // Start for taken address -> identical 202, confirm -> 409 email_unavailable
    await passFreshCheck(activeSessionA.accessToken, userA.secret);
    const startTaken = await apiPost(
      "/v1/account/email/start",
      { newEmail: emailB },
      activeSessionA.accessToken,
    );
    expect(startTaken.status).toBe(202);
    expect(startEmailChangeResponse.parse(await startTaken.json())).toEqual({});
    const takenCode = mail.last?.code ?? "";

    await expectNoStoreError(
      await apiPost("/v1/account/email/confirm", { code: takenCode }, activeSessionA.accessToken),
      409,
      "email_unavailable",
    );
    await expectNoStoreError(
      await apiPost("/v1/account/email/confirm", { code: takenCode }, activeSessionA.accessToken),
      400,
      "code_invalid",
    );

    // Same-address confirm -> 200 current email, no notice, other session still live
    await passFreshCheck(activeSessionA.accessToken, userA.secret);
    const startSame = await apiPost(
      "/v1/account/email/start",
      { newEmail: emailA },
      activeSessionA.accessToken,
    );
    expect(startSame.status).toBe(202);
    const sameCode = mail.last?.code ?? "";
    const confirmSame = await apiPost(
      "/v1/account/email/confirm",
      { code: sameCode },
      activeSessionA.accessToken,
    );
    expect(confirmSame.status).toBe(200);
    expect(confirmEmailChangeResponse.parse(await confirmSame.json())).toEqual({ email: emailA });
    expect(notice.calls.filter((call) => call.kind === "email_changed")).toHaveLength(0);
    expect((await apiPost("/v1/account/profile/read", {}, otherSessionA.accessToken)).status).toBe(
      200,
    );

    // Free address: wrong code first, then right code. Age the earlier rows out of the hourly limit.
    await directSql`
      update identity.email_changes
      set created_at = created_at - interval '2 hours'
      where user_id = ${userA.userId}::uuid
    `;
    await passFreshCheck(activeSessionA.accessToken, userA.secret);
    const startFree = await apiPost(
      "/v1/account/email/start",
      { newEmail: newEmailA },
      activeSessionA.accessToken,
    );
    expect(startFree.status).toBe(202);
    const freeCode = mail.last?.code ?? "";

    await expectNoStoreError(
      await apiPost("/v1/account/email/confirm", { code: "99999999" }, activeSessionA.accessToken),
      400,
      "code_invalid",
    );

    const confirmFree = await apiPost(
      "/v1/account/email/confirm",
      { code: freeCode },
      activeSessionA.accessToken,
    );
    expect(confirmFree.status).toBe(200);
    expect(confirmFree.headers.get("cache-control")).toBe("no-store");
    expect(confirmEmailChangeResponse.parse(await confirmFree.json())).toEqual({
      email: newEmailA,
    });
    expect(notice.calls.filter((call) => call.kind === "email_changed")).toEqual([
      { to: emailA, kind: "email_changed" },
    ]);

    // Kept session works and sees new email; other session was revoked
    const readKept = await apiPost("/v1/account/profile/read", {}, activeSessionA.accessToken);
    expect(readKept.status).toBe(200);
    expect(readAccountProfileResponse.parse(await readKept.json())).toEqual({
      name: null,
      email: newEmailA,
    });
    expect((await apiPost("/v1/account/profile/read", {}, otherSessionA.accessToken)).status).toBe(
      401,
    );
  });

  it("sessions/end-all returns 204, ends all tenant sessions including current, and causes refresh to fail with 401", async () => {
    const emailA = `endall-a-${newId().slice(-8)}@example.test`;
    const emailB = `endall-b-${newId().slice(-8)}@example.test`;
    const userA = await signUpTotp(emailA);
    const secondA = await signInAgain(emailA, "totp", userA.secret);
    const userB = await signUpTotp(emailB);

    const endRes = await apiPost("/v1/account/sessions/end-all", {}, userA.accessToken);
    expect(endRes.status).toBe(204);
    expect(endRes.headers.get("cache-control")).toBe("no-store");
    expect(await endRes.text()).toBe("");

    // Both access tokens of A are dead
    expect((await apiPost("/v1/account/profile/read", {}, userA.accessToken)).status).toBe(401);
    expect((await apiPost("/v1/account/profile/read", {}, secondA.accessToken)).status).toBe(401);

    // Refreshing either session of A fails with 401
    expect(
      (await authPost("/v1/auth/session/refresh", { refreshToken: userA.refreshToken })).status,
    ).toBe(401);
    expect(
      (await authPost("/v1/auth/session/refresh", { refreshToken: secondA.refreshToken })).status,
    ).toBe(401);

    // B's session stays live
    expect((await apiPost("/v1/account/profile/read", {}, userB.accessToken)).status).toBe(200);
  });

  it("using a staff session extends it up to 12 hours, and gives no fresh factor", async () => {
    const user = await signUpTotp(`extend-${newId().slice(-8)}@example.test`);
    await passFreshCheck(user.accessToken, user.secret);
    const minutes = (count: number) => new Date(BASE_NOW.getTime() + count * 60_000);
    const read = async () =>
      (await apiPost("/v1/account/profile/read", {}, user.accessToken)).status;

    clock.now = minutes(119);
    await expectNoStoreError(
      await apiPost(
        "/v1/account/email/start",
        { newEmail: `extend-new-${newId().slice(-8)}@example.test` },
        user.accessToken,
      ),
      403,
      "fresh_required",
    );
    for (const at of [230, 340, 450, 560, 670]) {
      clock.now = minutes(at);
      expect(await read()).toBe(200);
    }
    clock.now = minutes(12 * 60 + 1);
    expect(await read()).toBe(401);
  });

  it("sessions/end-all with an expired access token answers 401 and ends nothing", async () => {
    const email = `endall-expired-${newId().slice(-8)}@example.test`;
    const userA = await signUpTotp(email);
    // Expire the first session's access token on the suite clock, then sign in
    // again so user A also holds a second, live session.
    const expiredAt = new Date(clock.now.getTime() - 60_000).toISOString();
    await directSql`
      update identity.sessions
      set access_expires_at = ${expiredAt}::timestamptz
      where user_id = ${userA.userId}::uuid
    `;
    const secondA = await signInAgain(email, "totp", userA.secret);

    const endRes = await apiPost("/v1/account/sessions/end-all", {}, userA.accessToken);
    expect(endRes.status).toBe(401);
    expect(endRes.headers.get("cache-control")).toBe("no-store");

    // The second session was not ended: it still reads and still refreshes.
    expect((await apiPost("/v1/account/profile/read", {}, secondA.accessToken)).status).toBe(200);
    const [rows] = await directSql<{ live: number }[]>`
      select count(*)::int as live
      from identity.sessions
      where user_id = ${userA.userId}::uuid and kind = 'tenant' and revoked_at is null
    `;
    expect(rows?.live).toBe(2);
    expect(
      (await authPost("/v1/auth/session/refresh", { refreshToken: secondA.refreshToken })).status,
    ).toBe(200);
  });

  // Pin 35
  it("profile-settings pin 35: every account response carries Cache-Control: no-store including every error", async () => {
    const email = `pin35-${newId().slice(-8)}@example.test`;
    const user = await signUpTotp(email);

    const checks: Response[] = [
      await apiPost("/v1/account/profile/read", {}, user.accessToken),
      await apiPost("/v1/account/profile/update", { name: "Ada" }, user.accessToken),
      await apiPost("/v1/account/profile/update", { name: "" }, user.accessToken),
      await apiPost("/v1/account/profile/read", { userId: user.userId }, user.accessToken),
      await apiPost("/v1/account/email/start", { newEmail: "bad" }, user.accessToken),
      await apiPost("/v1/account/email/start", { newEmail: "x@example.test" }, user.accessToken),
      await apiPost("/v1/account/email/confirm", { code: "00000000" }, user.accessToken),
      await apiPost("/v1/account/email/cancel", {}, user.accessToken),
      await apiPost("/v1/account/sessions/end-all", {}, user.accessToken),
      await apiPost("/v1/account/profile/read", {}),
      await post(AUTH_HOSTNAME, "/v1/account/profile/read", {}, user.accessToken),
    ];

    for (const res of checks) {
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  // Pin 36 and Pin 53
  it("profile-settings pin 36 and pin 53: logs contain route and status only with no name, email, or code", async () => {
    const email = `pin36-${newId().slice(-8)}@example.test`;
    const newEmail = `pin36-new-${newId().slice(-8)}@example.test`;
    const markerName = "SentinelAccountName91";
    const user = await signUpTotp(email);
    await passFreshCheck(user.accessToken, user.secret);

    routeLogs.length = 0;
    consoleLogs.length = 0;

    expect((await apiPost("/v1/account/profile/read", {}, user.accessToken)).status).toBe(200);
    expect(
      (await apiPost("/v1/account/profile/update", { name: markerName }, user.accessToken)).status,
    ).toBe(200);
    expect((await apiPost("/v1/account/email/start", { newEmail }, user.accessToken)).status).toBe(
      202,
    );
    const code = mail.last?.code ?? "";
    expect(code).toMatch(/^\d{8}$/);
    notice.failing = true;
    expect((await apiPost("/v1/account/email/confirm", { code }, user.accessToken)).status).toBe(
      200,
    );
    expect((await apiPost("/v1/account/email/cancel", {}, user.accessToken)).status).toBe(204);
    expect((await apiPost("/v1/account/sessions/end-all", {}, user.accessToken)).status).toBe(204);

    // Every normal route log carries only route and status
    const accountEntries = routeLogs.filter((entry) => entry.message === "account");
    expect(accountEntries.length).toBeGreaterThanOrEqual(6);
    for (const entry of accountEntries) {
      expect(Object.keys(entry.fields).sort()).toEqual(["route", "status"]);
      expect(typeof entry.fields.route).toBe("string");
      expect(typeof entry.fields.status).toBe("number");
    }

    const allLogText = JSON.stringify({ routeLogs, consoleLogs });
    expect(allLogText).not.toContain(email);
    expect(allLogText).not.toContain(newEmail);
    expect(allLogText).not.toContain(markerName);
    expect(allLogText).not.toContain(code);
    expect(allLogText).not.toContain(user.accessToken);
    expect(allLogText).not.toContain("notice_send_refused");
  });

  // Pin 52
  it("profile-settings pin 52: every error answer across all routes uses only fixed error codes from the spec", async () => {
    const emailA = `pin52-a-${newId().slice(-8)}@example.test`;
    const emailB = `pin52-b-${newId().slice(-8)}@example.test`;
    const userA = await signUpTotp(emailA);
    await signUpTotp(emailB);
    const backupSession = await signInAgain(emailA, "backup_code", userA.backupCodes[0]!);

    // Prepare a taken email-change confirmation for userA
    await passFreshCheck(userA.accessToken, userA.secret);
    expect(
      (await apiPost("/v1/account/email/start", { newEmail: emailB }, userA.accessToken)).status,
    ).toBe(202);
    const takenCode = mail.last?.code ?? "";

    const cases: Array<{
      label: string;
      run: () => Promise<Response>;
      expectedStatus: number;
      expectedError?: (typeof ACCOUNT_ERROR_CODES)[number];
    }> = [
      {
        label: "invalid_request on profile/read",
        run: () => apiPost("/v1/account/profile/read", { userId: userA.userId }, userA.accessToken),
        expectedStatus: 400,
        expectedError: "invalid_request",
      },
      {
        label: "name_invalid on profile/update",
        run: () => apiPost("/v1/account/profile/update", { name: "" }, userA.accessToken),
        expectedStatus: 400,
        expectedError: "name_invalid",
      },
      {
        label: "email_invalid on email/start",
        run: () => apiPost("/v1/account/email/start", { newEmail: "bad" }, userA.accessToken),
        expectedStatus: 400,
        expectedError: "email_invalid",
      },
      {
        label: "fresh_required on email/start",
        run: () =>
          apiPost("/v1/account/email/start", { newEmail: "ok@example.test" }, userA.accessToken),
        expectedStatus: 403,
        expectedError: "fresh_required",
      },
      {
        label: "recovery_session on email/start",
        run: () =>
          apiPost(
            "/v1/account/email/start",
            { newEmail: "ok@example.test" },
            backupSession.accessToken,
          ),
        expectedStatus: 403,
        expectedError: "recovery_session",
      },
      {
        label: "email_unavailable on email/confirm",
        run: () => apiPost("/v1/account/email/confirm", { code: takenCode }, userA.accessToken),
        expectedStatus: 409,
        expectedError: "email_unavailable",
      },
      {
        label: "code_invalid on email/confirm",
        run: () => apiPost("/v1/account/email/confirm", { code: "00000000" }, userA.accessToken),
        expectedStatus: 400,
        expectedError: "code_invalid",
      },
    ];

    for (const entry of cases) {
      const res = await entry.run();
      await expectNoStoreError(res, entry.expectedStatus, entry.expectedError);
    }

    // Operator account error code
    await grantOperator(identitySql, kms, KEY_ARN, {
      userId: userA.userId,
      roleKeys: ["platform_support"],
      enrolmentCode: syntheticEnrolmentCode(),
      opsRpId: OPS_HOSTNAME,
      now: clock.now,
    });
    const opRes = await apiPost(
      "/v1/account/email/start",
      { newEmail: "op@example.test" },
      userA.accessToken,
    );
    await expectNoStoreError(opRes, 409, "operator_account");

    // Unexpected internal error answers 500 with empty body and no error.message leak
    // The first checkout reads the session; the second is the profile read, which fails.
    let checkoutCalls = 0;
    const throwingRoutes = accountRoutes({
      ...accountDeps,
      checkout: (async (_role, run) => {
        checkoutCalls += 1;
        if (checkoutCalls === 2) {
          throw new Error("secret-internal-failure-message");
        }
        return run(identitySql as never);
      }) as AccountDeps["checkout"],
    });
    const readRoute = throwingRoutes.find((r) => r.pattern === "/v1/account/profile/read")!;
    const threwRes = await readRoute.handle(
      new Request(`http://127.0.0.1/v1/account/profile/read`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": API_HOSTNAME,
          authorization: `Bearer ${userA.accessToken}`,
        },
        body: "{}",
      }),
      { billing: readRoute.billing, pattern: readRoute.pattern },
    );
    expect(threwRes.status).toBe(500);
    expect(threwRes.headers.get("cache-control")).toBe("no-store");
    expect(await threwRes.text()).toBe("");
  });
});
