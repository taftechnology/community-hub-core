import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptInvitation,
  bootstrapOwner,
  createInvitation,
  linkUser,
  revokeRole,
} from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { listUsersResponse, type ListUsersResponse } from "@community-hub/contracts/access";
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
import * as identityApi from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { accessRoutes } from "./access-routes.js";
import { identityInvitationAddresses } from "./invitation-addresses.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { signInWithTotp } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const PORT = 18487;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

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

async function cleanIdentity(sql: ReturnType<typeof createPlaintextIdentitySql>): Promise<void> {
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

function findPostgresError(error: unknown): { code?: string; constraint_name?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("users list integration", () => {
  const now = new Date("2026-10-11T00:00:00.000Z");
  const runtime = loadRuntime();
  const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();
  const captured: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  let server: Server;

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
    // Every line the gate and the routes log is kept, and none is printed.
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          captured.push(args.map((arg) => String(arg)).join(" "));
        }),
      );
    }
    const logFn = (message: string, fields?: unknown): void => {
      captured.push(JSON.stringify({ message, fields }));
    };

    await cleanIdentity(identity);
    server = startServer({
      env: envFor(PORT),
      routes: [
        ...authRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail,
          notice: rejectingSecondFactorNotice,
          now: () => now,
          authHostname: AUTH_HOSTNAME,
          log: logFn,
        }),
        ...secondFactorRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail,
          notice: rejectingSecondFactorNotice,
          now: () => now,
          authHostname: AUTH_HOSTNAME,
          log: logFn,
        }),
        ...accessRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          now: () => now,
          apiHostname: API_HOSTNAME,
          log: logFn,
          guardLog: logFn,
        }),
      ],
    });

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  });

  afterAll(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await cleanIdentity(identity);
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  let tenantSeq = 0;
  function uniqueSlug(prefix: string): string {
    tenantSeq += 1;
    const rand = newId().replace(/-/g, "").slice(16, 28);
    return `${prefix}${tenantSeq}${rand}`;
  }

  function uniqueEmail(prefix: string): string {
    return `${uniqueSlug(prefix)}@example.com`;
  }

  function exampleTestEmail(prefix: string): string {
    return `${uniqueSlug(prefix)}@example.test`;
  }

  async function createTenant(planKeyPrefix = "plan") {
    const organisationId = newId();
    const communityId = newId();
    const slug = uniqueSlug("org");
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${organisationId}, ${slug}, 'au')
      `;
    });
    const planKey = `${planKeyPrefix}_${organisationId.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId, planKey, now });
    return { organisationId, communityId, slug };
  }

  async function createCommunity(organisationId: string) {
    const communityId = newId();
    const slug = uniqueSlug("com");
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${organisationId}, ${slug}, 'au')
    `;
    return { communityId, slug };
  }

  async function createSession(email: string) {
    const session = await signInWithTotp(fetch, email, {
      origin: `http://127.0.0.1:${PORT}`,
      hostname: AUTH_HOSTNAME,
      readEmailCode: () => mail.last?.code ?? "",
      now: () => now,
    });
    return {
      userId: session.userId,
      accessToken: session.accessToken,
      bearer: `Bearer ${session.accessToken}`,
      email,
    };
  }

  async function setupOwner(
    tenant: { organisationId: string; communityId: string },
    email = uniqueEmail("owner"),
  ) {
    const user = await createSession(email);
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        (tx) => bootstrapOwner(tx, { now, userId: user.userId, actorUserId: user.userId }),
      ),
    );
    return user;
  }

  async function makeMember(
    tenant: { organisationId: string; communityId: string },
    userId: string,
  ) {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        (tx) => addMember(tx, userId),
      ),
    );
  }

  it("happy path: an owner is linked to an adult person with a phone and lists themself", async () => {
    const tenant = await createTenant();
    const phone = "+61491570006";
    const email = uniqueEmail("owner");
    const owner = await setupOwner(tenant, email);

    let personId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Morgan",
            familyName: "Finch",
            email: null,
            phone,
            actorUserId: owner.userId,
          });
          personId = person.personId;
          await linkUser(tx, {
            now,
            userId: owner.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = await res.json();
    expect(listUsersResponse.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      phoneVisible: true,
      users: [
        {
          userId: owner.userId,
          personId,
          name: { given: "Morgan", family: "Finch" },
          email,
          accountName: null,
          phone: "61491570006",
          minor: false,
          awaitingSetupCode: false,
          appOnly: false,
          lastSignedInAt: now.toISOString(),
          status: "active",
        },
      ],
    });

    const auditRows = await withAppTransaction(
      app,
      { orgId: tenant.organisationId, communityId: tenant.communityId },
      async (tx) =>
        tx<{ action: string; purpose: string; actor_id: string; target_ids: string[] }[]>`
          select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
          from app.audit_events
          where action = 'access.users.listed'
            and org_id = current_setting('app.org_id')::uuid
        `,
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toEqual({
      action: "access.users.listed",
      purpose: "access.users.listed",
      actor_id: owner.userId,
      target_ids: [owner.userId],
    });
  });

  it("appOnly: true only for a mobile_app member with no role in the organisation, and never on a row hidden from the caller", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();
    const ownerB = await setupOwner(tenantB);
    const scopeA = { orgId: tenantA.organisationId, communityId: tenantA.communityId };

    const appOnly = await createSession(uniqueEmail("apponly"));
    const childLinked = await createSession(uniqueEmail("childlinked"));
    const appStaff = await createSession(uniqueEmail("appstaff"));
    const plain = await createSession(uniqueEmail("plain"));
    const elsewhere = await createSession(uniqueEmail("elsewhere"));
    const staff = await createSession(uniqueEmail("viewer"));
    await makeMember(tenantA, staff.userId);
    await makeMember(tenantA, plain.userId);
    await makeMember(tenantB, elsewhere.userId);
    await grantRoleTo(tenantA, ownerA, staff.userId, "staff");
    await grantRoleTo(tenantA, ownerA, plain.userId, "staff");
    await grantRoleTo(tenantB, ownerB, elsewhere.userId, "staff");

    const people: string[] = [];
    let childId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA, async (tx) => {
        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Household appOnly",
          actorUserId: ownerA.userId,
        });
        for (const givenName of ["Ada", "Ben"]) {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName,
            familyName: "Appleby",
            email: null,
            phone: null,
            actorUserId: ownerA.userId,
          });
          people.push(person.personId);
        }
        const child = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: hh.householdId,
          dateOfBirth: "2015-05-05",
          givenName: "Cy",
          familyName: "Appleby",
          email: null,
          phone: null,
          actorUserId: ownerA.userId,
        });
        childId = child.personId;
      }),
    );

    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      for (const userId of [
        appOnly.userId,
        childLinked.userId,
        appStaff.userId,
        elsewhere.userId,
      ]) {
        await direct`
          insert into app.organisation_members (org_id, user_id, source, created_at)
          values (${tenantA.organisationId}, ${userId}, 'mobile_app', now())
        `;
      }
      await direct`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${newId()}, ${tenantA.organisationId}, ${tenantA.communityId}, ${appStaff.userId}, 'staff')
      `;
      for (const [userId, personId] of [
        [appOnly.userId, people[0]],
        [childLinked.userId, childId],
        [elsewhere.userId, people[1]],
      ]) {
        await direct`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (${newId()}, ${tenantA.organisationId}, ${tenantA.communityId}, ${userId ?? ""}, ${personId ?? ""})
        `;
      }
    } finally {
      await direct.end({ timeout: 1 });
    }

    const flags = async (caller: { bearer: string }) =>
      Object.fromEntries(
        (await listUsersAs(tenantA, caller)).users.map((user) => [user.userId, user.appOnly]),
      );
    const expected = {
      [ownerA.userId]: false,
      [staff.userId]: false,
      [plain.userId]: false,
      [appOnly.userId]: true,
      [appStaff.userId]: false,
      [elsewhere.userId]: true,
    };

    // Staff, who is no Community Admin, gets false on the row of the user linked to the child.
    expect(await flags(staff)).toEqual({ ...expected, [childLinked.userId]: false });
    await grantRoleTo(tenantA, ownerA, staff.userId, "community_admin");
    expect(await flags(staff)).toEqual({ ...expected, [childLinked.userId]: true });
  });

  // Tenancy
  it("tenancy: a caller in organisation A never sees a user who belongs only to organisation B", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();
    const ownerB = await setupOwner(tenantB);

    const userB = await createSession(uniqueEmail("userb"));
    await makeMember(tenantB, userB.userId);
    const grantB = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenantB.slug,
        userId: userB.userId,
        roleKey: "member",
      },
      ownerB.bearer,
    );
    expect(grantB.status).toBe(200);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantA.slug },
      ownerA.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);

    expect(body.users.some((u) => u.userId === userB.userId)).toBe(false);
    expect(body.users.some((u) => u.userId === ownerB.userId)).toBe(false);

    // Positive control: organisation B's list does include user B
    const resB = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantB.slug },
      ownerB.bearer,
    );
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(bodyB).success).toBe(true);
    expect(bodyB.users.some((u) => u.userId === userB.userId)).toBe(true);
  });

  it("tenancy: a caller in community 1 never sees a user who belongs only to community 2", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const comm2 = await createCommunity(tenant.organisationId);

    const userC2 = await createSession(uniqueEmail("userc2"));
    await makeMember(
      { organisationId: tenant.organisationId, communityId: comm2.communityId },
      userC2.userId,
    );
    const grantC2 = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: comm2.slug,
        userId: userC2.userId,
        roleKey: "member",
      },
      owner.bearer,
    );
    expect(grantC2.status).toBe(200);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);

    expect(body.users.some((u) => u.userId === userC2.userId)).toBe(false);
  });

  it("tenancy: an org-level user linked only in community 2 shows in community 1 with personId: null and email only", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const comm2 = await createCommunity(tenant.organisationId);

    const orgUser = await createSession(uniqueEmail("orguser"));
    await makeMember(tenant, orgUser.userId);
    const grantOrg = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: orgUser.userId,
        roleKey: "org_admin",
      },
      owner.bearer,
    );
    expect(grantOrg.status).toBe(200);

    let personC2Id = "";
    const phone = "+61491570156";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: comm2.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Robin",
            familyName: "Taylor",
            email: null,
            phone,
            actorUserId: owner.userId,
          });
          personC2Id = person.personId;
          await linkUser(tx, {
            now,
            userId: orgUser.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    // In community 1: orgUser shows with personId null, no name, no phone, but email visible
    const res1 = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body1).success).toBe(true);
    const row1 = body1.users.find((u) => u.userId === orgUser.userId);
    expect(row1).toEqual({
      userId: orgUser.userId,
      personId: null,
      name: null,
      email: orgUser.email,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: now.toISOString(),
      status: "active",
    });

    // In community 2: orgUser shows with personId, name, phone and email
    const res2 = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: comm2.slug },
      owner.bearer,
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body2).success).toBe(true);
    const row2 = body2.users.find((u) => u.userId === orgUser.userId);
    expect(row2).toEqual({
      userId: orgUser.userId,
      personId: personC2Id,
      name: { given: "Robin", family: "Taylor" },
      email: orgUser.email,
      accountName: null,
      phone: "61491570156",
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: now.toISOString(),
      status: "active",
    });
  });

  // Identity, minors and links
  it("identity: a user who belongs to both organisations shows the same email in each", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();
    const ownerB = await setupOwner(tenantB);

    const sharedUser = await createSession(uniqueEmail("shared"));
    await makeMember(tenantA, sharedUser.userId);
    await makeMember(tenantB, sharedUser.userId);

    const grantA = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenantA.slug,
        userId: sharedUser.userId,
        roleKey: "member",
      },
      ownerA.bearer,
    );
    expect(grantA.status).toBe(200);

    const grantB = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenantB.slug,
        userId: sharedUser.userId,
        roleKey: "member",
      },
      ownerB.bearer,
    );
    expect(grantB.status).toBe(200);

    const resA = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantA.slug },
      ownerA.bearer,
    );
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as ListUsersResponse;
    const rowA = bodyA.users.find((u) => u.userId === sharedUser.userId);
    expect(rowA?.email).toBe(sharedUser.email);

    const resB = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantB.slug },
      ownerB.bearer,
    );
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as ListUsersResponse;
    const rowB = bodyB.users.find((u) => u.userId === sharedUser.userId);
    expect(rowB?.email).toBe(sharedUser.email);
    expect(rowA?.email).toBe(rowB?.email);
  });

  it("minors: a minor-linked user returns minor: true for a Community Admin and no linked contact for staff (pin 81)", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    let minorPersonId = "";
    const minorPhone = "+61491570157";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: "Household Minor Test",
            actorUserId: owner.userId,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: false,
            householdId: hh.householdId,
            dateOfBirth: "2015-05-05",
            givenName: "MinorGiven",
            familyName: "MinorFamily",
            email: null,
            phone: minorPhone,
            actorUserId: owner.userId,
          });
          minorPersonId = minor.personId;
        },
      ),
    );

    const minorUser = await createSession(uniqueEmail("minoruser"));
    await makeMember(tenant, minorUser.userId);
    const grantMinor = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: minorUser.userId,
        roleKey: "member",
      },
      owner.bearer,
    );
    expect(grantMinor.status).toBe(200);

    // Link minor user directly through the owner connection (linkUser refuses minors)
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${minorUser.userId}, ${minorPersonId})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    // 1. Check for community_admin
    const adminUser = await createSession(uniqueEmail("admin"));
    await makeMember(tenant, adminUser.userId);
    const grantAdmin = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: adminUser.userId,
        roleKey: "community_admin",
      },
      owner.bearer,
    );
    expect(grantAdmin.status).toBe(200);

    const adminRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      adminUser.bearer,
    );
    expect(adminRes.status).toBe(200);
    const adminRawText = await adminRes.text();
    expect(adminRawText).not.toContain(minorUser.email);
    expect(adminRawText).not.toContain(minorPhone);
    expect(adminRawText).not.toContain("61491570157");
    expect(adminRawText).not.toContain("MinorGiven");
    const adminBody = JSON.parse(adminRawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(adminBody).success).toBe(true);
    const adminRow = adminBody.users.find((u) => u.userId === minorUser.userId);
    expect(adminRow).toEqual({
      userId: minorUser.userId,
      personId: minorPersonId,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: true,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });

    // 2. Check for staff
    const staffUser = await createSession(uniqueEmail("staff"));
    await makeMember(tenant, staffUser.userId);
    const grantStaff = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: staffUser.userId,
        roleKey: "staff",
      },
      owner.bearer,
    );
    expect(grantStaff.status).toBe(200);

    const staffRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      staffUser.bearer,
    );
    expect(staffRes.status).toBe(200);
    const staffRawText = await staffRes.text();
    expect(staffRawText).not.toContain(minorUser.email);
    expect(staffRawText).not.toContain(minorPhone);
    expect(staffRawText).not.toContain("61491570157");
    expect(staffRawText).not.toContain("MinorGiven");
    const staffBody = JSON.parse(staffRawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(staffBody).success).toBe(true);
    // Staff is not a Community Admin: the user is listed with no linked contact, so neither the
    // child's person id nor the fact that the user is a child is shown.
    expect(staffRawText).not.toContain(minorPersonId);
    const staffRow = staffBody.users.find((u) => u.userId === minorUser.userId);
    expect(staffRow).toEqual({
      userId: minorUser.userId,
      personId: null,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });
  });

  it("users list: a user linked to a hidden child is a minor row for a Community Admin, and staff see no child value", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const scope = { orgId: tenant.organisationId, communityId: tenant.communityId };

    let hiddenChildId = "";
    const childPhone = "+61491570199";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Household Hidden Users",
          actorUserId: owner.userId,
        });
        const child = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: hh.householdId,
          dateOfBirth: "2015-05-05",
          givenName: "HiddenUsersGiven",
          familyName: "HiddenUsersFamily",
          email: null,
          phone: childPhone,
          actorUserId: owner.userId,
        });
        hiddenChildId = child.personId;
      }),
    );

    const childUser = await createSession(uniqueEmail("hiddenusers"));
    await makeMember(tenant, childUser.userId);
    const grantMember = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenant.slug, userId: childUser.userId, roleKey: "member" },
      owner.bearer,
    );
    expect(grantMember.status).toBe(200);

    // A child cannot be hidden through the product, so the test hides and links as the migrator with
    // the user triggers off, as the other hidden-child tests do (pin 127).
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await withAppTransaction(direct, scope, async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`
          update app.persons
          set deleted_at = now() - interval '1 hour', deleted_by = ${newId()}::uuid
          where id = ${hiddenChildId}::uuid
        `;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${childUser.userId}, ${hiddenChildId})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    const adminUser = await createSession(uniqueEmail("hiddenusersadmin"));
    await makeMember(tenant, adminUser.userId);
    const grantAdmin = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenant.slug, userId: adminUser.userId, roleKey: "community_admin" },
      owner.bearer,
    );
    expect(grantAdmin.status).toBe(200);

    const adminRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      adminUser.bearer,
    );
    expect(adminRes.status).toBe(200);
    const adminRawText = await adminRes.text();
    expect(adminRawText).not.toContain("HiddenUsersGiven");
    expect(adminRawText).not.toContain(childPhone);
    expect(adminRawText).not.toContain("61491570199");
    const adminBody = JSON.parse(adminRawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(adminBody).success).toBe(true);
    expect(adminBody.users.find((u) => u.userId === childUser.userId)).toMatchObject({
      userId: childUser.userId,
      minor: true,
      name: null,
      phone: null,
    });

    const staffUser = await createSession(uniqueEmail("hiddenusersstaff"));
    await makeMember(tenant, staffUser.userId);
    const grantStaff = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenant.slug, userId: staffUser.userId, roleKey: "staff" },
      owner.bearer,
    );
    expect(grantStaff.status).toBe(200);

    const staffRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      staffUser.bearer,
    );
    expect(staffRes.status).toBe(200);
    const staffRawText = await staffRes.text();
    expect(staffRawText).not.toContain("HiddenUsersGiven");
    expect(staffRawText).not.toContain(childPhone);
    expect(staffRawText).not.toContain("61491570199");
    // Staff see the user with no linked contact: no child id and no fact that the user is a child.
    expect(staffRawText).not.toContain(hiddenChildId);
    const staffBody = JSON.parse(staffRawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(staffBody).success).toBe(true);
    expect(staffBody.users.find((u) => u.userId === childUser.userId)).toEqual({
      userId: childUser.userId,
      personId: null,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });
  });

  it("pin 63: the non-admin row for a marked user linked to a child carries awaitingSetupCode false, while an unlinked marked member shows true and an organisation B member never appears", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();
    const ownerB = await setupOwner(tenantB);

    let minorPersonId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenantA.organisationId, communityId: tenantA.communityId },
        async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: "Household Pin 63",
            actorUserId: ownerA.userId,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: false,
            householdId: hh.householdId,
            dateOfBirth: "2015-05-05",
            givenName: "ChildGiven",
            familyName: "ChildFamily",
            email: null,
            phone: null,
            actorUserId: ownerA.userId,
          });
          minorPersonId = minor.personId;
        },
      ),
    );

    // Marked users with no factor: created in identity with the set-up code mark.
    const markedMinorUser = await identityApi.findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: exampleTestEmail("pin63minor"),
      setupCodeRequired: true,
      now,
    });
    expect(markedMinorUser.setupCode).toBe("marked");
    const markedPlainUser = await identityApi.findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: exampleTestEmail("pin63plain"),
      setupCodeRequired: true,
      now,
    });
    expect(markedPlainUser.setupCode).toBe("marked");
    const markedOtherOrgUser = await identityApi.findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: exampleTestEmail("pin63other"),
      setupCodeRequired: true,
      now,
    });
    expect(markedOtherOrgUser.setupCode).toBe("marked");

    await makeMember(tenantA, markedMinorUser.userId);
    await makeMember(tenantA, markedPlainUser.userId);
    await makeMember(tenantB, markedOtherOrgUser.userId);

    for (const [tenant, owner, userId] of [
      [tenantA, ownerA, markedMinorUser.userId],
      [tenantA, ownerA, markedPlainUser.userId],
      [tenantB, ownerB, markedOtherOrgUser.userId],
    ] as const) {
      const grant = await post(
        API_HOSTNAME,
        "/v1/access/grants",
        { communitySlug: tenant.slug, userId, roleKey: "member" },
        owner.bearer,
      );
      expect(grant.status).toBe(200);
    }

    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${tenantA.organisationId}, ${tenantA.communityId}, ${markedMinorUser.userId}, ${minorPersonId})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    const staffUser = await createSession(uniqueEmail("pin63staff"));
    await makeMember(tenantA, staffUser.userId);
    const grantStaff = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenantA.slug, userId: staffUser.userId, roleKey: "staff" },
      ownerA.bearer,
    );
    expect(grantStaff.status).toBe(200);

    const staffRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantA.slug },
      staffUser.bearer,
    );
    expect(staffRes.status).toBe(200);
    const staffRawText = await staffRes.text();
    expect(staffRawText).not.toContain(markedOtherOrgUser.userId);
    expect(staffRawText).not.toContain(minorPersonId);
    const staffBody = JSON.parse(staffRawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(staffBody).success).toBe(true);

    // The non-admin branch carries no flag for a user linked to a child: not even that the
    // user is still waiting for a set-up code.
    expect(staffBody.users.find((u) => u.userId === markedMinorUser.userId)).toEqual({
      userId: markedMinorUser.userId,
      personId: null,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });
    // An unlinked marked member keeps the real flag, so the false above is the branch, not the data.
    expect(
      staffBody.users.find((u) => u.userId === markedPlainUser.userId)?.awaitingSetupCode,
    ).toBe(true);
    expect(staffBody.users.some((u) => u.userId === markedOtherOrgUser.userId)).toBe(false);

    const ownerBRes = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantB.slug },
      ownerB.bearer,
    );
    expect(ownerBRes.status).toBe(200);
    const ownerBBody = (await ownerBRes.json()) as ListUsersResponse;
    expect(ownerBBody.users.some((u) => u.userId === markedMinorUser.userId)).toBe(false);
    expect(
      ownerBBody.users.find((u) => u.userId === markedOtherOrgUser.userId)?.awaitingSetupCode,
    ).toBe(true);
  });

  it("pin 127: the grants list leaves out a user's link to a hidden child for a caller who is not a Community Admin (checkpoint 2, L1)", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const scope = { orgId: tenant.organisationId, communityId: tenant.communityId };

    let adultId = "";
    let hiddenChildId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Household Hidden Child",
          actorUserId: owner.userId,
        });
        const adult = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: hh.householdId,
          dateOfBirth: null,
          givenName: "AdultGiven",
          familyName: "AdultFamily",
          email: null,
          phone: null,
          actorUserId: owner.userId,
        });
        adultId = adult.personId;
        const child = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: hh.householdId,
          dateOfBirth: "2015-05-05",
          givenName: "Hidingchild",
          familyName: "Hidingfamily",
          email: null,
          phone: null,
          actorUserId: owner.userId,
        });
        hiddenChildId = child.personId;
      }),
    );

    const childUser = await createSession(uniqueEmail("hiddenlinked"));
    const adultUser = await createSession(uniqueEmail("adultlinked"));
    const staffUser = await createSession(uniqueEmail("staff"));
    for (const user of [childUser, adultUser, staffUser]) {
      await makeMember(tenant, user.userId);
    }
    const grantStaff = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenant.slug, userId: staffUser.userId, roleKey: "staff" },
      owner.bearer,
    );
    expect(grantStaff.status).toBe(200);

    // A child cannot be hidden through the product (the user triggers refuse it), and the product
    // no longer links a user to a child, so the test does both as the migrator with the user
    // triggers off, as the other hidden-child tests do. The link is a record from before that rule.
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await withAppTransaction(direct, scope, async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`
          update app.persons
          set deleted_at = now() - interval '1 hour', deleted_by = ${newId()}::uuid
          where id = ${hiddenChildId}::uuid
        `;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values
          (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${childUser.userId}, ${hiddenChildId}),
          (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${adultUser.userId}, ${adultId})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    type Links = { userLinks: Array<{ userId: string; personId: string }> };
    const listFor = async (caller: {
      bearer: string;
    }): Promise<{ text: string; links: Links["userLinks"] }> => {
      const res = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: tenant.slug },
        caller.bearer,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      return { text, links: (JSON.parse(text) as Links).userLinks };
    };

    // Staff may view roles and is not a Community Admin. The link to the hidden child is not in
    // their list, and neither is the child's id anywhere in the answer. The adult's link is.
    const staff = await listFor(staffUser);
    expect(staff.links.some((link) => link.personId === hiddenChildId)).toBe(false);
    expect(staff.text).not.toContain(hiddenChildId);
    expect(staff.links.some((link) => link.personId === adultId)).toBe(true);

    // The Community Admin sees both, so the filter is not simply dropping every link.
    const admin = await listFor(owner);
    expect(admin.links.some((link) => link.personId === hiddenChildId)).toBe(true);
    expect(admin.links.some((link) => link.personId === adultId)).toBe(true);
  });

  it("amendment A1 on a real database: minor person in community 2 linked in community 1 returns minor: true and email is omitted from body", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const comm2 = await createCommunity(tenant.organisationId);

    // In community 2, create a household and minor person
    let minorPersonC2Id = "";
    const minorPhone = "+61491570158";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: comm2.communityId },
        async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: "Household C2 Minor",
            actorUserId: owner.userId,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: false,
            householdId: hh.householdId,
            dateOfBirth: "2015-05-05",
            givenName: "MinorTwo",
            familyName: "SmithTwo",
            email: null,
            phone: minorPhone,
            actorUserId: owner.userId,
          });
          minorPersonC2Id = minor.personId;
        },
      ),
    );

    const userA1 = await createSession(uniqueEmail("usera1"));
    await makeMember(tenant, userA1.userId);
    const grantA1 = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: userA1.userId,
        roleKey: "member",
      },
      owner.bearer,
    );
    expect(grantA1.status).toBe(200);

    // Insert user_links in community 1 pointing at the minor person in community 2
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${userA1.userId}, ${minorPersonC2Id})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    // Call users/list as community 1 admin
    const adminUser = await createSession(uniqueEmail("c1admin"));
    await makeMember(tenant, adminUser.userId);
    const grantAdmin = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: adminUser.userId,
        roleKey: "community_admin",
      },
      owner.bearer,
    );
    expect(grantAdmin.status).toBe(200);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      adminUser.bearer,
    );
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain(userA1.email);
    expect(rawText).not.toContain(minorPhone);
    expect(rawText).not.toContain("61491570158");
    expect(rawText).not.toContain("MinorTwo");

    const body = JSON.parse(rawText) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);
    const row = body.users.find((u) => u.userId === userA1.userId);
    expect(row).toEqual({
      userId: userA1.userId,
      personId: minorPersonC2Id,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: true,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });
  });

  // Audit, rollback, denial
  it("audit (pin 18): a successful call by a caller holding people.view writes users.listed and person.read rows", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const phone = "+61491570159";
    let personId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Avery",
            familyName: "Quill",
            email: null,
            phone,
            actorUserId: owner.userId,
          });
          personId = person.personId;
          await linkUser(tx, {
            now,
            userId: owner.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);

    const auditRows = await withAppTransaction(
      app,
      { orgId: tenant.organisationId, communityId: tenant.communityId },
      async (tx) =>
        tx<
          {
            action: string;
            purpose: string;
            actor_id: string;
            target_ids: string[];
          }[]
        >`
          select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
          from app.audit_events
          where org_id = current_setting('app.org_id')::uuid
            and action in ('access.users.listed', 'people.person.read')
          order by seq asc
        `,
    );

    const listedRows = auditRows.filter((r) => r.action === "access.users.listed");
    const readRows = auditRows.filter((r) => r.action === "people.person.read");

    expect(listedRows).toHaveLength(1);
    expect(listedRows[0]).toEqual({
      action: "access.users.listed",
      purpose: "access.users.listed",
      actor_id: owner.userId,
      target_ids: body.users.map((u) => u.userId),
    });

    expect(readRows).toHaveLength(1);
    expect(readRows[0]).toEqual({
      action: "people.person.read",
      purpose: "people.person.read",
      actor_id: owner.userId,
      target_ids: [personId],
    });

    const auditText = JSON.stringify(auditRows);
    expect(auditText).not.toContain("Avery");
    expect(auditText).not.toContain("Quill");
    expect(auditText).not.toContain(owner.email);
    expect(auditText).not.toContain(phone);
    expect(auditText).not.toContain("61491570159");
  });

  it("rollback (pin 7): a corrupted identity email ciphertext returns empty 500 and commits no audit rows", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const targetEmail = uniqueEmail("target");
    const targetUser = await createSession(targetEmail);
    await makeMember(tenant, targetUser.userId);
    const targetPhone = "+61491570110";

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Jordan",
            familyName: "River",
            email: null,
            phone: targetPhone,
            actorUserId: owner.userId,
          });
          await linkUser(tx, {
            now,
            userId: targetUser.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    const countSpecific = async (action: string): Promise<number> => {
      const rows = await withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) =>
          tx<{ count: number }[]>`
            select count(*)::int as count
            from app.audit_events
            where org_id = current_setting('app.org_id')::uuid
              and action = ${action}
          `,
      );
      return rows[0]!.count;
    };

    const beforeListed = await countSpecific("access.users.listed");
    const beforeRead = await countSpecific("people.person.read");

    // Corrupt target user's identity email ciphertext through identity connection (flip a byte)
    const [row] = await identity<{ email: Uint8Array }[]>`
      select email from identity.users where id = ${targetUser.userId}::uuid
    `;
    expect(row?.email).toBeDefined();
    const corrupted = new Uint8Array(row!.email);
    corrupted[corrupted.length - 1]! ^= 1;
    await identity`
      update identity.users set email = ${corrupted} where id = ${targetUser.userId}::uuid
    `;

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const afterListed = await countSpecific("access.users.listed");
    const afterRead = await countSpecific("people.person.read");
    expect(afterListed).toBe(beforeListed);
    expect(afterRead).toBe(beforeRead);
  });

  it("denial (pin 8): caller with access.roles.view only gets empty 403 and access.permission.denied row", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const roleKey = uniqueSlug("cr");
    const createRoleRes = await post(
      API_HOSTNAME,
      "/v1/access/custom-roles",
      {
        communitySlug: tenant.slug,
        key: roleKey,
        name: `Role ${roleKey}`,
        description: "Role viewer test role",
        permissions: ["access.roles.view"],
      },
      owner.bearer,
    );
    expect(createRoleRes.status).toBe(200);
    const { customRoleId } = (await createRoleRes.json()) as { customRoleId: string };

    const customCaller = await createSession(uniqueEmail("custom"));
    await makeMember(tenant, customCaller.userId);
    const grantRes = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: customCaller.userId,
        customRoleId,
      },
      owner.bearer,
    );
    expect(grantRes.status).toBe(200);

    const phone = "+61491570110";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Custom",
            familyName: "Viewer",
            email: null,
            phone,
            actorUserId: owner.userId,
          });
          await linkUser(tx, {
            now,
            userId: customCaller.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    const countSpecific = async (action: string): Promise<number> => {
      const rows = await withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) =>
          tx<{ count: number }[]>`
            select count(*)::int as count
            from app.audit_events
            where org_id = current_setting('app.org_id')::uuid
              and action = ${action}
          `,
      );
      return rows[0]!.count;
    };

    const beforeDenied = await countSpecific("access.permission.denied");
    const beforeListed = await countSpecific("access.users.listed");
    const beforeRead = await countSpecific("people.person.read");

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      customCaller.bearer,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const afterListed = await countSpecific("access.users.listed");
    const afterRead = await countSpecific("people.person.read");
    expect(afterListed).toBe(beforeListed);
    expect(afterRead).toBe(beforeRead);

    const deniedRows = await withAppTransaction(
      app,
      { orgId: tenant.organisationId, communityId: tenant.communityId },
      async (tx) =>
        tx<{ action: string; purpose: string; actor_id: string; target_ids: string[] }[]>`
          select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
          from app.audit_events
          where org_id = current_setting('app.org_id')::uuid
            and action = 'access.permission.denied'
          order by seq asc
        `,
    );
    expect(deniedRows.length).toBe(beforeDenied + 1);
    const latest = deniedRows[deniedRows.length - 1]!;
    expect(latest).toEqual({
      action: "access.permission.denied",
      purpose: "access.users.view",
      actor_id: customCaller.userId,
      target_ids: [customCaller.userId],
    });
  });

  // Edge cases
  it("edge cases: a user id with no identity.users row returns email: null", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const freshUserId = newId();
    await makeMember(tenant, freshUserId);
    const grantRes = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      {
        communitySlug: tenant.slug,
        userId: freshUserId,
        roleKey: "member",
      },
      owner.bearer,
    );
    expect(grantRes.status).toBe(200);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);

    const ghost = body.users.find((u) => u.userId === freshUserId);
    expect(ghost).toEqual({
      userId: freshUserId,
      personId: null,
      name: null,
      email: null,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: null,
      status: "active",
    });
  });

  it("edge cases: when the caller is the only user, the list holds exactly the caller", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);

    expect(body.users).toHaveLength(1);
    expect(body.users[0]).toEqual({
      userId: owner.userId,
      personId: null,
      name: null,
      email: owner.email,
      accountName: null,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: now.toISOString(),
      status: "active",
    });
  });

  it("edge cases: unknown community slug and second organisation slug both return empty 403 with no-store", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();

    const missing = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: "no-such-parish" },
      ownerA.bearer,
    );
    const absent = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantB.slug },
      ownerA.bearer,
    );

    expect(missing.status).toBe(absent.status);
    expect(missing.status).toBe(403);
    expect(await missing.text()).toBe("");
    expect(await absent.text()).toBe("");
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(absent.headers.get("cache-control")).toBe("no-store");
  });

  // Route-level missing-identity-key is not testable, because readSession
  // creates the key first (session.ts:475-477). Pin 10 covers it at the export.
  it("edge cases: route returns empty 500 and creates no community key row when community key is missing", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    // Link an adult with a phone so the route attempts to open the community key
    const phone = "+61491570313";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Casey",
            familyName: "Rowan",
            email: null,
            phone,
            actorUserId: owner.userId,
          });
          await linkUser(tx, {
            now,
            userId: owner.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );

    // In a community with no households, delete the community key row through the owner direct connection
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        delete from app.community_keys where community_id = ${tenant.communityId}::uuid
      `;
      const beforeCount = await direct<{ n: number }[]>`
        select count(*)::int as n from app.community_keys where community_id = ${tenant.communityId}::uuid
      `;
      expect(beforeCount[0]!.n).toBe(0);

      const res = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: tenant.slug },
        owner.bearer,
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(res.headers.get("cache-control")).toBe("no-store");

      const afterCount = await direct<{ n: number }[]>`
        select count(*)::int as n from app.community_keys where community_id = ${tenant.communityId}::uuid
      `;
      expect(afterCount[0]!.n).toBe(0);
    } finally {
      await direct.end({ timeout: 1 });
    }
  });

  it("pin 43 (a): a raw-SQL community grant for a user with no membership is refused by the key", async () => {
    const tenant = await createTenant();
    await setupOwner(tenant);
    const outsider = await createSession(exampleTestEmail("rawgrant"));
    let error: unknown = null;
    try {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(
          app,
          { orgId: tenant.organisationId, communityId: tenant.communityId },
          async (tx) => {
            await tx`
              insert into app.community_role_grants (
                id, org_id, community_id, user_id, role_key, custom_role_id
              ) values (
                ${newId()}::uuid,
                current_setting('app.org_id')::uuid,
                current_setting('app.community_id')::uuid,
                ${outsider.userId}::uuid,
                'member',
                null
              )
            `;
          },
        ),
      );
    } catch (err) {
      error = err;
    }

    const pgError = findPostgresError(error);
    expect(pgError?.code).toBe("23503");
    expect(pgError?.constraint_name).toBe("community_role_grants_member_fk");
  });

  it("pin 43 (b): a member granted only in community 2 is absent from community 1 and never decrypted", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const community2 = await createCommunity(tenant.organisationId);
    const member = await createSession(exampleTestEmail("community2"));
    await makeMember(
      { organisationId: tenant.organisationId, communityId: community2.communityId },
      member.userId,
    );
    const granted = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: community2.slug, userId: member.userId, roleKey: "member" },
      owner.bearer,
    );
    expect(granted.status).toBe(200);

    await identityApi.updateOwnName(identity, kms, KEY_ARN, {
      userId: member.userId,
      name: "Community Two Member",
    });
    const spy = vi.spyOn(identityApi, "readUserProfiles");
    spy.mockClear();
    try {
      const res = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: tenant.slug },
        owner.bearer,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("Community Two Member");
      const body = JSON.parse(text) as ListUsersResponse;
      const ids = body.users.map((user) => user.userId);
      expect(ids).toContain(owner.userId);
      expect(ids).not.toContain(member.userId);
      expect(spy).toHaveBeenCalledTimes(1);
      const seen = [...(spy.mock.calls[0]![3] as readonly string[])];
      expect(seen).toEqual([owner.userId]);
    } finally {
      spy.mockRestore();
    }
  });

  it("pin 43 (c): a member whose accepted invitation was to community 1, with no grant, is listed there", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const inviteeEmail = exampleTestEmail("accepted");
    const invitee = await createSession(inviteeEmail);
    const wall = new Date();
    const scope = { orgId: tenant.organisationId, communityId: tenant.communityId };
    const addresses = identityInvitationAddresses({
      checkout,
      kms,
      keyArn: KEY_ARN,
    });
    const invitationId = newId();
    const created = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        createInvitation(tx, addresses, {
          invitationId,
          actorUserId: owner.userId,
          address: inviteeEmail,
          roleKey: "member",
          now: wall,
        }),
      ),
    );
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        acceptInvitation(tx, addresses, {
          token: created.token,
          code: created.code,
          userId: invitee.userId,
          now: wall,
        }),
      ),
    );
    const grantRows = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<{ id: string }[]>`
          select id::text as id
          from app.community_role_grants
          where user_id = ${invitee.userId}::uuid
        `,
      ),
    );
    expect(grantRows).toHaveLength(1);
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        revokeRole(tx, {
          now,
          grantId: grantRows[0]!.id,
          scope: "community",
          actorUserId: owner.userId,
        }),
      ),
    );
    const remaining = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<{ n: number }[]>`
          select count(*)::int as n
          from app.community_role_grants
          where user_id = ${invitee.userId}::uuid
        `,
      ),
    );
    expect(remaining[0]!.n).toBe(0);

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(body.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: invitee.userId, email: inviteeEmail }),
      ]),
    );
  });

  // Last sign-in (Task 5). The sign-in helper records a row at the injected clock, so a test that
  // needs a known history clears the user's rows first and writes its own, with the migrator
  // connection: the identity role may append to `identity.session_events` but never delete.
  type SignInEvent = { action: "signed_in" | "signed_out" | "family_revoked"; at: string };

  async function setSessionEvents(userId: string, events: readonly SignInEvent[]): Promise<void> {
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`delete from identity.session_events where user_id = ${userId}`;
      for (const event of events) {
        await direct`
          insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
          values (
            ${newId()}, ${userId}, ${event.action},
            ${event.action === "signed_in" ? "totp" : null}, ${newId()}, ${event.at}::timestamptz
          )
        `;
      }
    } finally {
      await direct.end({ timeout: 1 });
    }
  }

  async function grantRoleTo(
    tenant: { slug: string },
    owner: { bearer: string },
    userId: string,
    roleKey: string,
  ): Promise<void> {
    const res = await post(
      API_HOSTNAME,
      "/v1/access/grants",
      { communitySlug: tenant.slug, userId, roleKey },
      owner.bearer,
    );
    expect(res.status).toBe(200);
  }

  async function listUsersAs(
    tenant: { slug: string },
    caller: { bearer: string },
  ): Promise<ListUsersResponse> {
    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      caller.bearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);
    return body;
  }

  it("b2 task 5: a visible user gets the latest signed_in time, a user with none gets null, and a later signed_out changes nothing", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);

    const signedIn = await createSession(uniqueEmail("signedin"));
    await makeMember(tenant, signedIn.userId);
    await grantRoleTo(tenant, owner, signedIn.userId, "member");
    // Newest first in the insert order, so the answer is the maximum, not the last row written.
    await setSessionEvents(signedIn.userId, [
      { action: "signed_in", at: "2026-08-20T03:04:05.678Z" },
      { action: "signed_in", at: "2026-08-02T10:00:00.000Z" },
      { action: "signed_out", at: "2026-08-21T09:00:00.000Z" },
      { action: "family_revoked", at: "2026-08-22T09:00:00.000Z" },
    ]);

    const neverSignedIn = await createSession(uniqueEmail("never"));
    await makeMember(tenant, neverSignedIn.userId);
    await grantRoleTo(tenant, owner, neverSignedIn.userId, "member");
    await setSessionEvents(neverSignedIn.userId, []);

    const onlySignedOut = await createSession(uniqueEmail("outonly"));
    await makeMember(tenant, onlySignedOut.userId);
    await grantRoleTo(tenant, owner, onlySignedOut.userId, "member");
    await setSessionEvents(onlySignedOut.userId, [
      { action: "signed_out", at: "2026-08-23T09:00:00.000Z" },
    ]);

    const body = await listUsersAs(tenant, owner);
    const byId = new Map(body.users.map((user) => [user.userId, user]));
    expect(byId.get(signedIn.userId)?.lastSignedInAt).toBe("2026-08-20T03:04:05.678Z");
    expect(byId.get(neverSignedIn.userId)?.lastSignedInAt).toBeNull();
    expect(byId.get(onlySignedOut.userId)?.lastSignedInAt).toBeNull();
    // Every item carries the key.
    for (const user of body.users) {
      expect(user).toHaveProperty("lastSignedInAt");
    }
  });

  async function hiddenUsersFixture() {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const community2 = await createCommunity(tenant.organisationId);

    let minorPersonId = "";
    let otherCommunityPersonId = "";
    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: "Household Task 5",
            actorUserId: owner.userId,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2015-05-05",
            givenName: "ChildGiven",
            familyName: "ChildFamily",
            email: null,
            phone: null,
            actorUserId: owner.userId,
          });
          minorPersonId = minor.personId;
        },
      );
      // A person in the other community: a link to it cannot be read from this one.
      await withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: community2.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "ElsewhereGiven",
            familyName: "ElsewhereFamily",
            email: null,
            phone: null,
            actorUserId: owner.userId,
          });
          otherCommunityPersonId = person.personId;
        },
      );
    });

    const minorLinked = await createSession(uniqueEmail("minorlinked"));
    const unreadableLinked = await createSession(uniqueEmail("unreadable"));
    const visible = await createSession(uniqueEmail("visible"));
    const admin = await createSession(uniqueEmail("admin"));
    const staff = await createSession(uniqueEmail("staff"));
    for (const user of [minorLinked, unreadableLinked, visible, admin, staff]) {
      await makeMember(tenant, user.userId);
    }
    await grantRoleTo(tenant, owner, minorLinked.userId, "member");
    await grantRoleTo(tenant, owner, unreadableLinked.userId, "member");
    await grantRoleTo(tenant, owner, visible.userId, "member");
    await grantRoleTo(tenant, owner, admin.userId, "community_admin");
    await grantRoleTo(tenant, owner, staff.userId, "staff");

    // linkUser refuses a child, so the links are written with the migrator connection.
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values
          (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${minorLinked.userId}, ${minorPersonId}),
          (${newId()}, ${tenant.organisationId}, ${tenant.communityId}, ${unreadableLinked.userId}, ${otherCommunityPersonId})
      `;
    } finally {
      await direct.end({ timeout: 1 });
    }

    // Each one has a recorded sign-in, so a leak shows as a time on a hidden row.
    await setSessionEvents(minorLinked.userId, [
      { action: "signed_in", at: "2026-07-01T01:02:03.000Z" },
    ]);
    await setSessionEvents(unreadableLinked.userId, [
      { action: "signed_in", at: "2026-07-02T01:02:03.000Z" },
    ]);
    await setSessionEvents(visible.userId, [
      { action: "signed_in", at: "2026-07-03T01:02:03.000Z" },
    ]);
    await setSessionEvents(admin.userId, [{ action: "signed_in", at: "2026-07-04T01:02:03.000Z" }]);
    await setSessionEvents(staff.userId, [{ action: "signed_in", at: "2026-07-05T01:02:03.000Z" }]);

    return { tenant, owner, minorLinked, unreadableLinked, visible, admin, staff };
  }

  it("b2 pin 28: a minor-linked user and an unreadable-link user, each with a recorded sign-in, get lastSignedInAt null for an admin and a non-admin caller", async () => {
    const fixture = await hiddenUsersFixture();

    for (const caller of [fixture.admin, fixture.staff]) {
      const body = await listUsersAs(fixture.tenant, caller);
      const byId = new Map(body.users.map((user) => [user.userId, user]));
      for (const hidden of [fixture.minorLinked, fixture.unreadableLinked]) {
        const row = byId.get(hidden.userId);
        expect(row).toBeDefined();
        expect(row?.lastSignedInAt).toBeNull();
        expect(row?.email).toBeNull();
      }
      // A user whose details are shown keeps the time.
      expect(byId.get(fixture.visible.userId)?.lastSignedInAt).toBe("2026-07-03T01:02:03.000Z");
      expect(byId.get(fixture.admin.userId)?.lastSignedInAt).toBe("2026-07-04T01:02:03.000Z");
      expect(byId.get(fixture.staff.userId)?.lastSignedInAt).toBe("2026-07-05T01:02:03.000Z");
    }
  });

  it("b2 task 5: the identity read receives exactly the users whose email is read, never a hidden one", async () => {
    const fixture = await hiddenUsersFixture();

    const signIns = vi.spyOn(identityApi, "lastSignIns");
    const emails = vi.spyOn(identityApi, "readUserProfiles");
    signIns.mockClear();
    emails.mockClear();
    try {
      for (const caller of [fixture.admin, fixture.staff]) {
        signIns.mockClear();
        emails.mockClear();
        const body = await listUsersAs(fixture.tenant, caller);
        // The fixture holds hidden users, and both are in the list.
        const listed = body.users.map((user) => user.userId);
        expect(listed).toContain(fixture.minorLinked.userId);
        expect(listed).toContain(fixture.unreadableLinked.userId);

        expect(signIns).toHaveBeenCalledTimes(1);
        expect(emails).toHaveBeenCalledTimes(1);
        const readForSignIns = [...(signIns.mock.calls[0]![1] as readonly string[])].sort();
        const readForEmails = [...(emails.mock.calls[0]![3] as readonly string[])].sort();
        expect(readForSignIns).toEqual(readForEmails);
        expect(readForSignIns).not.toContain(fixture.minorLinked.userId);
        expect(readForSignIns).not.toContain(fixture.unreadableLinked.userId);
        expect(readForSignIns).toContain(fixture.visible.userId);
        // The exact set: the owner, the visible member, the admin and the staff caller.
        expect(readForEmails).toEqual(
          [
            fixture.owner.userId,
            fixture.visible.userId,
            fixture.admin.userId,
            fixture.staff.userId,
          ].sort(),
        );
      }
    } finally {
      signIns.mockRestore();
      emails.mockRestore();
    }
  });

  it("task 5: a hidden or minor-linked user has accountName null for an admin and a non-admin caller, though an account name is stored", async () => {
    const fixture = await hiddenUsersFixture();
    const names = new Map<string, string>([
      [fixture.minorLinked.userId, "Minor Linked Account"],
      [fixture.unreadableLinked.userId, "Unreadable Linked Account"],
      [fixture.visible.userId, "Visible Account"],
      [fixture.staff.userId, "Staff Account"],
    ]);
    for (const [userId, name] of names) {
      await identityApi.updateOwnName(identity, kms, KEY_ARN, { userId, name });
    }

    for (const caller of [fixture.admin, fixture.staff]) {
      const res = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: fixture.tenant.slug },
        caller.bearer,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("Minor Linked Account");
      expect(text).not.toContain("Unreadable Linked Account");
      const body = JSON.parse(text) as ListUsersResponse;
      expect(listUsersResponse.safeParse(body).success).toBe(true);
      const byId = new Map(body.users.map((user) => [user.userId, user]));
      expect(byId.get(fixture.minorLinked.userId)?.accountName).toBeNull();
      expect(byId.get(fixture.unreadableLinked.userId)?.accountName).toBeNull();
      expect(byId.get(fixture.visible.userId)?.accountName).toBe("Visible Account");
      expect(byId.get(fixture.staff.userId)?.accountName).toBe("Staff Account");
      expect(byId.get(fixture.admin.userId)?.accountName).toBeNull();
    }
  });

  it("task 5: a member with no contact shows the account name, and a linked adult contact's name wins", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    await identityApi.updateOwnName(identity, kms, KEY_ARN, {
      userId: owner.userId,
      name: "Owner Account Name",
    });
    const linked = await createSession(uniqueEmail("linked"));
    await makeMember(tenant, linked.userId);
    await grantRoleTo(tenant, owner, linked.userId, "member");
    await identityApi.updateOwnName(identity, kms, KEY_ARN, {
      userId: linked.userId,
      name: "Linked Account Name",
    });
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenant.organisationId, communityId: tenant.communityId },
        async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Linda",
            familyName: "Contact",
            email: null,
            phone: null,
            actorUserId: owner.userId,
          });
          await linkUser(tx, {
            now,
            userId: linked.userId,
            personId: person.personId,
            actorUserId: owner.userId,
          });
        },
      ),
    );
    const unnamed = await createSession(uniqueEmail("unnamed"));
    await makeMember(tenant, unnamed.userId);
    await grantRoleTo(tenant, owner, unnamed.userId, "member");

    const res = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenant.slug },
      owner.bearer,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("Linked Account Name");
    const body = JSON.parse(text) as ListUsersResponse;
    expect(listUsersResponse.safeParse(body).success).toBe(true);
    const byId = new Map(body.users.map((user) => [user.userId, user]));
    expect(byId.get(owner.userId)?.name).toBeNull();
    expect(byId.get(owner.userId)?.accountName).toBe("Owner Account Name");
    expect(byId.get(linked.userId)?.name).toEqual({ given: "Linda", family: "Contact" });
    expect(byId.get(linked.userId)?.accountName).toBeNull();
    expect(byId.get(unnamed.userId)?.name).toBeNull();
    expect(byId.get(unnamed.userId)?.accountName).toBeNull();
    // Contact name first, then account name, then email only.
    expect(body.users.map((user) => user.userId)).toEqual([
      linked.userId,
      owner.userId,
      unnamed.userId,
    ]);
  });

  it("task 5: an account name in organisation B never reaches organisation A's list", async () => {
    const tenantA = await createTenant();
    const ownerA = await setupOwner(tenantA);
    const tenantB = await createTenant();
    const ownerB = await setupOwner(tenantB);
    const memberB = await createSession(uniqueEmail("memberb"));
    await makeMember(tenantB, memberB.userId);
    await grantRoleTo(tenantB, ownerB, memberB.userId, "member");
    await identityApi.updateOwnName(identity, kms, KEY_ARN, {
      userId: memberB.userId,
      name: "Organisation B Account Name",
    });

    const spy = vi.spyOn(identityApi, "readUserProfiles");
    spy.mockClear();
    try {
      const res = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: tenantA.slug },
        ownerA.bearer,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("Organisation B Account Name");
      expect(text).not.toContain(memberB.userId);
      const body = JSON.parse(text) as ListUsersResponse;
      expect(listUsersResponse.safeParse(body).success).toBe(true);
      expect(body.users.map((user) => user.userId)).toEqual([ownerA.userId]);
      expect(spy).toHaveBeenCalledTimes(1);
      const seen = [...(spy.mock.calls[0]![3] as readonly string[])];
      expect(seen).toEqual([ownerA.userId]);
      expect(seen).not.toContain(memberB.userId);
    } finally {
      spy.mockRestore();
    }

    // Positive control: organisation B's own list shows the name.
    const resB = await post(
      API_HOSTNAME,
      "/v1/access/users/list",
      { communitySlug: tenantB.slug },
      ownerB.bearer,
    );
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as ListUsersResponse;
    const rowB = bodyB.users.find((user) => user.userId === memberB.userId);
    expect(rowB?.accountName).toBe("Organisation B Account Name");
  });

  it("b2 pin 27b: no captured log line carries a sign-in time", async () => {
    const tenant = await createTenant();
    const owner = await setupOwner(tenant);
    const member = await createSession(uniqueEmail("logged"));
    await makeMember(tenant, member.userId);
    await grantRoleTo(tenant, owner, member.userId, "member");
    await setSessionEvents(member.userId, [
      { action: "signed_in", at: "2026-09-03T04:05:06.789Z" },
    ]);

    const body = await listUsersAs(tenant, owner);
    expect(body.users.find((user) => user.userId === member.userId)?.lastSignedInAt).toBe(
      "2026-09-03T04:05:06.789Z",
    );
    // Also an answer that is not a 200, so a line on any path is in the capture.
    await post(API_HOSTNAME, "/v1/access/users/list", { communitySlug: tenant.slug });

    // The capture works: the gate logs each request.
    expect(captured.length).toBeGreaterThan(0);
    const leaks = captured.filter(
      (line) => line.includes("2026-09-03") || line.includes("04:05:06") || line.includes("789Z"),
    );
    expect(leaks).toEqual([]);
  });

  it("b2b pin 10f: allows() refuses a deactivated member on grants/list and users/list in A while active owner still sees their grants and they keep access in B", async () => {
    const tenantA1 = await createTenant();
    const tenantA2 = await createCommunity(tenantA1.organisationId);
    const tenantB1 = await createTenant();
    const ownerA = await setupOwner(tenantA1);
    const ownerB = await setupOwner(tenantB1);
    const sharedAdmin = await createSession(uniqueEmail("shared-admin"));

    await makeMember(tenantA1, sharedAdmin.userId);
    await grantRoleTo(tenantA1, ownerA, sharedAdmin.userId, "org_admin");
    await grantRoleTo(tenantA1, ownerA, sharedAdmin.userId, "staff");

    await makeMember(tenantB1, sharedAdmin.userId);
    await grantRoleTo(tenantB1, ownerB, sharedAdmin.userId, "org_admin");

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: tenantA1.organisationId, communityId: tenantA1.communityId },
        async (tx) => {
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${sharedAdmin.userId}::uuid
          `;
        },
      ),
    );

    for (const slug of [tenantA1.slug, tenantA2.slug]) {
      const grantsRes = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: slug },
        sharedAdmin.bearer,
      );
      expect(grantsRes.status).toBe(403);
      expect(await grantsRes.text()).toBe("");

      const usersRes = await post(
        API_HOSTNAME,
        "/v1/access/users/list",
        { communitySlug: slug },
        sharedAdmin.bearer,
      );
      expect(usersRes.status).toBe(403);
      expect(await usersRes.text()).toBe("");
    }

    const grantsInB = await post(
      API_HOSTNAME,
      "/v1/access/grants/list",
      { communitySlug: tenantB1.slug },
      sharedAdmin.bearer,
    );
    expect(grantsInB.status).toBe(200);

    // Active owner in A1 still sees the deactivated member's grants and user row.
    const ownerGrants = await post(
      API_HOSTNAME,
      "/v1/access/grants/list",
      { communitySlug: tenantA1.slug },
      ownerA.bearer,
    );
    expect(ownerGrants.status).toBe(200);
    const grantsBody = (await ownerGrants.json()) as {
      grants: { userId: string; roleKey: string | null }[];
    };
    expect(
      grantsBody.grants
        .filter((g) => g.userId === sharedAdmin.userId)
        .map((g) => g.roleKey)
        .sort(),
    ).toEqual(["org_admin", "staff"]);

    const ownerUsers = await listUsersAs(tenantA1, ownerA);
    expect(ownerUsers.users.some((u) => u.userId === sharedAdmin.userId)).toBe(true);
  });
});
