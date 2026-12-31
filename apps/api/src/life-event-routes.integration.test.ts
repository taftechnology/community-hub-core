import { readFileSync } from "node:fs";
import type { Server } from "node:http";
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
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { lifeEventRoutes, type LifeEventLog } from "./life-event-routes.js";
import { startServer } from "./server.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18479;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";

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

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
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
      APP_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:app",
      ].join(":"),
      IDENTITY_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:identity",
      ].join(":"),
      PLATFORM_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:platform",
      ].join(":"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("Failed to read test env");
  }
  return read.env;
}

describe("life event routes integration tests (Pins 6, 7, 8, 9, 11, 14)", () => {
  const now = new Date("2026-11-01T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let directSql: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];

  const orgIdA = newId();
  const orgIdB = newId();
  const orgIdC = newId();
  const communityIdA1 = newId();
  const communityIdA2 = newId();
  const communityIdB1 = newId();
  const communityIdC = newId();

  const slugA1 = `le-comm-a1-${newId().slice(-8)}`;
  const slugA2 = `le-comm-a2-${newId().slice(-8)}`;
  const slugB1 = `le-comm-b1-${newId().slice(-8)}`;
  const slugC = `le-comm-c-${newId().slice(-8)}`;

  let allPermissionsToken: string;
  let viewOnlyToken: string;
  let restrictedOnlyToken: string;
  let manageOnlyToken: string;
  let noRoleToken: string;
  let ownerB1Token: string;
  let tokenC: string;

  let adultPersonA1: { personId: string };
  let minorPersonA1: { personId: string };
  let adultPersonA2: { personId: string };
  let adultPersonB1: { personId: string };

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  async function signIn(email: string): Promise<{ userId: string; accessToken: string }> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
    userIds.push(session.userId);
    return session;
  }

  async function postRoute(pathName: string, body: unknown, token?: string): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
  });

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    const env = envFor(PORT);
    const routes = lifeEventRoutes({
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      files: undefined,
      log: (() => undefined) as LifeEventLog,
      guardLog: () => undefined,
    });

    server = startServer({
      env,
      routes,
    });

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });

    // 1. Setup organisations and communities in platform
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgIdA}::uuid, ${`le-org-a-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgIdB}::uuid, ${`le-org-b-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgIdC}::uuid, ${`le-org-c-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityIdA1}::uuid, ${orgIdA}::uuid, ${slugA1}, 'au'),
          (${communityIdA2}::uuid, ${orgIdA}::uuid, ${slugA2}, 'au'),
          (${communityIdB1}::uuid, ${orgIdB}::uuid, ${slugB1}, 'au'),
          (${communityIdC}::uuid, ${orgIdC}::uuid, ${slugC}, 'au')
      `;
    });

    // 2. Setup plans, entitlements, and billing accounts
    const planKeyWithHh = `le_plan_hh_${orgIdA.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKeyWithHh,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: orgIdA, planKey: planKeyWithHh, now });
    await assignPlan(platform, { organisationId: orgIdB, planKey: planKeyWithHh, now });

    const planKeyNoHh = `le_plan_no_hh_${orgIdC.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKeyNoHh,
      entitlements: [{ key: "people.directory", limit: null }],
    });
    await assignPlan(platform, { organisationId: orgIdC, planKey: planKeyNoHh, now });

    const cusA = `cus_${newId().replaceAll("-", "")}`;
    const subA = `sub_${newId().replaceAll("-", "")}`;
    const cusB = `cus_${newId().replaceAll("-", "")}`;
    const subB = `sub_${newId().replaceAll("-", "")}`;
    const cusC = `cus_${newId().replaceAll("-", "")}`;
    const subC = `sub_${newId().replaceAll("-", "")}`;

    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values
        (${orgIdA}::uuid, 'self_serve', ${cusA}, ${subA}, 'active'),
        (${orgIdB}::uuid, 'self_serve', ${cusB}, ${subB}, 'active'),
        (${orgIdC}::uuid, 'self_serve', ${cusC}, ${subC}, 'active')
    `;

    // 3. Setup users & role grants
    const uAll = await signIn(`admin-${newId().slice(-8)}@example.test`);
    allPermissionsToken = uAll.accessToken;

    const uManage = await signIn(`manage-${newId().slice(-8)}@example.test`);
    manageOnlyToken = uManage.accessToken;

    const uRestricted = await signIn(`restricted-${newId().slice(-8)}@example.test`);
    restrictedOnlyToken = uRestricted.accessToken;

    const uView = await signIn(`view-${newId().slice(-8)}@example.test`);
    viewOnlyToken = uView.accessToken;

    const uNone = await signIn(`norole-${newId().slice(-8)}@example.test`);
    noRoleToken = uNone.accessToken;

    // Grants on community A1
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        // Bootstrap uAll as owner (holds people.manage, people.view, people.restricted.read)
        await bootstrapOwner(tx, {
          now,
          userId: uAll.userId,
          actorUserId: uAll.userId,
        });

        // Create roles and grant
        const roleManage = await createCustomRole(tx, {
          now,
          key: `manage_only_${newId().slice(-8)}`,
          name: `Manage Only ${newId().slice(-8)}`,
          description: "People manage only",
          permissions: ["people.manage"],
          actorUserId: uAll.userId,
        });
        await addMember(tx, uManage.userId);
        await grantRole(tx, {
          now,
          userId: uManage.userId,
          roleKey: null,
          customRoleId: roleManage.customRoleId,
          actorUserId: uAll.userId,
        });

        const roleRestricted = await createCustomRole(tx, {
          now,
          key: `restricted_only_${newId().slice(-8)}`,
          name: `Restricted Only ${newId().slice(-8)}`,
          description: "Restricted read only",
          permissions: ["people.restricted.read"],
          actorUserId: uAll.userId,
        });
        await addMember(tx, uRestricted.userId);
        await grantRole(tx, {
          now,
          userId: uRestricted.userId,
          roleKey: null,
          customRoleId: roleRestricted.customRoleId,
          actorUserId: uAll.userId,
        });

        const roleView = await createCustomRole(tx, {
          now,
          key: `view_only_${newId().slice(-8)}`,
          name: `View Only ${newId().slice(-8)}`,
          description: "People view only",
          permissions: ["people.view"],
          actorUserId: uAll.userId,
        });
        await addMember(tx, uView.userId);
        await grantRole(tx, {
          now,
          userId: uView.userId,
          roleKey: null,
          customRoleId: roleView.customRoleId,
          actorUserId: uAll.userId,
        });
      }),
    );

    // Grant uAll on A2 and A3
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA2 }, (tx) =>
        grantRole(tx, {
          now,
          userId: uAll.userId,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: uAll.userId,
        }),
      ),
    );
    // Bootstrap uOwnerB in Org B
    const uOwnerB = await signIn(`owner-b-${newId().slice(-8)}@example.test`);
    ownerB1Token = uOwnerB.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdB, communityId: communityIdB1 }, (tx) =>
        bootstrapOwner(tx, {
          now,
          userId: uOwnerB.userId,
          actorUserId: uOwnerB.userId,
        }),
      ),
    );

    // Bootstrap uOwnerC in Org C (without people.households entitlement)
    const uOwnerC = await signIn(`owner-c-${newId().slice(-8)}@example.test`);
    tokenC = uOwnerC.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdC, communityId: communityIdC }, (tx) =>
        bootstrapOwner(tx, {
          now,
          userId: uOwnerC.userId,
          actorUserId: uOwnerC.userId,
        }),
      ),
    );

    // 4. Create persons fixtures
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Smith Household",
          actorUserId: uAll.userId,
        });
        adultPersonA1 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: hh.householdId,
          dateOfBirth: null,
          givenName: "AdultA1",
          familyName: "Smith",
          email: null,
          phone: null,
          actorUserId: uAll.userId,
        });
        minorPersonA1 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: hh.householdId,
          dateOfBirth: "2018-05-20",
          givenName: "MinorA1",
          familyName: "Smith",
          email: null,
          phone: null,
          actorUserId: uAll.userId,
        });
      }),
    );

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA2 }, async (tx) => {
        adultPersonA2 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "AdultA2",
          familyName: "Jones",
          email: null,
          phone: null,
          actorUserId: uAll.userId,
        });
      }),
    );

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdB, communityId: communityIdB1 }, async (tx) => {
        adultPersonB1 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "AdultB1",
          familyName: "Taylor",
          email: null,
          phone: null,
          actorUserId: uOwnerB.userId,
        });
      }),
    );
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    if (identity) {
      for (const uid of userIds) {
        await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
        await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
        await identity`delete from identity.users where id = ${uid}::uuid`;
      }
      await identity`delete from identity.identity_keys`;
    }
    await directSql?.end({ timeout: 1 });
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await identity?.end({ timeout: 1 });
  });

  // An org_admin of community A1: people.manage and people.restricted.read, no community_admin.
  async function signInOrgAdmin(): Promise<string> {
    const manager = await signIn(`org-admin-${newId().slice(-8)}@users.example.test`);
    const [admin] = await directSql<{ user_id: string }[]>`
      select user_id::text as user_id
      from app.community_role_grants
      where community_id = ${communityIdA1}::uuid and role_key = 'community_admin'
      limit 1
    `;
    if (admin === undefined) {
      throw new Error("community admin is missing");
    }
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        await addMember(tx, manager.userId);
        await grantRole(tx, {
          now,
          userId: manager.userId,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: admin.user_id,
        });
      }),
    );
    return manager.accessToken;
  }

  // The child's events, and the audit rows of community A1: a refused write changes neither.
  async function lifeEventState() {
    const events = await directSql<{ id: string; version: number }[]>`
      select id::text as id, version
      from app.life_events
      where person_id = ${minorPersonA1.personId}::uuid
      order by id
    `;
    // Counted as the app role, so row security limits the count to community A1.
    const [audit] = await withAppTransaction(
      app,
      { orgId: orgIdA, communityId: communityIdA1 },
      (tx) => tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`,
    );
    return { events: [...events], audit: audit?.count };
  }

  // Everything a caller can tell two answers apart by, the date aside.
  async function answerOf(res: Response) {
    const headers = [...res.headers.entries()].filter(([name]) => name !== "date");
    return { status: res.status, body: await res.text(), headers };
  }

  it("Pin 6: List refuses without people.restricted.read, records denial audit, no listed audit row", async () => {
    // 1. people.view only
    const viewRes = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonA1.personId },
      viewOnlyToken,
    );
    expect(viewRes.status).toBe(403);
    expect(await viewRes.text()).toBe("");

    // 2. people.manage only
    const manageRes = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonA1.personId },
      manageOnlyToken,
    );
    expect(manageRes.status).toBe(403);
    expect(await manageRes.text()).toBe("");

    // 3. no role
    const noRoleRes = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonA1.personId },
      noRoleToken,
    );
    expect(noRoleRes.status).toBe(403);
    expect(await noRoleRes.text()).toBe("");

    // Verify denial audit row written in app.audit_events
    const denialAudits = await directSql<{ action: string; purpose: string }[]>`
      select action, purpose from app.audit_events
      where action = 'people.permission.denied' and purpose = 'people.permission.denied'
        and org_id = ${orgIdA}::uuid
    `;
    expect(denialAudits.length).toBeGreaterThanOrEqual(1);

    // Verify no people.life_event.listed row exists
    const listAudits = await directSql<{ count: number }[]>`
      select count(*)::int from app.audit_events
      where action = 'people.life_event.listed' and org_id = ${orgIdA}::uuid
    `;
    expect(listAudits[0]?.count).toBe(0);
  });

  it("Pin 7: Create and update need both people.manage and people.restricted.read", async () => {
    const createBody = {
      communitySlug: slugA1,
      personId: adultPersonA1.personId,
      title: "Parish record",
      type: "baptism",
      date: "2020-01-01",
      place: "St Stephen's",
      notes: "Baptized in faith",
    };

    // manage only -> 403, no row created
    const manageCreate = await postRoute(
      "/v1/people/life-events/create",
      createBody,
      manageOnlyToken,
    );
    expect(manageCreate.status).toBe(403);
    expect(await manageCreate.text()).toBe("");

    // restricted only -> 403, no row created
    const restrictedCreate = await postRoute(
      "/v1/people/life-events/create",
      createBody,
      restrictedOnlyToken,
    );
    expect(restrictedCreate.status).toBe(403);
    expect(await restrictedCreate.text()).toBe("");

    // Check no row created so far
    const eventsCount = await directSql<{ count: number }[]>`
      select count(*)::int from app.life_events where person_id = ${adultPersonA1.personId}::uuid
    `;
    expect(eventsCount[0]?.count).toBe(0);

    // Authorized user (holds both) -> 201 created
    const authCreate = await postRoute(
      "/v1/people/life-events/create",
      createBody,
      allPermissionsToken,
    );
    expect(authCreate.status).toBe(201);
    const createdData = (await authCreate.json()) as { eventId: string; version: number };
    expect(createdData.eventId).toBeDefined();
    expect(createdData.version).toBe(1);

    // Now test update with manage only and restricted only
    const updateBody = {
      communitySlug: slugA1,
      eventId: createdData.eventId,
      version: 1,
      title: "Parish record",
      type: "baptism",
      date: "2020-01-02",
      place: "Updated St Stephen's",
      notes: null,
    };

    const manageUpdate = await postRoute(
      "/v1/people/life-events/update",
      updateBody,
      manageOnlyToken,
    );
    expect(manageUpdate.status).toBe(403);
    expect(await manageUpdate.text()).toBe("");

    const restrictedUpdate = await postRoute(
      "/v1/people/life-events/update",
      updateBody,
      restrictedOnlyToken,
    );
    expect(restrictedUpdate.status).toBe(403);
    expect(await restrictedUpdate.text()).toBe("");

    // Authorized update -> 200
    const authUpdate = await postRoute(
      "/v1/people/life-events/update",
      updateBody,
      allPermissionsToken,
    );
    expect(authUpdate.status).toBe(200);
    const updateResult = (await authUpdate.json()) as { version: number };
    expect(updateResult.version).toBe(2);
  });

  it("Pin 8: Entitlement people.households is required on all three routes", async () => {
    // Community C does not have people.households
    const listRes = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugC, personId: adultPersonA1.personId },
      tokenC,
    );
    expect(listRes.status).toBe(403);
    expect(await listRes.text()).toBe("");

    const createRes = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugC,
        personId: adultPersonA1.personId,
        title: "Parish record",
        type: "marriage",
        date: "2022-01-01",
      },
      tokenC,
    );
    expect(createRes.status).toBe(403);
    expect(await createRes.text()).toBe("");

    const updateRes = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugC,
        eventId: newId(),
        version: 1,
        title: "Parish record",
        type: "marriage",
        date: "2022-01-01",
      },
      tokenC,
    );
    expect(updateRes.status).toBe(403);
    expect(await updateRes.text()).toBe("");
  });

  it("Pin 9: Tenancy: cross-community and cross-organisation returns 404 with empty body", async () => {
    // 1. List for person in Community A2 requested from Community A1
    const crossCommList = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonA2.personId },
      allPermissionsToken,
    );
    expect(crossCommList.status).toBe(404);
    expect(await crossCommList.text()).toBe("");

    // List for person in Org B requested from Community A1
    const crossOrgList = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonB1.personId },
      allPermissionsToken,
    );
    expect(crossOrgList.status).toBe(404);
    expect(await crossOrgList.text()).toBe("");

    // 2. Create for person in Community A2 requested from Community A1
    const crossCommCreate = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: adultPersonA2.personId,
        title: "Parish record",
        type: "first_communion",
        date: "2023-01-01",
      },
      allPermissionsToken,
    );
    expect(crossCommCreate.status).toBe(404);
    expect(await crossCommCreate.text()).toBe("");

    // Create for person in Org B requested from Community A1
    const crossOrgCreate = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: adultPersonB1.personId,
        title: "Parish record",
        type: "first_communion",
        date: "2023-01-01",
      },
      allPermissionsToken,
    );
    expect(crossOrgCreate.status).toBe(404);
    expect(await crossOrgCreate.text()).toBe("");

    // 3. Update for event in Community A2 requested from Community A1
    // First create an event in A2
    const a2CreateRes = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA2,
        personId: adultPersonA2.personId,
        title: "Parish record",
        type: "first_communion",
        date: "2023-01-01",
      },
      allPermissionsToken,
    );
    expect(a2CreateRes.status).toBe(201);
    const a2Event = (await a2CreateRes.json()) as { eventId: string; version: number };

    // Try updating A2's event using community A1 slug -> 404 empty body
    const crossCommUpdate = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugA1,
        eventId: a2Event.eventId,
        version: 1,
        title: "Parish record",
        type: "first_communion",
        date: "2023-01-02",
      },
      allPermissionsToken,
    );
    expect(crossCommUpdate.status).toBe(404);
    expect(await crossCommUpdate.text()).toBe("");

    // Try updating A2's event using community B1 slug -> 404 empty body
    const crossOrgUpdate = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugB1,
        eventId: a2Event.eventId,
        version: 1,
        title: "Parish record",
        type: "first_communion",
        date: "2023-01-02",
      },
      ownerB1Token,
    );
    expect(crossOrgUpdate.status).toBe(404);
    expect(await crossOrgUpdate.text()).toBe("");
  });

  it("Pin 11 & Pin 14: Audit rows written holding IDs only, and minor fixture round trip", async () => {
    // Test create for minor fixture
    const minorPlace = "St Child Chapel";
    const minorNotes = "Godparents present";
    const minorCreateRes = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: minorPersonA1.personId,
        title: "Parish record",
        type: "baptism",
        date: "2019-06-01",
        place: minorPlace,
        notes: minorNotes,
      },
      allPermissionsToken,
    );
    expect(minorCreateRes.status).toBe(201);
    const minorCreated = (await minorCreateRes.json()) as { eventId: string; version: number };

    // Verify create audit row
    const [createAudit] = await directSql<{ action: string; target_ids: string[] }[]>`
      select action, target_ids from app.audit_events
      where action = 'people.life_event.created' and org_id = ${orgIdA}::uuid
      order by seq desc limit 1
    `;
    expect(createAudit?.action).toBe("people.life_event.created");
    expect(createAudit?.target_ids).toEqual([minorCreated.eventId]);
    const serialisedCreateAudit = JSON.stringify(createAudit);
    expect(serialisedCreateAudit).not.toContain(minorPlace);
    expect(serialisedCreateAudit).not.toContain(minorNotes);
    expect(serialisedCreateAudit).not.toContain("2019-06-01");
    expect(serialisedCreateAudit).not.toContain("baptism");

    // List minor events: allPermissionsToken is the Community Admin, so it gets the ids only
    const listRes = await postRoute(
      "/v1/people/life-events/list",
      {
        communitySlug: slugA1,
        personId: minorPersonA1.personId,
      },
      allPermissionsToken,
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(JSON.parse(listText)).toEqual({
      items: [{ eventId: minorCreated.eventId, version: 1 }],
    });
    for (const forbidden of [minorPlace, minorNotes, "2019-06-01", "baptism"]) {
      expect(listText).not.toContain(forbidden);
    }

    // Verify list audit row
    const [listAudit] = await directSql<{ action: string; target_ids: string[] }[]>`
      select action, target_ids from app.audit_events
      where action = 'people.life_event.listed' and org_id = ${orgIdA}::uuid
      order by seq desc limit 1
    `;
    expect(listAudit?.action).toBe("people.life_event.listed");
    expect(listAudit?.target_ids).toEqual([minorCreated.eventId]);
    const serialisedListAudit = JSON.stringify(listAudit);
    expect(serialisedListAudit).not.toContain(minorPlace);
    expect(serialisedListAudit).not.toContain(minorNotes);

    // Update minor event
    const updatedNotes = "Corrected notes text";
    const updateRes = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugA1,
        eventId: minorCreated.eventId,
        version: 1,
        title: "Parish record",
        type: "baptism",
        date: "2019-06-01",
        place: minorPlace,
        notes: updatedNotes,
      },
      allPermissionsToken,
    );
    expect(updateRes.status).toBe(200);

    // Verify update audit row
    const [updateAudit] = await directSql<{ action: string; target_ids: string[] }[]>`
      select action, target_ids from app.audit_events
      where action = 'people.life_event.updated' and org_id = ${orgIdA}::uuid
      order by seq desc limit 1
    `;
    expect(updateAudit?.action).toBe("people.life_event.updated");
    expect(updateAudit?.target_ids).toEqual([minorCreated.eventId]);
    const serialisedUpdateAudit = JSON.stringify(updateAudit);
    expect(serialisedUpdateAudit).not.toContain(updatedNotes);

    // Check conflict (stale version) returns 409 with empty body
    const staleRes = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugA1,
        eventId: minorCreated.eventId,
        version: 1, // now version is 2
        title: "Parish record",
        type: "baptism",
        date: "2019-06-01",
      },
      allPermissionsToken,
    );
    expect(staleRes.status).toBe(409);
    expect(await staleRes.text()).toBe("");
  });

  it("pin 37b: a child's life events are listed to a Community Admin only; a safeguarding officer gets the 404 of a missing person and no event id", async () => {
    const officer = await signIn(`safeguarding-${newId().slice(-8)}@users.example.test`);
    // The Community Admin of community A1 grants the role.
    const [admin] = await directSql<{ user_id: string }[]>`
      select user_id::text as user_id
      from app.community_role_grants
      where community_id = ${communityIdA1}::uuid and role_key = 'community_admin'
      limit 1
    `;
    if (admin === undefined) {
      throw new Error("community admin is missing");
    }
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        await addMember(tx, officer.userId);
        await grantRole(tx, {
          now,
          userId: officer.userId,
          roleKey: "safeguarding_officer",
          customRoleId: null,
          actorUserId: admin.user_id,
        });
      }),
    );

    // A child's event, written by the Community Admin
    const place = "Chapel of the Quillonwick Family";
    const created = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: minorPersonA1.personId,
        title: "Parish record",
        type: "first_communion",
        date: "2025-05-18",
        place,
        notes: null,
      },
      allPermissionsToken,
    );
    expect(created.status).toBe(201);
    const { eventId } = (await created.json()) as { eventId: string };

    // The Community Admin lists it, as an id
    const adminList = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: minorPersonA1.personId },
      allPermissionsToken,
    );
    expect(adminList.status).toBe(200);
    const adminText = await adminList.text();
    const adminItems = (JSON.parse(adminText) as { items: Record<string, unknown>[] }).items;
    expect(adminItems.map((item) => item.eventId)).toContain(eventId);
    expect(adminItems.every((item) => Object.keys(item).sort().join() === "eventId,version")).toBe(
      true,
    );
    expect(adminText).not.toContain(place);

    // The safeguarding officer holds people.restricted.read and is not a Community Admin
    const officerList = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: minorPersonA1.personId },
      officer.accessToken,
    );
    expect(officerList.status).toBe(404);
    const officerText = await officerList.text();
    expect(officerText).toBe("");
    expect(officerText).not.toContain(eventId);

    // ...and that is the answer for a person that does not exist
    const missing = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: newId() },
      officer.accessToken,
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
    expect([...missing.headers.keys()].sort()).toEqual([...officerList.headers.keys()].sort());

    // Control: the officer still lists an adult's events
    const adultList = await postRoute(
      "/v1/people/life-events/list",
      { communitySlug: slugA1, personId: adultPersonA1.personId },
      officer.accessToken,
    );
    expect(adultList.status).toBe(200);
  });

  it("pin 78: a non-admin creating a minor's life event gets 404, the answer for a missing person, and nothing is written", async () => {
    const manager = await signInOrgAdmin();
    const body = (personId: string) => ({
      communitySlug: slugA1,
      personId,
      title: "Parish record",
      type: "baptism",
      date: "2019-07-07",
      place: "Pellucid Abbey",
      notes: null,
    });
    const before = await lifeEventState();

    const child = await answerOf(
      await postRoute("/v1/people/life-events/create", body(minorPersonA1.personId), manager),
    );
    const missing = await answerOf(
      await postRoute("/v1/people/life-events/create", body(newId()), manager),
    );
    expect(child.status).toBe(404);
    expect(child.body).toBe("");
    expect(child).toEqual(missing);
    expect(await lifeEventState()).toEqual(before);

    // A caller without the permissions gets one answer for a child and for nobody.
    for (const personId of [minorPersonA1.personId, newId()]) {
      const res = await postRoute("/v1/people/life-events/create", body(personId), viewOnlyToken);
      expect(res.status).toBe(403);
    }

    // Control: the same caller writes an adult's event.
    const adult = await postRoute(
      "/v1/people/life-events/create",
      body(adultPersonA1.personId),
      manager,
    );
    expect(adult.status).toBe(201);
  });

  it("a non-admin updating a minor's life event gets the 404 of a missing event, and nothing changes", async () => {
    const manager = await signInOrgAdmin();
    const created = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: minorPersonA1.personId,
        title: "Parish record",
        type: "baptism",
        date: "2019-07-07",
        place: "Ludgvan Oratory",
      },
      allPermissionsToken,
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { eventId: string; version: number };
    expect(Object.keys(createdBody).sort()).toEqual(["eventId", "version"]);
    const { eventId } = createdBody;
    const body = (id: string, version: number) => ({
      communitySlug: slugA1,
      eventId: id,
      version,
      title: "Parish record",
      type: "baptism",
      date: "2019-07-08",
    });
    const before = await lifeEventState();

    const missing = await answerOf(
      await postRoute("/v1/people/life-events/update", body(newId(), 1), manager),
    );
    expect(missing.status).toBe(404);
    // A stale version answers the same, so the version tells nothing either.
    for (const version of [1, 999]) {
      const child = await answerOf(
        await postRoute("/v1/people/life-events/update", body(eventId, version), manager),
      );
      expect(child.status, `version ${version}`).toBe(404);
      expect(child.body).toBe("");
      expect(child).toEqual(missing);
    }
    expect(await lifeEventState()).toEqual(before);
    for (const id of [eventId, newId()]) {
      const res = await postRoute("/v1/people/life-events/update", body(id, 1), viewOnlyToken);
      expect(res.status).toBe(403);
    }

    const updated = await postRoute(
      "/v1/people/life-events/update",
      body(eventId, 1),
      allPermissionsToken,
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ version: 2 });
  });

  it("allows birth and other event types in create, list, and update round trip", async () => {
    // 1. Create a "birth" event
    const createRes = await postRoute(
      "/v1/people/life-events/create",
      {
        communitySlug: slugA1,
        personId: adultPersonA1.personId,
        title: "Born at Sydney",
        type: "birth",
        date: "2000-05-12",
        place: "Sydney Maternity",
        notes: "Healthy birth",
      },
      allPermissionsToken,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { eventId: string; version: number };
    expect(created.eventId).toBeDefined();

    // 2. List events and verify decrypted type is "birth"
    const listRes = await postRoute(
      "/v1/people/life-events/list",
      {
        communitySlug: slugA1,
        personId: adultPersonA1.personId,
      },
      allPermissionsToken,
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      items: { eventId: string; type: string; title: string | null }[];
    };
    const foundBirth = listed.items.find((item) => item.eventId === created.eventId);
    expect(foundBirth?.type).toBe("birth");
    expect(foundBirth?.title).toBe("Born at Sydney");

    // 3. Update the event to "other"
    const updateRes = await postRoute(
      "/v1/people/life-events/update",
      {
        communitySlug: slugA1,
        eventId: created.eventId,
        version: created.version,
        title: "A milestone",
        type: "other",
        date: "2000-05-12",
        place: "Sydney",
        notes: "Custom life milestone",
      },
      allPermissionsToken,
    );
    expect(updateRes.status).toBe(200);

    // 4. List events again and verify decrypted type is "other"
    const listRes2 = await postRoute(
      "/v1/people/life-events/list",
      {
        communitySlug: slugA1,
        personId: adultPersonA1.personId,
      },
      allPermissionsToken,
    );
    expect(listRes2.status).toBe(200);
    const listed2 = (await listRes2.json()) as {
      items: { eventId: string; type: string; title: string | null }[];
    };
    const foundOther = listed2.items.find((item) => item.eventId === created.eventId);
    expect(foundOther?.type).toBe("other");
    expect(foundOther?.title).toBe("A milestone");
  });

  describe("family events, delete, restore and the deleted list", () => {
    const A1 = () => ({ orgId: orgIdA, communityId: communityIdA1 });
    let communityAdminOnly: string;
    let orgAdmin: string;
    let deleteOnly: string;
    let manageAndRestricted: string;
    let manageAndRestrictedUserId: string;
    let actorUserId: string;

    async function communityAdminUserId(): Promise<string> {
      const [admin] = await directSql<{ user_id: string }[]>`
        select user_id::text as user_id
        from app.community_role_grants
        where community_id = ${communityIdA1}::uuid and role_key = 'community_admin'
        limit 1
      `;
      if (admin === undefined) {
        throw new Error("community admin is missing");
      }
      return admin.user_id;
    }

    beforeAll(async () => {
      actorUserId = await communityAdminUserId();
      orgAdmin = await signInOrgAdmin();

      const admin = await signIn(`community-admin-${newId().slice(-8)}@users.example.test`);
      const deleter = await signIn(`delete-only-${newId().slice(-8)}@users.example.test`);
      const writer = await signIn(`no-delete-${newId().slice(-8)}@users.example.test`);
      manageAndRestricted = writer.accessToken;
      manageAndRestrictedUserId = writer.userId;
      communityAdminOnly = admin.accessToken;
      deleteOnly = deleter.accessToken;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, A1(), async (tx) => {
          await addMember(tx, admin.userId);
          await grantRole(tx, {
            now,
            userId: admin.userId,
            roleKey: "community_admin",
            customRoleId: null,
            actorUserId,
          });
          const role = await createCustomRole(tx, {
            now,
            key: `delete_only_${newId().slice(-8)}`,
            name: `Delete Only ${newId().slice(-8)}`,
            description: "People delete only",
            permissions: ["people.delete"],
            actorUserId,
          });
          await addMember(tx, deleter.userId);
          await grantRole(tx, {
            now,
            userId: deleter.userId,
            roleKey: null,
            customRoleId: role.customRoleId,
            actorUserId,
          });
          // Everything that writes a life event, without people.delete.
          const noDelete = await createCustomRole(tx, {
            now,
            key: `no_delete_${newId().slice(-8)}`,
            name: `No Delete ${newId().slice(-8)}`,
            description: "People view, manage and restricted read",
            permissions: ["people.view", "people.manage", "people.restricted.read"],
            actorUserId,
          });
          await addMember(tx, writer.userId);
          await grantRole(tx, {
            now,
            userId: writer.userId,
            roleKey: null,
            customRoleId: noDelete.customRoleId,
            actorUserId,
          });
        }),
      );
    });

    // A family of one adult and one child, of their own for each test.
    async function family(): Promise<{ householdId: string; adultId: string; childId: string }> {
      return withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, A1(), async (tx) => {
          const { householdId } = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: "Route Household",
            actorUserId,
          });
          const person = (declaredAdult: boolean, givenName: string) =>
            createPerson(tx, kms, KEY_ARN, {
              now,
              declaredAdult,
              householdId,
              dateOfBirth: declaredAdult ? null : "2018-05-20",
              givenName,
              familyName: "Route",
              email: null,
              phone: null,
              actorUserId,
            });
          const adult = await person(true, "Grown");
          const child = await person(false, "Small");
          return { householdId, adultId: adult.personId, childId: child.personId };
        }),
      );
    }

    async function eventOf(
      subject: { personId: string } | { householdId: string },
    ): Promise<string> {
      const res = await postRoute(
        "/v1/people/life-events/create",
        { communitySlug: slugA1, ...subject, title: "Record", type: "other", date: "2020-02-02" },
        allPermissionsToken,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { eventId: string }).eventId;
    }

    const change = (
      action: "delete" | "restore",
      eventId: string,
      version: number,
      token: string,
      communitySlug: string = slugA1,
    ) => postRoute(`/v1/people/life-events/${action}`, { communitySlug, eventId, version }, token);

    const list = (body: Record<string, unknown>, token: string) =>
      postRoute("/v1/people/life-events/list", { communitySlug: slugA1, ...body }, token);

    async function ids(body: Record<string, unknown>, token: string): Promise<string[]> {
      const res = await list(body, token);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const answer = (await res.json()) as { items: { eventId: string }[] };
      return answer.items.map((item) => item.eventId).sort();
    }

    async function stored(eventId: string) {
      const [row] = await directSql<{ version: number; hidden: boolean }[]>`
        select version, deleted_at is not null as hidden
        from app.life_events where id = ${eventId}::uuid
      `;
      return row;
    }

    async function expectEmpty(res: Response, status: number): Promise<void> {
      expect(res.status).toBe(status);
      expect(await res.text()).toBe("");
    }

    // The empty 403, with one more denial row in the caller's name.
    async function expectDenied(send: () => Promise<Response>): Promise<void> {
      const denials = async () => {
        const [row] = await directSql<{ count: number }[]>`
          select count(*)::int from app.audit_events
          where action = 'people.permission.denied' and purpose = 'people.permission.denied'
            and actor_id = ${manageAndRestrictedUserId}::uuid
        `;
        return row?.count ?? 0;
      };
      const before = await denials();
      await expectEmpty(await send(), 403);
      expect(await denials()).toBe(before + 1);
    }

    it("an adult's and a family's event are deleted, listed as deleted and restored by the pair alone", async () => {
      const { householdId, adultId } = await family();
      const personal = await eventOf({ personId: adultId });
      const shared = await eventOf({ householdId });
      const both = [personal, shared].sort();
      expect(await ids({ householdId }, orgAdmin)).toEqual(both);
      // Reading and writing life events is not deleting them: that takes people.delete.
      await expectDenied(() => change("delete", personal, 1, manageAndRestricted));

      for (const eventId of both) {
        // Each lacks one half of the pair, or both.
        for (const token of [
          manageAndRestricted,
          restrictedOnlyToken,
          deleteOnly,
          manageOnlyToken,
          noRoleToken,
        ]) {
          await expectEmpty(await change("delete", eventId, 1, token), 403);
        }
        expect(await stored(eventId)).toEqual({ version: 1, hidden: false });
        await expectEmpty(await change("delete", eventId, 1, orgAdmin), 204);
      }

      expect(await ids({ householdId }, orgAdmin)).toEqual([]);
      expect(await ids({ householdId, deleted: true }, orgAdmin)).toEqual(both);
      expect(await ids({ personId: adultId, deleted: true }, orgAdmin)).toEqual([personal]);
      for (const token of [restrictedOnlyToken, deleteOnly]) {
        await expectEmpty(await list({ householdId, deleted: true }, token), 403);
        await expectEmpty(await list({ personId: adultId, deleted: true }, token), 403);
        await expectEmpty(await change("restore", personal, 2, token), 403);
      }

      await expectDenied(() => list({ householdId, deleted: true }, manageAndRestricted));
      await expectDenied(() => list({ personId: adultId, deleted: true }, manageAndRestricted));
      await expectDenied(() => change("restore", personal, 2, manageAndRestricted));

      // A version that has moved on.
      await expectEmpty(await change("restore", personal, 1, orgAdmin), 409);
      for (const eventId of both) {
        await expectEmpty(await change("restore", eventId, 2, orgAdmin), 204);
        await expectEmpty(await change("delete", eventId, 1, orgAdmin), 409);
      }
      expect(await ids({ householdId }, orgAdmin)).toEqual(both);
    });

    it("a child's event: a holder of both permissions gets 404 before any 409, anyone without them 403", async () => {
      const { householdId, childId } = await family();
      const eventId = await eventOf({ personId: childId });
      const missing = await answerOf(await change("delete", newId(), 1, orgAdmin));
      expect(missing.status).toBe(404);
      expect(missing.body).toBe("");

      for (const version of [1, 999]) {
        expect(await answerOf(await change("delete", eventId, version, orgAdmin))).toEqual(missing);
      }
      await expectEmpty(await change("delete", eventId, 1, restrictedOnlyToken), 403);
      expect(await stored(eventId)).toEqual({ version: 1, hidden: false });

      await expectEmpty(await change("delete", eventId, 999, communityAdminOnly), 409);
      await expectEmpty(await change("delete", eventId, 1, communityAdminOnly), 204);

      for (const version of [2, 999]) {
        expect(await answerOf(await change("restore", eventId, version, orgAdmin))).toEqual(
          missing,
        );
      }
      await expectEmpty(await list({ personId: childId, deleted: true }, orgAdmin), 404);
      expect(await ids({ householdId, deleted: true }, communityAdminOnly)).toEqual([]);

      const deleted = await list({ personId: childId, deleted: true }, communityAdminOnly);
      expect(deleted.status).toBe(200);
      expect(deleted.headers.get("cache-control")).toBe("no-store");
      const body = (await deleted.json()) as { items: Record<string, unknown>[] };
      expect(body.items.map((item) => Object.keys(item).sort())).toEqual([
        ["deletedAt", "eventId", "version"],
      ]);

      await expectEmpty(await change("restore", eventId, 2, communityAdminOnly), 204);
      expect(await stored(eventId)).toEqual({ version: 3, hidden: false });
    });

    it("restoring a hidden person's event answers 409 subject_hidden, a hidden child's only to an admin", async () => {
      const { adultId, childId } = await family();
      const adults = await eventOf({ personId: adultId });
      const childs = await eventOf({ personId: childId });
      for (const eventId of [adults, childs]) {
        await expectEmpty(await change("delete", eventId, 1, allPermissionsToken), 204);
      }
      await directSql`
        update app.persons set deleted_at = now(), deleted_by = ${actorUserId}::uuid
        where id in (${adultId}::uuid, ${childId}::uuid)
      `;

      for (const [eventId, token] of [
        [adults, orgAdmin],
        [childs, communityAdminOnly],
      ] as const) {
        const res = await change("restore", eventId, 2, token);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ code: "subject_hidden" });
      }
      await expectEmpty(await change("restore", childs, 2, orgAdmin), 404);
      for (const eventId of [adults, childs]) {
        await expectEmpty(await change("restore", eventId, 2, restrictedOnlyToken), 403);
        expect(await stored(eventId)).toEqual({ version: 2, hidden: true });
      }
    });

    it("another community or organisation gets 404 for the event and the family", async () => {
      const { householdId } = await family();
      const live = await eventOf({ householdId });
      const hidden = await eventOf({ householdId });
      await expectEmpty(await change("delete", hidden, 1, allPermissionsToken), 204);

      for (const [slug, token] of [
        [slugA2, allPermissionsToken],
        [slugB1, ownerB1Token],
      ] as const) {
        await expectEmpty(await change("delete", live, 1, token, slug), 404);
        await expectEmpty(await change("restore", hidden, 2, token, slug), 404);
        for (const flag of [{}, { deleted: true }]) {
          await expectEmpty(
            await postRoute(
              "/v1/people/life-events/list",
              { communitySlug: slug, householdId, ...flag },
              token,
            ),
            404,
          );
        }
      }
      expect(await stored(live)).toEqual({ version: 1, hidden: false });
      expect(await stored(hidden)).toEqual({ version: 2, hidden: true });
    });

    it("deleting an already hidden event answers 404", async () => {
      const { householdId } = await family();
      const eventId = await eventOf({ householdId });
      await expectEmpty(await change("delete", eventId, 1, orgAdmin), 204);
      for (const version of [1, 2]) {
        await expectEmpty(await change("delete", eventId, version, orgAdmin), 404);
      }
      expect(await stored(eventId)).toEqual({ version: 2, hidden: true });
    });

    it("restoring an event hidden 721 hours ago answers 404", async () => {
      const { householdId } = await family();
      const eventId = await eventOf({ householdId });
      await expectEmpty(await change("delete", eventId, 1, orgAdmin), 204);
      expect(await ids({ householdId, deleted: true }, orgAdmin)).toContain(eventId);
      // The trigger takes only now() or null, so it is off while the hide is back-dated.
      await directSql.begin(async (tx) => {
        await tx`alter table app.life_events disable trigger life_events_guard_deleted_update`;
        await tx`
          update app.life_events set deleted_at = now() - interval '721 hours'
          where id = ${eventId}::uuid
        `;
        await tx`alter table app.life_events enable trigger life_events_guard_deleted_update`;
      });

      await expectEmpty(await change("restore", eventId, 2, orgAdmin), 404);
      // Not listed either, though nothing has erased it yet.
      expect(await ids({ householdId, deleted: true }, orgAdmin)).not.toContain(eventId);
      expect(await stored(eventId)).toEqual({ version: 2, hidden: true });
    });

    it("restoring when the family has 50 visible events answers 409 too_many", async () => {
      const { householdId } = await family();
      const eventId = await eventOf({ householdId });
      await expectEmpty(await change("delete", eventId, 1, orgAdmin), 204);
      const visible: string[] = [];
      for (let index = 0; index < 50; index += 1) {
        visible.push(await eventOf({ householdId }));
      }

      // too_many has no body; only subject_hidden answers a code.
      await expectEmpty(await change("restore", eventId, 2, orgAdmin), 409);
      expect(await stored(eventId)).toEqual({ version: 2, hidden: true });

      // The same request passes with one place free, so the cap was the refusal.
      await expectEmpty(await change("delete", visible[0]!, 1, orgAdmin), 204);
      await expectEmpty(await change("restore", eventId, 2, orgAdmin), 204);
    });

    it("a person's deleted list never shows another community's or organisation's event", async () => {
      const { adultId } = await family();
      const eventId = await eventOf({ personId: adultId });
      await expectEmpty(await change("delete", eventId, 1, allPermissionsToken), 204);
      expect(await ids({ personId: adultId, deleted: true }, allPermissionsToken)).toEqual([
        eventId,
      ]);

      for (const [slug, token, ownPerson] of [
        [slugA2, allPermissionsToken, adultPersonA2.personId],
        [slugB1, ownerB1Token, adultPersonB1.personId],
      ] as const) {
        const other = (personId: string) =>
          postRoute(
            "/v1/people/life-events/list",
            { communitySlug: slug, personId, deleted: true },
            token,
          );
        await expectEmpty(await other(adultId), 404);
        const own = await other(ownPerson);
        expect(own.status).toBe(200);
        expect(await own.text()).not.toContain(eventId);
      }
    });

    it("entitlement off refuses delete, restore, the family list and the deleted list", async () => {
      for (const action of ["delete", "restore"] as const) {
        await expectEmpty(await change(action, newId(), 1, tokenC, slugC), 403);
      }
      for (const body of [{ householdId: newId() }, { personId: newId(), deleted: true }]) {
        await expectEmpty(
          await postRoute("/v1/people/life-events/list", { communitySlug: slugC, ...body }, tokenC),
          403,
        );
      }
    });

    it("both subjects, neither, or a malformed id answer 400 with an empty body", async () => {
      const { householdId, adultId } = await family();
      for (const subject of [{}, { householdId, personId: adultId }]) {
        await expectEmpty(
          await postRoute(
            "/v1/people/life-events/create",
            { communitySlug: slugA1, ...subject, title: "R", type: "other", date: "2020-02-02" },
            allPermissionsToken,
          ),
          400,
        );
        await expectEmpty(await list(subject, allPermissionsToken), 400);
      }
      for (const subject of [{ personId: "not-a-uuid" }, { householdId: "not-a-uuid" }]) {
        await expectEmpty(await list({ ...subject, deleted: true }, allPermissionsToken), 400);
      }
    });
  });
});
