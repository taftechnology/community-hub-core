import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapOwner,
  createCustomRole,
  grantRole,
  setMemberStatus,
} from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  listCommunitiesResponse,
  listUsersResponse,
  type ListCommunitiesResponse,
  type ListUsersResponse,
} from "@community-hub/contracts/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { rejectingSecondFactorNotice, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { catalogue } from "@community-hub/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { householdRoutes } from "./household-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { signInWithTotp } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const PORT = 18495;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const DEACTIVATE_PATH = "/v1/access/members/deactivate";
const REACTIVATE_PATH = "/v1/access/members/reactivate";
const DENIED = "access.permission.denied";
const DEACTIVATED = "access.member.deactivated";
const REACTIVATED = "access.member.reactivated";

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

type Scope = {
  orgId: string;
  communityId: string;
  slug: string;
};

type SignedInUser = {
  userId: string;
  email: string;
  bearer: string;
};

type AuditRow = {
  actor_id: string | null;
  action: string;
  purpose: string;
  target_ids: string[];
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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
      OPS_HOSTNAME: "ops.au.example.test",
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
  return read.env;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

function post(
  hostname: string,
  pathName: string,
  body: unknown,
  authorization?: string,
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": hostname,
  });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("member status routes (deactivate, reactivate, users/list status)", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  let server: Server;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  beforeAll(async () => {
    const runtime = loadRuntime();
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));

    const routes = [
      ...authRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail,
        notice: rejectingSecondFactorNotice,
        now: () => now,
        authHostname: AUTH_HOSTNAME,
        log: () => undefined,
      }),
      ...secondFactorRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail,
        notice: rejectingSecondFactorNotice,
        now: () => now,
        authHostname: AUTH_HOSTNAME,
        log: () => undefined,
      }),
      ...accessRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...householdRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        files: undefined,
        log: () => undefined,
        guardLog: () => undefined,
      }),
    ];

    server = startServer({ env: envFor(PORT), routes, signals: { on: () => undefined } });
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  beforeEach(async () => {
    await identity`delete from identity.backup_codes`;
    await identity`delete from identity.totp_credentials`;
    await identity`delete from identity.sessions`;
    await identity`delete from identity.passkey_credentials`;
    await identity`delete from identity.passkey_challenges`;
    await identity`delete from identity.otp_challenges`;
    await identity`delete from identity.users`;
    await identity`delete from identity.identity_keys`;
  });

  async function createSession(email: string): Promise<SignedInUser> {
    const result = await signInWithTotp(fetch, email, {
      origin: `http://127.0.0.1:${PORT}`,
      hostname: AUTH_HOSTNAME,
      readEmailCode: () => mail.last?.code ?? "",
      now: () => now,
    });
    return {
      userId: result.userId,
      email,
      bearer: `Bearer ${result.accessToken}`,
    };
  }

  async function setupTwoOrgs(): Promise<{
    scopeA1: Scope;
    scopeA2: Scope;
    scopeB1: Scope;
    ownerA: SignedInUser;
    ownerB: SignedInUser;
  }> {
    const orgA = newId();
    const orgB = newId();
    const scopeA1: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `ms-a1-${newId().slice(-8)}`,
    };
    const scopeA2: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `ms-a2-${newId().slice(-8)}`,
    };
    const scopeB1: Scope = {
      orgId: orgB,
      communityId: newId(),
      slug: `ms-b1-${newId().slice(-8)}`,
    };
    const planKey = `ms_plan_${newId().slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}, ${`ms-org-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`ms-org-b-${orgB}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${scopeA1.communityId}, ${orgA}, ${scopeA1.slug}, 'au'),
          (${scopeA2.communityId}, ${orgA}, ${scopeA2.slug}, 'au'),
          (${scopeB1.communityId}, ${orgB}, ${scopeB1.slug}, 'au')
      `;
    });

    await assignPlan(platform, { organisationId: orgA, planKey, now });
    await assignPlan(platform, { organisationId: orgB, planKey, now });

    const ownerA = await createSession(`owner-a-${newId().slice(-8)}@example.test`);
    const ownerB = await createSession(`owner-b-${newId().slice(-8)}@example.test`);

    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(app, scopeA1, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerA.userId, actorUserId: ownerA.userId }),
      );
      await withAppTransaction(app, scopeB1, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerB.userId, actorUserId: ownerB.userId }),
      );
    });

    return { scopeA1, scopeA2, scopeB1, ownerA, ownerB };
  }

  async function addMemberWithRole(
    scope: Scope,
    actorUserId: string,
    userId: string,
    roleKey: string | null,
  ): Promise<void> {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        await addMember(tx, userId);
        if (roleKey !== null) {
          await grantRole(tx, {
            now,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId,
          });
        }
      }),
    );
  }

  async function readAudits(scope: Scope): Promise<AuditRow[]> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<AuditRow[]>`
          select actor_id::text as actor_id, action, purpose, target_ids::text[] as target_ids
          from app.audit_events
          where org_id = current_setting('app.org_id')::uuid
          order by seq asc
        `,
      ),
    );
  }

  async function statusOf(scope: Scope, userId: string): Promise<string | null> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status
          from app.organisation_members
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${userId}::uuid
        `;
        return rows[0]?.status ?? null;
      }),
    );
  }

  it("b2b pin 15: an org_admin cannot deactivate or reactivate a deactivated org_owner (403 with denial rows)", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const admin = await createSession(`admin-${newId().slice(-8)}@example.test`);
    const deactivatedOwner = await createSession(`deact-owner-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scopeA1, ownerA.userId, admin.userId, "org_admin");
    await addMemberWithRole(scopeA1, ownerA.userId, deactivatedOwner.userId, "org_owner");
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now,
          userId: deactivatedOwner.userId,
          status: "deactivated",
          actorUserId: ownerA.userId,
        }),
      ),
    );

    const before = (await readAudits(scopeA1)).length;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: deactivatedOwner.userId },
      admin.bearer,
    );
    expect(deactRes.status).toBe(403);
    expect(deactRes.headers.get("cache-control")).toBe("no-store");
    expect(await deactRes.text()).toBe("");

    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: deactivatedOwner.userId },
      admin.bearer,
    );
    expect(reactRes.status).toBe(403);
    expect(reactRes.headers.get("cache-control")).toBe("no-store");
    expect(await reactRes.text()).toBe("");
    expect(await statusOf(scopeA1, deactivatedOwner.userId)).toBe("deactivated");

    const denials = (await readAudits(scopeA1)).slice(before);
    expect(denials).toEqual([
      {
        actor_id: admin.userId,
        action: DENIED,
        purpose: DEACTIVATED,
        target_ids: [deactivatedOwner.userId],
      },
      {
        actor_id: admin.userId,
        action: DENIED,
        purpose: REACTIVATED,
        target_ids: [deactivatedOwner.userId],
      },
    ]);
  });

  it("b2b pin 20: a holder of a custom role with every catalogue permission and no organisation role is refused on deactivate and reactivate (403)", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const customHolder = await createSession(`custom-all-${newId().slice(-8)}@example.test`);
    const activeStaff = await createSession(`staff-act-${newId().slice(-8)}@example.test`);
    const deactStaff = await createSession(`staff-deact-${newId().slice(-8)}@example.test`);

    await addMemberWithRole(scopeA1, ownerA.userId, customHolder.userId, null);
    await addMemberWithRole(scopeA1, ownerA.userId, activeStaff.userId, "staff");
    await addMemberWithRole(scopeA1, ownerA.userId, deactStaff.userId, "staff");

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA1, async (tx) => {
        const role = await createCustomRole(tx, {
          now,
          key: "all_catalogue",
          name: "All Catalogue",
          description: "Holds every catalogue permission",
          permissions: [...catalogue()],
          actorUserId: ownerA.userId,
        });
        await grantRole(tx, {
          now,
          userId: customHolder.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA.userId,
        });
        await setMemberStatus(tx, {
          now,
          userId: deactStaff.userId,
          status: "deactivated",
          actorUserId: ownerA.userId,
        });
      }),
    );

    const before = (await readAudits(scopeA1)).length;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: activeStaff.userId },
      customHolder.bearer,
    );
    expect(deactRes.status).toBe(403);
    expect(await statusOf(scopeA1, activeStaff.userId)).toBe("active");

    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: deactStaff.userId },
      customHolder.bearer,
    );
    expect(reactRes.status).toBe(403);
    expect(await statusOf(scopeA1, deactStaff.userId)).toBe("deactivated");

    const denials = (await readAudits(scopeA1)).slice(before);
    expect(denials).toEqual([
      {
        actor_id: customHolder.userId,
        action: DENIED,
        purpose: DEACTIVATED,
        target_ids: [activeStaff.userId],
      },
      {
        actor_id: customHolder.userId,
        action: DENIED,
        purpose: REACTIVATED,
        target_ids: [deactStaff.userId],
      },
    ]);
  });

  it("b2b pin 21: an org_admin cannot act on an active org_owner (403)", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const admin = await createSession(`admin21-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scopeA1, ownerA.userId, admin.userId, "org_admin");

    const before = (await readAudits(scopeA1)).length;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: ownerA.userId },
      admin.bearer,
    );
    expect(deactRes.status).toBe(403);
    expect(await statusOf(scopeA1, ownerA.userId)).toBe("active");

    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: ownerA.userId },
      admin.bearer,
    );
    expect(reactRes.status).toBe(403);

    const denials = (await readAudits(scopeA1)).slice(before);
    expect(denials).toEqual([
      {
        actor_id: admin.userId,
        action: DENIED,
        purpose: DEACTIVATED,
        target_ids: [ownerA.userId],
      },
      {
        actor_id: admin.userId,
        action: DENIED,
        purpose: REACTIVATED,
        target_ids: [ownerA.userId],
      },
    ]);
  });

  it("b2b pin 22: self deactivate and self reactivate are refused (422 self with denial rows)", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const before = (await readAudits(scopeA1)).length;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: ownerA.userId },
      ownerA.bearer,
    );
    expect(deactRes.status).toBe(422);
    expect(deactRes.headers.get("cache-control")).toBe("no-store");
    expect(await deactRes.json()).toEqual({ error: "self" });
    expect(await statusOf(scopeA1, ownerA.userId)).toBe("active");

    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: ownerA.userId },
      ownerA.bearer,
    );
    expect(reactRes.status).toBe(422);
    expect(reactRes.headers.get("cache-control")).toBe("no-store");
    expect(await reactRes.json()).toEqual({ error: "self" });

    const denials = (await readAudits(scopeA1)).slice(before);
    expect(denials).toEqual([
      {
        actor_id: ownerA.userId,
        action: DENIED,
        purpose: DEACTIVATED,
        target_ids: [ownerA.userId],
      },
      {
        actor_id: ownerA.userId,
        action: DENIED,
        purpose: REACTIVATED,
        target_ids: [ownerA.userId],
      },
    ]);
  });

  it("b2b pin 24: after deactivation the member's next request to POST /v1/households/list is refused in A1 and A2, succeeds in B1, communities/list omits A1 and A2, and after reactivation all succeed", async () => {
    const { scopeA1, scopeA2, scopeB1, ownerA, ownerB } = await setupTwoOrgs();
    const adminA = await createSession(`admin24-${newId().slice(-8)}@example.test`);
    const shared = await createSession(`shared24-${newId().slice(-8)}@example.test`);

    await addMemberWithRole(scopeA1, ownerA.userId, adminA.userId, "org_admin");
    await addMemberWithRole(scopeA1, ownerA.userId, shared.userId, "community_admin");
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA2, (tx) =>
        grantRole(tx, {
          now,
          userId: shared.userId,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: ownerA.userId,
        }),
      ),
    );
    await addMemberWithRole(scopeB1, ownerB.userId, shared.userId, "community_admin");

    // Before deactivation: households/list works in A1, A2, B1 and communities/list shows all three
    for (const scope of [scopeA1, scopeA2, scopeB1]) {
      const hhRes = await post(
        API_HOSTNAME,
        "/v1/households/list",
        { communitySlug: scope.slug },
        shared.bearer,
      );
      expect(hhRes.status).toBe(200);
    }
    const commsBeforeRes = await post(
      API_HOSTNAME,
      "/v1/access/communities/list",
      {},
      shared.bearer,
    );
    expect(commsBeforeRes.status).toBe(200);
    const commsBefore = listCommunitiesResponse.parse(
      await commsBeforeRes.json(),
    ) as ListCommunitiesResponse;
    expect(commsBefore.communities.map((c) => c.id).sort()).toEqual(
      [scopeA1.communityId, scopeA2.communityId, scopeB1.communityId].sort(),
    );

    // Deactivate shared member in A
    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: shared.userId },
      adminA.bearer,
    );
    expect(deactRes.status).toBe(200);
    expect(deactRes.headers.get("cache-control")).toBe("no-store");
    expect(await deactRes.json()).toEqual({});

    // Next request: households/list refused in A1 and A2, still 200 in B1
    for (const scope of [scopeA1, scopeA2]) {
      const hhRefused = await post(
        API_HOSTNAME,
        "/v1/households/list",
        { communitySlug: scope.slug },
        shared.bearer,
      );
      expect(hhRefused.status).toBe(403);
    }
    const hhB = await post(
      API_HOSTNAME,
      "/v1/households/list",
      { communitySlug: scopeB1.slug },
      shared.bearer,
    );
    expect(hhB.status).toBe(200);

    // communities/list omits A1 and A2 and still lists B1
    const commsDeactRes = await post(
      API_HOSTNAME,
      "/v1/access/communities/list",
      {},
      shared.bearer,
    );
    expect(commsDeactRes.status).toBe(200);
    const commsDeact = listCommunitiesResponse.parse(await commsDeactRes.json());
    expect(commsDeact.communities.map((c) => c.id)).toEqual([scopeB1.communityId]);

    // Reactivate shared member in A
    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: shared.userId },
      adminA.bearer,
    );
    expect(reactRes.status).toBe(200);
    expect(reactRes.headers.get("cache-control")).toBe("no-store");
    expect(await reactRes.json()).toEqual({});

    // All three communities and households/list succeed again with the same roles
    for (const scope of [scopeA1, scopeA2, scopeB1]) {
      const hhRestored = await post(
        API_HOSTNAME,
        "/v1/households/list",
        { communitySlug: scope.slug },
        shared.bearer,
      );
      expect(hhRestored.status).toBe(200);
    }
    const commsAfterRes = await post(
      API_HOSTNAME,
      "/v1/access/communities/list",
      {},
      shared.bearer,
    );
    expect(commsAfterRes.status).toBe(200);
    const commsAfter = listCommunitiesResponse.parse(await commsAfterRes.json());
    expect(commsAfter.communities.map((c) => c.id).sort()).toEqual(
      [scopeA1.communityId, scopeA2.communityId, scopeB1.communityId].sort(),
    );
  });

  it("b2b pin 29: deactivate and reactivate write audit rows with targetIds carrying only the user id and repeat calls are 200 no-ops with no new audit row", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const adminA = await createSession(`admin29-${newId().slice(-8)}@example.test`);
    const otherAdmin = await createSession(`other-admin29-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scopeA1, ownerA.userId, adminA.userId, "org_admin");
    await addMemberWithRole(scopeA1, ownerA.userId, otherAdmin.userId, "org_admin");

    const before = (await readAudits(scopeA1)).length;

    const deact1 = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: otherAdmin.userId },
      adminA.bearer,
    );
    expect(deact1.status).toBe(200);
    expect(await deact1.json()).toEqual({});

    const deact2 = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: otherAdmin.userId },
      adminA.bearer,
    );
    expect(deact2.status).toBe(200);
    expect(await deact2.json()).toEqual({});

    // org_admin reactivating another org_admin succeeds
    const react1 = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: otherAdmin.userId },
      adminA.bearer,
    );
    expect(react1.status).toBe(200);
    expect(await react1.json()).toEqual({});

    const react2 = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: otherAdmin.userId },
      adminA.bearer,
    );
    expect(react2.status).toBe(200);
    expect(await react2.json()).toEqual({});

    const rows = (await readAudits(scopeA1)).slice(before);
    expect(rows).toEqual([
      {
        actor_id: adminA.userId,
        action: DEACTIVATED,
        purpose: DEACTIVATED,
        target_ids: [otherAdmin.userId],
      },
      {
        actor_id: adminA.userId,
        action: REACTIVATED,
        purpose: REACTIVATED,
        target_ids: [otherAdmin.userId],
      },
    ]);
  });

  it("returns 404 for a non-member in A who belongs only to B, 400 on extra fields, 404 on foreign host, and 401 unauthenticated", async () => {
    const { scopeA1, scopeB1, ownerA, ownerB } = await setupTwoOrgs();
    const memberB = await createSession(`memberb-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scopeB1, ownerB.userId, memberB.userId, "staff");

    for (const pathName of [DEACTIVATE_PATH, REACTIVATE_PATH]) {
      const notMember = await post(
        API_HOSTNAME,
        pathName,
        { communitySlug: scopeA1.slug, userId: memberB.userId },
        ownerA.bearer,
      );
      expect(notMember.status).toBe(404);
      expect(notMember.headers.get("cache-control")).toBe("no-store");
      expect(await notMember.text()).toBe("");
      expect(await statusOf(scopeB1, memberB.userId)).toBe("active");

      const extraField = await post(
        API_HOSTNAME,
        pathName,
        { communitySlug: scopeA1.slug, userId: memberB.userId, extra: true },
        ownerA.bearer,
      );
      expect(extraField.status).toBe(400);
      expect(extraField.headers.get("cache-control")).toBe("no-store");

      const foreign = await post(
        "wrong.example.test",
        pathName,
        { communitySlug: scopeA1.slug, userId: memberB.userId },
        ownerA.bearer,
      );
      expect(foreign.status).toBe(404);
      expect(foreign.headers.get("cache-control")).toBe("no-store");

      const unauth = await post(API_HOSTNAME, pathName, {
        communitySlug: scopeA1.slug,
        userId: memberB.userId,
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("billing read-only allows deactivate (200) and refuses reactivate (402)", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const staff = await createSession(`billing-staff-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scopeA1, ownerA.userId, staff.userId, "staff");

    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scopeA1.orgId}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, 'canceled')
    `;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId },
      ownerA.bearer,
    );
    expect(deactRes.status).toBe(200);
    expect(await statusOf(scopeA1, staff.userId)).toBe("deactivated");

    const reactRes = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId },
      ownerA.bearer,
    );
    expect(reactRes.status).toBe(402);
    expect(await statusOf(scopeA1, staff.userId)).toBe("deactivated");
  });

  it("users/list carries status on active, deactivated, and hidden minor-linked rows", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const activeStaff = await createSession(`ul-active-${newId().slice(-8)}@example.test`);
    const deactivatedMinorUser = await createSession(`ul-minor-${newId().slice(-8)}@example.test`);
    const communityAdmin = await createSession(`ul-admin-${newId().slice(-8)}@example.test`);

    await addMemberWithRole(scopeA1, ownerA.userId, activeStaff.userId, "staff");
    await addMemberWithRole(scopeA1, ownerA.userId, deactivatedMinorUser.userId, "member");
    await addMemberWithRole(scopeA1, ownerA.userId, communityAdmin.userId, "community_admin");

    let minorPersonId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA1, async (tx) => {
        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Status Household",
          actorUserId: ownerA.userId,
        });
        const minor = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: hh.householdId,
          dateOfBirth: "2016-06-06",
          givenName: "HiddenStatusChild",
          familyName: "Test",
          email: null,
          phone: null,
          actorUserId: ownerA.userId,
        });
        minorPersonId = minor.personId;
      }),
    );

    await direct`
      insert into app.user_links (id, org_id, community_id, user_id, person_id)
      values (${newId()}, ${scopeA1.orgId}, ${scopeA1.communityId}, ${deactivatedMinorUser.userId}, ${minorPersonId})
    `;

    const deactRes = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: deactivatedMinorUser.userId },
      ownerA.bearer,
    );
    expect(deactRes.status).toBe(200);

    for (const caller of [communityAdmin, activeStaff]) {
      const res = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: scopeA1.slug },
        caller.bearer,
      );
      expect(res.status).toBe(200);
      const body = listUsersResponse.parse(await res.json()) as ListUsersResponse;
      const byId = new Map(body.users.map((u) => [u.userId, u]));
      expect(byId.get(ownerA.userId)?.status).toBe("active");
      expect(byId.get(activeStaff.userId)?.status).toBe("active");
      expect(byId.get(deactivatedMinorUser.userId)?.status).toBe("deactivated");
      if (caller === communityAdmin) {
        expect(byId.get(deactivatedMinorUser.userId)?.minor).toBe(true);
      } else {
        expect(byId.get(deactivatedMinorUser.userId)?.minor).toBe(false);
        expect(byId.get(deactivatedMinorUser.userId)?.personId).toBeNull();
      }
    }
  });
});
