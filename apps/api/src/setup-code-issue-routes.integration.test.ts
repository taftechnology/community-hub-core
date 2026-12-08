import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  firstFactorBackupCodesAnswer,
  totpStartAnswer,
  verifyEmailOtpAnswer,
} from "@community-hub/contracts";
import { issueSetupCodeResponse, listUsersResponse } from "@community-hub/contracts/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  formatSetupCode,
  normaliseSetupCode,
  requireSetupCode,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { catalogue } from "@community-hub/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { insertIdentityUser } from "../../../modules/core/identity/infrastructure/identity-user.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes, type AccessDeps } from "./access-routes.js";
import { authRoutes, type AuthDeps } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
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

const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777778";
const ISSUE_PATH = "/v1/access/users/setup-code";
const USERS_LIST_PATH = "/v1/access/users/list";
const ENTRY_PATH = "/v1/auth/second-factor/setup-code";
const ISSUE_PURPOSE = "access.setup_code.issue";
const ISSUED_ACTION = "access.setup_code.issued";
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
type Person = { userId: string; email: string; accessToken: string };
type AuditRow = {
  action: string;
  purpose: string;
  actor_id: string | null;
  target_ids: string[];
};
type Answer = { status: number; text: string; cacheControl: string | null };

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];
  failing = false;
  onSend: (() => Promise<void>) | undefined;

  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    if (this.failing) {
      throw new Error(`send refused for ${input.to}`);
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

describe("the admin set-up code issue route (POST /v1/access/users/setup-code) and users list flag", () => {
  let currentNow = new Date("2026-12-02T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let authApiRoutes: GateRoute[];
  const notice = new MemoryNotice();
  const otpMail = new MemoryOtpMail();
  let logged: string[] = [];

  const orgA = newId();
  const orgB = newId();
  const orgRo = newId();
  const communityA = newId();
  const communityB = newId();
  const communityRo = newId();
  const slugA = `sc-a-${newId().slice(-8)}`;
  const slugB = `sc-b-${newId().slice(-8)}`;
  const slugRo = `sc-ro-${newId().slice(-8)}`;
  const scopeA: Scope = { orgId: orgA, communityId: communityA };
  const scopeB: Scope = { orgId: orgB, communityId: communityB };
  const scopeRo: Scope = { orgId: orgRo, communityId: communityRo };

  let ownerA: Person;
  let adminA: Person;
  let ownerB: Person;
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
      now: () => currentNow,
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

  function authDeps(): AuthDeps {
    return {
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: otpMail,
      notice,
      now: () => currentNow,
      authHostname: AUTH_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      log: (message, fields) => {
        logged.push(JSON.stringify({ message, fields }));
      },
    };
  }

  function inRequest<T>(run: () => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, run);
  }

  async function callIssue(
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
    const route = list.find((r) => r.method === "POST" && r.pattern === ISSUE_PATH);
    if (route === undefined) {
      throw new Error("the admin set-up code issue route is not registered");
    }
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const request = new Request(`http://127.0.0.1${ISSUE_PATH}`, {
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

  async function callAuth(
    pattern: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; text: string }> {
    const route = authApiRoutes.find((r) => r.method === "POST" && r.pattern === pattern);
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
    const response = await inRequest(() =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return { status: response.status, text: await response.text() };
  }

  async function callUsersList(token: string, slug = slugA): Promise<Answer> {
    const route = routes.find((r) => r.method === "POST" && r.pattern === USERS_LIST_PATH);
    if (route === undefined) {
      throw new Error("the users list route is not registered");
    }
    const request = new Request(`http://127.0.0.1${USERS_LIST_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ communitySlug: slug }),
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

  function expectErrorAnswer(answer: Answer, status: number, error?: string): void {
    expect(answer.status).toBe(status);
    expect(answer.cacheControl).toBe("no-store");
    if (error === undefined) {
      expect(answer.text).toBe("");
    } else {
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
  }

  async function signIn(label: string): Promise<Person> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, currentNow);
    userIds.push(session.userId);
    return { userId: session.userId, email, accessToken: session.accessToken };
  }

  async function createMarkedUser(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const created = await insertIdentityUser(identity, kms, KEY_ARN, { email });
    userIds.push(created.userId);
    const marked = await requireSetupCode(identity, { userId: created.userId, now: currentNow });
    expect(marked.outcome).toBe("marked");
    return { userId: created.userId, email };
  }

  async function createUnmarkedUser(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const created = await insertIdentityUser(identity, kms, KEY_ARN, { email });
    userIds.push(created.userId);
    return { userId: created.userId, email };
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

  async function join(
    scope: Scope,
    userId: string,
    roleKey: string | null,
    actorId = ownerA.userId,
  ): Promise<void> {
    await inRequest(() =>
      withAppTransaction(app, scope, async (tx) => {
        await addMember(tx, userId);
        if (roleKey !== null) {
          await grantRole(tx, {
            now: currentNow,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId: actorId,
          });
        }
      }),
    );
  }

  async function newIssuer(label: string, roleKey: string): Promise<Person> {
    const person = await signIn(label);
    await join(scopeA, person.userId, roleKey);
    await setFresh(person.userId, currentNow);
    return person;
  }

  async function auditFor(scope: Scope, targetUserId: string): Promise<AuditRow[]> {
    const rows = await withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<AuditRow[]>`
          select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
          from app.audit_events
          where purpose = ${ISSUE_PURPOSE}
          order by seq
        `,
    );
    return rows.filter((row) => row.target_ids.includes(targetUserId));
  }

  async function countSetupCodes(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.setup_codes where user_id = ${userId}
    `;
    return rows[0]?.n ?? 0;
  }

  async function countIssuedEvents(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n
      from identity.second_factor_events
      where user_id = ${userId} and event = 'setup_code_issued'
    `;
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
        ${new Date(currentNow.getTime() - 2 * hour)},
        ${new Date(currentNow.getTime() + (state === "open" ? hour : -hour))},
        ${state === "activated" || state === "revoked" ? new Date(currentNow.getTime() - hour) : null},
        ${state === "revoked" ? new Date(currentNow.getTime() - 60_000) : null}
      )
    `;
  }

  async function signInPre2fa(email: string): Promise<string> {
    const started = await callAuth("/v1/auth/email-otp/start", { email });
    expect(started.status).toBe(204);
    const verified = await callAuth("/v1/auth/email-otp/verify", {
      email,
      code: otpMail.lastCode,
    });
    expect(verified.status).toBe(200);
    return verifyEmailOtpAnswer.parse(JSON.parse(verified.text)).accessToken;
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
    const auth = authDeps();
    authApiRoutes = [...authRoutes(auth), ...secondFactorRoutes(auth)];

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}::uuid, ${`sc-org-a-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgB}::uuid, ${`sc-org-b-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgRo}::uuid, ${`sc-org-ro-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityA}::uuid, ${orgA}::uuid, ${slugA}, 'au'),
          (${communityB}::uuid, ${orgB}::uuid, ${slugB}, 'au'),
          (${communityRo}::uuid, ${orgRo}::uuid, ${slugRo}, 'au')
      `;
    });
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
        bootstrapOwner(tx, { now: currentNow, userId: ownerA.userId, actorUserId: ownerA.userId }),
      ),
    );
    await setFresh(ownerA.userId, currentNow);

    adminA = await signIn("admin-a");
    await join(scopeA, adminA.userId, "org_admin");
    await setFresh(adminA.userId, currentNow);

    ownerB = await signIn("owner-b");
    await inRequest(() =>
      withAppTransaction(app, scopeB, (tx) =>
        bootstrapOwner(tx, { now: currentNow, userId: ownerB.userId, actorUserId: ownerB.userId }),
      ),
    );

    ownerRo = await signIn("owner-ro");
    await inRequest(() =>
      withAppTransaction(app, scopeRo, (tx) =>
        bootstrapOwner(tx, {
          now: currentNow,
          userId: ownerRo.userId,
          actorUserId: ownerRo.userId,
        }),
      ),
    );
    await setFresh(ownerRo.userId, currentNow);
  });

  afterAll(async () => {
    for (const table of [
      "setup_codes",
      "operator_grants",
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
    currentNow = new Date("2026-12-02T12:00:00Z");
    logged = [];
    notice.calls = [];
    notice.failing = false;
    notice.onSend = undefined;
    await setFresh(ownerA.userId, currentNow);
    await setFresh(adminA.userId, currentNow);
    await setFresh(ownerRo.userId, currentNow);
  });

  describe("who may call it, and what the request must look like", () => {
    it("answers 401 with no session, a bad token or a restricted session, and changes nothing", async () => {
      const target = await createMarkedUser("target-401");
      await join(scopeA, target.userId, "staff");
      const restricted = await createSession(identity, kms, KEY_ARN, {
        userId: ownerA.userId,
        now: currentNow,
        kind: "second_factor",
      });

      expectErrorAnswer(await callIssue(undefined, target.userId), 401);
      expectErrorAnswer(await callIssue("not-a-token", target.userId), 401);
      expectErrorAnswer(await callIssue(restricted.accessToken, target.userId), 401);

      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await countIssuedEvents(target.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
    });

    it("answers 403 empty for an unknown community, 400 empty for a strict body violation and 404 empty for a foreign host", async () => {
      const target = await createMarkedUser("target-shape");
      await join(scopeA, target.userId, "staff");

      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, { slug: "no-such-slug" }),
        403,
      );
      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, { body: { userId: target.userId } }),
        400,
      );
      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, {
          body: { communitySlug: slugA, userId: "not-a-uuid" },
        }),
        400,
      );
      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, {
          body: { communitySlug: "", userId: target.userId },
        }),
        400,
      );
      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, {
          body: { communitySlug: slugA, userId: target.userId, organisationId: orgA },
        }),
        400,
      );
      expectErrorAnswer(
        await callIssue(ownerA.accessToken, target.userId, { hostname: AUTH_HOSTNAME }),
        404,
      );

      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
    });
  });

  describe("successful issue, re-issue, billing read-only and notice handling", () => {
    it("pin 25: POST /v1/access/users/setup-code answers 200 { code } with Cache-Control: no-store, works once at entry, writes one audit row and identity event, and sends notice after commit", async () => {
      const target = await createMarkedUser("target-ok");
      await join(scopeA, target.userId, "staff");

      const seenBeforeNotice: { audit: number; events: number }[] = [];
      notice.onSend = async () => {
        seenBeforeNotice.push({
          audit: (await auditFor(scopeA, target.userId)).length,
          events: await countIssuedEvents(target.userId),
        });
      };

      const answer = await callIssue(ownerA.accessToken, target.userId);
      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const parsed = issueSetupCodeResponse.parse(JSON.parse(answer.text));
      const normalised = normaliseSetupCode(parsed.code);
      expect(normalised).not.toBeNull();
      expect(parsed.code).toBe(formatSetupCode(normalised ?? ""));

      expect(seenBeforeNotice).toEqual([{ audit: 1, events: 1 }]);
      expect(await freshAt(ownerA.userId)).toBeNull();
      expect(notice.calls).toEqual([{ to: target.email, kind: "setup_code_issued" }]);

      const audit = await auditFor(scopeA, target.userId);
      expect(audit).toEqual([
        {
          action: ISSUED_ACTION,
          purpose: ISSUE_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [target.userId],
        },
      ]);
      expect(JSON.stringify(audit)).not.toContain(parsed.code);
      expect(JSON.stringify(audit)).not.toContain(normalised ?? "");

      const events = await direct<
        { actor_user_id: string | null; operator_event_id: string | null }[]
      >`
        select actor_user_id::text as actor_user_id, operator_event_id::text as operator_event_id
        from identity.second_factor_events
        where user_id = ${target.userId} and event = 'setup_code_issued'
      `;
      expect(events).toEqual([{ actor_user_id: ownerA.userId, operator_event_id: null }]);

      const sfToken = await signInPre2fa(target.email);
      const entryOnce = await callAuth(ENTRY_PATH, { code: parsed.code }, sfToken);
      expect(entryOnce.status).toBe(204);
      expect(await countSetupCodes(target.userId)).toBe(0);

      const entryTwice = await callAuth(ENTRY_PATH, { code: parsed.code }, sfToken);
      expect(entryTwice.status).toBe(400);
    });

    it("an org_admin issues to community_admin and staff, an owner issues to another owner, and upper-case userId behaves identically", async () => {
      for (const roleKey of ["community_admin", "staff"] as const) {
        await setFresh(adminA.userId, currentNow);
        const target = await createMarkedUser(`admin-issue-${roleKey}`);
        await join(scopeA, target.userId, roleKey);

        const answer = await callIssue(adminA.accessToken, target.userId);
        expect(answer.status, roleKey).toBe(200);
        expect(answer.cacheControl, roleKey).toBe("no-store");
        issueSetupCodeResponse.parse(JSON.parse(answer.text));
      }

      const secondOwner = await createMarkedUser("owner-issue-owner");
      await join(scopeA, secondOwner.userId, "org_owner");
      await setFresh(ownerA.userId, currentNow);
      const upperAnswer = await callIssue(ownerA.accessToken, secondOwner.userId.toUpperCase());
      expect(upperAnswer.status).toBe(200);
      expect(upperAnswer.cacheControl).toBe("no-store");
      expect(await auditFor(scopeA, secondOwner.userId)).toEqual([
        {
          action: ISSUED_ACTION,
          purpose: ISSUE_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [secondOwner.userId],
        },
      ]);
    });

    it("re-issuing replaces the previous code and clears an already-accepted session", async () => {
      const target = await createMarkedUser("target-reissue");
      await join(scopeA, target.userId, "staff");

      const first = await callIssue(ownerA.accessToken, target.userId);
      expect(first.status).toBe(200);
      const firstCode = issueSetupCodeResponse.parse(JSON.parse(first.text)).code;

      const sfToken = await signInPre2fa(target.email);
      const acceptedFirst = await callAuth(ENTRY_PATH, { code: firstCode }, sfToken);
      expect(acceptedFirst.status).toBe(204);

      currentNow = new Date(currentNow.getTime() + 30_000);
      await setFresh(ownerA.userId, currentNow);
      const second = await callIssue(ownerA.accessToken, target.userId);
      expect(second.status).toBe(200);
      const secondCode = issueSetupCodeResponse.parse(JSON.parse(second.text)).code;
      expect(secondCode).not.toBe(firstCode);

      // The previous session's accepted flag was cleared on re-issue, and the old code fails.
      const totpRefused = await callAuth("/v1/auth/second-factor/totp/start", {}, sfToken);
      expect(totpRefused.status).toBe(403);
      const oldRejected = await callAuth(ENTRY_PATH, { code: firstCode }, sfToken);
      expect(oldRejected.status).toBe(400);

      const newAccepted = await callAuth(ENTRY_PATH, { code: secondCode }, sfToken);
      expect(newAccepted.status).toBe(204);
      const totpOk = await callAuth("/v1/auth/second-factor/totp/start", {}, sfToken);
      expect(totpOk.status).toBe(200);
    });

    it("a notice failure after commit leaves the code and audit row in place, logs kind only, and still answers 200", async () => {
      const target = await createMarkedUser("target-notice-fail");
      await join(scopeA, target.userId, "staff");
      notice.failing = true;

      const answer = await callIssue(ownerA.accessToken, target.userId);

      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const parsed = issueSetupCodeResponse.parse(JSON.parse(answer.text));
      expect(await countSetupCodes(target.userId)).toBe(1);
      expect(await auditFor(scopeA, target.userId)).toHaveLength(1);
      expect(notice.calls).toHaveLength(0);

      const failures = logged.filter((line) => line.includes("second_factor_notice_failed"));
      expect(failures.map((line) => JSON.parse(line) as unknown)).toEqual([
        { message: "second_factor_notice_failed", fields: { kind: "setup_code_issued" } },
      ]);

      const sfToken = await signInPre2fa(target.email);
      const entry = await callAuth(ENTRY_PATH, { code: parsed.code }, sfToken);
      expect(entry.status).toBe(204);
    });

    it("allows issuing in a billing read-only organisation (billing: read)", async () => {
      const colleague = await createMarkedUser("colleague-ro");
      await join(scopeRo, colleague.userId, "staff", ownerRo.userId);
      await setFresh(ownerRo.userId, currentNow);

      const answer = await callIssue(ownerRo.accessToken, colleague.userId, { slug: slugRo });

      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      issueSetupCodeResponse.parse(JSON.parse(answer.text));
      expect(await countSetupCodes(colleague.userId)).toBe(1);
    });
  });

  describe("refusals and tenancy (two organisations)", () => {
    it("pin 23: an org_admin issuing to an org_owner answers 403 with an empty body and writes a denial row with purpose access.setup_code.issue", async () => {
      const ownerTarget = await createMarkedUser("pin23-owner");
      await join(scopeA, ownerTarget.userId, "org_owner");
      const otherOrgTarget = await createMarkedUser("pin23-orgb");
      await join(scopeB, otherOrgTarget.userId, "org_owner", ownerB.userId);

      const answer = await callIssue(adminA.accessToken, ownerTarget.userId);

      expectErrorAnswer(answer, 403);
      expect(await countSetupCodes(ownerTarget.userId)).toBe(0);
      expect(await countIssuedEvents(ownerTarget.userId)).toBe(0);
      expect(await freshAt(adminA.userId)).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
      expect(await auditFor(scopeA, ownerTarget.userId)).toEqual([
        {
          action: DENIED,
          purpose: ISSUE_PURPOSE,
          actor_id: adminA.userId,
          target_ids: [ownerTarget.userId],
        },
      ]);
    });

    it("pin 51: self-issue answers 422 { error: 'self_issue' } without calling identity and writes a denial row with purpose access.setup_code.issue", async () => {
      const peer = await createMarkedUser("pin51-orgb");
      await join(scopeB, peer.userId, "staff", ownerB.userId);

      for (const actor of [ownerA, adminA]) {
        const answer = await callIssue(actor.accessToken, actor.userId.toUpperCase());
        expectErrorAnswer(answer, 422, "self_issue");
        expect(await countSetupCodes(actor.userId)).toBe(0);
        expect(await countIssuedEvents(actor.userId)).toBe(0);
        expect(await freshAt(actor.userId)).not.toBeNull();
        expect(await auditFor(scopeA, actor.userId)).toEqual([
          {
            action: DENIED,
            purpose: ISSUE_PURPOSE,
            actor_id: actor.userId,
            target_ids: [actor.userId],
          },
        ]);
      }
      expect(notice.calls).toHaveLength(0);
    });

    it("pin 52: a non-member target answers 404 with an empty body, no code row and one denial row with purpose access.setup_code.issue", async () => {
      const unattached = await createMarkedUser("pin52-unattached");
      const memberB = await createMarkedUser("pin52-orgb");
      await join(scopeB, memberB.userId, "staff", ownerB.userId);
      const unknownId = newId();

      for (const targetId of [unattached.userId, memberB.userId, unknownId]) {
        const answer = await callIssue(ownerA.accessToken, targetId);
        expectErrorAnswer(answer, 404);
        expect(await countSetupCodes(targetId)).toBe(0);
        expect(await countIssuedEvents(targetId)).toBe(0);
        expect(await auditFor(scopeA, targetId)).toEqual([
          {
            action: DENIED,
            purpose: ISSUE_PURPOSE,
            actor_id: ownerA.userId,
            target_ids: [targetId],
          },
        ]);
      }
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
    });

    it("pin 26: an owner of organisation A naming a marked member of organisation B through A's slug gets 404 and no code row", async () => {
      const memberB = await createMarkedUser("pin26-orgb");
      await join(scopeB, memberB.userId, "staff", ownerB.userId);

      const answer = await callIssue(ownerA.accessToken, memberB.userId, { slug: slugA });

      expectErrorAnswer(answer, 404);
      expect(await countSetupCodes(memberB.userId)).toBe(0);
      expect(await countIssuedEvents(memberB.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
      expect(await auditFor(scopeA, memberB.userId)).toEqual([
        {
          action: DENIED,
          purpose: ISSUE_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [memberB.userId],
        },
      ]);
      expect(await auditFor(scopeB, memberB.userId)).toEqual([]);
    });

    it("pin 53: a marked member of two organisations answers 409 { error: 'support_required' } with no code row and spends the fresh check", async () => {
      const shared = await createMarkedUser("pin53-shared");
      await join(scopeA, shared.userId, "staff");
      await join(scopeB, shared.userId, "staff", ownerB.userId);

      const first = await callIssue(ownerA.accessToken, shared.userId);
      expectErrorAnswer(first, 409, "support_required");
      expect(await countSetupCodes(shared.userId)).toBe(0);
      expect(await countIssuedEvents(shared.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).toBeNull();
      expect(notice.calls).toHaveLength(0);
      expect(await auditFor(scopeA, shared.userId)).toEqual([
        {
          action: DENIED,
          purpose: ISSUE_PURPOSE,
          actor_id: ownerA.userId,
          target_ids: [shared.userId],
        },
      ]);

      const second = await callIssue(ownerA.accessToken, shared.userId);
      expectErrorAnswer(second, 403, "fresh_required");
      expect(await countSetupCodes(shared.userId)).toBe(0);
    });

    it("a target with a live operator grant answers 409 support_required, while revoked or expired operator grants allow issue", async () => {
      for (const state of ["activated", "open"] as const) {
        await setFresh(ownerA.userId, currentNow);
        const target = await createMarkedUser(`op-live-${state}`);
        await join(scopeA, target.userId, "staff");
        await grantOperator(target.userId, state);

        const answer = await callIssue(ownerA.accessToken, target.userId);
        expectErrorAnswer(answer, 409, "support_required");
        expect(await countSetupCodes(target.userId)).toBe(0);
        expect(await freshAt(ownerA.userId)).toBeNull();
      }

      for (const state of ["revoked", "expired"] as const) {
        await setFresh(ownerA.userId, currentNow);
        const target = await createMarkedUser(`op-dead-${state}`);
        await join(scopeA, target.userId, "staff");
        await grantOperator(target.userId, state);

        const answer = await callIssue(ownerA.accessToken, target.userId);
        expect(answer.status, state).toBe(200);
        expect(await countSetupCodes(target.userId)).toBe(1);
      }
    });

    it("pin 49: an unmarked member and a member with a factor each answer 409 { error: 'setup_code_not_required' } with no code row", async () => {
      const unmarked = await createUnmarkedUser("pin49-unmarked");
      await join(scopeA, unmarked.userId, "staff");

      const withTotp = await signIn("pin49-totp");
      await join(scopeA, withTotp.userId, "staff");

      const markedWithPasskey = await createMarkedUser("pin49-passkey");
      await join(scopeA, markedWithPasskey.userId, "staff");
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${markedWithPasskey.userId}, ${Buffer.from(newId())},
          ${Buffer.from(newId())}, 0, ${ADMIN_RP_ID}, true, ${currentNow}
        )
      `;

      for (const targetId of [unmarked.userId, withTotp.userId, markedWithPasskey.userId]) {
        await setFresh(ownerA.userId, currentNow);
        const answer = await callIssue(ownerA.accessToken, targetId);
        expectErrorAnswer(answer, 409, "setup_code_not_required");
        expect(await countSetupCodes(targetId)).toBe(0);
        expect(await countIssuedEvents(targetId)).toBe(0);
        expect(await freshAt(ownerA.userId)).toBeNull();
        expect(await auditFor(scopeA, targetId)).toEqual([]);
      }
      expect(notice.calls).toHaveLength(0);
    });

    it("no fresh check answers 403 { error: 'fresh_required' } before reading other memberships, and writes nothing", async () => {
      const shared = await createMarkedUser("no-fresh-shared");
      await join(scopeA, shared.userId, "staff");
      await join(scopeB, shared.userId, "staff", ownerB.userId);
      await setFresh(ownerA.userId, null);

      const answer = await callIssue(ownerA.accessToken, shared.userId);

      expectErrorAnswer(answer, 403, "fresh_required");
      expect(await countSetupCodes(shared.userId)).toBe(0);
      expect(await countIssuedEvents(shared.userId)).toBe(0);
      expect(await auditFor(scopeA, shared.userId)).toEqual([]);
      expect(notice.calls).toHaveLength(0);
    });

    it("a backup-code or recovery session answers 403 { error: 'recovery_session' } and writes nothing", async () => {
      const target = await createMarkedUser("target-recovery");
      await join(scopeA, target.userId, "staff");

      const recovering = await newIssuer("issuer-recovery", "org_admin");
      await direct`
        update identity.sessions
        set recovery_until = ${new Date(currentNow.getTime() + 3_600_000)}
        where user_id = ${recovering.userId} and revoked_at is null
      `;
      const backup = await newIssuer("issuer-backup", "org_admin");
      await direct`
        update identity.sessions
        set factor = 'otp_backup_code'
        where user_id = ${backup.userId} and kind = 'tenant' and revoked_at is null
      `;

      expectErrorAnswer(
        await callIssue(recovering.accessToken, target.userId),
        403,
        "recovery_session",
      );
      expectErrorAnswer(
        await callIssue(backup.accessToken, target.userId),
        403,
        "recovery_session",
      );
      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await countIssuedEvents(target.userId)).toBe(0);
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
      expect(notice.calls).toHaveLength(0);
    });

    it("a role other than owner or admin answers 403 with an empty body, keeps fresh check and writes a denial row", async () => {
      const target = await createMarkedUser("target-role-refused");
      await join(scopeA, target.userId, "staff");

      const customRole = await inRequest(() =>
        withAppTransaction(app, scopeA, (tx) =>
          createCustomRole(tx, {
            now: currentNow,
            key: `all_perms_sc_${newId().slice(-6).replaceAll("-", "")}`,
            name: `All Perms SC ${newId().slice(-6)}`,
            description: "All catalogue permissions for setup code test",
            permissions: [...catalogue()],
            actorUserId: ownerA.userId,
          }),
        ),
      );
      const custom = await signIn("issuer-custom-all");
      await inRequest(() =>
        withAppTransaction(app, scopeA, async (tx) => {
          await addMember(tx, custom.userId);
          await grantRole(tx, {
            now: currentNow,
            userId: custom.userId,
            roleKey: null,
            customRoleId: customRole.customRoleId,
            actorUserId: ownerA.userId,
          });
        }),
      );
      await setFresh(custom.userId, currentNow);

      const holders: Person[] = [custom];
      for (const roleKey of ["community_admin", "org_billing", "org_auditor", "staff"]) {
        holders.push(await newIssuer(`issuer-${roleKey}`, roleKey));
      }

      for (const holder of holders) {
        const answer = await callIssue(holder.accessToken, target.userId);
        expectErrorAnswer(answer, 403);
        expect(await freshAt(holder.userId)).not.toBeNull();
      }

      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await countIssuedEvents(target.userId)).toBe(0);
      const denied = (await auditFor(scopeA, target.userId)).filter((r) => r.action === DENIED);
      expect(denied.map((r) => r.actor_id).sort()).toEqual(holders.map((h) => h.userId).sort());
      expect(notice.calls).toHaveLength(0);
    });
  });

  describe("failures, commit order and log hygiene", () => {
    it("a missing notice sender answers 500 with an empty body and changes nothing", async () => {
      const target = await createMarkedUser("target-no-notice");
      await join(scopeA, target.userId, "staff");

      const answer = await callIssue(ownerA.accessToken, target.userId, {
        routes: accessRoutes(depsWith({ notice: undefined })),
      });

      expectErrorAnswer(answer, 500);
      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await countIssuedEvents(target.userId)).toBe(0);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
    });

    it("pin 24: if the tenant audit fails after identity commits, the answer is 500 with no code and the compensating delete removes the code row", async () => {
      const target = await createMarkedUser("pin24-audit-fail");
      await join(scopeA, target.userId, "staff");

      await direct.unsafe(`
        create or replace function public.sc_fail_issue_audit()
        returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, public
        as $$
        begin
          if new.action = '${ISSUED_ACTION}' and new.target_ids @> array['${target.userId}']::uuid[] then
            raise exception 'forced failure for ${target.email}';
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger zz_sc_fail_issue_audit
        before insert on app.audit_events
        for each row
        execute function public.sc_fail_issue_audit()
      `);
      try {
        const answer = await callIssue(ownerA.accessToken, target.userId);

        expectErrorAnswer(answer, 500);
        expect(await countSetupCodes(target.userId)).toBe(0);
        expect(await auditFor(scopeA, target.userId)).toEqual([]);
        expect(notice.calls).toHaveLength(0);

        const parsedLogs = logged.map(
          (line) => JSON.parse(line) as { message: string; fields: Record<string, unknown> },
        );
        expect(parsedLogs).toContainEqual({
          message: "setup_code_audit_failed",
          fields: {
            requestId: REQUEST_ID,
            actorUserId: ownerA.userId,
            targetUserId: target.userId,
            compensated: true,
          },
        });
        expect(logged.join("\n")).toContain('"status":500');
      } finally {
        await direct.unsafe("drop trigger if exists zz_sc_fail_issue_audit on app.audit_events");
        await direct.unsafe("drop function if exists public.sc_fail_issue_audit()");
      }
    });

    it("pin 65: if the identity call throws after its commit, the answer is 500 with no code and the compensating delete removes the code row", async () => {
      const target = await createMarkedUser("pin65-thrown");
      await join(scopeA, target.userId, "staff");

      // The seam is the route's own `checkout` dependency: the identity call that issues the code
      // runs for real and commits, then throws before the route sees its outcome. Other identity
      // calls (the session lookup, the compensating delete) pass through untouched.
      let issueCommitted = 0;
      let identityCalls = 0;
      const throwingAfterCommit = async <T>(
        role: Role,
        run: (sql: never) => Promise<T>,
      ): Promise<T> => {
        if (role !== "identity") {
          return checkout(role, run);
        }
        identityCalls += 1;
        const result = await checkout(role, run);
        if ((result as { outcome?: string } | null)?.outcome === "issued") {
          issueCommitted += 1;
          throw new Error(`identity connection lost after commit for ${target.email}`);
        }
        return result;
      };
      const throwingRoutes = accessRoutes(depsWith({ checkout: throwingAfterCommit }));

      const answer = await callIssue(ownerA.accessToken, target.userId, {
        routes: throwingRoutes,
      });

      expectErrorAnswer(answer, 500);
      expect(issueCommitted).toBe(1);
      expect(identityCalls).toBeGreaterThanOrEqual(2);
      expect(await countSetupCodes(target.userId)).toBe(0);
      expect(await auditFor(scopeA, target.userId)).toEqual([]);
      expect(notice.calls).toHaveLength(0);

      const parsedLogs = logged.map(
        (line) => JSON.parse(line) as { message: string; fields: Record<string, unknown> },
      );
      expect(parsedLogs).toContainEqual({
        message: "setup_code_audit_failed",
        fields: {
          requestId: REQUEST_ID,
          actorUserId: ownerA.userId,
          targetUserId: target.userId,
          compensated: true,
        },
      });
      expect(logged.join("\n")).not.toContain(target.email);
    });

    it("pin 30: no captured log line or error body contains the code (plain or grouped) or an address on issue, notice failure, audit failure or refusals", async () => {
      const consoleLines: string[] = [];
      const originalLog = console.log;
      console.log = (line: unknown) => {
        consoleLines.push(String(line));
      };

      const answers: Answer[] = [];
      const issuedCodes: string[] = [];
      try {
        const targetOk = await createMarkedUser("pin30-ok");
        await join(scopeA, targetOk.userId, "staff");
        const okAnswer = await callIssue(ownerA.accessToken, targetOk.userId);
        answers.push(okAnswer);
        if (okAnswer.status === 200) {
          issuedCodes.push(issueSetupCodeResponse.parse(JSON.parse(okAnswer.text)).code);
        }

        await setFresh(ownerA.userId, currentNow);
        notice.failing = true;
        const noticeFailAnswer = await callIssue(ownerA.accessToken, targetOk.userId);
        answers.push(noticeFailAnswer);
        if (noticeFailAnswer.status === 200) {
          issuedCodes.push(issueSetupCodeResponse.parse(JSON.parse(noticeFailAnswer.text)).code);
        }
        notice.failing = false;

        await setFresh(ownerA.userId, currentNow);
        const auditTarget = await createMarkedUser("pin30-audit");
        await join(scopeA, auditTarget.userId, "staff");
        await direct.unsafe(`
          create or replace function public.sc_fail_issue_audit_log()
          returns trigger
          language plpgsql
          security definer
          set search_path = pg_catalog, public
          as $$
          begin
            if new.action = '${ISSUED_ACTION}' and new.target_ids @> array['${auditTarget.userId}']::uuid[] then
              raise exception 'forced failure for ${auditTarget.email}';
            end if;
            return new;
          end;
          $$
        `);
        await direct.unsafe(`
          create trigger zz_sc_fail_issue_audit_log
          before insert on app.audit_events
          for each row
          execute function public.sc_fail_issue_audit_log()
        `);
        try {
          answers.push(await callIssue(ownerA.accessToken, auditTarget.userId));
        } finally {
          await direct.unsafe(
            "drop trigger if exists zz_sc_fail_issue_audit_log on app.audit_events",
          );
          await direct.unsafe("drop function if exists public.sc_fail_issue_audit_log()");
        }

        await setFresh(ownerA.userId, currentNow);
        const unmarked = await createUnmarkedUser("pin30-unmarked");
        await join(scopeA, unmarked.userId, "staff");
        answers.push(await callIssue(ownerA.accessToken, unmarked.userId));
        await setFresh(ownerA.userId, currentNow);
        answers.push(await callIssue(ownerA.accessToken, ownerA.userId));
        answers.push(
          await callIssue(ownerA.accessToken, targetOk.userId, { slug: "no-such-slug" }),
        );

        expect(answers.map((a) => a.status)).toEqual([200, 200, 500, 409, 422, 403]);
        expect(issuedCodes).toHaveLength(2);

        const allLogs = [...logged, ...consoleLines].join("\n");
        for (const grouped of issuedCodes) {
          const plain = normaliseSetupCode(grouped) ?? grouped;
          expect(allLogs).not.toContain(grouped);
          expect(allLogs).not.toContain(plain);
        }
        for (const address of addresses) {
          expect(allLogs).not.toContain(address);
          for (const answer of answers) {
            expect(answer.text).not.toContain(address);
          }
        }
        expect(allLogs).not.toContain("@");
        expect(allLogs).not.toContain(API_HOSTNAME);
        expect(allLogs).not.toContain(AUTH_HOSTNAME);
        expect(allLogs).not.toContain("forced failure");
        expect(allLogs).not.toMatch(/\b(select|insert|update|delete)\b/i);
        expect(allLogs).not.toMatch(/\bat\s+\S+\s+\(/);
        expect(allLogs).not.toMatch(/stack|node_modules/i);
      } finally {
        console.log = originalLog;
      }
    });
  });

  describe("users list awaitingSetupCode", () => {
    it("sets awaitingSetupCode true only for marked members with no confirmed TOTP or verified passkey, and clears it after first-factor set-up", async () => {
      const unmarked = await createUnmarkedUser("ul-unmarked");
      const markedNoFactor = await createMarkedUser("ul-marked");
      const markedUnconfirmedTotp = await createMarkedUser("ul-unconfirmed-totp");
      const markedUnverifiedPasskey = await createMarkedUser("ul-unverified-pk");
      const markedWithPasskey = await createMarkedUser("ul-verified-pk");
      const markedThenSetup = await createMarkedUser("ul-setup-done");

      for (const u of [
        unmarked,
        markedNoFactor,
        markedUnconfirmedTotp,
        markedUnverifiedPasskey,
        markedWithPasskey,
        markedThenSetup,
      ]) {
        await join(scopeA, u.userId, "staff");
      }

      await direct`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (
          ${newId()}, ${markedUnconfirmedTotp.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
          null, ${currentNow}
        )
      `;
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values
          (
            ${newId()}, ${markedUnverifiedPasskey.userId}, ${Buffer.from(newId())},
            ${Buffer.from(newId())}, 0, ${ADMIN_RP_ID}, false, ${currentNow}
          ),
          (
            ${newId()}, ${markedWithPasskey.userId}, ${Buffer.from(newId())},
            ${Buffer.from(newId())}, 0, ${ADMIN_RP_ID}, true, ${currentNow}
          )
      `;

      const listBefore = await callUsersList(ownerA.accessToken);
      expect(listBefore.status).toBe(200);
      const parsedBefore = listUsersResponse.parse(JSON.parse(listBefore.text));
      const byIdBefore = new Map(parsedBefore.users.map((row) => [row.userId, row]));

      expect(byIdBefore.get(ownerA.userId)?.awaitingSetupCode).toBe(false);
      expect(byIdBefore.get(unmarked.userId)?.awaitingSetupCode).toBe(false);
      expect(byIdBefore.get(markedNoFactor.userId)?.awaitingSetupCode).toBe(true);
      expect(byIdBefore.get(markedUnconfirmedTotp.userId)?.awaitingSetupCode).toBe(true);
      expect(byIdBefore.get(markedUnverifiedPasskey.userId)?.awaitingSetupCode).toBe(true);
      expect(byIdBefore.get(markedWithPasskey.userId)?.awaitingSetupCode).toBe(false);
      expect(byIdBefore.get(markedThenSetup.userId)?.awaitingSetupCode).toBe(true);

      // Issue a code to markedThenSetup, accept it and confirm TOTP: awaitingSetupCode becomes false.
      await setFresh(ownerA.userId, currentNow);
      const issued = await callIssue(ownerA.accessToken, markedThenSetup.userId);
      expect(issued.status).toBe(200);
      const { code } = issueSetupCodeResponse.parse(JSON.parse(issued.text));
      const sfToken = await signInPre2fa(markedThenSetup.email);
      expect((await callAuth(ENTRY_PATH, { code }, sfToken)).status).toBe(204);
      const started = await callAuth("/v1/auth/second-factor/totp/start", {}, sfToken);
      expect(started.status).toBe(200);
      const { secret } = totpStartAnswer.parse(JSON.parse(started.text));
      const confirmed = await callAuth(
        "/v1/auth/second-factor/totp/confirm",
        { code: generateTotpCode(secret, currentNow) },
        sfToken,
      );
      expect(confirmed.status).toBe(200);
      firstFactorBackupCodesAnswer.parse(JSON.parse(confirmed.text));

      const listAfter = await callUsersList(ownerA.accessToken);
      expect(listAfter.status).toBe(200);
      const parsedAfter = listUsersResponse.parse(JSON.parse(listAfter.text));
      const byIdAfter = new Map(parsedAfter.users.map((row) => [row.userId, row]));
      expect(byIdAfter.get(markedThenSetup.userId)?.awaitingSetupCode).toBe(false);
    });
  });
});
