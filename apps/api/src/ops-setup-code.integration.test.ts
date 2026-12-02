import { createHash, createHmac, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
  firstFactorBackupCodesAnswer,
  totpStartAnswer,
  verifyEmailOtpAnswer,
} from "@community-hub/contracts";
import {
  opsPasskeyAuthenticateOptionsResponse,
  opsSecondFactorSetupCodeResponse,
} from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  beginPasskeyAuthentication,
  findOrCreateUserByEmail,
  normaliseSetupCode,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { authRoutes, type AuthDeps } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { opsRoutes, type OpsDeps } from "./ops-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const OPS_HOSTNAME = "ops.au.example.test";
const OPS_RP_ID = OPS_HOSTNAME;
const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const AUTH_HOSTNAME = "auth.au.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888899";
const OPTIONS_PATH = "/v1/ops/second-factor/setup-code/options";
const ISSUE_PATH = "/v1/ops/second-factor/setup-code";
const ENTRY_PATH = "/v1/auth/second-factor/setup-code";
const COOKIE = "__Host-ops_at";
const TICKET = "SUP-5678";
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const SEAM_TEXT = "test seam forced failure";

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

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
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

type Signer = {
  cose: Uint8Array;
  sign: (data: Uint8Array) => Uint8Array;
};

function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  return {
    cose,
    sign: (data) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

type AssertionBody = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};

function assertionFor(
  credential: { id: Uint8Array; signer: Signer },
  challenge: string,
  options: { flags?: number } = {},
): AssertionBody {
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: OPS_ORIGIN }),
  );
  const authData = concat([
    sha256(new TextEncoder().encode(OPS_RP_ID)),
    Uint8Array.of(options.flags ?? 0x05),
    new Uint8Array(4),
  ]);
  const signature = credential.signer.sign(concat([authData, sha256(clientData)]));
  return {
    credentialId: b64(credential.id),
    clientDataJSON: b64(clientData),
    authenticatorData: b64(authData),
    signature: b64(signature),
  };
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];
  failing = false;
  onSend: (() => Promise<void>) | undefined;
  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    if (this.failing) {
      throw new Error(`send failed for ${input.to}`);
    }
    await this.onSend?.();
    this.calls.push(input);
  }
}

class MemoryOtpMail implements OtpMail {
  lastCode = "";
  send(input: { to: string; code: string }): Promise<void> {
    this.lastCode = input.code;
    return Promise.resolve();
  }
}

type Credential = { id: Uint8Array; signer: Signer };
type Operator = {
  userId: string;
  email: string;
  token: string;
  credential: Credential;
};
type Answer = { status: number; text: string; cacheControl: string | null; headers: string };
type Scope = { orgId: string; communityId: string };
type Grant = { id: string; role_key: string };

describe("the ops set-up code routes (POST /v1/ops/second-factor/setup-code/options and /setup-code)", () => {
  const baseNow = new Date("2026-12-02T12:00:00Z");
  let currentTime = baseNow;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let authApiRoutes: GateRoute[];
  let sfApiRoutes: GateRoute[];
  let permissions: ReadonlyMap<string, readonly string[]> | undefined;
  const notice = new MemoryNotice();
  const otpMail = new MemoryOtpMail();
  let logged: string[] = [];
  let authLogged: string[] = [];
  let checkoutRoles: Role[] = [];
  const userIds: string[] = [];
  const addresses: string[] = [];
  const challengeIds: string[] = [];

  const orgX = newId();
  const orgY = newId();
  const communityX = newId();
  const communityY = newId();
  const scopeX: Scope = { orgId: orgX, communityId: communityX };
  const scopeY: Scope = { orgId: orgY, communityId: communityY };

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    checkoutRoles.push(role);
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function depsWith(overrides: Partial<OpsDeps> = {}): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      kms,
      keyArn: KEY_ARN,
      mail: otpMail,
      now: () => currentTime,
      opsHostname: OPS_HOSTNAME,
      get permissions() {
        return permissions;
      },
      log: (message: string) => {
        logged.push(message);
      },
      notice,
      adminOrigin: ADMIN_ORIGIN,
      ...overrides,
    };
  }

  function authDeps(): AuthDeps {
    return {
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: otpMail,
      notice,
      now: () => currentTime,
      authHostname: AUTH_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      log: (message, fields) => {
        authLogged.push(JSON.stringify({ message, fields }));
      },
    };
  }

  function routeFor(pattern: string, list: GateRoute[] = routes): GateRoute {
    const route = list.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function post(
    pattern: string,
    options: {
      token?: string | undefined;
      body?: unknown;
      origin?: string | null | undefined;
      routes?: GateRoute[] | undefined;
      rawCookie?: string;
    } = {},
  ): Promise<Answer> {
    const route = routeFor(pattern, options.routes);
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": OPS_HOSTNAME,
    });
    if (options.origin !== null) {
      headers.set("origin", options.origin ?? OPS_ORIGIN);
    }
    if (options.rawCookie !== undefined) {
      headers.set("cookie", options.rawCookie);
    } else if (options.token !== undefined) {
      headers.set("cookie", `${COOKIE}=${options.token}`);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers,
      body: JSON.stringify(options.body ?? {}),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
      headers: [...response.headers.entries()]
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n"),
    };
  }

  async function callAuth(
    pattern: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; text: string }> {
    const list = pattern.startsWith("/v1/auth/second-factor") ? sfApiRoutes : authApiRoutes;
    const route = list.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`missing auth route ${pattern}`);
    }
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": AUTH_HOSTNAME,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return { status: response.status, text: await response.text() };
  }

  function expectEmpty(answer: Answer, status: number): void {
    expect(answer.status).toBe(status);
    expect(answer.text).toBe("");
    expect(answer.cacheControl).toBe("no-store");
  }

  function expectError(answer: Answer, status: number, error: string): void {
    expect(answer.status).toBe(status);
    expect(JSON.parse(answer.text)).toEqual({ error });
    expect(answer.cacheControl).toBe("no-store");
  }

  async function insertGrant(
    userId: string,
    roleKey: string,
    state: "activated" | "open" | "revoked",
  ): Promise<void> {
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(baseNow.getTime() - 2 * hour)},
        ${new Date(baseNow.getTime() + (state === "open" ? hour : -hour))},
        ${state === "open" ? null : new Date(baseNow.getTime() - hour)},
        ${state === "revoked" ? new Date(baseNow.getTime() - 60_000) : null}
      )
    `;
  }

  async function newOperator(
    label: string,
    roles: string[],
    options: { legacy?: boolean } = {},
  ): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    addresses.push(email);
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    for (const roleKey of roles) {
      await insertGrant(userId, roleKey, "activated");
    }
    const credential: Credential = {
      id: new Uint8Array(Buffer.from(newId())),
      signer: newSigner(),
    };
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(credential.signer.cose)},
        0, ${options.legacy === true ? null : OPS_RP_ID}, true, ${baseNow}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 8 * 3_600_000),
    });
    return { userId, email, token: session.accessToken, credential };
  }

  async function addMembership(scope: Scope, userId: string): Promise<void> {
    await direct.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${scope.orgId}, ${userId}, 'provision', now())
      `;
    });
  }

  async function addGrant(
    scope: Scope,
    userId: string,
    roleKey: "community_admin" | "staff",
  ): Promise<string> {
    const grantId = newId();
    await direct.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${grantId}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${roleKey})
      `;
    });
    return grantId;
  }

  async function newMarkedTarget(
    label: string,
    options: { withGrants?: boolean } = {},
  ): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email,
      setupCodeRequired: true,
      now: baseNow,
    });
    userIds.push(userId);
    if (options.withGrants === true) {
      for (const scope of [scopeX, scopeY]) {
        await addMembership(scope, userId);
        await addGrant(scope, userId, "community_admin");
        await addGrant(scope, userId, "staff");
      }
    }
    return { userId, email };
  }

  async function newUnmarkedTarget(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    return { userId, email };
  }

  async function newEnrolledTarget(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, baseNow);
    userIds.push(session.userId);
    return { userId: session.userId, email };
  }

  async function grantsOf(scope: Scope, userId: string): Promise<Grant[]> {
    return withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<Grant[]>`
          select id::text as id, role_key from app.community_role_grants
          where user_id = ${userId}::uuid
          order by role_key
        `,
    );
  }

  async function auditRowsFor(scope: Scope, userId: string): Promise<number> {
    const rows = await withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<{ target_ids: string[] }[]>`
          select target_ids::text[] as target_ids from app.audit_events
        `,
    );
    return rows.filter((r) => r.target_ids.includes(userId)).length;
  }

  async function setupCodeCount(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.setup_codes where user_id = ${userId}
    `;
    return rows[0]?.n ?? 0;
  }

  async function operatorIssueEvents(userId: string): Promise<
    {
      id: string;
      action: string;
      user_id: string;
      target_user_id: string;
      ticket_reference: string | null;
      request_id: string | null;
    }[]
  > {
    return direct<
      {
        id: string;
        action: string;
        user_id: string;
        target_user_id: string;
        ticket_reference: string | null;
        request_id: string | null;
      }[]
    >`
      select id::text as id, action, user_id::text as user_id,
             target_user_id::text as target_user_id, ticket_reference,
             request_id::text as request_id
      from identity.operator_events
      where target_user_id = ${userId} and action = 'setup_code_issue'
    `;
  }

  async function secondFactorIssueEvents(
    userId: string,
  ): Promise<{ event: string; actor_user_id: string | null; operator_event_id: string | null }[]> {
    return direct<
      { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
    >`
      select event, actor_user_id::text as actor_user_id,
             operator_event_id::text as operator_event_id
      from identity.second_factor_events
      where user_id = ${userId} and event = 'setup_code_issued_by_support'
    `;
  }

  async function challengeRows(): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.passkey_challenges
    `;
    return rows[0]?.n ?? 0;
  }

  async function challengeState(challenge: string): Promise<{ id: string; consumed: boolean }> {
    const rows = await direct<{ id: string; consumed_at: Date | null }[]>`
      select id, consumed_at from identity.passkey_challenges
      where challenge = ${Buffer.from(bytesFrom(challenge))}
    `;
    expect(rows).toHaveLength(1);
    return { id: rows[0]?.id ?? "", consumed: rows[0]?.consumed_at !== null };
  }

  async function begin(operator: Operator, list?: GateRoute[]): Promise<string> {
    const answer = await post(OPTIONS_PATH, { token: operator.token, routes: list });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    expect(parsed.rpId).toBe(OPS_RP_ID);
    const state = await challengeState(parsed.challenge);
    challengeIds.push(state.id);
    return parsed.challenge;
  }

  async function seedDirectChallenge(operator: Operator): Promise<string> {
    const options = await beginPasskeyAuthentication(identity, {
      rpId: OPS_RP_ID,
      now: currentTime,
      userVerification: "required",
      challengeUserId: operator.userId,
    });
    const challenge = b64(options.challenge);
    const state = await challengeState(challenge);
    challengeIds.push(state.id);
    return challenge;
  }

  async function issue(
    operator: Operator,
    input: {
      email: string;
      ticketReference?: string;
      assertion: AssertionBody;
      origin?: string | null | undefined;
      routes?: GateRoute[] | undefined;
    },
  ): Promise<Answer> {
    return post(ISSUE_PATH, {
      token: operator.token,
      origin: input.origin,
      routes: input.routes,
      body: {
        email: input.email,
        ticketReference: input.ticketReference ?? TICKET,
        assertion: input.assertion,
      },
    });
  }

  async function issueWithFreshCheck(
    operator: Operator,
    input: { email: string; ticketReference?: string; origin?: string | null },
  ): Promise<Answer> {
    const challenge = await begin(operator);
    return issue(operator, { ...input, assertion: assertionFor(operator.credential, challenge) });
  }

  function wrongAssertion(): AssertionBody {
    return {
      credentialId: b64(new Uint8Array(Buffer.from(newId()))),
      clientDataJSON: b64(new Uint8Array(Buffer.from(newId()))),
      authenticatorData: b64(new Uint8Array(Buffer.from(newId()))),
      signature: b64(new Uint8Array(Buffer.from(newId()))),
    };
  }

  async function dropSeams(): Promise<void> {
    await direct.unsafe(
      "drop trigger if exists test_sc_revoke_security on identity.passkey_challenges",
    );
    await direct.unsafe("drop function if exists identity.test_sc_revoke_security()");
    await direct.unsafe("drop trigger if exists test_sc_fail_issue on identity.setup_codes");
    await direct.unsafe("drop function if exists identity.test_sc_fail_issue()");
  }

  async function revokeDuringVerify(
    challenge: string,
    userId: string,
    roleKey: string,
  ): Promise<void> {
    const state = await challengeState(challenge);
    await direct.unsafe(
      "drop trigger if exists test_sc_revoke_security on identity.passkey_challenges",
    );
    await direct.unsafe("drop function if exists identity.test_sc_revoke_security()");
    await direct.unsafe(`
      create function identity.test_sc_revoke_security() returns trigger
      language plpgsql security definer as $$
      begin
        update identity.operator_grants
        set revoked_at = now()
        where user_id = '${userId}'::uuid and role_key = '${roleKey}' and revoked_at is null;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_sc_revoke_security
      after update on identity.passkey_challenges
      for each row when (new.id = '${state.id}'::uuid and new.consumed_at is not null)
      execute function identity.test_sc_revoke_security()
    `);
  }

  async function forceIssueFailure(targetUserId: string): Promise<void> {
    await direct.unsafe("drop trigger if exists test_sc_fail_issue on identity.setup_codes");
    await direct.unsafe("drop function if exists identity.test_sc_fail_issue()");
    await direct.unsafe(`
      create function identity.test_sc_fail_issue() returns trigger
      language plpgsql security definer as $$
      begin
        if new.user_id = '${targetUserId}'::uuid then
          raise exception '${SEAM_TEXT} for ${targetUserId}';
        end if;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_sc_fail_issue
      before insert on identity.setup_codes
      for each row execute function identity.test_sc_fail_issue()
    `);
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgX}::uuid, ${`osc-org-x-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgY}::uuid, ${`osc-org-y-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityX}::uuid, ${orgX}::uuid, ${`osc-com-x-${newId().slice(-8)}`}, 'au'),
          (${communityY}::uuid, ${orgY}::uuid, ${`osc-com-y-${newId().slice(-8)}`}, 'au')
      `;
    });
    routes = opsRoutes(depsWith());
    const authD = authDeps();
    authApiRoutes = authRoutes(authD);
    sfApiRoutes = secondFactorRoutes(authD);
  });

  beforeEach(() => {
    currentTime = baseNow;
    permissions = undefined;
    logged = [];
    authLogged = [];
    checkoutRoles = [];
    notice.calls = [];
    notice.failing = false;
    notice.onSend = undefined;
  });

  afterEach(async () => {
    await dropSeams();
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await direct.unsafe(
        `delete from identity.support_reset_records where operator_event_id in (
           select id from identity.operator_events
           where user_id = any($1::uuid[]) or target_user_id = any($1::uuid[]))`,
        [userIds],
      );
      await direct.unsafe(
        "delete from identity.second_factor_events where user_id = any($1::uuid[]) or actor_user_id = any($1::uuid[])",
        [userIds],
      );
      await direct.unsafe(
        "delete from identity.operator_events where user_id = any($1::uuid[]) or target_user_id = any($1::uuid[])",
        [userIds],
      );
      for (const table of [
        "setup_codes",
        "operator_grants",
        "backup_codes",
        "totp_credentials",
        "passkey_credentials",
        "passkey_challenges",
        "sessions",
      ]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
    }
    if (challengeIds.length > 0) {
      await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
        challengeIds,
      ]);
    }
    for (const scope of [scopeX, scopeY]) {
      await direct.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
        await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
        await tx`delete from app.community_role_grants where org_id = ${scope.orgId}::uuid`;
        await tx`delete from app.organisation_members where org_id = ${scope.orgId}::uuid`;
      });
    }
    await platform`delete from platform.communities where organisation_id in (${orgX}::uuid, ${orgY}::uuid)`;
    await platform`delete from platform.organisations where id in (${orgX}::uuid, ${orgY}::uuid)`;
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  describe("the options route", () => {
    it("only platform_security with ops.second_factor.setup_code gets a challenge; support and admin get 403 and no challenge row", async () => {
      permissions = new Map([
        ["platform_admin", ["ops.second_factor.setup_code"]],
        ["platform_support", ["ops.second_factor.setup_code"]],
        ["platform_security", ["ops.second_factor.setup_code"]],
      ]);
      const support = await newOperator("osc-opt-support", ["platform_support"]);
      const admin = await newOperator("osc-opt-admin", ["platform_admin"]);
      const before = await challengeRows();

      expectEmpty(await post(OPTIONS_PATH, { token: support.token }), 403);
      expectEmpty(await post(OPTIONS_PATH, { token: admin.token }), 403);
      expect(await challengeRows()).toBe(before);

      const security = await newOperator("osc-opt-security", ["platform_security"]);
      await begin(security);
      expect(await challengeRows()).toBe(before + 1);
    });

    it("a platform_security operator lacking ops.second_factor.setup_code gets 403 and no challenge row", async () => {
      permissions = new Map([
        ["platform_security", ["ops.directory.view", "ops.second_factor.reset"]],
      ]);
      const security = await newOperator("osc-opt-noperm", ["platform_security"]);
      const before = await challengeRows();

      expectEmpty(await post(OPTIONS_PATH, { token: security.token }), 403);
      expect(await challengeRows()).toBe(before);
    });

    it("answers 401 with no cookie, a malformed cookie, an unknown token or an ended grant", async () => {
      const before = await challengeRows();
      expectEmpty(await post(OPTIONS_PATH), 401);
      expectEmpty(await post(OPTIONS_PATH, { rawCookie: `${COOKIE}=not a token!` }), 401);
      expectEmpty(await post(OPTIONS_PATH, { token: b64(new Uint8Array(32)) }), 401);

      const gone = await newOperator("osc-opt-gone", ["platform_security"]);
      await direct`
        update identity.operator_grants set revoked_at = now() where user_id = ${gone.userId}
      `;
      expectEmpty(await post(OPTIONS_PATH, { token: gone.token }), 401);
      expect(await challengeRows()).toBe(before);
    });

    it("refuses wrong, missing, or null Origin and bad body with no challenge created", async () => {
      const security = await newOperator("osc-opt-origin", ["platform_security"]);
      const before = await challengeRows();

      expectEmpty(
        await post(OPTIONS_PATH, { token: security.token, origin: "https://evil.example.test" }),
        403,
      );
      expectEmpty(await post(OPTIONS_PATH, { token: security.token, origin: null }), 403);
      expectEmpty(await post(OPTIONS_PATH, { token: security.token, origin: "null" }), 403);
      expectEmpty(await post(OPTIONS_PATH, { token: security.token, body: { extra: 1 } }), 400);
      expect(await challengeRows()).toBe(before);
    });
  });

  describe("the issue route: check order (R3, L6) and refusals", () => {
    it("pin 56: a platform_security operator with a valid session and a foreign or missing Origin gets 403 and no passkey challenge is created or consumed", async () => {
      const operator = await newOperator("osc-pin56", ["platform_security"]);
      const target = await newMarkedTarget("osc-pin56-target");
      const challenge = await begin(operator);
      const assertion = assertionFor(operator.credential, challenge);
      const countBefore = await challengeRows();

      expectEmpty(
        await post(OPTIONS_PATH, { token: operator.token, origin: "https://evil.example.test" }),
        403,
      );
      expectEmpty(await post(OPTIONS_PATH, { token: operator.token, origin: null }), 403);
      expect(await challengeRows()).toBe(countBefore);

      expectEmpty(
        await issue(operator, {
          email: target.email,
          assertion,
          origin: "https://evil.example.test",
        }),
        403,
      );
      expectEmpty(await issue(operator, { email: target.email, assertion, origin: null }), 403);

      expect((await challengeState(challenge)).consumed).toBe(false);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
      expect(await secondFactorIssueEvents(target.userId)).toEqual([]);
      expect(notice.calls).toEqual([]);
    });

    it("answers 401 with no cookie, a malformed cookie or an unknown token before reading the body", async () => {
      expectEmpty(await post(ISSUE_PATH, { body: { nonsense: true } }), 401);
      expectEmpty(
        await post(ISSUE_PATH, { rawCookie: `${COOKIE}=not a token!`, body: { nonsense: true } }),
        401,
      );
      expectEmpty(await post(ISSUE_PATH, { token: b64(new Uint8Array(32)), body: {} }), 401);
    });

    it("pin 57: a platform_support operator sending a valid passkey assertion gets 403, its passkey challenge is not consumed and no operator event exists", async () => {
      const support = await newOperator("osc-pin57-support", ["platform_support"]);
      const admin = await newOperator("osc-pin57-admin", ["platform_admin"]);
      const target = await newMarkedTarget("osc-pin57-target");

      const supportChallenge = await seedDirectChallenge(support);
      const adminChallenge = await seedDirectChallenge(admin);

      expectEmpty(
        await issue(support, {
          email: target.email,
          assertion: assertionFor(support.credential, supportChallenge),
        }),
        403,
      );
      expectEmpty(
        await issue(admin, {
          email: target.email,
          assertion: assertionFor(admin.credential, adminChallenge),
        }),
        403,
      );
      // Even when permissions map grants the permission to support/admin, role check refuses.
      permissions = new Map([
        ["platform_admin", ["ops.second_factor.setup_code"]],
        ["platform_support", ["ops.second_factor.setup_code"]],
        ["platform_security", ["ops.second_factor.setup_code"]],
      ]);
      expectEmpty(
        await issue(support, {
          email: target.email,
          assertion: assertionFor(support.credential, supportChallenge),
        }),
        403,
      );

      expect((await challengeState(supportChallenge)).consumed).toBe(false);
      expect((await challengeState(adminChallenge)).consumed).toBe(false);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
      expect(await secondFactorIssueEvents(target.userId)).toEqual([]);
    });

    it("L6 and step 3: bad body, wrong ticket reference format, or bad address answers 400 before any passkey check or further identity call", async () => {
      const operator = await newOperator("osc-l6", ["platform_security"]);
      const target = await newMarkedTarget("osc-l6-target");
      const challenge = await begin(operator);
      const assertion = assertionFor(operator.credential, challenge);

      const badBodies: unknown[] = [
        { email: target.email, ticketReference: "ab", assertion },
        { email: target.email, ticketReference: "has space", assertion },
        { email: target.email, ticketReference: "x".repeat(33), assertion },
        { email: target.email, ticketReference: "TICKET-1\n", assertion },
        { email: target.email, ticketReference: "under_score", assertion },
        { email: "not-an-address", ticketReference: TICKET, assertion },
        { email: "x".repeat(250) + "@users.example.test", ticketReference: TICKET, assertion },
        { email: "", ticketReference: TICKET, assertion },
        { email: target.email, ticketReference: TICKET },
        { email: target.email, ticketReference: TICKET, assertion, extra: 1 },
        { email: target.email, ticketReference: TICKET, assertion, markForSetupCode: true },
        { email: target.email, ticketReference: TICKET, assertion: { credentialId: "x" } },
      ];

      for (const body of badBodies) {
        checkoutRoles = [];
        expectEmpty(await post(ISSUE_PATH, { token: operator.token, body }), 400);
        // Only the session lookup at step 2 touched identity; passkey/address/issue were never reached.
        expect(checkoutRoles).toEqual(["identity"]);
      }
      expect((await challengeState(challenge)).consumed).toBe(false);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
    });

    it("pin 31: an unknown address with a bad passkey assertion gets 403 fresh_required, not 404, identical to a known address", async () => {
      const operator = await newOperator("osc-pin31", ["platform_security"]);
      const target = await newMarkedTarget("osc-pin31-target");
      const unknownEmail = `nobody-${newId().slice(-8)}@users.example.test`;

      const unknown = await issue(operator, { email: unknownEmail, assertion: wrongAssertion() });
      const known = await issue(operator, { email: target.email, assertion: wrongAssertion() });

      expectError(unknown, 403, "fresh_required");
      expectError(known, 403, "fresh_required");
      expect(unknown.text).toBe(known.text);
      expect(unknown.status).toBe(known.status);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
    });

    it("refuses cross-operator assertions, unverified passkeys, legacy passkeys, stale challenges, and replayed assertions with 403 fresh_required", async () => {
      const operatorA = await newOperator("osc-pk-a", ["platform_security"]);
      const operatorB = await newOperator("osc-pk-b", ["platform_security"]);
      const legacy = await newOperator("osc-pk-legacy", ["platform_security"], { legacy: true });
      const target = await newMarkedTarget("osc-pk-target");

      // Operator B's passkey answering A's challenge.
      const challengeA = await begin(operatorA);
      expectError(
        await issue(operatorA, {
          email: target.email,
          assertion: assertionFor(operatorB.credential, challengeA),
        }),
        403,
        "fresh_required",
      );
      expect((await challengeState(challengeA)).consumed).toBe(false);

      // Missing UV flag in authenticator data.
      expectError(
        await issue(operatorA, {
          email: target.email,
          assertion: assertionFor(operatorA.credential, challengeA, { flags: 0x01 }),
        }),
        403,
        "fresh_required",
      );
      expect((await challengeState(challengeA)).consumed).toBe(false);

      // Legacy passkey (null rp_id).
      expectError(
        await issueWithFreshCheck(legacy, { email: target.email }),
        403,
        "fresh_required",
      );

      // Stale challenge (>5 minutes).
      const stale = await begin(operatorA);
      currentTime = new Date(baseNow.getTime() + 6 * 60_000);
      expectError(
        await issue(operatorA, {
          email: target.email,
          assertion: assertionFor(operatorA.credential, stale),
        }),
        403,
        "fresh_required",
      );
      currentTime = baseNow;

      // Consumed assertion cannot be replayed.
      const single = await begin(operatorA);
      const assertion = assertionFor(operatorA.credential, single);
      const okAnswer = await issue(operatorA, { email: target.email, assertion });
      expect(okAnswer.status).toBe(200);
      expect((await challengeState(single)).consumed).toBe(true);
      expectError(
        await issue(operatorA, { email: target.email, assertion }),
        403,
        "fresh_required",
      );
    });

    it("pin 32: a platform_security role revoked mid-request during the passkey check gets 403 and writes no code or event", async () => {
      // A second grant keeps the session valid, so only step 5's role re-read refuses.
      const operator = await newOperator("osc-pin32", ["platform_security", "platform_support"]);
      const target = await newMarkedTarget("osc-pin32-target");
      const challenge = await begin(operator);
      await revokeDuringVerify(challenge, operator.userId, "platform_security");

      const answer = await issue(operator, {
        email: target.email,
        assertion: assertionFor(operator.credential, challenge),
      });
      expectEmpty(answer, 403);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
      expect(await secondFactorIssueEvents(target.userId)).toEqual([]);
      expect(notice.calls).toEqual([]);
    });

    it("no operator grant left when the assertion finishes gives 401 and writes nothing", async () => {
      const operator = await newOperator("osc-revoked-all", ["platform_security"]);
      const target = await newMarkedTarget("osc-revoked-all-target");
      const challenge = await begin(operator);
      await revokeDuringVerify(challenge, operator.userId, "platform_security");

      expectEmpty(
        await issue(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, challenge),
        }),
        401,
      );
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
    });

    it("an unknown address after a valid passkey check answers 404 with an empty body", async () => {
      const operator = await newOperator("osc-404", ["platform_security"]);
      const unknownEmail = `nobody-${newId().slice(-8)}@users.example.test`;
      const answer = await issueWithFreshCheck(operator, { email: unknownEmail });
      expectEmpty(answer, 404);
      expect(logged.join("\n")).not.toContain("nobody-");
    });

    it("pin 33: a target with a live operator grant (activated or open) answers 422 { error: 'operator_target' } and writes no operator event or code", async () => {
      const operator = await newOperator("osc-pin33", ["platform_security"]);
      const activated = await newMarkedTarget("osc-pin33-act");
      await insertGrant(activated.userId, "platform_support", "activated");
      const open = await newMarkedTarget("osc-pin33-open");
      await insertGrant(open.userId, "platform_support", "open");

      expectError(
        await issueWithFreshCheck(operator, { email: activated.email }),
        422,
        "operator_target",
      );
      expectError(
        await issueWithFreshCheck(operator, { email: open.email }),
        422,
        "operator_target",
      );

      for (const uid of [activated.userId, open.userId]) {
        expect(await setupCodeCount(uid)).toBe(0);
        expect(await operatorIssueEvents(uid)).toEqual([]);
        expect(await secondFactorIssueEvents(uid)).toEqual([]);
      }
      expect(notice.calls).toEqual([]);
    });

    it("pin 62: an operator naming their own address gets 422 { error: 'self_issue' } and no code row, operator event or notice", async () => {
      const operator = await newOperator("osc-pin62", ["platform_security"]);

      expectError(
        await issueWithFreshCheck(operator, { email: operator.email }),
        422,
        "self_issue",
      );

      expect(await setupCodeCount(operator.userId)).toBe(0);
      expect(await operatorIssueEvents(operator.userId)).toEqual([]);
      expect(await secondFactorIssueEvents(operator.userId)).toEqual([]);
      expect(notice.calls).toEqual([]);
    });

    it("pin 50: an unmarked target and a target with a factor each answer 409 { error: 'setup_code_not_required' } with no code row or operator event", async () => {
      const operator = await newOperator("osc-pin50", ["platform_security"]);
      const unmarked = await newUnmarkedTarget("osc-pin50-unmarked");
      const enrolledTotp = await newEnrolledTarget("osc-pin50-totp");
      const markedWithPasskey = await newMarkedTarget("osc-pin50-pk");
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${markedWithPasskey.userId}, ${Buffer.from(newId())},
          ${Buffer.from(newId())}, 0, ${ADMIN_RP_ID}, true, ${baseNow}
        )
      `;

      for (const target of [unmarked, enrolledTotp, markedWithPasskey]) {
        expectError(
          await issueWithFreshCheck(operator, { email: target.email }),
          409,
          "setup_code_not_required",
        );
        expect(await setupCodeCount(target.userId)).toBe(0);
        expect(await operatorIssueEvents(target.userId)).toEqual([]);
        expect(await secondFactorIssueEvents(target.userId)).toEqual([]);
      }
      expect(notice.calls).toEqual([]);
    });

    it("fails closed with 500 and writes nothing when notice sender is missing", async () => {
      const operator = await newOperator("osc-nonotice", ["platform_security"]);
      const target = await newMarkedTarget("osc-nonotice-target");
      const variant = opsRoutes(depsWith({ notice: undefined }));
      const challenge = await begin(operator, variant);

      const answer = await issue(operator, {
        email: target.email,
        assertion: assertionFor(operator.credential, challenge),
        routes: variant,
      });
      expectEmpty(answer, 500);
      expect(logged).toEqual(["ops_setup_code_not_configured"]);
      expect(await setupCodeCount(target.userId)).toBe(0);
      expect(await operatorIssueEvents(target.userId)).toEqual([]);
      expect(await secondFactorIssueEvents(target.userId)).toEqual([]);
    });
  });

  describe("the success path, audit isolation, grants, and log hygiene", () => {
    it("pin 34: success returns 200 { code } with no-store, writes one operator event and one setup_code_issued_by_support, writes NO tenant app.audit_events row, and sends the notice after commit", async () => {
      const operator = await newOperator("osc-pin34", ["platform_security"]);
      const target = await newMarkedTarget("osc-pin34-target", { withGrants: true });

      const seenAtSend: { operatorEvents: number; setupCodes: number; sfEvents: number }[] = [];
      notice.onSend = async () => {
        seenAtSend.push({
          operatorEvents: (await operatorIssueEvents(target.userId)).length,
          setupCodes: await setupCodeCount(target.userId),
          sfEvents: (await secondFactorIssueEvents(target.userId)).length,
        });
      };

      const answer = await issueWithFreshCheck(operator, {
        email: ` ${target.email.toUpperCase()} `,
      });

      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const { code } = opsSecondFactorSetupCodeResponse.parse(JSON.parse(answer.text));
      expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(normaliseSetupCode(code)).toHaveLength(16);

      // Operator event: one setup_code_issue with operator, target, ticket and request id.
      const opEvents = await operatorIssueEvents(target.userId);
      expect(opEvents).toHaveLength(1);
      const eventId = opEvents[0]?.id ?? "";
      expect(opEvents[0]).toEqual({
        id: eventId,
        action: "setup_code_issue",
        user_id: operator.userId,
        target_user_id: target.userId,
        ticket_reference: TICKET,
        request_id: REQUEST_ID,
      });

      // Second factor event: one setup_code_issued_by_support linked to the operator event.
      expect(await secondFactorIssueEvents(target.userId)).toEqual([
        {
          event: "setup_code_issued_by_support",
          actor_user_id: operator.userId,
          operator_event_id: eventId,
        },
      ]);

      // Setup code row: 7-day expiry, zero failed attempts.
      const codeRows = await direct<
        { issued_by: string; failed_attempts: number; ttl_ms: number }[]
      >`
        select issued_by::text as issued_by, failed_attempts,
               (extract(epoch from (expires_at - created_at)) * 1000)::bigint as ttl_ms
        from identity.setup_codes
        where user_id = ${target.userId}
      `;
      expect(codeRows).toHaveLength(1);
      expect(codeRows[0]?.issued_by).toBe(operator.userId);
      expect(codeRows[0]?.failed_attempts).toBe(0);
      expect(Number(codeRows[0]?.ttl_ms)).toBe(SEVEN_DAYS_MS);

      // No tenant app.audit_events row and no support_reset_records row.
      expect(await auditRowsFor(scopeX, target.userId)).toBe(0);
      expect(await auditRowsFor(scopeY, target.userId)).toBe(0);
      const resetRecords = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.support_reset_records
        where operator_event_id = ${eventId}::uuid
      `;
      expect(resetRecords[0]?.n).toBe(0);

      // Notice sent after commit.
      expect(notice.calls).toEqual([{ to: target.email, kind: "setup_code_issued" }]);
      expect(seenAtSend).toEqual([{ operatorEvents: 1, setupCodes: 1, sfEvents: 1 }]);

      // End-to-end: the issued code unlocks entry and first-factor TOTP set-up.
      await callAuth("/v1/auth/email-otp/start", { email: target.email });
      const verifyAns = await callAuth("/v1/auth/email-otp/verify", {
        email: target.email,
        code: otpMail.lastCode,
      });
      expect(verifyAns.status).toBe(200);
      const verifyBody = verifyEmailOtpAnswer.parse(JSON.parse(verifyAns.text));
      expect(verifyBody.setupCodeRequired).toBe(true);
      const sfToken = verifyBody.accessToken;

      expect((await callAuth(ENTRY_PATH, { code }, sfToken)).status).toBe(204);
      const totpStart = await callAuth("/v1/auth/second-factor/totp/start", {}, sfToken);
      expect(totpStart.status).toBe(200);
      const { secret } = totpStartAnswer.parse(JSON.parse(totpStart.text));
      const totpConfirm = await callAuth(
        "/v1/auth/second-factor/totp/confirm",
        { code: totpCodeAt(secret, currentTime) },
        sfToken,
      );
      expect(totpConfirm.status).toBe(200);
      firstFactorBackupCodesAnswer.parse(JSON.parse(totpConfirm.text));
    });

    it("pin 35: ops setup-code issuance leaves the target's community_admin and staff grants unchanged", async () => {
      const operator = await newOperator("osc-pin35", ["platform_security"]);
      const target = await newMarkedTarget("osc-pin35-target", { withGrants: true });

      const xBefore = await grantsOf(scopeX, target.userId);
      const yBefore = await grantsOf(scopeY, target.userId);
      expect(xBefore.map((g) => g.role_key)).toEqual(["community_admin", "staff"]);
      expect(yBefore.map((g) => g.role_key)).toEqual(["community_admin", "staff"]);

      const answer = await issueWithFreshCheck(operator, { email: target.email });
      expect(answer.status).toBe(200);

      expect(await grantsOf(scopeX, target.userId)).toEqual(xBefore);
      expect(await grantsOf(scopeY, target.userId)).toEqual(yBefore);
      expect(await auditRowsFor(scopeX, target.userId)).toBe(0);
      expect(await auditRowsFor(scopeY, target.userId)).toBe(0);
    });

    it("a notice failure after commit logs by kind only and still answers 200 { code } with no-store", async () => {
      const operator = await newOperator("osc-noticefail", ["platform_security"]);
      const target = await newMarkedTarget("osc-noticefail-target");

      notice.failing = true;
      const answer = await issueWithFreshCheck(operator, { email: target.email });

      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const { code } = opsSecondFactorSetupCodeResponse.parse(JSON.parse(answer.text));
      expect(normaliseSetupCode(code)).toHaveLength(16);
      expect(logged).toEqual(["second_factor_notice_failed:setup_code_issued"]);
      expect(await setupCodeCount(target.userId)).toBe(1);
    });

    it("pin 30: no captured log line or error body contains the code (plain or grouped), an address, ticket, SQL or stack on issue, notice failure or refusals", async () => {
      const consoleLines: string[] = [];
      for (const method of ["log", "info", "warn", "error", "debug"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          consoleLines.push(
            args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" "),
          );
        });
      }

      try {
        const operator = await newOperator("osc-pin30-op", ["platform_security"]);
        const support = await newOperator("osc-pin30-sup", ["platform_support"]);
        const okTarget = await newMarkedTarget("osc-pin30-ok", { withGrants: true });
        const failTarget = await newMarkedTarget("osc-pin30-fail");
        const unmarked = await newUnmarkedTarget("osc-pin30-unmarked");
        const opTarget = await newMarkedTarget("osc-pin30-optarget");
        await insertGrant(opTarget.userId, "platform_support", "activated");
        const unknown = `nobody-${newId().slice(-8)}@users.example.test`;

        await forceIssueFailure(failTarget.userId);
        const noNotice = opsRoutes(depsWith({ notice: undefined }));
        const noNoticeChallenge = await begin(operator, noNotice);

        const issuedCodes: string[] = [];
        const answers: { name: string; answer: Answer; carriesHost?: boolean }[] = [];

        const record = async (
          name: string,
          run: () => Promise<Answer>,
          carriesHost = false,
        ): Promise<void> => {
          const answer = await run();
          answers.push({ name, answer, carriesHost });
          if (answer.status === 200 && !carriesHost) {
            issuedCodes.push(opsSecondFactorSetupCodeResponse.parse(JSON.parse(answer.text)).code);
          }
        };

        await record("options 401", () => post(OPTIONS_PATH));
        await record("options 403 role", () => post(OPTIONS_PATH, { token: support.token }));
        await record("options 403 origin", () =>
          post(OPTIONS_PATH, { token: operator.token, origin: "https://other.example.test" }),
        );
        await record("options 200", () => post(OPTIONS_PATH, { token: operator.token }), true);

        await record("issue 200", () => issueWithFreshCheck(operator, { email: okTarget.email }));
        notice.failing = true;
        await record("issue 200 notice fail", () =>
          issueWithFreshCheck(operator, { email: okTarget.email }),
        );
        notice.failing = false;
        await record("issue 500 forced", () =>
          issueWithFreshCheck(operator, { email: failTarget.email }),
        );
        await record("issue 500 no notice", () =>
          issue(operator, {
            email: okTarget.email,
            assertion: assertionFor(operator.credential, noNoticeChallenge),
            routes: noNotice,
          }),
        );
        await record("issue 401", () => post(ISSUE_PATH, { body: {} }));
        await record("issue 403 role", () =>
          issue(support, { email: okTarget.email, assertion: wrongAssertion() }),
        );
        await record("issue 403 origin", () =>
          issue(operator, {
            email: okTarget.email,
            assertion: wrongAssertion(),
            origin: "https://other.example.test",
          }),
        );
        await record("issue 400 ticket", () =>
          issueWithFreshCheck(operator, { email: okTarget.email, ticketReference: "ab" }),
        );
        await record("issue 400 address", () =>
          post(ISSUE_PATH, {
            token: operator.token,
            body: {
              email: "not-an-address",
              ticketReference: TICKET,
              assertion: wrongAssertion(),
            },
          }),
        );
        await record("issue 403 fresh_required", () =>
          issue(operator, { email: okTarget.email, assertion: wrongAssertion() }),
        );
        await record("issue 404", () => issueWithFreshCheck(operator, { email: unknown }));
        await record("issue 422 operator_target", () =>
          issueWithFreshCheck(operator, { email: opTarget.email }),
        );
        await record("issue 409 setup_code_not_required", () =>
          issueWithFreshCheck(operator, { email: unmarked.email }),
        );

        expect(issuedCodes).toHaveLength(2);
        expect(logged).toEqual(
          expect.arrayContaining([
            "second_factor_notice_failed:setup_code_issued",
            "ops_setup_code_failed:issue",
            "ops_setup_code_not_configured",
          ]),
        );

        const hidden: string[] = [
          ...issuedCodes,
          ...issuedCodes.map((c) => normaliseSetupCode(c) ?? c),
          okTarget.email,
          failTarget.email,
          unmarked.email,
          opTarget.email,
          unknown,
          operator.email,
          support.email,
          TICKET,
          okTarget.userId,
          failTarget.userId,
          unmarked.userId,
          opTarget.userId,
          orgX,
          orgY,
          communityX,
          communityY,
          SEAM_TEXT,
        ];
        const sqlText = [
          /\b(select|insert|update|delete)\b[^\n]*\b(from|into|set|where|values)\b/i,
          /\b(identity|app|platform)\.[a-z_]{3,}/i,
          /\b(setup_codes|operator_events|second_factor_events|audit_events)\b/i,
          /\b(syntax error|violates|constraint|relation ")/i,
        ];
        const stack = [/\n\s+at\s/, /\bat\s+\S+\s+\(\S+:\d+:\d+\)/, /\b\w*Error:/];

        for (const item of answers) {
          for (const secret of hidden) {
            if (item.answer.status === 200 && issuedCodes.includes(secret)) {
              continue;
            }
            expect(item.answer.text, item.name).not.toContain(secret);
            expect(item.answer.headers, item.name).not.toContain(secret);
          }
          if (item.carriesHost !== true) {
            expect(item.answer.text, item.name).not.toContain(OPS_HOSTNAME);
          }
          for (const pattern of sqlText) {
            expect(item.answer.text, item.name).not.toMatch(pattern);
          }
          for (const pattern of stack) {
            expect(item.answer.text, item.name).not.toMatch(pattern);
          }
        }

        const allLogs = [...logged, ...consoleLines].join("\n");
        for (const secret of hidden) {
          expect(allLogs).not.toContain(secret);
        }
        expect(allLogs).not.toContain("@");
        expect(allLogs).not.toContain(OPS_HOSTNAME);
        expect(allLogs).not.toContain(ADMIN_RP_ID);
        for (const pattern of [...sqlText, ...stack]) {
          expect(allLogs).not.toMatch(pattern);
        }
        for (const line of logged) {
          expect(line).toMatch(/^[a-z0-9_]+(:[a-z0-9_]+)?$/);
        }
        expect(authLogged.join("\n")).not.toContain(okTarget.email);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
