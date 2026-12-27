import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyEmailOtpAnswer } from "@community-hub/contracts";
import { passkeyAuthenticateOptionsAnswer } from "@community-hub/contracts";
import { opsSecondFactorResetResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  findOrCreateUserByEmail,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { DEFAULT_OPS_PERMISSIONS, opsRoutes, type OpsDeps } from "./ops-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { generateTotpCode, signInWithTotpInProcess } from "./test-support/second-factor.js";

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
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const OPTIONS_PATH = "/v1/ops/second-factor/reset/options";
const RESET_PATH = "/v1/ops/second-factor/reset";
const COOKIE = "__Host-ops_at";
const TICKET = "SUP-1234";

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

// A user-verified assertion over the challenge, with a signature count of 0 so a credential
// stored with sign_count 0 accepts it again and again (P7).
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
  onSend: (() => Promise<void>) | undefined;
  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    await this.onSend?.();
    this.calls.push(input);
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
type Snapshot = {
  totp: number;
  backup: number;
  passkeys: string[];
  sessions: string[];
  resetEvents: number;
  operatorEvents: number;
  records: number;
};

describe("the support reset routes (POST /v1/ops/second-factor/reset/options and /reset)", () => {
  const baseNow = new Date("2026-11-30T12:00:00Z");
  let currentTime = baseNow;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let permissions: ReadonlyMap<string, readonly string[]> | undefined;
  const notice = new MemoryNotice();
  let logged: string[] = [];
  const userIds: string[] = [];
  const addresses: string[] = [];
  const challengeIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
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
      mail: { send: () => Promise.resolve() },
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

  function expectEmpty(answer: Answer, status: number): void {
    expect(answer.status).toBe(status);
    expect(answer.text).toBe("");
    expect(answer.cacheControl).toBe("no-store");
  }

  // The success answer: the set-up code, and nothing else, never cached.
  function expectCode(answer: Answer): string {
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    return opsSecondFactorResetResponse.parse(JSON.parse(answer.text)).code;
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

  // An operator with a live session, the given activated roles, and one user-verified passkey of
  // the ops host with sign_count 0 (or, with `legacy`, one with no rp_id).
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

  // The staff member a reset targets: an address, TOTP, a tenant session and every other factor.
  async function newTarget(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, baseNow);
    userIds.push(session.userId);
    for (const code of ["a", "b"]) {
      await direct`
        insert into identity.backup_codes (id, user_id, code_hash, created_at)
        values (${newId()}, ${session.userId}, ${Buffer.from(`${code}-${newId()}`)}, ${baseNow})
      `;
    }
    for (const rpId of [ADMIN_RP_ID, null, OPS_RP_ID]) {
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${session.userId}, ${Buffer.from(newId())}, ${Buffer.from(newId())}, 0,
          ${rpId}, false, ${baseNow}
        )
      `;
    }
    return { userId: session.userId, email };
  }

  async function snapshot(userId: string): Promise<Snapshot> {
    const totp = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.totp_credentials where user_id = ${userId}
    `;
    const backup = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.backup_codes where user_id = ${userId}
    `;
    const passkeys = await direct<{ rp_id: string | null }[]>`
      select rp_id from identity.passkey_credentials where user_id = ${userId}
    `;
    const sessions = await direct<{ kind: string; revoked_at: Date | null }[]>`
      select kind, revoked_at from identity.sessions where user_id = ${userId}
    `;
    const resetEvents = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.second_factor_events
      where user_id = ${userId} and event in ('reset_by_admin', 'reset_by_support')
    `;
    const operatorEvents = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.operator_events
      where target_user_id = ${userId} and action = 'second_factor_reset'
    `;
    const records = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.support_reset_records r
      join identity.operator_events e on e.id = r.operator_event_id
      where e.target_user_id = ${userId}
    `;
    return {
      totp: totp[0]?.n ?? 0,
      backup: backup[0]?.n ?? 0,
      passkeys: passkeys.map((row) => row.rp_id ?? "legacy").sort(),
      sessions: sessions
        .map((row) => `${row.kind}:${row.revoked_at === null ? "live" : "ended"}`)
        .sort(),
      resetEvents: resetEvents[0]?.n ?? 0,
      operatorEvents: operatorEvents[0]?.n ?? 0,
      records: records[0]?.n ?? 0,
    };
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

  // The options route, then the answer's challenge.
  async function begin(operator: Operator, list?: GateRoute[]): Promise<string> {
    const answer = await post(OPTIONS_PATH, { token: operator.token, routes: list });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const parsed = passkeyAuthenticateOptionsAnswer.parse(JSON.parse(answer.text));
    expect(parsed.rpId).toBe(OPS_RP_ID);
    const state = await challengeState(parsed.challenge);
    challengeIds.push(state.id);
    return parsed.challenge;
  }

  async function reset(
    operator: Operator,
    input: {
      email: string;
      ticketReference?: string;
      assertion: AssertionBody;
      origin?: string | null | undefined;
    },
  ): Promise<Answer> {
    return post(RESET_PATH, {
      token: operator.token,
      origin: input.origin,
      body: {
        email: input.email,
        ticketReference: input.ticketReference ?? TICKET,
        assertion: input.assertion,
      },
    });
  }

  // A reset with a challenge made just before and answered by the operator's own passkey.
  async function resetWithFreshCheck(
    operator: Operator,
    input: {
      email: string;
      ticketReference?: string;
      origin?: string | null;
    },
  ): Promise<Answer> {
    const challenge = await begin(operator);
    return reset(operator, { ...input, assertion: assertionFor(operator.credential, challenge) });
  }

  // A schema-valid assertion that no credential or challenge answers.
  function wrongAssertion(): AssertionBody {
    return {
      credentialId: b64(new Uint8Array(Buffer.from(newId()))),
      clientDataJSON: b64(new Uint8Array(Buffer.from(newId()))),
      authenticatorData: b64(new Uint8Array(Buffer.from(newId()))),
      signature: b64(new Uint8Array(Buffer.from(newId()))),
    };
  }

  async function dropSeam(): Promise<void> {
    await direct.unsafe(
      "drop trigger if exists test_revoke_security on identity.passkey_challenges",
    );
    await direct.unsafe("drop function if exists identity.test_revoke_security()");
  }

  // P7: an AFTER UPDATE trigger on the operator's challenge. The verify's challenge update fires
  // it, so the grant is revoked after step 4's check and before step 5's re-read.
  async function revokeDuringVerify(
    challenge: string,
    userId: string,
    roleKey: string,
  ): Promise<void> {
    const state = await challengeState(challenge);
    await dropSeam();
    await direct.unsafe(`
      create function identity.test_revoke_security() returns trigger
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
      create trigger test_revoke_security
      after update on identity.passkey_challenges
      for each row when (new.id = '${state.id}'::uuid and new.consumed_at is not null)
      execute function identity.test_revoke_security()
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
    routes = opsRoutes(depsWith());
  });

  beforeEach(() => {
    currentTime = baseNow;
    permissions = undefined;
    logged = [];
    notice.calls = [];
    notice.onSend = undefined;
  });

  afterEach(async () => {
    await dropSeam();
  });

  afterAll(async () => {
    // Other suites clear identity.users, and a row that refers to a user would block that.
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
      "setup_codes",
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
    await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
      challengeIds,
    ]);
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  describe("the options route", () => {
    it("pin 37: only platform_security gets a challenge; support and admin get 403 and no challenge row", async () => {
      // Every role holds the permission here, so only the role check can refuse the other two.
      permissions = new Map([
        ["platform_admin", ["ops.second_factor.reset"]],
        ["platform_support", ["ops.second_factor.reset"]],
        ["platform_security", ["ops.second_factor.reset"]],
      ]);
      const support = await newOperator("opt-support", ["platform_support"]);
      const admin = await newOperator("opt-admin", ["platform_admin"]);
      const before = await challengeRows();

      expectEmpty(await post(OPTIONS_PATH, { token: support.token }), 403);
      expectEmpty(await post(OPTIONS_PATH, { token: admin.token }), 403);
      expect(await challengeRows()).toBe(before);

      const security = await newOperator("opt-security", ["platform_security"]);
      await begin(security);
      expect(await challengeRows()).toBe(before + 1);
    });

    it("the default permissions hold ops.second_factor.reset for platform_security only", async () => {
      const support = await newOperator("opt-default-support", ["platform_support"]);
      const security = await newOperator("opt-default-security", ["platform_security"]);
      const before = await challengeRows();

      expectEmpty(await post(OPTIONS_PATH, { token: support.token }), 403);
      expect(await challengeRows()).toBe(before);
      await begin(security);
    });

    it("pin 36: the default permissions hold ops.second_factor.setup_code for platform_security only", () => {
      expect(DEFAULT_OPS_PERMISSIONS.get("platform_security")).toContain(
        "ops.second_factor.setup_code",
      );
      expect(DEFAULT_OPS_PERMISSIONS.get("platform_support") ?? []).not.toContain(
        "ops.second_factor.setup_code",
      );
      expect(DEFAULT_OPS_PERMISSIONS.get("platform_admin") ?? []).not.toContain(
        "ops.second_factor.setup_code",
      );
      for (const [role, perms] of DEFAULT_OPS_PERMISSIONS.entries()) {
        if (role !== "platform_security") {
          expect(perms, role).not.toContain("ops.second_factor.setup_code");
        }
      }
    });

    it("a platform_security operator whose permission map lacks the permission gets 403", async () => {
      permissions = new Map([["platform_security", ["ops.directory.view"]]]);
      const security = await newOperator("opt-noperm", ["platform_security"]);
      const before = await challengeRows();

      expectEmpty(await post(OPTIONS_PATH, { token: security.token }), 403);
      expect(await challengeRows()).toBe(before);
    });

    it("answers 401 with no cookie, a malformed cookie, an unknown token or an ended grant", async () => {
      const before = await challengeRows();
      expectEmpty(await post(OPTIONS_PATH), 401);
      expectEmpty(await post(OPTIONS_PATH, { rawCookie: `${COOKIE}=not a token!` }), 401);
      expectEmpty(await post(OPTIONS_PATH, { token: b64(new Uint8Array(32)) }), 401);

      const gone = await newOperator("opt-gone", ["platform_security"]);
      await direct`
        update identity.operator_grants set revoked_at = now() where user_id = ${gone.userId}
      `;
      expectEmpty(await post(OPTIONS_PATH, { token: gone.token }), 401);
      expect(await challengeRows()).toBe(before);
    });

    it("pin 66b: a wrong or missing Origin is refused and no challenge row is made", async () => {
      const security = await newOperator("opt-origin", ["platform_security"]);
      const before = await challengeRows();

      expectEmpty(
        await post(OPTIONS_PATH, { token: security.token, origin: "https://evil.example.test" }),
        403,
      );
      expectEmpty(await post(OPTIONS_PATH, { token: security.token, origin: null }), 403);
      expect(await challengeRows()).toBe(before);
    });

    it("makes a challenge for this operator on the ops host, user verification required, five minutes", async () => {
      const security = await newOperator("opt-shape", ["platform_security"]);
      const answer = await post(OPTIONS_PATH, { token: security.token });
      expect(answer.status).toBe(200);
      const parsed = passkeyAuthenticateOptionsAnswer.parse(JSON.parse(answer.text));
      expect(parsed.rpId).toBe(OPS_RP_ID);
      expect(parsed.userVerification).toBe("required");

      const rows = await direct<
        { user_id: string; kind: string; rp_id: string; user_verification: string; ttl: number }[]
      >`
        select user_id, kind, rp_id, user_verification,
               extract(epoch from (expires_at - ${baseNow}::timestamptz))::int as ttl
        from identity.passkey_challenges
        where challenge = ${Buffer.from(bytesFrom(parsed.challenge))}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.user_id).toBe(security.userId);
      expect(rows[0]?.kind).toBe("authenticate");
      expect(rows[0]?.rp_id).toBe(OPS_RP_ID);
      expect(rows[0]?.user_verification).toBe("required");
      expect(rows[0]?.ttl).toBe(300);
    });
  });

  describe("the reset route: who may call it, the body, and the order of checks", () => {
    it("answers 401 with no cookie, a malformed cookie or an unknown token, before reading the body", async () => {
      expectEmpty(await post(RESET_PATH, { body: { nonsense: true } }), 401);
      expectEmpty(
        await post(RESET_PATH, { rawCookie: `${COOKIE}=not a token!`, body: { nonsense: true } }),
        401,
      );
      expectEmpty(await post(RESET_PATH, { token: b64(new Uint8Array(32)), body: {} }), 401);
    });

    it("answers 403 to platform_support and platform_admin before the body or any passkey check", async () => {
      permissions = new Map([
        ["platform_admin", ["ops.second_factor.reset"]],
        ["platform_support", ["ops.second_factor.reset"]],
        ["platform_security", ["ops.second_factor.reset"]],
      ]);
      const target = await newTarget("rst-roles");
      const before = await snapshot(target.userId);
      for (const roleKey of ["platform_support", "platform_admin"]) {
        const operator = await newOperator(`rst-${roleKey}`, [roleKey]);
        // A valid body and a body that is nonsense are both refused alike, at the role step.
        expectEmpty(
          await reset(operator, { email: target.email, assertion: wrongAssertion() }),
          403,
        );
        expectEmpty(await post(RESET_PATH, { token: operator.token, body: { nonsense: 1 } }), 403);
      }
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("answers 400 for a bad ticket reference, a malformed address and a body the schema refuses, before any passkey check", async () => {
      const operator = await newOperator("rst-body", ["platform_security"]);
      const target = await newTarget("rst-body-target");
      const before = await snapshot(target.userId);
      const challenge = await begin(operator);
      const assertion = assertionFor(operator.credential, challenge);
      const bodies: unknown[] = [
        { email: target.email, ticketReference: "ab", assertion },
        { email: target.email, ticketReference: "has space", assertion },
        { email: target.email, ticketReference: "x".repeat(33), assertion },
        { email: target.email, ticketReference: "TICKET-1\n", assertion },
        { email: "not-an-address", ticketReference: TICKET, assertion },
        { email: "x".repeat(250) + "@users.example.test", ticketReference: TICKET, assertion },
        { email: "", ticketReference: TICKET, assertion },
        { email: target.email, ticketReference: TICKET },
        { email: target.email, ticketReference: TICKET, assertion, extra: 1 },
        { email: target.email, ticketReference: TICKET, assertion: { credentialId: "x" } },
      ];
      for (const body of bodies) {
        expectEmpty(await post(RESET_PATH, { token: operator.token, body }), 400);
      }
      // The passkey was never checked: the challenge is unspent.
      expect((await challengeState(challenge)).consumed).toBe(false);
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 66: a wrong or missing Origin on an otherwise valid reset is refused and P is unchanged", async () => {
      const operator = await newOperator("rst-origin", ["platform_security"]);
      const target = await newTarget("rst-origin-target");
      const before = await snapshot(target.userId);

      expectEmpty(
        await resetWithFreshCheck(operator, {
          email: target.email,
          origin: "https://evil.example.test",
        }),
        403,
      );
      expectEmpty(await resetWithFreshCheck(operator, { email: target.email, origin: null }), 403);
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 38: operator A's challenge answered with operator B's passkey is 403 fresh_required", async () => {
      const operatorA = await newOperator("rst-bind-a", ["platform_security"]);
      const operatorB = await newOperator("rst-bind-b", ["platform_security"]);
      const target = await newTarget("rst-bind-target");
      const before = await snapshot(target.userId);

      const challenge = await begin(operatorA);
      const answer = await reset(operatorA, {
        email: target.email,
        assertion: assertionFor(operatorB.credential, challenge),
      });
      expectError(answer, 403, "fresh_required");
      expect(await snapshot(target.userId)).toEqual(before);
      // The check did not spend A's challenge either.
      expect((await challengeState(challenge)).consumed).toBe(false);

      // B's own challenge answered by B's passkey, sent on A's session, is refused as well.
      const challengeB = await begin(operatorB);
      expectError(
        await reset(operatorA, {
          email: target.email,
          assertion: assertionFor(operatorB.credential, challengeB),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 65: a credential with no rp_id is not accepted on the ops verify", async () => {
      const operator = await newOperator("rst-legacy", ["platform_security"], { legacy: true });
      const target = await newTarget("rst-legacy-target");
      const before = await snapshot(target.userId);

      const answer = await resetWithFreshCheck(operator, { email: target.email });
      expectError(answer, 403, "fresh_required");
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 71: a credential stored as not user-verified is refused even for a good user-verified assertion, and nothing changes", async () => {
      const operator = await newOperator("rst-uv-stored", ["platform_security"]);
      const target = await newTarget("rst-uv-stored-target");
      await direct`
        update identity.passkey_credentials set user_verified = false where user_id = ${operator.userId}
      `;
      const before = await snapshot(target.userId);

      const challenge = await begin(operator);
      expectError(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, challenge),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);
      expect((await challengeState(challenge)).consumed).toBe(false);
      expect(notice.calls).toEqual([]);
    });

    it("pin 72: an assertion whose authenticator data has the user-verified flag clear is refused, even when the challenge does not ask for it, and nothing changes", async () => {
      const operator = await newOperator("rst-uv-flag", ["platform_security"]);
      const target = await newTarget("rst-uv-flag-target");
      const before = await snapshot(target.userId);
      const userPresentOnly = { flags: 0x01 };

      // The challenge asks for user verification: refused (the challenge's own check).
      const required = await begin(operator);
      expectError(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, required, userPresentOnly),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);

      // The challenge row is made weaker by hand, so only the route's own flag requirement refuses.
      const preferred = await begin(operator);
      await direct`
        update identity.passkey_challenges set user_verification = 'preferred'
        where challenge = ${Buffer.from(bytesFrom(preferred))}
      `;
      expectError(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, preferred, userPresentOnly),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);
      expect((await challengeState(preferred)).consumed).toBe(false);
      expect(notice.calls).toEqual([]);
    });

    it("a schema-valid but malformed assertion is 403 fresh_required, not 500, and nothing changes", async () => {
      const operator = await newOperator("rst-malformed", ["platform_security"]);
      const target = await newTarget("rst-malformed-target");
      const before = await snapshot(target.userId);
      const challenge = await begin(operator);
      const good = assertionFor(operator.credential, challenge);
      const random = (length: number): string => b64(new Uint8Array(Buffer.alloc(length, 0xa7)));
      const clientDataOf = (value: unknown): string =>
        b64(new TextEncoder().encode(JSON.stringify(value)));

      const variants: Record<string, AssertionBody> = {
        "random authenticator data and signature of the right shape": {
          ...good,
          authenticatorData: random(37),
          signature: random(64),
        },
        "valid authenticator data, a random signature": { ...good, signature: random(64) },
        "valid authenticator data, a one-byte signature": { ...good, signature: random(1) },
        "a one-byte authenticator data": { ...good, authenticatorData: random(1) },
        "client data that is not JSON": { ...good, clientDataJSON: random(40) },
        "client data whose challenge is not base64url": {
          ...good,
          clientDataJSON: clientDataOf({
            type: "webauthn.get",
            challenge: "!!!",
            origin: OPS_ORIGIN,
          }),
        },
        "client data with the wrong shape": { ...good, clientDataJSON: clientDataOf([1, 2, 3]) },
      };
      for (const [name, assertion] of Object.entries(variants)) {
        const answer = await reset(operator, { email: target.email, assertion });
        expectError(answer, 403, "fresh_required");
        expect(await snapshot(target.userId), name).toEqual(before);
        expect((await challengeState(challenge)).consumed, name).toBe(false);
      }
      expect(notice.calls).toEqual([]);
    });

    it("pin 39: an unknown address with a schema-valid wrong assertion answers 403 fresh_required, as a known one does", async () => {
      const operator = await newOperator("rst-order", ["platform_security"]);
      const target = await newTarget("rst-order-target");
      const before = await snapshot(target.userId);

      const unknown = await reset(operator, {
        email: `nobody-${newId().slice(-8)}@users.example.test`,
        assertion: wrongAssertion(),
      });
      const known = await reset(operator, { email: target.email, assertion: wrongAssertion() });
      expectError(unknown, 403, "fresh_required");
      expectError(known, 403, "fresh_required");
      expect(unknown.text).toBe(known.text);
      expect(unknown.status).toBe(known.status);
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("a stale challenge (made more than five minutes earlier) is 403 fresh_required", async () => {
      const operator = await newOperator("rst-stale", ["platform_security"]);
      const target = await newTarget("rst-stale-target");
      const before = await snapshot(target.userId);

      const challenge = await begin(operator);
      currentTime = new Date(baseNow.getTime() + 6 * 60_000);
      expectError(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, challenge),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("an assertion signed over a challenge that was never made is 403 fresh_required", async () => {
      const operator = await newOperator("rst-nochallenge", ["platform_security"]);
      const target = await newTarget("rst-nochallenge-target");
      const before = await snapshot(target.userId);

      expectError(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, b64(new Uint8Array(32))),
        }),
        403,
        "fresh_required",
      );
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 64: a platform_security role revoked during the passkey check gives 403 and P is unchanged", async () => {
      // A second grant keeps the session valid, so only the role re-read (step 5) can refuse.
      const operator = await newOperator("rst-revoked", ["platform_security", "platform_support"]);
      const target = await newTarget("rst-revoked-target");
      const before = await snapshot(target.userId);

      const challenge = await begin(operator);
      await revokeDuringVerify(challenge, operator.userId, "platform_security");
      const answer = await reset(operator, {
        email: target.email,
        assertion: assertionFor(operator.credential, challenge),
      });
      expectEmpty(answer, 403);
      expect(await snapshot(target.userId)).toEqual(before);
      // The role really was revoked between the two reads.
      const grants = await direct<{ role_key: string }[]>`
        select role_key from identity.operator_grants
        where user_id = ${operator.userId} and revoked_at is null
      `;
      expect(grants.map((row) => row.role_key)).toEqual(["platform_support"]);
    });

    it("no operator grant left when the assertion is checked gives 401 (P8), and P is unchanged", async () => {
      const operator = await newOperator("rst-revoked-all", ["platform_security"]);
      const target = await newTarget("rst-revoked-all-target");
      const before = await snapshot(target.userId);

      const challenge = await begin(operator);
      await revokeDuringVerify(challenge, operator.userId, "platform_security");
      expectEmpty(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, challenge),
        }),
        401,
      );
      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("a grant revoked between the options and the reset gives 401 at the session step", async () => {
      const operator = await newOperator("rst-revoked-early", ["platform_security"]);
      const target = await newTarget("rst-revoked-early-target");
      const before = await snapshot(target.userId);

      const challenge = await begin(operator);
      await direct`
        update identity.operator_grants set revoked_at = now() where user_id = ${operator.userId}
      `;
      expectEmpty(
        await reset(operator, {
          email: target.email,
          assertion: assertionFor(operator.credential, challenge),
        }),
        401,
      );
      expect(await snapshot(target.userId)).toEqual(before);
    });
  });

  describe("the reset route: address, self and operator targets", () => {
    it("an address with no account is 404 with an empty body after a valid passkey check", async () => {
      const operator = await newOperator("rst-404", ["platform_security"]);
      const answer = await resetWithFreshCheck(operator, {
        email: `nobody-${newId().slice(-8)}@users.example.test`,
      });
      expectEmpty(answer, 404);
      expect(logged.join("\n")).not.toContain("nobody-");
    });

    it("the operator's own account is 422 self_reset and nothing is written", async () => {
      const operator = await newOperator("rst-self", ["platform_security"]);
      const answer = await resetWithFreshCheck(operator, { email: operator.email.toUpperCase() });
      expectError(answer, 422, "self_reset");
      const after = await snapshot(operator.userId);
      expect(after.operatorEvents).toBe(0);
      expect(after.resetEvents).toBe(0);
    });

    it("pin 67: a person with a live operator grant is 422 operator_target and no operator event is written", async () => {
      const operator = await newOperator("rst-optarget", ["platform_security"]);
      const live = await newTarget("rst-live-target");
      await insertGrant(live.userId, "platform_support", "activated");
      const open = await newTarget("rst-open-target");
      await insertGrant(open.userId, "platform_support", "open");
      const liveBefore = await snapshot(live.userId);
      const openBefore = await snapshot(open.userId);

      expectError(
        await resetWithFreshCheck(operator, { email: live.email }),
        422,
        "operator_target",
      );
      expectError(
        await resetWithFreshCheck(operator, { email: open.email }),
        422,
        "operator_target",
      );

      expect(await snapshot(live.userId)).toEqual(liveBefore);
      expect(await snapshot(open.userId)).toEqual(openBefore);
      expect((await snapshot(live.userId)).operatorEvents).toBe(0);
      expect((await snapshot(open.userId)).operatorEvents).toBe(0);
    });
  });

  describe("the reset route: a passkey check that passes", () => {
    it("pin 63: the challenge is spent by the reset, and the same assertion again is 403 fresh_required", async () => {
      const operator = await newOperator("rst-single", ["platform_security"]);
      const target = await newTarget("rst-single-target");

      const challenge = await begin(operator);
      const assertion = assertionFor(operator.credential, challenge);
      expect((await challengeState(challenge)).consumed).toBe(false);

      expectCode(await reset(operator, { email: target.email, assertion }));
      expect((await challengeState(challenge)).consumed).toBe(true);

      expectError(await reset(operator, { email: target.email, assertion }), 403, "fresh_required");
    });

    it("operator A's challenge with A's own passkey succeeds with a code, and the credential's counter stays 0", async () => {
      const operator = await newOperator("rst-ok", ["platform_security"]);
      const target = await newTarget("rst-ok-target");
      const before = await snapshot(target.userId);
      expect(before.totp).toBe(1);
      expect(before.backup).toBeGreaterThan(0);

      const answer = await resetWithFreshCheck(operator, {
        email: ` ${target.email.toUpperCase()} `,
      });
      expectCode(answer);

      const after = await snapshot(target.userId);
      expect(after.totp).toBe(0);
      expect(after.backup).toBe(0);
      // Only the ops passkey of the person survives (D4).
      expect(after.passkeys).toEqual([OPS_RP_ID]);
      expect(after.sessions.filter((entry) => entry.endsWith(":live"))).toEqual([]);
      expect(after.resetEvents).toBe(1);
      expect(after.operatorEvents).toBe(1);
      expect(after.records).toBe(1);

      const counts = await direct<{ sign_count: string }[]>`
        select sign_count from identity.passkey_credentials
        where user_id = ${operator.userId}
      `;
      expect(counts.map((row) => Number(row.sign_count))).toEqual([0]);

      const [event] = await direct<
        { user_id: string; ticket_reference: string; target_user_id: string }[]
      >`
        select user_id, ticket_reference, target_user_id from identity.operator_events
        where target_user_id = ${target.userId} and action = 'second_factor_reset'
      `;
      expect(event).toEqual({
        user_id: operator.userId,
        ticket_reference: TICKET,
        target_user_id: target.userId,
      });
      expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_support" }]);
      // No answer or log carries the address or the ticket reference.
      for (const line of logged) {
        expect(line).not.toContain(target.email);
        expect(line).not.toContain(TICKET);
      }
    });

    it("fails closed with 500 and changes nothing when the admin origin or the notice sender is missing", async () => {
      const operator = await newOperator("rst-config", ["platform_security"]);
      const target = await newTarget("rst-config-target");
      const before = await snapshot(target.userId);

      for (const overrides of [
        { adminOrigin: undefined },
        { notice: undefined },
      ] satisfies Partial<OpsDeps>[]) {
        const variant = opsRoutes(depsWith(overrides));
        const challenge = await begin(operator, variant);
        const answer = await post(RESET_PATH, {
          token: operator.token,
          routes: variant,
          body: {
            email: target.email,
            ticketReference: TICKET,
            assertion: assertionFor(operator.credential, challenge),
          },
        });
        expectEmpty(answer, 500);
        expect(await snapshot(target.userId)).toEqual(before);
      }
    });
  });

  describe("the success path and the answer bodies", () => {
    type Scope = { orgId: string; communityId: string };
    type SupportAudit = {
      action: string;
      purpose: string;
      actor_kind: string;
      actor_id: string | null;
      target_ids: string[];
      request_id: string | null;
    };
    type Grant = { id: string; role_key: string };
    type FixtureTarget = {
      userId: string;
      email: string;
      adminGrants: [string, string];
      staffGrants: [string, string];
    };

    const orgX = newId();
    const orgY = newId();
    const communityX = newId();
    const communityY = newId();
    const scopeX: Scope = { orgId: orgX, communityId: communityX };
    const scopeY: Scope = { orgId: orgY, communityId: communityY };
    const STARTED = "access.second_factor.reset_started_by_support";
    const REVOKED = "access.role.revoked_by_support";
    let otherQ: { userId: string; adminGrantId: string };

    // A membership and a grant for `userId`, written as the owner of the tables (migrator), as the
    // migration tests do, so no organisation owner is needed in the fixture.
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

    // Person P: TOTP, an admin-rp passkey, a legacy passkey, an ops-rp passkey, backup codes and a
    // tenant session (newTarget), an operator and an enrolment session, and in each of two
    // organisations a membership with a community_admin and a staff grant.
    async function newFixtureTarget(label: string): Promise<FixtureTarget> {
      const target = await newTarget(label);
      await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now: baseNow,
        kind: "operator",
        absoluteExpiresAt: new Date(baseNow.getTime() + 3_600_000),
      });
      await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now: baseNow,
        kind: "enrolment",
      });
      const adminGrants: string[] = [];
      const staffGrants: string[] = [];
      for (const scope of [scopeX, scopeY]) {
        await addMembership(scope, target.userId);
        adminGrants.push(await addGrant(scope, target.userId, "community_admin"));
        staffGrants.push(await addGrant(scope, target.userId, "staff"));
      }
      return {
        ...target,
        adminGrants: [adminGrants[0] ?? "", adminGrants[1] ?? ""],
        staffGrants: [staffGrants[0] ?? "", staffGrants[1] ?? ""],
      };
    }

    async function supportAudit(scope: Scope, userId: string): Promise<SupportAudit[]> {
      const rows = await withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<SupportAudit[]>`
            select action, purpose, actor_kind, actor_id::text as actor_id,
                   target_ids::text[] as target_ids, request_id::text as request_id
            from app.audit_events
            where action in (${STARTED}, ${REVOKED})
            order by seq
          `,
      );
      return rows.filter((row) => row.target_ids.includes(userId));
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

    async function operatorSessions(
      userId: string,
    ): Promise<{ id: string; kind: string; revoked_at: Date | null }[]> {
      return direct<{ id: string; kind: string; revoked_at: Date | null }[]>`
        select id::text as id, kind, revoked_at from identity.sessions
        where user_id = ${userId} and kind in ('operator', 'enrolment')
        order by kind, id
      `;
    }

    async function liveTenantSessions(userId: string): Promise<number> {
      const rows = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.sessions
        where user_id = ${userId} and kind in ('tenant', 'second_factor') and revoked_at is null
      `;
      return rows[0]?.n ?? 0;
    }

    async function supportResetEvents(
      userId: string,
    ): Promise<
      { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
    > {
      return direct<
        { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
      >`
        select event, actor_user_id::text as actor_user_id,
               operator_event_id::text as operator_event_id
        from identity.second_factor_events
        where user_id = ${userId} and event = 'reset_by_support'
      `;
    }

    beforeAll(async () => {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgX}::uuid, ${`or-org-x-${newId().slice(-8)}`}, 'au', 'implicit'),
            (${orgY}::uuid, ${`or-org-y-${newId().slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityX}::uuid, ${orgX}::uuid, ${`or-com-x-${newId().slice(-8)}`}, 'au'),
            (${communityY}::uuid, ${orgY}::uuid, ${`or-com-y-${newId().slice(-8)}`}, 'au')
        `;
      });
      // Q: another user with a community_admin grant in organisation X, which a reset of P keeps.
      const email = `other-q-${newId().slice(-8)}@users.example.test`;
      addresses.push(email);
      const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
      userIds.push(userId);
      await addMembership(scopeX, userId);
      otherQ = { userId, adminGrantId: await addGrant(scopeX, userId, "community_admin") };
    });

    it("writes every row S1 to S3 write, removes only P's community_admin grants, and keeps what it must", async () => {
      const operator = await newOperator("ok-operator", ["platform_security"]);
      const target = await newFixtureTarget("ok-target");

      const before = await snapshot(target.userId);
      expect(before.passkeys).toEqual([ADMIN_RP_ID, OPS_RP_ID, "legacy"].sort());
      expect(await liveTenantSessions(target.userId)).toBeGreaterThan(0);
      const operatorSessionsBefore = await operatorSessions(target.userId);
      expect(operatorSessionsBefore.map((row) => row.kind)).toEqual(["enrolment", "operator"]);
      expect(await grantsOf(scopeX, target.userId)).toHaveLength(2);
      expect(await grantsOf(scopeY, target.userId)).toHaveLength(2);

      // The notice is sent after the commit: what S1 to S3 wrote is already visible to a reader.
      const seenAtSend: { events: number; liveSessions: number }[] = [];
      notice.onSend = async () => {
        seenAtSend.push({
          events: (await supportResetEvents(target.userId)).length,
          liveSessions: await liveTenantSessions(target.userId),
        });
      };

      const answer = await resetWithFreshCheck(operator, { email: target.email });
      expectCode(answer);

      // S1: one operator event, naming the operator, P and the ticket reference.
      const events = await direct<
        { id: string; action: string; user_id: string; target_user_id: string; ticket: string }[]
      >`
        select id::text as id, action, user_id::text as user_id,
               target_user_id::text as target_user_id, ticket_reference as ticket
        from identity.operator_events
        where target_user_id = ${target.userId}
      `;
      expect(events).toHaveLength(1);
      const eventId = events[0]?.id ?? "";
      expect(events[0]).toEqual({
        id: eventId,
        action: "second_factor_reset",
        user_id: operator.userId,
        target_user_id: target.userId,
        ticket: TICKET,
      });

      // S2: one recorded-event row for that event.
      const records = await direct<{ operator_event_id: string }[]>`
        select operator_event_id::text as operator_event_id
        from identity.support_reset_records where operator_event_id = ${eventId}
      `;
      expect(records).toEqual([{ operator_event_id: eventId }]);

      // S2: in each organisation, one started row (actor kind support, actor the operator, targets
      // P and the event, the request's id) and one removal row per community_admin grant.
      const adminGrantByScope: [Scope, string][] = [
        [scopeX, target.adminGrants[0]],
        [scopeY, target.adminGrants[1]],
      ];
      for (const [scope, grantId] of adminGrantByScope) {
        expect(await supportAudit(scope, target.userId)).toEqual([
          {
            action: STARTED,
            purpose: STARTED,
            actor_kind: "support",
            actor_id: operator.userId,
            target_ids: [target.userId, eventId],
            request_id: REQUEST_ID,
          },
          {
            action: REVOKED,
            purpose: REVOKED,
            actor_kind: "support",
            actor_id: operator.userId,
            target_ids: [grantId, target.userId, eventId],
            request_id: REQUEST_ID,
          },
        ]);
      }

      // O6: P's community_admin grants are gone and their staff grants stay, in both organisations.
      const staffByScope: [Scope, string][] = [
        [scopeX, target.staffGrants[0]],
        [scopeY, target.staffGrants[1]],
      ];
      for (const [scope, staffId] of staffByScope) {
        expect(await grantsOf(scope, target.userId)).toEqual([{ id: staffId, role_key: "staff" }]);
      }
      // Q's grant is still there, and Q has no support row.
      expect(await grantsOf(scopeX, otherQ.userId)).toEqual([
        { id: otherQ.adminGrantId, role_key: "community_admin" },
      ]);
      expect(await supportAudit(scopeX, otherQ.userId)).toEqual([]);

      // S3: one reset_by_support row naming the operator and the operator event.
      expect(await supportResetEvents(target.userId)).toEqual([
        { event: "reset_by_support", actor_user_id: operator.userId, operator_event_id: eventId },
      ]);

      // S3: tenant factors and tenant sessions are gone; the ops passkey, the operator session and
      // the enrolment session are untouched (spec test 12, support part).
      const after = await snapshot(target.userId);
      expect(after.totp).toBe(0);
      expect(after.backup).toBe(0);
      expect(after.passkeys).toEqual([OPS_RP_ID]);
      expect(await liveTenantSessions(target.userId)).toBe(0);
      expect(await operatorSessions(target.userId)).toEqual(operatorSessionsBefore);
      for (const row of await operatorSessions(target.userId)) {
        expect(row.revoked_at).toBeNull();
      }

      // The notice went out once, to P, and only after S3 had committed.
      expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_support" }]);
      expect(seenAtSend).toEqual([{ events: 1, liveSessions: 0 }]);
    });

    it("answers each status with the body the spec fixes, no-store, and nothing about P or the organisations", async () => {
      const operator = await newOperator("body-operator", ["platform_security"]);
      const supportOnly = await newOperator("body-support", ["platform_support"]);
      const target = await newFixtureTarget("body-target");
      const operatorTarget = await newFixtureTarget("body-optarget");
      await insertGrant(operatorTarget.userId, "platform_support", "activated");
      const unknown = `nobody-${newId().slice(-8)}@users.example.test`;

      const noNotice = opsRoutes(depsWith({ notice: undefined }));
      const noNoticeChallenge = await begin(operator, noNotice);

      type Case = { name: string; answer: Answer; status: number; error?: string };
      const cases: Case[] = [];
      const add = async (
        name: string,
        status: number,
        run: () => Promise<Answer>,
        error?: string,
      ): Promise<void> => {
        const answer = await run();
        cases.push({ name, answer, status, ...(error === undefined ? {} : { error }) });
      };

      await add("401 no cookie", 401, () => post(RESET_PATH, { body: {} }));
      await add("403 plain", 403, () =>
        reset(supportOnly, { email: target.email, assertion: wrongAssertion() }),
      );
      await add("400 ticket", 400, () =>
        resetWithFreshCheck(operator, { email: target.email, ticketReference: "ab" }),
      );
      await add(
        "403 fresh_required",
        403,
        () => reset(operator, { email: target.email, assertion: wrongAssertion() }),
        "fresh_required",
      );
      await add("404", 404, () => resetWithFreshCheck(operator, { email: unknown }));
      await add(
        "422 self_reset",
        422,
        () => resetWithFreshCheck(operator, { email: operator.email }),
        "self_reset",
      );
      await add(
        "422 operator_target",
        422,
        () => resetWithFreshCheck(operator, { email: operatorTarget.email }),
        "operator_target",
      );
      await add("500", 500, () =>
        post(RESET_PATH, {
          token: operator.token,
          routes: noNotice,
          body: {
            email: target.email,
            ticketReference: TICKET,
            assertion: assertionFor(operator.credential, noNoticeChallenge),
          },
        }),
      );
      await add("200", 200, () => resetWithFreshCheck(operator, { email: target.email }));

      const hidden = [
        target.email,
        operatorTarget.email,
        unknown,
        TICKET,
        target.userId,
        operatorTarget.userId,
        orgX,
        orgY,
        communityX,
        communityY,
      ];
      for (const item of cases) {
        expect(item.answer.status, item.name).toBe(item.status);
        expect(item.answer.cacheControl, item.name).toBe("no-store");
        if (item.status === 200) {
          expect(Object.keys(JSON.parse(item.answer.text) as object), item.name).toEqual(["code"]);
        } else {
          expect(item.answer.text, item.name).toBe(
            item.error === undefined ? "" : JSON.stringify({ error: item.error }),
          );
        }
        // No answer, header or log line carries the address, the ticket, an id or a count.
        for (const value of hidden) {
          expect(item.answer.text, item.name).not.toContain(value);
          expect(item.answer.headers, item.name).not.toContain(value);
        }
      }
      const issued = cases.find((item) => item.status === 200);
      const code = (JSON.parse(issued?.answer.text ?? "{}") as { code: string }).code;
      for (const value of [...hidden, code, code.replaceAll("-", "")]) {
        expect(logged.join("\n")).not.toContain(value);
      }
    });

    it("a leftover passkey on another site is 409 other_passkey_remains: no operator event, grants and factors unchanged", async () => {
      const operator = await newOperator("rst-left-op", ["platform_security"]);
      const target = await newFixtureTarget("rst-left-target");
      await direct`
        update identity.passkey_credentials
        set user_verified = true
        where user_id = ${target.userId} and rp_id = ${OPS_RP_ID}
      `;
      const before = await snapshot(target.userId);
      const grantsBefore = [
        await grantsOf(scopeX, target.userId),
        await grantsOf(scopeY, target.userId),
      ];

      expectError(
        await resetWithFreshCheck(operator, { email: target.email }),
        409,
        "other_passkey_remains",
      );

      expect(await snapshot(target.userId)).toEqual(before);
      expect([
        await grantsOf(scopeX, target.userId),
        await grantsOf(scopeY, target.userId),
      ]).toEqual(grantsBefore);
      const marked = await direct<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${target.userId}
      `;
      expect(marked[0]?.setup_code_required_at).toBeNull();
      expect(notice.calls).toEqual([]);
      expect(logged).toEqual([]);
    });
  });

  describe("the support reset marks the person and gives a code", () => {
    const AUTH_HOSTNAME = "auth.au.example.test";

    class MemoryOtpMail implements OtpMail {
      lastCode = "";
      send(input: { to: string; code: string }): Promise<void> {
        this.lastCode = input.code;
        return Promise.resolve();
      }
    }

    async function callAuth(
      authList: GateRoute[],
      pattern: string,
      body: unknown,
      token?: string,
    ): Promise<{ status: number; text: string }> {
      const route = authList.find((r) => r.method === "POST" && r.pattern === pattern);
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

    async function setupCodeRequiredAt(userId: string): Promise<Date | null | undefined> {
      const rows = await direct<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      return rows[0]?.setup_code_required_at;
    }

    let otpMail: MemoryOtpMail;

    function allAuthRoutes(): GateRoute[] {
      const authD = {
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail: otpMail,
        notice,
        now: () => currentTime,
        authHostname: AUTH_HOSTNAME,
        adminOrigin: ADMIN_ORIGIN,
        log: () => undefined,
      };
      return [...authRoutes(authD), ...secondFactorRoutes(authD)];
    }

    async function emailSignIn(
      email: string,
    ): Promise<{ accessToken: string; setupCodeRequired: boolean }> {
      otpMail = new MemoryOtpMail();
      await callAuth(allAuthRoutes(), "/v1/auth/email-otp/start", { email });
      const verified = await callAuth(allAuthRoutes(), "/v1/auth/email-otp/verify", {
        email,
        code: otpMail.lastCode,
      });
      expect(verified.status).toBe(200);
      return verifyEmailOtpAnswer.parse(JSON.parse(verified.text));
    }

    function totpStart(token: string): Promise<{ status: number; text: string }> {
      return callAuth(allAuthRoutes(), "/v1/auth/second-factor/totp/start", {}, token);
    }

    function enterCode(token: string, code: string): Promise<{ status: number; text: string }> {
      return callAuth(allAuthRoutes(), "/v1/auth/second-factor/setup-code", { code }, token);
    }

    it("marks with no option in the body; the code opens set-up once, and without it set-up is refused", async () => {
      const operator = await newOperator("rst-mark-op", ["platform_security"]);
      const target = await newTarget("rst-mark-target");

      const code = expectCode(await resetWithFreshCheck(operator, { email: target.email }));
      expect(await setupCodeRequiredAt(target.userId)).not.toBeNull();
      expect(logged).toEqual([]);
      expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_support" }]);

      const after = await snapshot(target.userId);
      expect(after.totp).toBe(0);
      expect(after.backup).toBe(0);
      expect(after.passkeys).toEqual([OPS_RP_ID]);
      expect(after.resetEvents).toBe(1);

      const session = await emailSignIn(target.email);
      expect(session.setupCodeRequired).toBe(true);
      const refused = await totpStart(session.accessToken);
      expect(refused.status).toBe(403);
      expect(refused.text).toBe("");
      expect((await snapshot(target.userId)).totp).toBe(0);

      expect((await enterCode(session.accessToken, code)).status).toBe(204);
      const started = await totpStart(session.accessToken);
      expect(started.status).toBe(200);
      const secret = (JSON.parse(started.text) as { secret: string }).secret;
      const confirmed = await callAuth(
        allAuthRoutes(),
        "/v1/auth/second-factor/totp/confirm",
        { code: generateTotpCode(secret, currentTime) },
        session.accessToken,
      );
      expect(confirmed.status).toBe(200);

      // Once: the mark is gone with the set-up, and the code with it.
      expect(await setupCodeRequiredAt(target.userId)).toBeNull();
      const codes = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.setup_codes where user_id = ${target.userId}
      `;
      expect(codes[0]?.n).toBe(0);
    });

    it("a body that still carries markForSetupCode is 400 before the passkey check, and changes nothing", async () => {
      const operator = await newOperator("rst-oldbody-op", ["platform_security"]);
      const target = await newTarget("rst-oldbody-target");
      const before = await snapshot(target.userId);

      for (const markForSetupCode of [true, false]) {
        const challenge = await begin(operator);
        expectEmpty(
          await post(RESET_PATH, {
            token: operator.token,
            body: {
              email: target.email,
              ticketReference: TICKET,
              assertion: assertionFor(operator.credential, challenge),
              markForSetupCode,
            },
          }),
          400,
        );
        expect((await challengeState(challenge)).consumed).toBe(false);
      }
      expect(await snapshot(target.userId)).toEqual(before);
    });
  });
});
