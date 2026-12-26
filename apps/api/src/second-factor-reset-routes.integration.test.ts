import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  claimSupportHandoff,
  startEmailOtp,
  startSupportSession,
  verifyEmailOtp,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { catalogue } from "@community-hub/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import {
  createSession,
  createSessionWithoutRecord,
} from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes, type AccessDeps } from "./access-routes.js";
import { authRoutes, type AuthDeps } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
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

const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const OPS_RP_ID = "ops.au.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const RESET_PATH = "/v1/access/second-factor/reset";
const RESET_PURPOSE = "access.second_factor.reset";
const ISSUE_PATH = "/v1/access/users/setup-code";
const CODE_SHAPE = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;
const DENIED = "access.permission.denied";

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

type Scope = { orgId: string; communityId: string };

// A well formed "none" attestation of a new user-verified passkey on the admin's rp_id, so passkey
// finish is refused for the session's sake and not for the shape of the answer.
function passkeyAttestation(challenge: Uint8Array): {
  clientDataJSON: string;
  attestationObject: string;
} {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
    format: "jwk",
  });
  const coseKey = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  const credentialId = Buffer.from(newId());
  const authData = Buffer.concat([
    createHash("sha256").update(ADMIN_RP_ID).digest(),
    Buffer.from([0x45, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, credentialId.length]),
    credentialId,
    coseKey,
  ]);
  const clientData = JSON.stringify({
    type: "webauthn.create",
    challenge: Buffer.from(challenge).toString("base64url"),
    origin: ADMIN_ORIGIN,
  });
  return {
    clientDataJSON: Buffer.from(clientData).toString("base64url"),
    attestationObject: Buffer.from(
      encodeCbor(
        new Map<Cbor, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map<Cbor, Cbor>()],
          ["authData", new Uint8Array(authData)],
        ]),
      ),
    ).toString("base64url"),
  };
}
type Person = { userId: string; email: string; accessToken: string };
type AuditRow = {
  action: string;
  purpose: string;
  actor_id: string | null;
  target_ids: string[];
};
type Snapshot = {
  totp: number;
  backup: number;
  passkeys: string[];
  sessions: string[];
  resetEvents: number;
};
type Answer = { status: number; text: string; cacheControl: string | null };

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];
  failing = false;
  onSend: (() => Promise<void>) | undefined;

  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    if (this.failing) {
      throw new Error("send refused");
    }
    await this.onSend?.();
    this.calls.push(input);
  }
}

class CapturingMail implements OtpMail {
  lastCode = "";
  send(input: { to: string; code: string }): Promise<void> {
    this.lastCode = input.code;
    return Promise.resolve();
  }
}

describe("the admin second-factor reset route (POST /v1/access/second-factor/reset)", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  const notice = new MemoryNotice();
  const authMail = new CapturingMail();
  let logged: string[] = [];

  const orgA = newId();
  const orgB = newId();
  const orgRo = newId();
  const communityA = newId();
  const communityB = newId();
  const communityRo = newId();
  const slugA = `rt-a-${newId().slice(-8)}`;
  const slugB = `rt-b-${newId().slice(-8)}`;
  const slugRo = `rt-ro-${newId().slice(-8)}`;
  const scopeA: Scope = { orgId: orgA, communityId: communityA };
  const scopeB: Scope = { orgId: orgB, communityId: communityB };
  const scopeRo: Scope = { orgId: orgRo, communityId: communityRo };

  let ownerA: Person;
  let adminA: Person;
  let ownerRo: Person;
  const addresses: string[] = [];
  const userIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function depsWith(overrides: Partial<AccessDeps> = {}): AccessDeps {
    return {
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        logged.push(JSON.stringify({ message, fields }));
      },
      guardLog: (message, fields) => {
        logged.push(JSON.stringify({ message, fields }));
      },
      notice,
      adminOrigin: ADMIN_ORIGIN,
      ...overrides,
    };
  }

  function inRequest<T>(run: () => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, run);
  }

  async function call(
    token: string | undefined,
    userId: string,
    options: {
      slug?: string;
      routes?: GateRoute[];
      hostname?: string;
      body?: unknown;
    } = {},
  ): Promise<Answer> {
    const list = options.routes ?? routes;
    const route = list.find((r) => r.method === "POST" && r.pattern === RESET_PATH);
    if (route === undefined) {
      throw new Error("the admin reset route is not registered");
    }
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const request = new Request(`http://127.0.0.1${RESET_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify(options.body ?? { communitySlug: options.slug ?? slugA, userId }),
    });
    const response = await inRequest(() =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
  }

  // A successful reset answers 200 with the set-up code and nothing else.
  function expectAnswer(answer: Answer, status: number, error?: string): void {
    expect(answer.status, answer.text).toBe(status);
    expect(answer.cacheControl).toBe("no-store");
    if (status === 200) {
      expect(JSON.parse(answer.text)).toEqual({ code: expect.stringMatching(CODE_SHAPE) });
    } else if (error === undefined) {
      expect(answer.text).toBe("");
    } else {
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
  }

  function codeFrom(answer: Answer): string {
    expectAnswer(answer, 200);
    return (JSON.parse(answer.text) as { code: string }).code;
  }

  // The sign-in and set-up routes on the auth host, over the same identity database and clock.
  async function authCall(
    pattern: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; text: string }> {
    const deps: AuthDeps = {
      checkout: checkout as AuthDeps["checkout"],
      kms,
      keyArn: KEY_ARN,
      mail: authMail,
      notice: new MemoryNotice(),
      now: () => now,
      authHostname: AUTH_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      log: () => undefined,
    };
    const route = [...authRoutes(deps), ...secondFactorRoutes(deps)].find(
      (r) => r.method === "POST" && r.pattern === pattern,
    );
    if (route === undefined) {
      throw new Error(`missing route ${pattern}`);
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
    const response = await inRequest(() =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return { status: response.status, text: await response.text() };
  }

  async function emailSignIn(
    email: string,
  ): Promise<{ accessToken: string; setupCodeRequired: boolean }> {
    expect((await authCall("/v1/auth/email-otp/start", { email })).status).toBeLessThan(300);
    const verified = await authCall("/v1/auth/email-otp/verify", {
      email,
      code: authMail.lastCode,
    });
    expect(verified.status).toBe(200);
    return JSON.parse(verified.text) as { accessToken: string; setupCodeRequired: boolean };
  }

  function enterCode(token: string, code: string): Promise<{ status: number; text: string }> {
    return authCall("/v1/auth/second-factor/setup-code", { code }, token);
  }

  // Every way to set up a first factor, app first and then passkey, start and finish. The passkey
  // challenge is planted, so finish is tried even though start refused to make one.
  async function trySetUp(userId: string, token: string): Promise<number[]> {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    await direct`
      insert into identity.passkey_challenges (
        id, user_id, kind, challenge, expires_at, rp_id, user_verification
      ) values (
        ${newId()}, ${userId}, 'register', ${challenge},
        ${new Date(now.getTime() + 300_000)}, ${ADMIN_RP_ID}, 'required'
      )
    `;
    const attempts = [
      ["/v1/auth/second-factor/totp/start", {}],
      ["/v1/auth/second-factor/totp/confirm", { code: "000000" }],
      ["/v1/auth/passkey/register/options", {}],
      ["/v1/auth/passkey/register/verify", passkeyAttestation(challenge)],
    ] as const;
    const statuses: number[] = [];
    for (const [pattern, body] of attempts) {
      statuses.push((await authCall(pattern, body, token)).status);
    }
    return statuses;
  }

  async function markedAt(userId: string): Promise<Date | null> {
    const rows = await direct<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${userId}
    `;
    return rows[0]?.setup_code_required_at ?? null;
  }

  async function addPasskey(
    userId: string,
    input: { rpId: string; userVerified: boolean; forMember: boolean },
  ): Promise<void> {
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at,
        for_member
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(newId())}, ${Buffer.from(newId())}, 0,
        ${input.rpId}, ${input.userVerified}, ${now}, ${input.forMember}
      )
    `;
  }

  async function issueCall(token: string, userId: string): Promise<number> {
    const route = routes.find((r) => r.method === "POST" && r.pattern === ISSUE_PATH);
    if (route === undefined) {
      throw new Error("the issue route is not registered");
    }
    const request = new Request(`http://127.0.0.1${ISSUE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ communitySlug: slugA, userId }),
    });
    const response = await inRequest(() =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return response.status;
  }

  async function signIn(label: string): Promise<Person> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
    userIds.push(session.userId);
    return { userId: session.userId, email, accessToken: session.accessToken };
  }

  async function setFresh(userId: string, at: Date | null): Promise<void> {
    await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : at.toISOString()}::timestamptz
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
  }

  async function freshAt(userId: string): Promise<Date | null> {
    const rows = await direct<{ fresh_factor_at: Date | null }[]>`
      select fresh_factor_at from identity.sessions
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
    expect(rows).toHaveLength(1);
    return rows[0]?.fresh_factor_at ?? null;
  }

  async function join(scope: Scope, userId: string, roleKey: string | null): Promise<void> {
    await inRequest(() =>
      withAppTransaction(app, scope, async (tx) => {
        await addMember(tx, userId);
        if (roleKey !== null) {
          await grantRole(tx, {
            now,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId: ownerA.userId,
          });
        }
      }),
    );
  }

  // A resetter with a fresh check, holding `roleKey` in organisation A.
  async function newResetter(label: string, roleKey: string): Promise<Person> {
    const person = await signIn(label);
    await join(scopeA, person.userId, roleKey);
    await setFresh(person.userId, now);
    return person;
  }

  // The factors and sessions a reset removes or keeps: TOTP and the tenant sessions come from the
  // sign-in; the rest is added here. Operator and ops material is what a reset must leave alone.
  async function seedFactors(userId: string): Promise<void> {
    for (const code of ["a", "b"]) {
      await direct`
        insert into identity.backup_codes (id, user_id, code_hash, created_at)
        values (${newId()}, ${userId}, ${Buffer.from(`${code}-${newId()}`)}, ${now})
      `;
    }
    for (const rpId of [ADMIN_RP_ID, null, OPS_RP_ID]) {
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${userId}, ${Buffer.from(newId())}, ${Buffer.from(newId())}, 0,
          ${rpId}, false, ${now}
        )
      `;
    }
    await createSession(identity, kms, KEY_ARN, { userId, now, kind: "second_factor" });
    await createSession(identity, kms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 3_600_000),
    });
    await createSession(identity, kms, KEY_ARN, { userId, now, kind: "enrolment" });
  }

  // A member of organisation A with every factor and session, holding `roleKey` (or none).
  async function newTarget(label: string, roleKey: string | null): Promise<Person> {
    const person = await signIn(label);
    await join(scopeA, person.userId, roleKey);
    await seedFactors(person.userId);
    return person;
  }

  async function addToOrganisationB(userId: string): Promise<void> {
    await inRequest(() => withAppTransaction(app, scopeB, (tx) => addMember(tx, userId)));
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
    const events = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.second_factor_events
      where user_id = ${userId} and event = 'reset_by_admin'
    `;
    return {
      totp: totp[0]?.n ?? 0,
      backup: backup[0]?.n ?? 0,
      passkeys: passkeys.map((row) => row.rp_id ?? "legacy").sort(),
      sessions: sessions
        .map((row) => `${row.kind}:${row.revoked_at === null ? "live" : "ended"}`)
        .sort(),
      resetEvents: events[0]?.n ?? 0,
    };
  }

  async function auditFor(scope: Scope, targetUserId: string): Promise<AuditRow[]> {
    const rows = await withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<AuditRow[]>`
          select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
          from app.audit_events
          where purpose = ${RESET_PURPOSE}
          order by seq
        `,
    );
    return rows.filter((row) => row.target_ids.includes(targetUserId));
  }

  async function countRows(table: string, userId?: string): Promise<number> {
    const rows =
      userId === undefined
        ? await direct.unsafe<{ n: number }[]>(`select count(*)::int as n from identity.${table}`)
        : await direct.unsafe<{ n: number }[]>(
            `select count(*)::int as n from identity.${table} where user_id = $1`,
            [userId],
          );
    return rows[0]?.n ?? 0;
  }

  async function grantOperator(
    userId: string,
    state: "activated" | "open" | "expired" | "revoked",
  ): Promise<void> {
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(now.getTime() - 2 * hour)},
        ${new Date(now.getTime() + (state === "open" ? hour : -hour))},
        ${state === "activated" || state === "revoked" ? new Date(now.getTime() - hour) : null},
        ${state === "revoked" ? new Date(now.getTime() - 60_000) : null}
      )
    `;
  }

  async function organisationGrantId(userId: string, roleKey: string): Promise<string> {
    const rows = await withAppTransaction(
      app,
      scopeA,
      (tx) =>
        tx<{ id: string }[]>`
          select id::text as id from app.organisation_role_grants
          where user_id = ${userId}::uuid and role_key = ${roleKey}
        `,
    );
    const id = rows[0]?.id;
    expect(id).toBeDefined();
    return id ?? "";
  }

  async function communityGrantId(userId: string, roleKey: string): Promise<string> {
    const rows = await withAppTransaction(
      app,
      scopeA,
      (tx) =>
        tx<{ id: string }[]>`
          select id::text as id from app.community_role_grants
          where user_id = ${userId}::uuid and role_key = ${roleKey}
        `,
    );
    const id = rows[0]?.id;
    expect(id).toBeDefined();
    return id ?? "";
  }

  async function revokeGrant(
    token: string,
    grantId: string,
    scope: "organisation" | "community",
  ): Promise<number> {
    const route = routes.find((r) => r.pattern === "/v1/access/grants/revoke");
    if (route === undefined) {
      throw new Error("the revoke route is not registered");
    }
    const request = new Request("http://127.0.0.1/v1/access/grants/revoke", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ communitySlug: slugA, grantId, scope }),
    });
    const response = await inRequest(() =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return response.status;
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

    routes = accessRoutes(depsWith());

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}::uuid, ${`rt-org-a-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgB}::uuid, ${`rt-org-b-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgRo}::uuid, ${`rt-org-ro-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityA}::uuid, ${orgA}::uuid, ${slugA}, 'au'),
          (${communityB}::uuid, ${orgB}::uuid, ${slugB}, 'au'),
          (${communityRo}::uuid, ${orgRo}::uuid, ${slugRo}, 'au')
      `;
    });
    // A canceled subscription makes the organisation billing read-only.
    await platform`
      insert into platform.billing_accounts (
        organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status
      ) values (
        ${orgRo}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`},
        ${`sub_${newId().replaceAll("-", "")}`}, 'canceled'
      )
    `;

    ownerA = await signIn("owner-a");
    await inRequest(() =>
      withAppTransaction(app, scopeA, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerA.userId, actorUserId: ownerA.userId }),
      ),
    );
    await setFresh(ownerA.userId, now);

    adminA = await signIn("admin-a");
    await join(scopeA, adminA.userId, "org_admin");
    await setFresh(adminA.userId, now);

    ownerRo = await signIn("owner-ro");
    await inRequest(() =>
      withAppTransaction(app, scopeRo, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerRo.userId, actorUserId: ownerRo.userId }),
      ),
    );
    await setFresh(ownerRo.userId, now);
  });

  afterAll(async () => {
    // Other suites clear identity.users, and a row that refers to a user would block that.
    for (const table of [
      "operator_grants",
      "setup_codes",
      "backup_codes",
      "totp_credentials",
      "passkey_credentials",
      "sessions",
    ]) {
      await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
        userIds,
      ]);
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  beforeEach(async () => {
    logged = [];
    notice.calls = [];
    notice.failing = false;
    notice.onSend = undefined;
    await setFresh(ownerA.userId, now);
    await setFresh(adminA.userId, now);
  });

  describe("who may call it, and what the request must look like", () => {
    it("answers 401 with no session, a bad token or a restricted session, and changes nothing", async () => {
      const target = await newTarget("target-401", "staff");
      const before = await snapshot(target.userId);
      const restricted = await createSession(identity, kms, KEY_ARN, {
        userId: ownerA.userId,
        now,
        kind: "second_factor",
      });

      expectAnswer(await call(undefined, target.userId), 401);
      expectAnswer(await call("not-a-token", target.userId), 401);
      expectAnswer(await call(restricted.accessToken, target.userId), 401);

      expect(await snapshot(target.userId)).toEqual(before);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
    });

    it("refuses an operator's admin session with 401 and changes nothing", async () => {
      // The operator's own account is a fresh owner, so only the kind of session can refuse it.
      const operator = await newResetter("operator-owner", "org_owner");
      const target = await newTarget("target-admin-session", "staff");
      const before = await snapshot(target.userId);
      const hourAgo = new Date(now.getTime() - 3_600_000);
      try {
        await direct`
          insert into identity.operator_grants (
            id, user_id, role_key, enrolment_code_hash, granted_at,
            enrolment_expires_at, activated_at, revoked_at
          ) values (
            ${newId()}, ${operator.userId}, 'platform_support', ${Buffer.from(newId())},
            ${hourAgo}, ${hourAgo}, ${hourAgo}, ${null}
          )
        `;
        await createSession(identity, kms, KEY_ARN, {
          userId: operator.userId,
          now,
          kind: "operator",
          absoluteExpiresAt: new Date(now.getTime() + 3_600_000),
        });
        const family = await direct<{ refresh_family: string }[]>`
          select refresh_family::text as refresh_family from identity.sessions
          where user_id = ${operator.userId} and kind = 'operator'
        `;
        const started = await startSupportSession(identity, kms, KEY_ARN, {
          operatorFamily: family[0]!.refresh_family,
          operatorUserId: operator.userId,
          orgId: orgA,
          communityId: communityA,
          now,
        });
        const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
          code: started.handoffCode,
          now,
        });
        expect(claimed).not.toBeNull();

        expectAnswer(await call(claimed!.accessToken, target.userId), 401);
        expect(await snapshot(target.userId)).toEqual(before);
      } finally {
        await direct`delete from identity.support_handoffs`;
        await direct`delete from identity.operator_events where user_id = ${operator.userId}`;
        await direct`delete from identity.operator_grants where user_id = ${operator.userId}`;
      }
    });

    it("answers 403 with an empty body for an unknown community, 400 for a bad body and 404 for a foreign host", async () => {
      const target = await newTarget("target-shape", "staff");
      const before = await snapshot(target.userId);

      expectAnswer(await call(ownerA.accessToken, target.userId, { slug: "no-such-slug" }), 403);
      expectAnswer(
        await call(ownerA.accessToken, target.userId, { body: { userId: target.userId } }),
        400,
      );
      expectAnswer(
        await call(ownerA.accessToken, target.userId, {
          body: { communitySlug: slugA, userId: "not-a-uuid" },
        }),
        400,
      );
      expectAnswer(await call(ownerA.accessToken, target.userId, { hostname: AUTH_HOSTNAME }), 404);

      expect(await snapshot(target.userId)).toEqual(before);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
    });
  });

  describe("a successful reset", () => {
    it("pin 61: the body holds only the code, and P has no new session, challenge or sign-in code row", async () => {
      const target = await newTarget("target-61", "staff");
      const sessionsBefore = await countRows("sessions", target.userId);
      const resetterSessionsBefore = await countRows("sessions", ownerA.userId);
      const challengesBefore = await countRows("passkey_challenges");
      const codesBefore = await countRows("otp_challenges");

      const answer = await call(ownerA.accessToken, target.userId);

      expectAnswer(answer, 200);
      expect(await countRows("sessions", target.userId)).toBe(sessionsBefore);
      expect(await countRows("sessions", ownerA.userId)).toBe(resetterSessionsBefore);
      expect(await countRows("passkey_challenges")).toBe(challengesBefore);
      expect(await countRows("otp_challenges")).toBe(codesBefore);
      expect(await countRows("totp_credentials", target.userId)).toBe(0);
    });

    it("an owner resets an org_admin, a community_admin and a plain staff member: factors and tenant sessions go, ops material stays, one audit row, one event, one notice after commit", async () => {
      for (const roleKey of ["org_admin", "community_admin", "staff"] as const) {
        notice.calls = [];
        await setFresh(ownerA.userId, now);
        const target = await newTarget(`target-${roleKey}`, roleKey);
        const seen: { audit: number; events: number }[] = [];
        notice.onSend = async () => {
          seen.push({
            audit: (await auditFor(scopeA, target.userId)).length,
            events: (await snapshot(target.userId)).resetEvents,
          });
        };

        const before = await snapshot(target.userId);
        expect(before.sessions, roleKey).toContain("tenant:live");
        expect(before.sessions, roleKey).toContain("second_factor:live");

        const answer = await call(ownerA.accessToken, target.userId);

        expectAnswer(answer, 200);
        const after = await snapshot(target.userId);
        expect(after.totp, roleKey).toBe(0);
        expect(after.backup, roleKey).toBe(0);
        // Only the ops passkey stays: the admin and the legacy (null) passkeys are gone.
        expect(after.passkeys, roleKey).toEqual([OPS_RP_ID]);
        // Every tenant and second_factor session is over; the operator and enrolment ones are not.
        expect(
          after.sessions.filter((entry) => entry.endsWith(":live")),
          roleKey,
        ).toEqual(["enrolment:live", "operator:live"]);
        expect(after.resetEvents, roleKey).toBe(1);
        const events = await direct<{ actor_user_id: string | null }[]>`
          select actor_user_id::text as actor_user_id from identity.second_factor_events
          where user_id = ${target.userId} and event = 'reset_by_admin'
        `;
        expect(events.map((row) => row.actor_user_id)).toEqual([ownerA.userId]);
        const audit = await auditFor(scopeA, target.userId);
        expect(audit, roleKey).toEqual([
          {
            action: RESET_PURPOSE,
            purpose: RESET_PURPOSE,
            actor_id: ownerA.userId,
            target_ids: [target.userId],
          },
        ]);
        expect(await freshAt(ownerA.userId), roleKey).toBeNull();
        expect(notice.calls, roleKey).toEqual([{ to: target.email, kind: "reset_by_admin" }]);
        // The notice went out only after the identity event and the audit row had committed.
        expect(seen, roleKey).toEqual([{ audit: 1, events: 1 }]);
      }
    });

    it("an org_admin resets a community_admin (200) and an org_owner (403, nothing changed)", async () => {
      const communityAdmin = await newTarget("target-ca-by-admin", "community_admin");
      expectAnswer(await call(adminA.accessToken, communityAdmin.userId), 200);
      expect((await snapshot(communityAdmin.userId)).totp).toBe(0);

      const owner = await newTarget("target-owner-by-admin", "org_owner");
      const before = await snapshot(owner.userId);
      await setFresh(adminA.userId, now);

      expectAnswer(await call(adminA.accessToken, owner.userId), 403);

      expect(await snapshot(owner.userId)).toEqual(before);
      expect(await freshAt(adminA.userId)).not.toBeNull();
      const denied = (await auditFor(scopeA, owner.userId)).filter((row) => row.action === DENIED);
      expect(denied).toHaveLength(1);
      expect(notice.calls).toHaveLength(1);
    });

    it("an owner resets another owner (200)", async () => {
      const other = await newTarget("target-second-owner", "org_owner");

      expectAnswer(await call(ownerA.accessToken, other.userId), 200);

      expect((await snapshot(other.userId)).totp).toBe(0);
      expect(notice.calls).toEqual([{ to: other.email, kind: "reset_by_admin" }]);
    });

    it("an upper-case userId gets the same answers and effects as the lower-case one", async () => {
      // 200: the same effects, one event, the audit row names the lower-case id, one notice.
      const target = await newTarget("target-upper", "staff");
      expectAnswer(await call(ownerA.accessToken, target.userId.toUpperCase()), 200);
      const after = await snapshot(target.userId);
      expect(after.totp).toBe(0);
      expect(after.backup).toBe(0);
      expect(after.passkeys).toEqual([OPS_RP_ID]);
      expect(after.resetEvents).toBe(1);
      const events = await direct<{ actor_user_id: string | null }[]>`
        select actor_user_id::text as actor_user_id from identity.second_factor_events
        where user_id = ${target.userId} and event = 'reset_by_admin'
      `;
      expect(events.map((row) => row.actor_user_id)).toEqual([ownerA.userId]);
      expect(await auditFor(scopeA, target.userId)).toEqual([
        {
          action: RESET_PURPOSE,
          purpose: RESET_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [target.userId],
        },
      ]);
      expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_admin" }]);

      // The refusals answer as they do for the lower-case id.
      await setFresh(adminA.userId, now);
      expectAnswer(await call(adminA.accessToken, adminA.userId.toUpperCase()), 422, "self_reset");
      const owner = await newTarget("target-upper-owner", "org_owner");
      const ownerBefore = await snapshot(owner.userId);
      expectAnswer(await call(adminA.accessToken, owner.userId.toUpperCase()), 403);
      expect(await snapshot(owner.userId)).toEqual(ownerBefore);
      expectAnswer(await call(adminA.accessToken, newId().toUpperCase()), 404);
      expect(await freshAt(adminA.userId)).not.toBeNull();
    });

    it("a person with no factor yet still gets 200", async () => {
      const mail = new CapturingMail();
      const email = `target-no-factor-${newId().slice(-8)}@users.example.test`;
      addresses.push(email);
      await startEmailOtp(identity, kms, KEY_ARN, mail, { email, now });
      const pre = await verifyEmailOtp(identity, kms, KEY_ARN, {
        email,
        code: mail.lastCode,
        now,
      });
      expect(pre).not.toBeNull();
      const userId = pre?.userId ?? "";
      userIds.push(userId);
      await join(scopeA, userId, "staff");
      expect(await countRows("totp_credentials", userId)).toBe(0);

      expectAnswer(await call(ownerA.accessToken, userId), 200);

      expect((await snapshot(userId)).sessions.every((entry) => entry.endsWith(":ended"))).toBe(
        true,
      );
      expect(notice.calls).toEqual([{ to: email, kind: "reset_by_admin" }]);
    });

    it("pin 62: an owner of a billing read-only organisation resets a colleague (200)", async () => {
      const colleague = await signIn("colleague-ro");
      await inRequest(() =>
        withAppTransaction(app, scopeRo, async (tx) => {
          await addMember(tx, colleague.userId);
          await grantRole(tx, {
            now,
            userId: colleague.userId,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerRo.userId,
          });
        }),
      );
      await setFresh(ownerRo.userId, now);

      const answer = await call(ownerRo.accessToken, colleague.userId, { slug: slugRo });

      expectAnswer(answer, 200);
      expect((await snapshot(colleague.userId)).totp).toBe(0);
    });
  });

  describe("the set-up code of a reset", () => {
    it("after a reset the person is told a code is needed and can set up nothing until they enter the one the resetter was given", async () => {
      const target = await newTarget("target-code", "community_admin");

      const code = codeFrom(await call(ownerA.accessToken, target.userId));

      expect(await markedAt(target.userId)).not.toBeNull();
      const session = await emailSignIn(target.email);
      expect(session.setupCodeRequired).toBe(true);
      const passkeys = await countRows("passkey_credentials", target.userId);
      expect(await trySetUp(target.userId, session.accessToken)).toEqual([403, 403, 403, 403]);
      expect(await countRows("totp_credentials", target.userId)).toBe(0);
      expect(await countRows("passkey_credentials", target.userId)).toBe(passkeys);

      expect((await enterCode(session.accessToken, code)).status).toBe(204);
      const started = await authCall("/v1/auth/second-factor/totp/start", {}, session.accessToken);
      expect(started.status).toBe(200);

      const events = await direct<{ event: string; actor_user_id: string | null }[]>`
        select event, actor_user_id::text as actor_user_id
        from identity.second_factor_events
        where user_id = ${target.userId} and event in ('reset_by_admin', 'setup_code_issued')
        order by event
      `;
      expect(events).toEqual([
        { event: "reset_by_admin", actor_user_id: ownerA.userId },
        { event: "setup_code_issued", actor_user_id: ownerA.userId },
      ]);
      const audit = await withAppTransaction(
        app,
        scopeA,
        (tx) => tx<{ action: string }[]>`
          select action from app.audit_events
          where target_ids @> array[${target.userId}]::uuid[]
            and action in (${RESET_PURPOSE}, 'access.setup_code.issued')
          order by action
        `,
      );
      expect(audit).toEqual([{ action: RESET_PURPOSE }, { action: "access.setup_code.issued" }]);
      expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_admin" }]);
    });

    it("a session the person had open before the reset can set up nothing", async () => {
      const target = await newTarget("target-open-session", "staff");
      const half = await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now,
        kind: "second_factor",
      });

      const code = codeFrom(await call(ownerA.accessToken, target.userId));

      for (const token of [target.accessToken, half.accessToken]) {
        expect(await trySetUp(target.userId, token)).toEqual([401, 401, 401, 401]);
        expect((await enterCode(token, code)).status).toBe(401);
      }
      expect(await countRows("totp_credentials", target.userId)).toBe(0);
      expect(await countRows("setup_codes", target.userId)).toBe(1);
    });

    it("resetting a person who is already waiting replaces the code, and the earlier one is refused", async () => {
      const target = await newTarget("target-twice", "staff");
      const first = codeFrom(await call(ownerA.accessToken, target.userId));
      await setFresh(ownerA.userId, now);
      const second = codeFrom(await call(ownerA.accessToken, target.userId));
      expect(second).not.toBe(first);

      const session = await emailSignIn(target.email);
      expect((await enterCode(session.accessToken, first)).status).toBe(400);
      expect((await enterCode(session.accessToken, second)).status).toBe(204);
    });

    it("a user-verified staff passkey on another site refuses the reset with support_required, spends the fresh check and changes nothing", async () => {
      const target = await newTarget("target-leftover", "staff");
      await addPasskey(target.userId, {
        rpId: "other.example.test",
        userVerified: true,
        forMember: false,
      });
      const before = await snapshot(target.userId);

      const answer = await call(ownerA.accessToken, target.userId);

      expectAnswer(answer, 409, "support_required");
      expect(await snapshot(target.userId)).toEqual(before);
      expect(await markedAt(target.userId)).toBeNull();
      expect(await countRows("setup_codes", target.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).toBeNull();
      expect((await auditFor(scopeA, target.userId)).map((row) => row.action)).toEqual([DENIED]);
      expect(notice.calls).toHaveLength(0);
    });

    it("an app passkey is no leftover: the reset goes through and the app session still works", async () => {
      const target = await newTarget("target-app-passkey", "staff");
      await addPasskey(target.userId, {
        rpId: "app.example.test",
        userVerified: true,
        forMember: true,
      });
      await createSessionWithoutRecord(identity, kms, KEY_ARN, {
        userId: target.userId,
        now,
        kind: "member",
        member: { orgId: orgA, communityId: communityA },
      });

      const code = codeFrom(await call(ownerA.accessToken, target.userId));

      const after = await snapshot(target.userId);
      expect(after.passkeys).toContain("app.example.test");
      expect(after.sessions).toContain("member:live");
      const session = await emailSignIn(target.email);
      expect((await enterCode(session.accessToken, code)).status).toBe(204);
    });
  });

  describe("who may not reset, and the order of the checks", () => {
    it("a custom role with all 11 permissions, a community_admin, org_billing and org_auditor are each refused: 403, nothing changed, the fresh check kept, a denial row", async () => {
      const target = await newTarget("target-refused", "staff");
      const before = await snapshot(target.userId);

      const customRole = await inRequest(() =>
        withAppTransaction(app, scopeA, (tx) =>
          createCustomRole(tx, {
            now,
            key: `all_perms_${newId().slice(-6).replaceAll("-", "")}`,
            name: `All Perms ${newId().slice(-6)}`,
            description: "All catalogue permissions",
            permissions: [...catalogue()],
            actorUserId: ownerA.userId,
          }),
        ),
      );
      const holders: Person[] = [];
      const custom = await signIn("holder-custom");
      await inRequest(() =>
        withAppTransaction(app, scopeA, async (tx) => {
          await addMember(tx, custom.userId);
          await grantRole(tx, {
            now,
            userId: custom.userId,
            roleKey: null,
            customRoleId: customRole.customRoleId,
            actorUserId: ownerA.userId,
          });
        }),
      );
      holders.push(custom);
      for (const roleKey of ["community_admin", "org_billing", "org_auditor"]) {
        holders.push(await newResetter(`holder-${roleKey}`, roleKey));
      }

      for (const holder of holders) {
        await setFresh(holder.userId, now);
        const answer = await call(holder.accessToken, target.userId);
        expectAnswer(answer, 403);
        expect(await freshAt(holder.userId)).not.toBeNull();
      }

      expect(await snapshot(target.userId)).toEqual(before);
      const denied = (await auditFor(scopeA, target.userId)).filter((row) => row.action === DENIED);
      expect(denied.map((row) => row.actor_id).sort()).toEqual(
        holders.map((holder) => holder.userId).sort(),
      );
      expect(notice.calls).toHaveLength(0);
    });

    it("revoke-then-reset is closed: a custom-role holder cannot revoke an org_admin or reset anyone, and revoking a community_admin does not change that", async () => {
      const customRole = await inRequest(() =>
        withAppTransaction(app, scopeA, (tx) =>
          createCustomRole(tx, {
            now,
            key: `revoker_${newId().slice(-6).replaceAll("-", "")}`,
            name: `Revoker ${newId().slice(-6)}`,
            description: "All catalogue permissions for revoker",
            permissions: [...catalogue()],
            actorUserId: ownerA.userId,
          }),
        ),
      );
      const holder = await signIn("holder-revoker");
      await inRequest(() =>
        withAppTransaction(app, scopeA, async (tx) => {
          await addMember(tx, holder.userId);
          await grantRole(tx, {
            now,
            userId: holder.userId,
            roleKey: null,
            customRoleId: customRole.customRoleId,
            actorUserId: ownerA.userId,
          });
        }),
      );
      await setFresh(holder.userId, now);
      const admin = await newTarget("target-revoked-admin", "org_admin");
      const adminGrant = await organisationGrantId(admin.userId, "org_admin");

      expect(await revokeGrant(holder.accessToken, adminGrant, "organisation")).toBe(403);
      expect(await organisationGrantId(admin.userId, "org_admin")).toBe(adminGrant);
      const before = await snapshot(admin.userId);
      expectAnswer(await call(holder.accessToken, admin.userId), 403);
      expect(await snapshot(admin.userId)).toEqual(before);

      const communityAdmin = await newTarget("target-revoked-ca", "community_admin");
      const caGrant = await communityGrantId(communityAdmin.userId, "community_admin");
      expect(await revokeGrant(holder.accessToken, caGrant, "community")).toBe(200);
      const caBefore = await snapshot(communityAdmin.userId);
      expectAnswer(await call(holder.accessToken, communityAdmin.userId), 403);
      expect(await snapshot(communityAdmin.userId)).toEqual(caBefore);
    });

    it("pin 32: a target in another organisation with no fresh check answers 403 fresh_required, not 409", async () => {
      const target = await newTarget("target-32", "staff");
      await addToOrganisationB(target.userId);
      await setFresh(ownerA.userId, null);
      const before = await snapshot(target.userId);

      const answer = await call(ownerA.accessToken, target.userId);

      expectAnswer(answer, 403, "fresh_required");
      expect(await snapshot(target.userId)).toEqual(before);
      // Nothing about the target's other memberships was read, so nothing was audited.
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
    });

    it("pin 33: a 409 spends the fresh check, so a second attempt answers 403 fresh_required", async () => {
      const target = await newTarget("target-33", "staff");
      await addToOrganisationB(target.userId);
      const before = await snapshot(target.userId);

      expectAnswer(await call(ownerA.accessToken, target.userId), 409, "support_required");
      expect(await freshAt(ownerA.userId)).toBeNull();
      expectAnswer(await call(ownerA.accessToken, target.userId), 403, "fresh_required");

      expect(await snapshot(target.userId)).toEqual(before);
    });

    it("pin 34: a 409 leaves one denial row with purpose access.second_factor.reset and the target", async () => {
      const target = await newTarget("target-34", "staff");
      await addToOrganisationB(target.userId);

      expectAnswer(await call(ownerA.accessToken, target.userId), 409, "support_required");

      expect(await auditFor(scopeA, target.userId)).toEqual([
        {
          action: DENIED,
          purpose: RESET_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [target.userId],
        },
      ]);
      expect(notice.calls).toHaveLength(0);
    });

    it("pin 36: a target with a live operator grant answers 409 and keeps its factors", async () => {
      const target = await newTarget("target-36", "staff");
      await grantOperator(target.userId, "activated");
      const before = await snapshot(target.userId);

      expectAnswer(await call(ownerA.accessToken, target.userId), 409, "support_required");

      expect(await snapshot(target.userId)).toEqual(before);
      expect(await freshAt(ownerA.userId)).toBeNull();
      expect(notice.calls).toHaveLength(0);
    });

    it("an unactivated operator grant with an open enrolment window answers 409; a revoked grant and an expired unactivated one do not count", async () => {
      const open = await newTarget("target-grant-open", "staff");
      await grantOperator(open.userId, "open");
      const openBefore = await snapshot(open.userId);
      expectAnswer(await call(ownerA.accessToken, open.userId), 409, "support_required");
      expect(await snapshot(open.userId)).toEqual(openBefore);
      expect(await auditFor(scopeA, open.userId)).toHaveLength(1);

      for (const state of ["revoked", "expired"] as const) {
        await setFresh(ownerA.userId, now);
        const target = await newTarget(`target-grant-${state}`, "staff");
        await grantOperator(target.userId, state);
        expectAnswer(await call(ownerA.accessToken, target.userId), 200);
        expect((await snapshot(target.userId)).totp, state).toBe(0);
      }
    });

    it("a member of another organisation only answers 404 like an unknown id, and the fresh check is not spent", async () => {
      const outsider = await signIn("outsider-b");
      await addToOrganisationB(outsider.userId);
      await seedFactors(outsider.userId);
      const before = await snapshot(outsider.userId);

      const unknown = await call(ownerA.accessToken, newId());
      const other = await call(ownerA.accessToken, outsider.userId);

      expectAnswer(unknown, 404);
      expectAnswer(other, 404);
      expect(other.text).toBe(unknown.text);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(await snapshot(outsider.userId)).toEqual(before);
      const denied = (await auditFor(scopeA, outsider.userId)).filter(
        (row) => row.action === DENIED,
      );
      expect(denied).toHaveLength(1);
    });

    it("pin 35: resetting yourself answers 422 self_reset and changes nothing", async () => {
      await seedFactors(adminA.userId);
      const before = await snapshot(adminA.userId);

      const answer = await call(adminA.accessToken, adminA.userId);

      expectAnswer(answer, 422, "self_reset");
      expect(await snapshot(adminA.userId)).toEqual(before);
      expect(await freshAt(adminA.userId)).not.toBeNull();
    });

    it("a recovery session answers 403 recovery_session and changes nothing", async () => {
      const target = await newTarget("target-recovery", "staff");
      const before = await snapshot(target.userId);
      const recovering = await newResetter("resetter-recovery", "org_admin");
      await direct`
        update identity.sessions
        set recovery_until = ${new Date(now.getTime() + 3_600_000)}
        where user_id = ${recovering.userId} and revoked_at is null
      `;
      const backup = await newResetter("resetter-backup-code", "org_admin");
      await direct`
        update identity.sessions
        set factor = 'otp_backup_code'
        where user_id = ${backup.userId} and kind = 'tenant' and revoked_at is null
      `;

      expectAnswer(await call(recovering.accessToken, target.userId), 403, "recovery_session");
      expectAnswer(await call(backup.accessToken, target.userId), 403, "recovery_session");

      expect(await snapshot(target.userId)).toEqual(before);
      expect(notice.calls).toHaveLength(0);
    });
  });

  describe("failures", () => {
    it("a missing admin rp id answers 500 with an empty body and changes nothing", async () => {
      const target = await newTarget("target-no-rp", "staff");
      const before = await snapshot(target.userId);

      for (const adminOrigin of [undefined, ""]) {
        const answer = await call(ownerA.accessToken, target.userId, {
          routes: accessRoutes(depsWith({ adminOrigin })),
        });
        expectAnswer(answer, 500);
      }

      expect(await snapshot(target.userId)).toEqual(before);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
      expect(notice.calls).toHaveLength(0);
    });

    it("a missing notice sender answers 500 with an empty body and changes nothing", async () => {
      const target = await newTarget("target-no-notice", "staff");
      const before = await snapshot(target.userId);

      const answer = await call(ownerA.accessToken, target.userId, {
        routes: accessRoutes(depsWith({ notice: undefined })),
      });

      expectAnswer(answer, 500);
      expect(await snapshot(target.userId)).toEqual(before);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
    });

    it("if transaction A fails after B committed, the answer is 500 with no code, the reset and mark stand, the person is emailed and a code can be issued", async () => {
      const target = await newTarget("target-a-fails", "staff");
      await direct.unsafe(`
        create or replace function public.rt_fail_reset_audit()
        returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, public
        as $$
        begin
          if new.action = '${RESET_PURPOSE}' and new.target_ids @> array['${target.userId}']::uuid[] then
            raise exception 'forced failure';
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger zz_rt_fail_reset_audit
        before insert on app.audit_events
        for each row
        execute function public.rt_fail_reset_audit()
      `);
      try {
        const answer = await call(ownerA.accessToken, target.userId);

        expectAnswer(answer, 500);
        const after = await snapshot(target.userId);
        expect(after.totp).toBe(0);
        expect(after.resetEvents).toBe(1);
        expect(await auditFor(scopeA, target.userId)).toEqual([]);
        expect(await markedAt(target.userId)).not.toBeNull();
        expect(await countRows("setup_codes", target.userId)).toBe(0);
        expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_admin" }]);
        expect(logged.join("\n")).toContain('"status":500');
      } finally {
        await direct.unsafe("drop trigger if exists zz_rt_fail_reset_audit on app.audit_events");
        await direct.unsafe("drop function if exists public.rt_fail_reset_audit()");
      }

      await setFresh(ownerA.userId, now);
      expect(await issueCall(ownerA.accessToken, target.userId)).toBe(200);
      expect(await countRows("setup_codes", target.userId)).toBe(1);
    });

    it("if the code's insert fails, the answer is 500 and factors, sessions and mark are as before", async () => {
      const target = await newTarget("target-code-fails", "staff");
      const before = await snapshot(target.userId);
      await direct.unsafe(`
        create or replace function identity.rt_fail_setup_code()
        returns trigger
        language plpgsql
        as $$
        begin
          if new.user_id = '${target.userId}'::uuid then
            raise exception 'forced failure';
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger zz_rt_fail_setup_code
        before insert on identity.setup_codes
        for each row
        execute function identity.rt_fail_setup_code()
      `);
      try {
        expectAnswer(await call(ownerA.accessToken, target.userId), 500);
      } finally {
        await direct.unsafe("drop trigger if exists zz_rt_fail_setup_code on identity.setup_codes");
        await direct.unsafe("drop function if exists identity.rt_fail_setup_code()");
      }

      expect(await snapshot(target.userId)).toEqual(before);
      expect(await markedAt(target.userId)).toBeNull();
      expect(await countRows("setup_codes", target.userId)).toBe(0);
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
      expect(notice.calls).toHaveLength(0);
    });

    it("no-store is on every answer of the reset, the code's included", async () => {
      const target = await newTarget("target-no-store", "staff");
      const answers = [
        await call(undefined, target.userId),
        await call(ownerA.accessToken, target.userId, { body: {} }),
        await call(ownerA.accessToken, target.userId, { slug: "no-such-slug" }),
        await call(ownerA.accessToken, ownerA.userId),
        await call(ownerA.accessToken, newId()),
        await call(ownerA.accessToken, target.userId),
        await call(ownerA.accessToken, target.userId),
      ];

      expect(answers.map((answer) => answer.status)).toEqual([401, 400, 403, 422, 404, 200, 403]);
      expect(answers.map((answer) => answer.cacheControl)).toEqual(answers.map(() => "no-store"));
    });

    it("a notice send failure after commit leaves the reset in place and logs the kind only", async () => {
      const target = await newTarget("target-notice-fails", "staff");
      notice.failing = true;

      const answer = await call(ownerA.accessToken, target.userId);

      expectAnswer(answer, 200);
      expect((await snapshot(target.userId)).totp).toBe(0);
      expect(await auditFor(scopeA, target.userId)).toHaveLength(1);
      expect(notice.calls).toHaveLength(0);
      const failures = logged.filter((line) => line.includes("second_factor_notice_failed"));
      expect(failures.map((line) => JSON.parse(line) as unknown)).toEqual([
        { message: "second_factor_notice_failed", fields: { kind: "reset_by_admin" } },
      ]);
    });

    it("no log line or answer carries an address, a name, SQL text, a hostname or a stack, including the 500 paths", async () => {
      const answers: Answer[] = [];

      const missing = await newTarget("target-log-rp", "staff");
      answers.push(
        await call(ownerA.accessToken, missing.userId, {
          routes: accessRoutes(depsWith({ adminOrigin: undefined })),
        }),
      );

      const failed = await newTarget("target-log-a", "staff");
      await direct.unsafe(`
        create or replace function public.rt_fail_reset_audit()
        returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, public
        as $$
        begin
          if new.action = '${RESET_PURPOSE}' and new.target_ids @> array['${failed.userId}']::uuid[] then
            raise exception 'forced failure for ${failed.email}';
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger zz_rt_fail_reset_audit
        before insert on app.audit_events
        for each row
        execute function public.rt_fail_reset_audit()
      `);
      try {
        answers.push(await call(ownerA.accessToken, failed.userId));
      } finally {
        await direct.unsafe("drop trigger if exists zz_rt_fail_reset_audit on app.audit_events");
        await direct.unsafe("drop function if exists public.rt_fail_reset_audit()");
      }

      await setFresh(ownerA.userId, now);
      const refused = await newTarget("target-log-refused", "staff");
      answers.push(await call(adminA.accessToken, refused.userId, { slug: "no-such-slug" }));
      notice.failing = true;
      answers.push(await call(ownerA.accessToken, refused.userId));
      await setFresh(ownerA.userId, now);
      const other = await newTarget("target-log-409", "staff");
      await addToOrganisationB(other.userId);
      answers.push(await call(ownerA.accessToken, other.userId));

      expect(answers.map((answer) => answer.status)).toEqual([500, 500, 403, 200, 409]);
      const lines = logged.join("\n");
      expect(lines).toContain('"status":500');
      for (const address of addresses) {
        expect(lines).not.toContain(address);
        for (const answer of answers) {
          expect(answer.text).not.toContain(address);
        }
      }
      expect(lines).not.toContain("@");
      expect(lines).not.toContain(API_HOSTNAME);
      expect(lines).not.toContain(AUTH_HOSTNAME);
      expect(lines).not.toContain("forced failure");
      expect(lines).not.toMatch(/\b(select|insert|update|delete)\b/i);
      expect(lines).not.toMatch(/\bat\s+\S+\s+\(/);
      expect(lines).not.toMatch(/stack|node_modules/i);
      for (const answer of answers) {
        expect(answer.text).not.toMatch(/\b(select|insert|update|delete)\b/i);
      }
    });
  });
});
