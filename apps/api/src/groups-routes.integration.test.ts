import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { addMember as addGroupMember, createGroup } from "@community-hub/groups";
import { createRequestHandler, type RequestLogFields, withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  armed: { value: false, secret: "" },
  permissionCalls: [] as string[],
}));

// The spy on the permission lookup: every holdsPermission call is recorded, then answered by the
// real function. A route that checks the entitlement first never reaches it.
vi.mock("@community-hub/access", async (importActual) => {
  const actual = await importActual<typeof import("@community-hub/access")>();
  return {
    ...actual,
    holdsPermission: async (...args: Parameters<typeof actual.holdsPermission>) => {
      hoisted.permissionCalls.push(String(args[2]));
      return actual.holdsPermission(...args);
    },
  };
});

// A repository failure that carries a secret, switched on by one test.
vi.mock("@community-hub/groups", async (importActual) => {
  const actual = await importActual<typeof import("@community-hub/groups")>();
  return {
    ...actual,
    listGroupsPage: async (...args: Parameters<typeof actual.listGroupsPage>) => {
      if (hoisted.armed.value) {
        throw new Error(`failure carrying secret: ${hoisted.armed.secret}`);
      }
      return actual.listGroupsPage(...args);
    },
  };
});

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { groupsRoutes } from "./groups-routes.js";
import { peopleRoutes } from "./people-routes.js";
import { startServer } from "./server.js";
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
const PORT = 18520;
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

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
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
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

type Answer = { status: number; text: string; headers: Headers };

async function post(pathName: string, body: unknown, token?: string): Promise<Answer> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
  });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

// Fixture dates follow the real clock: adults about 40, minors about 8.
const NOW = new Date();

function yearsAgo(years: number): string {
  const date = new Date(NOW.getTime());
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

const ADULT_DOB = yearsAgo(40);
const MINOR_DOB = yearsAgo(8);
const ADDRESS_VALUE = "17 Quillonwick Lane, Zephyr Bay";
const LOCATION_VALUE = "Quillonwick Parish Hall";
const GENDER_VALUE = "female";
const CHILD_GIVEN = "Zephyrine";
const CHILD_FAMILY = "Vanterpool";

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };

const ALL_ROUTES = [
  "/v1/groups/list",
  "/v1/groups/read",
  "/v1/groups/members/list",
  "/v1/groups/export",
  "/v1/groups/create",
  "/v1/groups/update",
  "/v1/groups/archive",
  "/v1/groups/restore",
  "/v1/groups/members/add",
  "/v1/groups/members/remove",
  "/v1/groups/members/role",
  "/v1/people/groups",
] as const;

const READ_ROUTES = ["/v1/groups/list", "/v1/groups/read", "/v1/groups/members/list"] as const;
const WRITE_ROUTES = [
  "/v1/groups/create",
  "/v1/groups/update",
  "/v1/groups/archive",
  "/v1/groups/restore",
  "/v1/groups/members/add",
  "/v1/groups/members/remove",
  "/v1/groups/members/role",
] as const;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("group routes real-database integration", () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: Array<{ message: string; fields?: Record<string, unknown> | undefined }> = [];
  const allScopes: Scope[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  // Each reading of the clock is a millisecond later than the last, so two writes never share an
  // updated_at and a stale version is told apart from a current one.
  let tick = 0;
  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now: () => new Date(NOW.getTime() + tick++),
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, ...(fields !== undefined ? { fields } : {}) });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
  });

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, NOW);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({
      env: envFor(PORT),
      routes: [...groupsRoutes(deps()), ...peopleRoutes(deps())],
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
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    for (const uid of userIds) {
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function newOrg(label: string, entitlements: string[], communities: number) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `grp-${label}-${tag}`;
    const communityIds = Array.from({ length: communities }, () => newId());
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      for (const [index, communityId] of communityIds.entries()) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}::uuid, ${orgId}::uuid, ${index === 0 ? slug : `${slug}-${index + 1}`}, 'au')
        `;
      }
    });
    const planKey = `synth_groups_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitlements.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: NOW });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;
    const scopes = communityIds.map((communityId) => ({ orgId, communityId }));
    allScopes.push(...scopes);
    const owner = await signIn(`grp-owner-${label}-${tag}@example.test`);
    await inScope(scopes[0] as Scope, (tx) =>
      bootstrapOwner(tx, { now: NOW, userId: owner.userId, actorUserId: owner.userId }),
    );
    return { orgId, tag, slug, slug2: `${slug}-2`, scopes, owner };
  }

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const a = await newOrg("a", ["people.directory", "groups.basic"], 2);
    const b = await newOrg("b", ["people.directory", "groups.basic"], 1);
    // A community with the directory but no groups.basic.
    const n = await newOrg("n", ["people.directory"], 1);
    const scopeA = a.scopes[0] as Scope;
    const scopeA2 = a.scopes[1] as Scope;
    const scopeB = b.scopes[0] as Scope;
    const scopeN = n.scopes[0] as Scope;

    async function holder(key: string, permissions: string[]): Promise<Session> {
      const session = await signIn(`grp-${key}-${a.tag}@example.test`);
      await inScope(scopeA, async (tx) => {
        const role = await createCustomRole(tx, {
          now: NOW,
          key,
          name: `Role ${key}`,
          description: "Groups routes test role",
          permissions,
          actorUserId: a.owner.userId,
        });
        await addMember(tx, session.userId);
        await grantRole(tx, {
          now: NOW,
          userId: session.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: a.owner.userId,
        });
      });
      return session;
    }

    return {
      slugA: a.slug,
      slugA2: a.slug2,
      slugB: b.slug,
      slugN: n.slug,
      scopeA,
      scopeA2,
      scopeB,
      scopeN,
      // The bootstrap owner holds community_admin in each community.
      owner: a.owner,
      ownerB: b.owner,
      ownerN: n.owner,
      manager: await holder("grp_manager", ["people.view", "groups.manage"]),
      exporter: await holder("grp_exporter", ["people.view", "groups.export"]),
      viewer: await holder("grp_viewer", ["people.view"]),
      // Everything a non-admin can hold, including the restricted-read permission.
      restricted: await holder("grp_restricted", [
        "people.view",
        "people.restricted.read",
        "groups.manage",
        "groups.export",
      ]),
      managerNoView: await holder("grp_manager_noview", ["groups.manage"]),
      exporterNoView: await holder("grp_exporter_noview", ["groups.export"]),
      stranger: await signIn(`grp-stranger-${a.tag}@example.test`),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 180_000);

  // ---- fixtures ------------------------------------------------------------------------------

  const unique = (prefix: string) => `${prefix} ${newId().slice(-8)}`;

  async function makeGroup(
    scope: Scope,
    actorUserId: string,
    options: { name?: string; location?: string; archived?: boolean } = {},
  ): Promise<{ id: string; name: string; updatedAt: string }> {
    return inScope(scope, async (tx) => {
      const created = await createGroup(
        tx,
        {
          name: options.name ?? unique("Parish Choir"),
          kind: "group",
          category: "Music",
          ...(options.location !== undefined ? { location: options.location } : {}),
          now: NOW,
          actorUserId,
        },
        { kms, keyArn: KEY_ARN },
      );
      return { id: created.id, name: created.name, updatedAt: created.updatedAt.toISOString() };
    });
  }

  async function makeAdult(
    scope: Scope,
    actorUserId: string,
    given: string,
    options: { gender?: "male" | "female" | "other"; address?: string } = {},
  ): Promise<string> {
    return inScope(scope, async (tx) => {
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: ADULT_DOB,
        givenName: given,
        familyName: "Marchetti",
        email: `${given.toLowerCase()}.${newId().slice(-6)}@example.test`,
        phone: null,
        ...(options.gender !== undefined ? { gender: options.gender } : {}),
        ...(options.address !== undefined ? { address: options.address } : {}),
        actorUserId,
      });
      return created.personId;
    });
  }

  async function makeChild(scope: Scope, actorUserId: string): Promise<string> {
    return inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: `Quillonwick ${newId().slice(-6)} Household`,
        actorUserId,
      });
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: MINOR_DOB,
        givenName: CHILD_GIVEN,
        familyName: CHILD_FAMILY,
        email: null,
        phone: null,
        actorUserId,
      });
      return created.personId;
    });
  }

  // A member of a group, added by the module (a child only under the admin view).
  async function enrol(
    scope: Scope,
    actorUserId: string,
    groupId: string,
    personId: string,
    role: "leader" | "member" = "member",
  ): Promise<void> {
    await inScope(scope, async (tx) => {
      await addGroupMember(tx, kms, KEY_ARN, {
        groupId,
        personId,
        role,
        now: NOW,
        actorUserId,
        childView: "admin",
      });
    });
  }

  async function memberRows(
    scope: Scope,
    groupId: string,
  ): Promise<Array<{ person_id: string; role: string }>> {
    return inScope(
      scope,
      (tx) => tx<Array<{ person_id: string; role: string }>>`
        select person_id::text as person_id, role
        from app.group_members
        where group_id = ${groupId}::uuid
        order by person_id
      `,
    );
  }

  async function groupRow(
    scope: Scope,
    groupId: string,
  ): Promise<{ name: string; status: string; updated_at: Date } | undefined> {
    const rows = await inScope(
      scope,
      (tx) => tx<Array<{ name: string; status: string; updated_at: Date }>>`
        select name, status, updated_at from app.groups where id = ${groupId}::uuid
      `,
    );
    return rows[0];
  }

  async function activityKinds(scope: Scope, personId: string): Promise<string[]> {
    const rows = await inScope(
      scope,
      (tx) => tx<Array<{ kind: string }>>`
        select kind from app.person_activity where person_id = ${personId}::uuid order by occurred_at, id
      `,
    );
    return rows.map((row) => row.kind);
  }

  async function writeCounts(
    scope: Scope,
  ): Promise<{ audit: number; members: number; groups: number }> {
    const rows = await inScope(
      scope,
      (tx) => tx<Array<{ audit: number; members: number; groups: number }>>`
        select
          (select count(*)::int from app.audit_events where action like 'groups.%') as audit,
          (select count(*)::int from app.group_members) as members,
          (select count(*)::int from app.groups) as groups
      `,
    );
    return rows[0] as { audit: number; members: number; groups: number };
  }

  function bodyFor(
    route: (typeof ALL_ROUTES)[number],
    ids: { slug: string; groupId: string; personId: string; updatedAt?: string },
  ): Record<string, unknown> {
    const base = { communitySlug: ids.slug };
    const withGroup = { ...base, groupId: ids.groupId };
    switch (route) {
      case "/v1/groups/list":
        return base;
      case "/v1/groups/read":
      case "/v1/groups/members/list":
      case "/v1/groups/export":
      case "/v1/groups/archive":
      case "/v1/groups/restore":
        return withGroup;
      case "/v1/groups/create":
        return { ...base, name: unique("New Group"), kind: "group" };
      case "/v1/groups/update":
        return {
          ...withGroup,
          updatedAt: ids.updatedAt ?? NOW.toISOString(),
          description: "Changed",
        };
      case "/v1/groups/members/add":
        return { ...withGroup, personIds: [ids.personId] };
      case "/v1/groups/members/remove":
        return { ...withGroup, personId: ids.personId };
      case "/v1/groups/members/role":
        return { ...withGroup, personId: ids.personId, role: "leader" };
      case "/v1/people/groups":
        return { ...base, personId: ids.personId };
    }
  }

  // ---- tests ---------------------------------------------------------------------------------

  it("answers 401 signed out, 404 on another host, 400 on a bad body and 403 for an unknown community", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const person = await makeAdult(w.scopeA, w.owner.userId, "Aurelia");
    for (const route of ALL_ROUTES) {
      const body = bodyFor(route, { slug: w.slugA, groupId: group.id, personId: person });
      const signedOut = await post(route, body);
      expect(signedOut.status, route).toBe(401);
      expect(signedOut.text, route).toBe("");
      const badToken = await post(route, body, "not-a-session-token");
      expect(badToken.status, route).toBe(401);

      const unknown = await post(
        route,
        { ...body, communitySlug: "no-such-community" },
        w.owner.accessToken,
      );
      expect(unknown.status, route).toBe(403);
      expect(unknown.text, route).toBe("");

      const malformed = await post(
        route,
        { communitySlug: w.slugA, groupId: "not-a-uuid", personId: 7 },
        w.owner.accessToken,
      );
      expect(malformed.status, route).toBe(400);
      expect(malformed.text, route).toBe("");
    }
    const otherHost = await fetch(`http://127.0.0.1:${PORT}/v1/groups/list`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "auth.au.example.test",
        authorization: `Bearer ${w.owner.accessToken}`,
      },
      body: JSON.stringify({ communitySlug: w.slugA }),
    });
    expect(otherHost.status).toBe(404);
  }, 180_000);

  it("pin 21: every group route answers an empty 403 when the community lacks groups.basic", async () => {
    const w = world;
    const group = await makeGroup(w.scopeN, w.ownerN.userId);
    const person = await makeAdult(w.scopeN, w.ownerN.userId, "Benedikta");
    const before = await writeCounts(w.scopeN);
    for (const route of ALL_ROUTES) {
      const answer = await post(
        route,
        bodyFor(route, { slug: w.slugN, groupId: group.id, personId: person }),
        w.ownerN.accessToken,
      );
      expect(answer.status, `${route} without groups.basic`).toBe(403);
      expect(answer.text, route).toBe("");
      expect(answer.headers.get("cache-control"), route).toBe("no-store");
    }
    expect(await writeCounts(w.scopeN)).toEqual(before);

    // Control: the same owner, with the same bodies shape, is let in where the entitlement is held.
    const groupA = await makeGroup(w.scopeA, w.owner.userId);
    const personA = await makeAdult(w.scopeA, w.owner.userId, "Cassiopeia");
    for (const route of ["/v1/groups/list", "/v1/groups/read", "/v1/people/groups"] as const) {
      const answer = await post(
        route,
        bodyFor(route, { slug: w.slugA, groupId: groupA.id, personId: personA }),
        w.owner.accessToken,
      );
      expect(answer.status, `${route} with groups.basic`).toBe(200);
    }
  }, 180_000);

  it("pin 28: the entitlement is checked before the permission, so no permission is looked up without it", async () => {
    const w = world;
    const group = await makeGroup(w.scopeN, w.ownerN.userId);
    const person = await makeAdult(w.scopeN, w.ownerN.userId, "Dorothea");
    for (const route of ALL_ROUTES) {
      hoisted.permissionCalls.length = 0;
      const answer = await post(
        route,
        bodyFor(route, { slug: w.slugN, groupId: group.id, personId: person }),
        w.ownerN.accessToken,
      );
      expect(answer.status, route).toBe(403);
      expect(answer.text, route).toBe("");
      expect(hoisted.permissionCalls, `${route} looked up a permission`).toEqual([]);
    }

    // Control: with the entitlement and a caller who lacks the permission, the spy does see the lookup.
    const groupA = await makeGroup(w.scopeA, w.owner.userId);
    const personA = await makeAdult(w.scopeA, w.owner.userId, "Eleonora");
    for (const route of ALL_ROUTES) {
      hoisted.permissionCalls.length = 0;
      const answer = await post(
        route,
        bodyFor(route, { slug: w.slugA, groupId: groupA.id, personId: personA }),
        w.stranger.accessToken,
      );
      expect(answer.status, route).toBe(403);
      expect(
        hoisted.permissionCalls.length,
        `${route} never looked up a permission`,
      ).toBeGreaterThan(0);
    }
  }, 180_000);

  it("pin 19: each group write route needs groups.manage and people.view, and a refused call writes nothing", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const person = await makeAdult(w.scopeA, w.owner.userId, "Florentina");
    const before = await writeCounts(w.scopeA);
    for (const route of WRITE_ROUTES) {
      const body = bodyFor(route, {
        slug: w.slugA,
        groupId: group.id,
        personId: person,
        updatedAt: group.updatedAt,
      });
      // people.view alone, groups.manage alone, and neither.
      for (const [label, session] of [
        ["people.view only", w.viewer],
        ["groups.manage only", w.managerNoView],
        ["groups.export and people.view", w.exporter],
        ["no grant", w.stranger],
      ] as const) {
        const answer = await post(route, body, session.accessToken);
        expect(answer.status, `${route} for ${label}`).toBe(403);
        expect(answer.text, `${route} for ${label}`).toBe("");
        expect(answer.headers.get("cache-control"), route).toBe("no-store");
      }
    }
    expect(await writeCounts(w.scopeA)).toEqual(before);
    expect((await groupRow(w.scopeA, group.id))?.status).toBe("active");
    expect(await memberRows(w.scopeA, group.id)).toEqual([]);

    // Control: a holder of both is let in on every write route (the answer is not a 403).
    for (const route of WRITE_ROUTES) {
      const answer = await post(
        route,
        bodyFor(route, {
          slug: w.slugA,
          groupId: group.id,
          personId: person,
          updatedAt: group.updatedAt,
        }),
        w.manager.accessToken,
      );
      expect(answer.status, `${route} for groups.manage and people.view`).not.toBe(403);
    }
  }, 180_000);

  it("pin 20: export needs groups.export and people.view, not groups.manage", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const person = await makeAdult(w.scopeA, w.owner.userId, "Gwendolyn");
    await enrol(w.scopeA, w.owner.userId, group.id, person);
    const body = { communitySlug: w.slugA, groupId: group.id };

    for (const [label, session] of [
      ["groups.manage and people.view", w.manager],
      ["groups.export without people.view", w.exporterNoView],
      ["people.view only", w.viewer],
      ["no grant", w.stranger],
    ] as const) {
      const answer = await post("/v1/groups/export", body, session.accessToken);
      expect(answer.status, `export for ${label}`).toBe(403);
      expect(answer.text, label).toBe("");
    }
    for (const [label, session] of [
      ["groups.export and people.view", w.exporter],
      ["a Community Admin", w.owner],
    ] as const) {
      const answer = await post("/v1/groups/export", body, session.accessToken);
      expect(answer.status, `export for ${label}`).toBe(200);
    }
  }, 180_000);

  it("pin 27: the group read routes need people.view", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const person = await makeAdult(w.scopeA, w.owner.userId, "Henrietta");
    for (const route of READ_ROUTES) {
      const body = bodyFor(route, { slug: w.slugA, groupId: group.id, personId: person });
      for (const [label, session] of [
        ["groups.manage without people.view", w.managerNoView],
        ["groups.export without people.view", w.exporterNoView],
        ["no grant", w.stranger],
      ] as const) {
        const answer = await post(route, body, session.accessToken);
        expect(answer.status, `${route} for ${label}`).toBe(403);
        expect(answer.text, `${route} for ${label}`).toBe("");
      }
      const allowed = await post(route, body, w.viewer.accessToken);
      expect(allowed.status, `${route} for people.view`).toBe(200);
    }
  }, 180_000);

  it("pin 45: /v1/people/groups needs people.view", async () => {
    const w = world;
    const person = await makeAdult(w.scopeA, w.owner.userId, "Isadora");
    const body = { communitySlug: w.slugA, personId: person };
    for (const [label, session] of [
      ["groups.manage without people.view", w.managerNoView],
      ["groups.export without people.view", w.exporterNoView],
      ["no grant", w.stranger],
    ] as const) {
      const answer = await post("/v1/people/groups", body, session.accessToken);
      expect(answer.status, label).toBe(403);
      expect(answer.text, label).toBe("");
    }
    const allowed = await post("/v1/people/groups", body, w.viewer.accessToken);
    expect(allowed.status).toBe(200);
    expect(json<{ groups: unknown[] }>(allowed).groups).toEqual([]);
  }, 180_000);

  it("pin 22: another organisation's or community's group id answers an empty 404 on every route that takes one, and nothing is written", async () => {
    const w = world;
    const own = await makeGroup(w.scopeA, w.owner.userId);
    const otherCommunity = await makeGroup(w.scopeA2, w.owner.userId);
    const otherOrg = await makeGroup(w.scopeB, w.ownerB.userId);
    const person = await makeAdult(w.scopeA, w.owner.userId, "Josephine");

    const idRoutes = ALL_ROUTES.filter(
      (route) =>
        route !== "/v1/groups/list" &&
        route !== "/v1/groups/create" &&
        route !== "/v1/people/groups",
    );
    const before = {
      a2: await writeCounts(w.scopeA2),
      b: await writeCounts(w.scopeB),
      a: await writeCounts(w.scopeA),
    };
    const activityBefore = await activityKinds(w.scopeA, person);
    for (const route of idRoutes) {
      for (const foreign of [otherCommunity, otherOrg]) {
        const answer = await post(
          route,
          bodyFor(route, {
            slug: w.slugA,
            groupId: foreign.id,
            personId: person,
            updatedAt: foreign.updatedAt,
          }),
          w.owner.accessToken,
        );
        expect(answer.status, `${route} with a foreign group id`).toBe(404);
        expect(answer.text, route).toBe("");
      }
      // An id that does not exist at all is the same answer.
      const missing = await post(
        route,
        bodyFor(route, {
          slug: w.slugA,
          groupId: newId(),
          personId: person,
          updatedAt: own.updatedAt,
        }),
        w.owner.accessToken,
      );
      expect(missing.status, `${route} with an unknown group id`).toBe(404);
      expect(missing.text, route).toBe("");
    }
    expect(await writeCounts(w.scopeA2)).toEqual(before.a2);
    expect(await writeCounts(w.scopeB)).toEqual(before.b);
    expect(await writeCounts(w.scopeA)).toEqual(before.a);
    expect(await activityKinds(w.scopeA, person)).toEqual(activityBefore);
    expect((await groupRow(w.scopeA2, otherCommunity.id))?.status).toBe("active");
    expect((await groupRow(w.scopeB, otherOrg.id))?.status).toBe("active");

    // Control: the same bodies against the community's own group are let in.
    for (const route of [
      "/v1/groups/read",
      "/v1/groups/members/list",
      "/v1/groups/export",
    ] as const) {
      const answer = await post(
        route,
        bodyFor(route, { slug: w.slugA, groupId: own.id, personId: person }),
        w.owner.accessToken,
      );
      expect(answer.status, route).toBe(200);
    }
  }, 180_000);

  it("a person id from another organisation or community answers an empty 404 on add, remove and role, and nothing is written", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const otherCommunityPerson = await makeAdult(w.scopeA2, w.owner.userId, "Katarina");
    const otherOrgPerson = await makeAdult(w.scopeB, w.ownerB.userId, "Leopoldine");
    const before = await writeCounts(w.scopeA);
    for (const route of [
      "/v1/groups/members/add",
      "/v1/groups/members/remove",
      "/v1/groups/members/role",
    ] as const) {
      for (const foreign of [otherCommunityPerson, otherOrgPerson, newId()]) {
        const answer = await post(
          route,
          bodyFor(route, { slug: w.slugA, groupId: group.id, personId: foreign }),
          w.owner.accessToken,
        );
        expect(answer.status, `${route} with a foreign person id`).toBe(404);
        expect(answer.text, route).toBe("");
      }
    }
    const batch = await post(
      "/v1/groups/members/add",
      {
        communitySlug: w.slugA,
        groupId: group.id,
        personIds: [await makeAdult(w.scopeA, w.owner.userId, "Marguerite"), otherOrgPerson],
      },
      w.owner.accessToken,
    );
    expect(batch.status).toBe(404);
    expect(await memberRows(w.scopeA, group.id)).toEqual([]);
    expect(await writeCounts(w.scopeA)).toEqual(before);
    expect(await activityKinds(w.scopeA2, otherCommunityPerson)).toEqual(["created"]);
    expect(await activityKinds(w.scopeB, otherOrgPerson)).toEqual(["created"]);
  }, 180_000);

  it("pin 35: /v1/people/groups is scoped to the community: another community's or organisation's person answers an empty 404", async () => {
    const w = world;
    const own = await makeAdult(w.scopeA, w.owner.userId, "Nathalie");
    const otherCommunity = await makeAdult(w.scopeA2, w.owner.userId, "Ottilie");
    const otherOrg = await makeAdult(w.scopeB, w.ownerB.userId, "Philippa");
    const group = await makeGroup(w.scopeA, w.owner.userId, { name: unique("Reading Circle") });
    await enrol(w.scopeA, w.owner.userId, group.id, own, "leader");

    const ok = await post(
      "/v1/people/groups",
      { communitySlug: w.slugA, personId: own },
      w.owner.accessToken,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(json<{ groups: unknown[] }>(ok).groups).toEqual([
      { id: group.id, name: group.name, colour: "blue", role: "leader" },
    ]);

    for (const foreign of [otherCommunity, otherOrg, newId()]) {
      const answer = await post(
        "/v1/people/groups",
        { communitySlug: w.slugA, personId: foreign },
        w.owner.accessToken,
      );
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
    }
  }, 180_000);

  it("pin 23: a childView, includeRestricted or any other field in the body is refused with a 400, and cannot make a child visible", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Quentina");
    const child = await makeChild(w.scopeA, w.owner.userId);
    await enrol(w.scopeA, w.owner.userId, group.id, adult);
    await enrol(w.scopeA, w.owner.userId, group.id, child);

    for (const route of ALL_ROUTES) {
      const body = bodyFor(route, {
        slug: w.slugA,
        groupId: group.id,
        personId: adult,
        updatedAt: group.updatedAt,
      });
      for (const extra of [
        { childView: "admin" },
        { includeRestricted: true },
        { orgId: newId() },
      ]) {
        for (const session of [w.restricted, w.owner]) {
          const answer = await post(route, { ...body, ...extra }, session.accessToken);
          expect(answer.status, `${route} with ${Object.keys(extra)[0]}`).toBe(400);
          expect(answer.text, route).toBe("");
        }
      }
    }
    // A holder of the restricted-read permission who is not a Community Admin sees no child.
    const members = await post(
      "/v1/groups/members/list",
      { communitySlug: w.slugA, groupId: group.id, childView: "admin" },
      w.restricted.accessToken,
    );
    expect(members.status).toBe(400);
    const plain = await post(
      "/v1/groups/members/list",
      { communitySlug: w.slugA, groupId: group.id },
      w.restricted.accessToken,
    );
    expect(plain.status).toBe(200);
    expect(json<{ members: Array<{ kind: string }> }>(plain).members.map((m) => m.kind)).toEqual([
      "adult",
    ]);
  }, 180_000);

  it("pin 24: every data answer is no-store, and the export is a CSV attachment", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId, { location: LOCATION_VALUE });
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Rosalind", {
      gender: GENDER_VALUE,
      address: ADDRESS_VALUE,
    });
    const extra = await makeAdult(w.scopeA, w.owner.userId, "Seraphina");
    await enrol(w.scopeA, w.owner.userId, group.id, adult, "leader");

    const answers: Array<[string, Answer]> = [];
    const call = async (route: string, body: unknown, session: Session = w.owner) => {
      const answer = await post(route, body, session.accessToken);
      answers.push([route, answer]);
      return answer;
    };
    const slug = w.slugA;
    await call("/v1/groups/list", { communitySlug: slug });
    await call("/v1/groups/read", { communitySlug: slug, groupId: group.id });
    await call("/v1/groups/members/list", { communitySlug: slug, groupId: group.id });
    await call("/v1/people/groups", { communitySlug: slug, personId: adult });
    const created = await call("/v1/groups/create", {
      communitySlug: slug,
      name: unique("Created"),
      kind: "ministry",
    });
    expect(created.status).toBe(201);
    await call("/v1/groups/update", {
      communitySlug: slug,
      groupId: group.id,
      updatedAt: group.updatedAt,
      description: "Rehearsals",
    });
    await call("/v1/groups/members/add", {
      communitySlug: slug,
      groupId: group.id,
      personIds: [extra],
    });
    await call("/v1/groups/members/role", {
      communitySlug: slug,
      groupId: group.id,
      personId: extra,
      role: "leader",
    });
    await call("/v1/groups/members/remove", {
      communitySlug: slug,
      groupId: group.id,
      personId: extra,
    });
    await call("/v1/groups/archive", { communitySlug: slug, groupId: group.id });
    await call("/v1/groups/restore", { communitySlug: slug, groupId: group.id });
    // Refusals carry no-store too.
    await call("/v1/groups/list", { communitySlug: slug }, w.stranger);
    await call("/v1/groups/read", { communitySlug: slug, groupId: newId() });
    await call("/v1/groups/update", {
      communitySlug: slug,
      groupId: group.id,
      updatedAt: group.updatedAt,
      description: "Stale",
    });

    const exported = await call("/v1/groups/export", { communitySlug: slug, groupId: group.id });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(exported.headers.get("content-disposition")).toBe(
      'attachment; filename="group-members.csv"',
    );
    expect(exported.headers.get("cache-control")).toBe("no-store");
    expect(exported.text.replaceAll('"', "").split(/\r?\n/)[0]).toBe(
      "given_name,family_name,role,email,phone,gender,address",
    );
    expect(exported.text).toContain(ADDRESS_VALUE);

    for (const [route, answer] of answers) {
      expect(answer.headers.get("cache-control"), `${route} ${answer.status}`).toBe("no-store");
    }
    expect(answers.map(([, answer]) => answer.status)).toEqual(
      expect.arrayContaining([200, 201, 403, 404, 409]),
    );
  }, 180_000);

  it("pin 18r: child rows are in the export for a Community Admin only, as Child n with every other cell empty", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Theodora", {
      address: ADDRESS_VALUE,
    });
    const child = await makeChild(w.scopeA, w.owner.userId);
    await enrol(w.scopeA, w.owner.userId, group.id, adult, "leader");
    await enrol(w.scopeA, w.owner.userId, group.id, child, "member");
    const body = { communitySlug: w.slugA, groupId: group.id };

    const asAdmin = await post("/v1/groups/export", body, w.owner.accessToken);
    expect(asAdmin.status).toBe(200);
    const adminLines = asAdmin.text.trim().split(/\r?\n/);
    expect(adminLines).toHaveLength(3);
    expect(adminLines[2]).toMatch(/^"?Child \d+"?,"?"?,"?"?,"?"?,"?"?,"?"?,"?"?$/);
    expect(asAdmin.text).not.toContain(CHILD_GIVEN);
    expect(asAdmin.text).not.toContain(CHILD_FAMILY);

    for (const session of [w.restricted, w.exporter]) {
      const answer = await post("/v1/groups/export", body, session.accessToken);
      expect(answer.status).toBe(200);
      const lines = answer.text.trim().split(/\r?\n/);
      expect(lines).toHaveLength(2);
      expect(answer.text).not.toContain("Child");
    }
  }, 180_000);

  it("pin 29: a child is listed as an id and a label, and a child's groups are shown, to a Community Admin only", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId, { name: unique("Youth Group") });
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Ursula");
    const child = await makeChild(w.scopeA, w.owner.userId);
    await enrol(w.scopeA, w.owner.userId, group.id, adult, "leader");
    await enrol(w.scopeA, w.owner.userId, group.id, child, "leader");
    const body = { communitySlug: w.slugA, groupId: group.id };

    const admin = await post("/v1/groups/members/list", body, w.owner.accessToken);
    expect(admin.status).toBe(200);
    const adminMembers = json<{ members: Array<Record<string, unknown>> }>(admin).members;
    const childRow = adminMembers.find((member) => member.kind === "child");
    expect(childRow).toBeDefined();
    expect(Object.keys(childRow ?? {}).sort()).toEqual(["kind", "label", "personId"]);
    expect(childRow?.personId).toBe(child);
    expect(String(childRow?.label)).toMatch(/^Child \d+$/);
    expect(admin.text).not.toContain(CHILD_GIVEN);

    // Leaders are adults for everyone, and the count and detail follow the caller's view.
    for (const [session, count] of [
      [w.owner, 2],
      [w.restricted, 1],
      [w.viewer, 1],
    ] as const) {
      const listed = json<{
        items: Array<{ id: string; memberCount: number; leaders: Array<{ personId: string }> }>;
      }>(
        await post(
          "/v1/groups/list",
          { communitySlug: w.slugA, search: group.name },
          session.accessToken,
        ),
      );
      const item = listed.items.find((candidate) => candidate.id === group.id);
      expect(item?.memberCount).toBe(count);
      expect(item?.leaders.map((leader) => leader.personId)).toEqual([adult]);
      const read = json<{ group: { memberCount: number; leaders: Array<{ personId: string }> } }>(
        await post("/v1/groups/read", body, session.accessToken),
      );
      expect(read.group.memberCount).toBe(count);
      expect(read.group.leaders.map((leader) => leader.personId)).toEqual([adult]);
    }

    // Holders of the restricted-read permission, or any other, who are not a Community Admin.
    for (const session of [w.restricted, w.viewer, w.manager]) {
      const answer = await post("/v1/groups/members/list", body, session.accessToken);
      expect(answer.status).toBe(200);
      const members = json<{ members: Array<{ kind: string; personId: string }> }>(answer).members;
      expect(members.map((member) => member.kind)).toEqual(["adult"]);
      expect(answer.text).not.toContain(child);
    }

    // A contact's groups for a child: present for the Community Admin (no role), absent for the rest.
    const childGroups = await post(
      "/v1/people/groups",
      { communitySlug: w.slugA, personId: child },
      w.owner.accessToken,
    );
    expect(childGroups.status).toBe(200);
    expect(json<{ groups: Array<Record<string, unknown>> }>(childGroups).groups).toEqual([
      { id: group.id, name: group.name, colour: "blue" },
    ]);
    for (const session of [w.restricted, w.viewer, w.manager]) {
      const answer = await post(
        "/v1/people/groups",
        { communitySlug: w.slugA, personId: child },
        session.accessToken,
      );
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
    }
  }, 180_000);

  it("pin 30r: removing a child from a group is a Community Admin's: 404 for a groups.manage holder, 200 for the admin", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Valentina");
    const child = await makeChild(w.scopeA, w.owner.userId);
    await enrol(w.scopeA, w.owner.userId, group.id, adult);
    await enrol(w.scopeA, w.owner.userId, group.id, child);
    const remove = (personId: string) => ({
      communitySlug: w.slugA,
      groupId: group.id,
      personId,
    });

    for (const session of [w.manager, w.restricted]) {
      const refused = await post("/v1/groups/members/remove", remove(child), session.accessToken);
      expect(refused.status).toBe(404);
      expect(refused.text).toBe("");
    }
    expect((await memberRows(w.scopeA, group.id)).map((row) => row.person_id)).toContain(child);

    // The same refusal as a person who is no member, so it says nothing about who is a child.
    const stranger = await post(
      "/v1/groups/members/remove",
      remove(newId()),
      w.manager.accessToken,
    );
    expect(stranger.status).toBe(404);

    const removedAdult = await post(
      "/v1/groups/members/remove",
      remove(adult),
      w.manager.accessToken,
    );
    expect(removedAdult.status).toBe(200);
    expect(json<{ removed: boolean }>(removedAdult)).toEqual({ removed: true });
    expect(await activityKinds(w.scopeA, adult)).toContain("group_removed");

    const removedChild = await post(
      "/v1/groups/members/remove",
      remove(child),
      w.owner.accessToken,
    );
    expect(removedChild.status).toBe(200);
    expect(await memberRows(w.scopeA, group.id)).toEqual([]);
    expect(await activityKinds(w.scopeA, child)).not.toContain("group_removed");
  }, 180_000);

  it("pin 47r: a child's role is never changed, by anyone: 404 for the Community Admin too", async () => {
    const w = world;
    const group = await makeGroup(w.scopeA, w.owner.userId);
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Wilhelmina");
    const child = await makeChild(w.scopeA, w.owner.userId);
    await enrol(w.scopeA, w.owner.userId, group.id, adult);
    await enrol(w.scopeA, w.owner.userId, group.id, child);
    const role = (personId: string, value: "leader" | "member") => ({
      communitySlug: w.slugA,
      groupId: group.id,
      personId,
      role: value,
    });

    for (const session of [w.owner, w.manager, w.restricted]) {
      const refused = await post(
        "/v1/groups/members/role",
        role(child, "leader"),
        session.accessToken,
      );
      expect(refused.status).toBe(404);
      expect(refused.text).toBe("");
    }
    const rows = await memberRows(w.scopeA, group.id);
    expect(rows.find((row) => row.person_id === child)?.role).toBe("member");
    expect(await activityKinds(w.scopeA, child)).not.toContain("group_role_changed");

    // Control: an adult's role changes, and the change is in the contact's activity.
    const changed = await post(
      "/v1/groups/members/role",
      role(adult, "leader"),
      w.manager.accessToken,
    );
    expect(changed.status).toBe(200);
    expect(json<{ role: string }>(changed)).toEqual({ role: "leader" });
    expect(
      (await memberRows(w.scopeA, group.id)).find((row) => row.person_id === adult)?.role,
    ).toBe("leader");
    expect(await activityKinds(w.scopeA, adult)).toContain("group_role_changed");
  }, 180_000);

  it("pin 49: a group create with a child id answers 404 even for a Community Admin, and writes no group", async () => {
    const w = world;
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Zelda");
    const child = await makeChild(w.scopeA, w.owner.userId);
    const before = await writeCounts(w.scopeA);

    // The owner is a Community Admin here, so only the create's own "presence" view refuses it.
    const refused = await post(
      "/v1/groups/create",
      {
        communitySlug: w.slugA,
        name: unique("Child Create"),
        kind: "group",
        memberIds: [adult, child],
      },
      w.owner.accessToken,
    );
    expect(refused.status).toBe(404);
    expect(await writeCounts(w.scopeA)).toEqual(before);
    expect(await activityKinds(w.scopeA, adult)).not.toContain("group_added");
  });

  it("creates, edits, archives and restores a group, with the members of one add written as activity", async () => {
    const w = world;
    const slug = w.slugA;
    const adultOne = await makeAdult(w.scopeA, w.owner.userId, "Xanthe");
    const adultTwo = await makeAdult(w.scopeA, w.owner.userId, "Yolanda");
    const child = await makeChild(w.scopeA, w.owner.userId);
    const name = unique("Flow Choir");

    // A child in the member ids fails the create and writes no group.
    const before = await writeCounts(w.scopeA);
    const refused = await post(
      "/v1/groups/create",
      { communitySlug: slug, name: unique("Never"), kind: "group", memberIds: [adultOne, child] },
      w.owner.accessToken,
    );
    expect(refused.status).toBe(404);
    expect(await writeCounts(w.scopeA)).toEqual(before);
    expect(await activityKinds(w.scopeA, adultOne)).toEqual(["created"]);

    const created = await post(
      "/v1/groups/create",
      {
        communitySlug: slug,
        name,
        kind: "ministry",
        description: "Sings at Mass",
        category: "Music",
        colour: "teal",
        location: LOCATION_VALUE,
        meetingDay: 3,
        meetingTime: "19:30",
        memberIds: [adultOne, adultTwo],
      },
      w.manager.accessToken,
    );
    expect(created.status).toBe(201);
    const group = json<{ group: { id: string; updatedAt: string; colour: string } }>(created).group;
    expect(group.colour).toBe("teal");
    expect(created.text).not.toContain(LOCATION_VALUE);
    expect(await activityKinds(w.scopeA, adultOne)).toEqual(["created", "group_added"]);
    expect(await activityKinds(w.scopeA, adultTwo)).toEqual(["created", "group_added"]);

    const duplicate = await post(
      "/v1/groups/create",
      { communitySlug: slug, name: name.toUpperCase(), kind: "group" },
      w.manager.accessToken,
    );
    expect(duplicate.status).toBe(409);
    expect(json(duplicate)).toEqual({ code: "duplicate_name" });

    // The detail opens the location; the list never carries it.
    const read = await post(
      "/v1/groups/read",
      { communitySlug: slug, groupId: group.id },
      w.viewer.accessToken,
    );
    expect(read.status).toBe(200);
    const detail = json<{ group: Record<string, unknown> }>(read).group;
    expect(detail).toMatchObject({
      name,
      kind: "ministry",
      category: "Music",
      colour: "teal",
      location: LOCATION_VALUE,
      meetingDay: 3,
      meetingTime: "19:30",
      memberCount: 2,
      status: "active",
    });
    const listed = await post(
      "/v1/groups/list",
      { communitySlug: slug, search: name.toLowerCase().slice(0, 8), category: "Music" },
      w.viewer.accessToken,
    );
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain(LOCATION_VALUE);
    const page = json<{ items: Array<{ id: string }>; counts: { totalGroups: number } }>(listed);
    expect(page.items.map((item) => item.id)).toContain(group.id);
    expect(page.counts.totalGroups).toBeGreaterThan(0);

    // Edit with the version it was read at, then with that stale version.
    const edited = await post(
      "/v1/groups/update",
      {
        communitySlug: slug,
        groupId: group.id,
        updatedAt: group.updatedAt,
        description: "Sings often",
        location: null,
      },
      w.manager.accessToken,
    );
    expect(edited.status).toBe(200);
    const stale = await post(
      "/v1/groups/update",
      { communitySlug: slug, groupId: group.id, updatedAt: group.updatedAt, description: "Lost" },
      w.manager.accessToken,
    );
    expect(stale.status).toBe(409);
    expect(json(stale)).toEqual({ code: "stale" });
    const reread = json<{ group: { description: string; location: string | null } }>(
      await post(
        "/v1/groups/read",
        { communitySlug: slug, groupId: group.id },
        w.viewer.accessToken,
      ),
    ).group;
    expect(reread).toMatchObject({ description: "Sings often", location: null });

    // Adding a member who is already in the group is a 409.
    const again = await post(
      "/v1/groups/members/add",
      { communitySlug: slug, groupId: group.id, personIds: [adultOne] },
      w.manager.accessToken,
    );
    expect(again.status).toBe(409);
    expect(json(again)).toEqual({ code: "already_member" });

    // A child is a missing person for the manager (not a Community Admin): 404, and nobody is added.
    const childAsManager = await post(
      "/v1/groups/members/add",
      { communitySlug: slug, groupId: group.id, personIds: [child] },
      w.manager.accessToken,
    );
    expect(childAsManager.status).toBe(404);
    expect(childAsManager.text).toBe("");
    expect((await memberRows(w.scopeA, group.id)).map((row) => row.person_id)).not.toContain(child);

    // The Community Admin (the owner) adds the child, and the child is then a member.
    const childAdd = await post(
      "/v1/groups/members/add",
      { communitySlug: slug, groupId: group.id, personIds: [child] },
      w.owner.accessToken,
    );
    expect(childAdd.status).toBe(200);
    expect((await memberRows(w.scopeA, group.id)).map((row) => row.person_id)).toContain(child);

    const archived = await post(
      "/v1/groups/archive",
      { communitySlug: slug, groupId: group.id },
      w.manager.accessToken,
    );
    expect(archived.status).toBe(200);
    expect(json<{ group: { status: string } }>(archived).group.status).toBe("archived");
    expect(
      await post(
        "/v1/groups/update",
        {
          communitySlug: slug,
          groupId: group.id,
          updatedAt: json<{ group: { updatedAt: string } }>(archived).group.updatedAt,
          description: "Archived edit",
        },
        w.manager.accessToken,
      ).then((answer) => [answer.status, answer.text]),
    ).toEqual([409, JSON.stringify({ code: "group_archived" })]);
    const memberOnArchived = await post(
      "/v1/groups/members/add",
      {
        communitySlug: slug,
        groupId: group.id,
        personIds: [await makeAdult(w.scopeA, w.owner.userId, "Zenobia")],
      },
      w.manager.accessToken,
    );
    expect(memberOnArchived.status).toBe(409);
    expect(json(memberOnArchived)).toEqual({ code: "group_archived" });
    const restored = await post(
      "/v1/groups/restore",
      { communitySlug: slug, groupId: group.id },
      w.manager.accessToken,
    );
    expect(restored.status).toBe(200);
    expect(json<{ group: { status: string } }>(restored).group.status).toBe("active");

    // The batch add writes one group_added row for each adult.
    const batchOne = await makeAdult(w.scopeA, w.owner.userId, "Annabelle");
    const batchTwo = await makeAdult(w.scopeA, w.owner.userId, "Beatrix");
    const batch = await post(
      "/v1/groups/members/add",
      { communitySlug: slug, groupId: group.id, personIds: [batchOne, batchTwo] },
      w.manager.accessToken,
    );
    expect(batch.status).toBe(200);
    expect(json<{ personIds: string[] }>(batch).personIds.sort()).toEqual(
      [batchOne, batchTwo].sort(),
    );
    expect(await activityKinds(w.scopeA, batchOne)).toEqual(["created", "group_added"]);
    expect(await activityKinds(w.scopeA, batchTwo)).toEqual(["created", "group_added"]);
  }, 180_000);

  it("restore answers 409 duplicate_name when an active group took the name", async () => {
    const w = world;
    const name = unique("Taken Name");
    const first = await makeGroup(w.scopeA, w.owner.userId, { name });
    const archived = await post(
      "/v1/groups/archive",
      { communitySlug: w.slugA, groupId: first.id },
      w.manager.accessToken,
    );
    expect(archived.status).toBe(200);
    await makeGroup(w.scopeA, w.owner.userId, { name });

    const restore = await post(
      "/v1/groups/restore",
      { communitySlug: w.slugA, groupId: first.id },
      w.manager.accessToken,
    );
    expect(restore.status).toBe(409);
    expect(json(restore)).toEqual({ code: "duplicate_name" });
    expect((await groupRow(w.scopeA, first.id))?.status).toBe("archived");
  }, 180_000);

  it("a forced repository error answers 500 with an empty body and a log line with no message or SQL", async () => {
    const w = world;
    const secret = "secret-token-groups-synthetic";
    hoisted.armed.value = true;
    hoisted.armed.secret = secret;
    try {
      const kernelLogs: RequestLogFields[] = [];
      const routes = groupsRoutes(deps());
      const match = (request: Request) =>
        routes.find(
          (route) =>
            route.method === request.method && route.pattern === new URL(request.url).pathname,
        );
      const handler = createRequestHandler(
        {
          info: (fields: RequestLogFields) => {
            kernelLogs.push(fields);
          },
          pathFor: (request) => match(request)?.pattern ?? "unmatched",
          acceptInboundRequestId: false,
        },
        (request) => {
          const route = match(request);
          if (route === undefined) {
            return new Response(null, { status: 404 });
          }
          return route.handle(request, { billing: route.billing, pattern: route.pattern });
        },
      );
      const logsBefore = capturedLogs.length;
      const response = await handler(
        new Request(`http://${API_HOSTNAME}/v1/groups/list`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-community-hub-hostname": API_HOSTNAME,
            authorization: `Bearer ${w.owner.accessToken}`,
          },
          body: JSON.stringify({ communitySlug: w.slugA }),
        }),
      );
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("");
      const errorLog = kernelLogs.find((entry) => entry.errorClass !== undefined);
      expect(errorLog?.errorClass).toBe("Error");
      const logText = JSON.stringify({ kernelLogs, capturedLogs: capturedLogs.slice(logsBefore) });
      expect(logText).not.toContain(secret);
      expect(logText).not.toContain("failure carrying");
      expect(logText.toLowerCase()).not.toContain("select ");
    } finally {
      hoisted.armed.value = false;
      hoisted.armed.secret = "";
    }
  }, 180_000);

  // Runs last: it reads what every test above wrote.
  it("no fixture value of gender, address or location is in the captured logs or the audit rows", async () => {
    const w = world;
    // One more full pass over the routes that read or write those values.
    const group = await makeGroup(w.scopeA, w.owner.userId, { location: LOCATION_VALUE });
    const adult = await makeAdult(w.scopeA, w.owner.userId, "Cordelia", {
      gender: GENDER_VALUE,
      address: ADDRESS_VALUE,
    });
    await enrol(w.scopeA, w.owner.userId, group.id, adult);
    for (const route of [
      "/v1/groups/read",
      "/v1/groups/members/list",
      "/v1/groups/export",
    ] as const) {
      const answer = await post(
        route,
        { communitySlug: w.slugA, groupId: group.id },
        w.owner.accessToken,
      );
      expect(answer.status, route).toBe(200);
    }
    const update = await post(
      "/v1/groups/update",
      {
        communitySlug: w.slugA,
        groupId: group.id,
        updatedAt: group.updatedAt,
        location: `${LOCATION_VALUE} Annex`,
      },
      w.owner.accessToken,
    );
    expect(update.status).toBe(200);

    const logText = JSON.stringify(capturedLogs);
    expect(logText.length).toBeGreaterThan(0);
    const audit: string[] = [];
    for (const scope of allScopes) {
      const rows = await inScope(scope, (tx) => tx`select * from app.audit_events`);
      audit.push(...rows.map((row: unknown) => JSON.stringify(row)));
      const activity = await inScope(scope, (tx) => tx`select * from app.person_activity`);
      audit.push(...activity.map((row: unknown) => JSON.stringify(row)));
    }
    expect(audit.length).toBeGreaterThan(0);
    for (const value of [ADDRESS_VALUE, LOCATION_VALUE, GENDER_VALUE]) {
      expect(logText).not.toContain(value);
      for (const row of audit) {
        expect(row).not.toContain(value);
      }
    }
  }, 180_000);
});
