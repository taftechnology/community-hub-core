import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  eventDetail,
  eventsDeleteResponse,
  eventsListResponse,
  eventsRecentResponse,
  eventRsvpsDeleteResponse,
  rsvpRow,
  rsvpsListResponse,
} from "@community-hub/contracts/events";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { createFilesService, uploadKey } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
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
import { createEventsRepository } from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { eventRoutes, type EventPorts } from "./event-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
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
const PORT = 18537;
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const BASE = "/v1/engagement/events";
const ZONE = "Australia/Sydney";
const LA_ZONE = "America/Los_Angeles";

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

// 2026-12-12T02:00:00Z is 13:00 on 12 Dec 2026 in Sydney.
const CLOCK = new Date("2026-12-12T02:00:00Z");

function addDays(days: number): string {
  return new Date(Date.UTC(2026, 11, 12 + days)).toISOString().slice(0, 10);
}

const TOMORROW = addDays(1);
const NEXT_WEEK = addDays(7);

const TITLE_SENTINEL = "EVENT-INT-TITLE-" + "SENTINEL";
const DESC_SENTINEL = "EVENT-INT-DESC-" + "SENTINEL";
const LINK_SENTINEL = "https://example.org/" + "EVENT-INT-LINK-" + "SENTINEL";
const MINOR_GIVEN = "Ava";
const MINOR_FAMILY = "Testchild";
const ADULT_GIVEN = "Ada";
const ADULT_FAMILY = "Testwoman";
const SAM_GIVEN = "Sam";
const SAM_FAMILY = "Example";
const SAM_EMAIL = "sam.example" + "@example.test";
const SAM_PHONE = "0491 570 156";

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("event routes real-database integration", { timeout: 180_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: unknown[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  let tick = 0;
  let fixedClock: Date | undefined;
  const now = () => fixedClock ?? new Date(CLOCK.getTime() + tick++);

  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const PUBLIC_BASE = "https://cdn.example.test";
  const filesFor = (sql: unknown) =>
    createFilesService({ sql: sql as typeof app, store, cdn, now });

  function portsFor(sql: unknown): EventPorts {
    return {
      events: createEventsRepository({
        sql: sql as typeof app,
        people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
        now,
        pictures: { files: filesFor(sql), publicBaseUrl: PUBLIC_BASE },
      }),
    };
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now,
    apiHostname: API_HOSTNAME,
    sendingEnabled: () => true,
    pushSendingEnabled: async () => false,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    ports: portsFor,
  });

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, CLOCK);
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
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({ env: envFor(PORT), routes: eventRoutes(deps()) });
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
    await direct?.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function newOrg(
    label: string,
    options: {
      entitlements: readonly string[];
      stripeStatus: string;
      communities: number;
    },
  ) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `evt-${label}-${tag}`;
    const communityIds = Array.from({ length: options.communities }, () => newId());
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
    const planKey = `synth_events_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitlements.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus})
    `;
    const scopes: Scope[] = communityIds.map((communityId) => ({ orgId, communityId }));
    const owner = await signIn(`evt-owner-${label}-${tag}@example.test`);
    await inScope(scopes[0] as Scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    return { orgId, tag, slug, slug2: `${slug}-2`, scopes, owner };
  }

  async function holder(
    org: Awaited<ReturnType<typeof newOrg>>,
    key: string,
    permissions: string[],
  ): Promise<Session> {
    const session = await signIn(`evt-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Event routes test role",
        permissions,
        actorUserId: org.owner.userId,
      });
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: null,
        customRoleId: role.customRoleId,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function builtInHolder(
    org: Awaited<ReturnType<typeof newOrg>>,
    key: string,
    roleKey: string,
  ): Promise<Session> {
    const session = await signIn(`evt-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey,
        customRoleId: null,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function makeAdult(
    scope: Scope,
    actorUserId: string,
    givenName: string,
    familyName: string,
    email: string | null,
    phone: string | null,
  ): Promise<string> {
    return inScope(
      scope,
      async (tx) =>
        (
          await createPerson(tx, kms, KEY_ARN, {
            now: CLOCK,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName,
            familyName,
            email,
            phone,
            actorUserId,
          })
        ).personId,
    );
  }

  async function makeMinor(scope: Scope, actorUserId: string): Promise<string> {
    return inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: CLOCK,
        label: "Testchild Household",
        actorUserId,
      });
      return (
        await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2022-05-01",
          givenName: MINOR_GIVEN,
          familyName: MINOR_FAMILY,
          email: null,
          phone: null,
          actorUserId,
        })
      ).personId;
    });
  }

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const bothEnt = ["module.engagement", "people.directory"] as const;
    const a = await newOrg("a", { entitlements: bothEnt, stripeStatus: "active", communities: 2 });
    const b = await newOrg("b", { entitlements: bothEnt, stripeStatus: "active", communities: 1 });
    const n = await newOrg("n", {
      entitlements: ["people.directory"],
      stripeStatus: "active",
      communities: 1,
    });
    const d = await newOrg("d", {
      entitlements: ["module.engagement"],
      stripeStatus: "active",
      communities: 1,
    });
    const r = await newOrg("r", {
      entitlements: bothEnt,
      stripeStatus: "canceled",
      communities: 1,
    });
    const s = await newOrg("s", { entitlements: bothEnt, stripeStatus: "active", communities: 1 });
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${(s.scopes[0] as Scope).communityId}::uuid
    `;

    const scopeA1 = a.scopes[0] as Scope;
    const scopeA2 = a.scopes[1] as Scope;
    const scopeB1 = b.scopes[0] as Scope;

    const samA1 = await makeAdult(
      scopeA1,
      a.owner.userId,
      SAM_GIVEN,
      SAM_FAMILY,
      SAM_EMAIL,
      SAM_PHONE,
    );
    const alexA1 = await makeAdult(
      scopeA1,
      a.owner.userId,
      "Alex",
      "Sample",
      "alex@example.test",
      "0491 570 157",
    );
    const minorA1 = await makeMinor(scopeA1, a.owner.userId);
    const adultA2 = await makeAdult(
      scopeA2,
      a.owner.userId,
      "Jordan",
      "Sibling",
      "jordan@example.test",
      "0491 570 158",
    );
    const adultB1 = await makeAdult(
      scopeB1,
      b.owner.userId,
      "Taylor",
      "OtherOrg",
      "taylor@example.test",
      "0491 570 159",
    );

    return {
      a,
      b,
      n,
      d,
      r,
      s,
      scopeA1,
      scopeA2,
      scopeB1,
      both: a.owner,
      manager: await holder(a, "evt_manager", ["events.manage", "people.view"]),
      editor: await builtInHolder(a, "evt_editor", "content_editor"),
      none: await holder(a, "evt_none", ["people.view"]),
      samA1,
      alexA1,
      minorA1,
      adultA2,
      adultB1,
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6)}`;

  function createBody(slug: string, overrides: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      timeZone: ZONE,
      title: unique("Event"),
      description: DESC_SENTINEL,
      categories: ["Community"],
      tags: ["welcome"],
      startDate: TOMORROW,
      startTime: "10:00",
      endDate: TOMORROW,
      endTime: "12:00",
      locationType: "physical",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      capacity: 50,
      requireRsvp: true,
      action: "publish",
      ...overrides,
    };
  }

  type Detail = ReturnType<typeof eventDetail.parse>;
  type RsvpItem = ReturnType<typeof rsvpRow.parse>;

  async function createEvent(
    token: string,
    slug: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Detail> {
    const answer = await post(`${BASE}/create`, createBody(slug, overrides), token);
    expect(answer.status, answer.text).toBe(200);
    return eventDetail.parse(json(answer));
  }

  async function getEvent(token: string, slug: string, id: string): Promise<Detail> {
    const answer = await post(`${BASE}/get`, { communitySlug: slug, timeZone: ZONE, id }, token);
    expect(answer.status, answer.text).toBe(200);
    return eventDetail.parse(json(answer));
  }

  async function addRsvpHttp(
    token: string,
    slug: string,
    eventId: string,
    personId: string,
    status = "attending",
  ): Promise<RsvpItem> {
    const answer = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: slug, eventId, personId, status },
      token,
    );
    expect(answer.status, answer.text).toBe(200);
    return rsvpRow.parse(json(answer));
  }

  function bodyFor(
    route: string,
    slug: string,
    event: { id: string; updatedAt: string },
    personId: string,
    rsvpId: string,
  ) {
    const one = { communitySlug: slug, timeZone: ZONE, id: event.id };
    switch (route) {
      case "list":
      case "export":
        return { communitySlug: slug, timeZone: ZONE };
      case "create":
        return createBody(slug);
      case "update":
        return {
          ...createBody(slug, { title: unique("Edited") }),
          id: event.id,
          expectedUpdatedAt: event.updatedAt,
        };
      case "unpublish":
        return { ...one, expectedUpdatedAt: event.updatedAt };
      case "delete":
        return { communitySlug: slug, id: event.id };
      case "rsvps/list":
      case "rsvps/export":
        return { communitySlug: slug, timeZone: ZONE, eventId: event.id };
      case "rsvps/add":
        return { communitySlug: slug, eventId: event.id, personId, status: "attending" };
      case "rsvps/delete":
        return { communitySlug: slug, eventId: event.id, rsvpId };
      default:
        return one;
    }
  }

  async function plantEvent(
    scope: Scope,
    actorUserId: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Detail> {
    const repo = createEventsRepository({
      sql: app,
      people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
      now,
    });
    const created = await repo.create(
      scope,
      {
        title: unique("Planted"),
        description: "Planted description.",
        categories: ["Community"],
        tags: [],
        startDate: TOMORROW,
        startTime: "10:00",
        endDate: TOMORROW,
        endTime: "12:00",
        locationType: "physical",
        address: "12 Church St",
        city: "Sydney",
        state: "NSW",
        postcode: "2000",
        capacity: 50,
        requireRsvp: true,
        action: "publish",
        timeZone: ZONE,
        ...overrides,
      },
      { actorUserId },
    );
    return {
      ...created,
      banner: null,
      gallery: [],
      organiser: "Unknown",
      publishAt: created.publishAt?.toISOString() ?? null,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  }

  async function countEvents(orgId: string, communityId?: string): Promise<number> {
    const rows =
      communityId === undefined
        ? await direct<{ n: number }[]>`
            select count(*)::int as n from app.events where org_id = ${orgId}::uuid`
        : await direct<{ n: number }[]>`
            select count(*)::int as n from app.events
            where org_id = ${orgId}::uuid and community_id = ${communityId}::uuid`;
    return rows[0]?.n ?? 0;
  }

  async function countRsvps(orgId: string, eventId?: string): Promise<number> {
    const rows =
      eventId === undefined
        ? await direct<{ n: number }[]>`
            select count(*)::int as n from app.event_rsvps where org_id = ${orgId}::uuid`
        : await direct<{ n: number }[]>`
            select count(*)::int as n from app.event_rsvps
            where org_id = ${orgId}::uuid and event_id = ${eventId}::uuid`;
    return rows[0]?.n ?? 0;
  }

  async function storedEvent(orgId: string, id: string) {
    const rows = await direct<
      { title: string; status: string; views: number; capacity: number | null; updated_at: Date }[]
    >`
      select title, status, views, capacity, updated_at
      from app.events where org_id = ${orgId}::uuid and id = ${id}::uuid
    `;
    return rows[0];
  }

  async function auditRows(orgId: string) {
    return direct<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids, purpose
      from app.audit_events
      where org_id = ${orgId}::uuid and action like 'engagement.%'
      order by seq
    `;
  }

  async function usageCount(orgId: string): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select coalesce(sum(success_count), 0)::text as n
      from app.usage_facts_daily
      where org_id = ${orgId}::uuid and feature_key = 'engagement.events'
    `;
    return Number(rows[0]?.n);
  }

  // ---- permissions and D5 ----------------------------------------------------------------------

  it("all thirteen routes answer 200 to manager and 403 with a denial row to none", async () => {
    const { a, manager, none, samA1 } = world;
    const routes = [
      "list",
      "get",
      "view",
      "export",
      "create",
      "update",
      "rsvps/list",
      "rsvps/export",
      "rsvps/add",
      "rsvps/delete",
      "unpublish",
      "duplicate",
      "delete",
    ];
    const target = await createEvent(manager.accessToken, a.slug);
    const added = await addRsvpHttp(manager.accessToken, a.slug, target.id, samA1);
    const beforeAudit = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === none.userId,
    ).length;

    let current = await getEvent(manager.accessToken, a.slug, target.id);
    for (const route of routes) {
      const denied = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, current, samA1, added.id),
        none.accessToken,
      );
      expect(denied.status, `${route} denied`).toBe(403);
      expect(denied.text, `${route} denied body`).toBe("");

      const okPerson = route === "rsvps/add" ? world.alexA1 : samA1;
      const ok = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, current, okPerson, added.id),
        manager.accessToken,
      );
      expect(ok.status, `${route} positive: ${ok.text}`).toBe(200);
      if (route === "update" || route === "unpublish") {
        current = eventDetail.parse(json(ok));
      }
    }

    const afterAudit = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === none.userId,
    ).length;
    expect(afterAudit).toBe(beforeAudit + routes.length);
  });

  it("content_editor (events.manage without people.view) gets 200 on event routes and 403 with a denial row on every rsvps route", async () => {
    const { a, editor, manager, samA1, alexA1 } = world;
    const ev = await createEvent(editor.accessToken, a.slug);
    expect(
      (await post(`${BASE}/list`, { communitySlug: a.slug, timeZone: ZONE }, editor.accessToken))
        .status,
    ).toBe(200);
    expect(
      (
        await post(
          `${BASE}/get`,
          { communitySlug: a.slug, timeZone: ZONE, id: ev.id },
          editor.accessToken,
        )
      ).status,
    ).toBe(200);

    const rsvp = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    for (const route of ["rsvps/list", "rsvps/export", "rsvps/add", "rsvps/delete"]) {
      const pos = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, ev, route === "rsvps/add" ? alexA1 : samA1, rsvp.id),
        manager.accessToken,
      );
      expect(pos.status, `${route} manager positive`).toBe(200);
    }

    const rsvpAgain = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    const denialsBefore = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === editor.userId,
    ).length;
    const countBefore = await countRsvps(a.orgId, ev.id);

    for (const route of ["rsvps/list", "rsvps/export", "rsvps/add", "rsvps/delete"]) {
      const denied = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, ev, alexA1, rsvpAgain.id),
        editor.accessToken,
      );
      expect(denied.status, `${route} editor`).toBe(403);
      expect(denied.text, `${route} editor body`).toBe("");
    }
    expect(await countRsvps(a.orgId, ev.id)).toBe(countBefore);
    const denialsAfter = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === editor.userId,
    ).length;
    expect(denialsAfter).toBe(denialsBefore + 4);
  });

  // ---- entitlements and billing ----------------------------------------------------------------

  it("with module.engagement off every route is 403 without a denial row, and with people.directory off only RSVP routes are 403", async () => {
    const { n, d } = world;
    const ghost = newId();

    const nAuditBefore = (await auditRows(n.orgId)).length;
    for (const route of [
      "list",
      "get",
      "view",
      "export",
      "create",
      "update",
      "unpublish",
      "duplicate",
      "delete",
      "rsvps/list",
      "rsvps/export",
      "rsvps/add",
      "rsvps/delete",
    ]) {
      const res = await post(
        `${BASE}/${route}`,
        bodyFor(route, n.slug, { id: ghost, updatedAt: CLOCK.toISOString() }, ghost, ghost),
        n.owner.accessToken,
      );
      expect(res.status, `n ${route}`).toBe(403);
      expect(res.text, `n ${route}`).toBe("");
    }
    expect((await auditRows(n.orgId)).slice(nAuditBefore)).toEqual([]);

    const createdInD = await createEvent(d.owner.accessToken, d.slug);
    expect(
      (await post(`${BASE}/list`, { communitySlug: d.slug, timeZone: ZONE }, d.owner.accessToken))
        .status,
    ).toBe(200);
    const dAuditBefore = (await auditRows(d.orgId)).length;
    for (const route of ["rsvps/list", "rsvps/export", "rsvps/add", "rsvps/delete"]) {
      const res = await post(
        `${BASE}/${route}`,
        bodyFor(route, d.slug, createdInD, ghost, ghost),
        d.owner.accessToken,
      );
      expect(res.status, `d ${route}`).toBe(403);
      expect(res.text, `d ${route}`).toBe("");
    }
    expect((await auditRows(d.orgId)).slice(dAuditBefore)).toEqual([]);
  });

  it("in read-only (402) and suspended (423) communities writes are blocked while reads and view succeed and view counts", async () => {
    for (const [org, expectedStatus] of [
      [world.r, 402],
      [world.s, 423],
    ] as const) {
      const scope = org.scopes[0] as Scope;
      const ev = await plantEvent(scope, org.owner.userId);
      const adult = await makeAdult(scope, org.owner.userId, "Sam", "Guard", null, null);
      const plantedRsvpId = newId();
      await inScope(scope, async (tx) => {
        await tx`
          insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
          values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${plantedRsvpId}::uuid, ${ev.id}::uuid, ${adult}::uuid, 'attending', ${org.owner.userId}::uuid, ${CLOCK})
        `;
      });
      const before = await storedEvent(org.orgId, ev.id);
      const eventsBefore = await countEvents(org.orgId);
      const rsvpsBefore = await countRsvps(org.orgId);

      for (const route of [
        "create",
        "update",
        "unpublish",
        "duplicate",
        "delete",
        "rsvps/add",
        "rsvps/delete",
      ]) {
        const res = await post(
          `${BASE}/${route}`,
          bodyFor(route, org.slug, ev, adult, plantedRsvpId),
          org.owner.accessToken,
        );
        expect(res.status, `${org.slug} ${route}`).toBe(expectedStatus);
        if (expectedStatus === 423) {
          expect(json(res)).toEqual({ error: "community_suspended" });
        } else {
          expect(res.text).toBe("");
        }
      }
      expect(await storedEvent(org.orgId, ev.id)).toEqual(before);
      expect(await countEvents(org.orgId)).toBe(eventsBefore);
      expect(await countRsvps(org.orgId)).toBe(rsvpsBefore);
      const auditStart = (await auditRows(org.orgId)).length;

      for (const route of ["list", "get", "export", "rsvps/list", "rsvps/export"]) {
        const res = await post(
          `${BASE}/${route}`,
          bodyFor(route, org.slug, ev, adult, plantedRsvpId),
          org.owner.accessToken,
        );
        expect(res.status, `${org.slug} ${route}`).toBe(200);
      }
      expect((await auditRows(org.orgId)).slice(auditStart).map((row) => row.action)).toEqual([
        "engagement.event.rsvps_listed",
        "engagement.event.rsvps_exported",
      ]);

      const viewed = await post(
        `${BASE}/view`,
        { communitySlug: org.slug, timeZone: ZONE, id: ev.id },
        org.owner.accessToken,
      );
      expect(viewed.status).toBe(200);
      expect(eventDetail.parse(json(viewed)).views).toBe(1);
      expect((await storedEvent(org.orgId, ev.id))?.views).toBe(1);
    }
  });

  // ---- pictures ----------------------------------------------------------------------------

  async function uploadPicture(scope: Scope, userId: string): Promise<string> {
    const files = filesFor(app);
    const editor = { userId, permissions: ["events.manage"] };
    const bytes = jpeg();
    const created = await files.createUpload(scope, editor, {
      purpose: "event_picture",
      contentType: "image/jpeg",
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    return withRequest({ requestId: REQUEST_ID }, () =>
      files.completeUpload(scope, editor, created.uploadId),
    );
  }

  it("saves pictures, answers private links only, and audits ids without a name or description", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const token = a.owner.accessToken;
    const banner = { fileId: await uploadPicture(scope, a.owner.userId), alt: "Alt Sentinel" };
    const second = { fileId: await uploadPicture(scope, a.owner.userId) };
    const auditStart = (await auditRows(a.orgId)).length;

    const draft = await createEvent(token, a.slug, {
      action: "draft",
      banner,
      gallery: [second],
    });
    const scheduledFor = new Date(CLOCK.getTime() + 3_600_000).toISOString();
    for (const extra of [{}, { publishAt: scheduledFor }]) {
      const refused = await post(
        `${BASE}/create`,
        createBody(a.slug, {
          ...extra,
          banner: { fileId: randomUUID() },
          noChildrenConfirmed: true,
        }),
        token,
      );
      expect(refused.status).toBe(422);
      expect(json(refused)).toEqual({ error: "picture_invalid", field: "banner" });
      const unconfirmed = await post(
        `${BASE}/update`,
        createBody(a.slug, { ...extra, id: draft.id, expectedUpdatedAt: draft.updatedAt }),
        token,
      );
      expect(unconfirmed.status).toBe(422);
      expect(json(unconfirmed)).toEqual({
        error: "confirm_no_children",
        field: "noChildrenConfirmed",
      });
    }

    for (const route of ["get", "view"]) {
      const answer = await post(
        `${BASE}/${route}`,
        { communitySlug: a.slug, timeZone: ZONE, id: draft.id },
        token,
      );
      const found = eventDetail.parse(json(answer));
      expect(found.banner).toEqual({
        fileId: banner.fileId,
        alt: "Alt Sentinel",
        confirmed: false,
        url: "https://download.invalid/signed",
      });
      expect(found.gallery?.map((p) => [p.fileId, p.alt])).toEqual([[second.fileId, null]]);
      expect(answer.text).not.toContain(PUBLIC_BASE);
    }

    const scheduled = await post(
      `${BASE}/update`,
      createBody(a.slug, {
        id: draft.id,
        expectedUpdatedAt: draft.updatedAt,
        publishAt: scheduledFor,
        noChildrenConfirmed: true,
      }),
      token,
    );
    expect(scheduled.status, scheduled.text).toBe(200);
    expect(eventDetail.parse(json(scheduled)).banner?.confirmed).toBe(true);
    expect(scheduled.text).not.toContain(PUBLIC_BASE);
    expect(store.publicObjects.size).toBe(0);

    const copy = await post(
      `${BASE}/duplicate`,
      { communitySlug: a.slug, timeZone: ZONE, id: draft.id },
      token,
    );
    const duplicate = eventDetail.parse(json(copy));
    const removed = await post(`${BASE}/delete`, { communitySlug: a.slug, id: draft.id }, token);
    expect(removed.status).toBe(200);

    const rows = (await auditRows(a.orgId)).slice(auditStart);
    expect(rows.map((row) => row.action)).toEqual([
      "engagement.event.saved",
      "engagement.event.saved",
      "engagement.event.pictures_confirmed",
      "engagement.event.duplicated",
      "engagement.event.deleted",
    ]);
    // The event, then one id for each of its pictures: the count, with nothing about them.
    expect(rows.map((row) => row.target_ids[0])).toEqual([
      draft.id,
      draft.id,
      draft.id,
      duplicate.id,
      draft.id,
    ]);
    expect(rows.map((row) => row.target_ids.length)).toEqual([3, 3, 3, 3, 3]);
    expect(rows[1]?.target_ids).toEqual(rows[0]?.target_ids);
    // Both pictures were confirmed by that save.
    expect(rows[2]?.target_ids).toEqual(rows[0]?.target_ids);
    expect(rows[4]?.target_ids).toEqual(rows[0]?.target_ids);
    expect(JSON.stringify([rows, capturedLogs])).not.toContain("Alt Sentinel");
  });

  it("rolls the save back when the confirmation's audit row can't be written", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const banner = { fileId: await uploadPicture(scope, a.owner.userId) };
    const eventsBefore = await countEvents(a.orgId, scope.communityId);
    const auditBefore = (await auditRows(a.orgId)).length;
    await direct
      .unsafe(
        `
      create function public.evt_test_confirm_failure() returns trigger language plpgsql as
      $$ begin raise exception 'synthetic audit failure'; end $$;
      create trigger evt_test_confirm_failure before insert on app.audit_events
      for each row when (new.org_id = '${a.orgId}'::uuid
        and new.action = 'engagement.event.pictures_confirmed')
      execute function public.evt_test_confirm_failure();
    `,
      )
      .simple();
    try {
      const failed = await post(
        `${BASE}/create`,
        createBody(a.slug, { banner, noChildrenConfirmed: true }),
        a.owner.accessToken,
      );
      expect(failed.status).toBe(500);
      expect(failed.text).toBe("");
    } finally {
      await direct
        .unsafe(
          `
        drop trigger evt_test_confirm_failure on app.audit_events;
        drop function public.evt_test_confirm_failure();
      `,
        )
        .simple();
    }
    expect(await countEvents(a.orgId, scope.communityId)).toBe(eventsBefore);
    expect((await auditRows(a.orgId)).length).toBe(auditBefore);
  });

  it("answers 502 and saves nothing when a picture can't be published", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const banner = { fileId: await uploadPicture(scope, a.owner.userId) };
    const before = await countEvents(a.orgId);
    store.failOn.add("putPublicCopy");
    try {
      const answer = await post(
        `${BASE}/create`,
        createBody(a.slug, { banner, noChildrenConfirmed: true }),
        a.owner.accessToken,
      );
      expect(answer.status).toBe(502);
      expect(json(answer)).toEqual({ error: "pictures_failed" });
    } finally {
      store.failOn.delete("putPublicCopy");
    }
    expect(await countEvents(a.orgId)).toBe(before);
  });

  it("answers a save that happened even when a picture's private link can't be made", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const banner = { fileId: await uploadPicture(scope, a.owner.userId) };
    const before = await countEvents(a.orgId);
    store.failOn.add("presignGet");
    try {
      const answer = await post(
        `${BASE}/create`,
        createBody(a.slug, { banner, noChildrenConfirmed: true }),
        a.owner.accessToken,
      );
      expect(answer.status, answer.text).toBe(200);
      const saved = eventDetail.parse(json(answer));
      expect(saved.banner?.url).toBeNull();
      const read = await post(
        `${BASE}/get`,
        { communitySlug: a.slug, timeZone: ZONE, id: saved.id },
        a.owner.accessToken,
      );
      expect(read.status).toBe(200);
      expect(eventDetail.parse(json(read)).banner?.url).toBeNull();
    } finally {
      store.failOn.delete("presignGet");
    }
    expect(await countEvents(a.orgId)).toBe(before + 1);
  });

  it("refuses a save with pictures in a read-only or suspended community as any other", async () => {
    for (const [org, status] of [
      [world.r, 402],
      [world.s, 423],
    ] as const) {
      const answer = await post(
        `${BASE}/create`,
        createBody(org.slug, {
          banner: { fileId: randomUUID() },
          noChildrenConfirmed: true,
        }),
        org.owner.accessToken,
      );
      expect(answer.status).toBe(status);
    }
  });

  // ---- tenancy & cross-community isolation -----------------------------------------------------

  it("pin 90: user of organisation A with org B slug is 403, ids from other communities or events are 404, and forged scope fields are 400", async () => {
    const { a, b, both, scopeA2, scopeB1, adultB1 } = world;
    const own = await createEvent(both.accessToken, a.slug);
    expect(own.id.length).toBe(36);
    const inB = await plantEvent(scopeB1, b.owner.userId);
    const beforeB = await storedEvent(b.orgId, inB.id);
    const totalB = await countEvents(b.orgId);

    for (const route of [
      "list",
      "get",
      "view",
      "export",
      "create",
      "update",
      "unpublish",
      "duplicate",
      "delete",
      "rsvps/list",
      "rsvps/export",
      "rsvps/add",
      "rsvps/delete",
    ]) {
      const res = await post(
        `${BASE}/${route}`,
        bodyFor(route, b.slug, inB, adultB1, newId()),
        both.accessToken,
      );
      expect(res.status, `cross-org ${route}`).toBe(403);
      expect(res.text, `cross-org ${route}`).toBe("");
    }
    expect(await storedEvent(b.orgId, inB.id)).toEqual(beforeB);
    expect(await countEvents(b.orgId)).toBe(totalB);

    const inA2 = await plantEvent(scopeA2, a.owner.userId);
    for (const route of [
      "get",
      "view",
      "update",
      "unpublish",
      "duplicate",
      "rsvps/list",
      "rsvps/export",
      "rsvps/add",
    ]) {
      const res = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, inA2, world.samA1, newId()),
        both.accessToken,
      );
      expect(res.status, `cross-comm ${route}`).toBe(404);
      expect(res.text).toBe("");
    }

    const forgedScope = await post(
      `${BASE}/get`,
      {
        communitySlug: a.slug,
        timeZone: ZONE,
        id: inB.id,
        orgId: b.orgId,
        communityId: scopeB1.communityId,
      },
      both.accessToken,
    );
    expect(forgedScope.status).toBe(400);
    expect(forgedScope.text).toBe("");
  });

  it("pin 103: delete event and delete RSVP return 404 for another community or event and leave rows untouched", async () => {
    const { a, b, both, scopeA2, scopeB1, samA1, adultA2, adultB1 } = world;
    const evA1 = await createEvent(both.accessToken, a.slug);
    const evA1Second = await createEvent(both.accessToken, a.slug);
    const rsvpOnSecond = await addRsvpHttp(both.accessToken, a.slug, evA1Second.id, samA1);

    const evA2 = await plantEvent(scopeA2, a.owner.userId);
    const rsvpA2Id = newId();
    await inScope(scopeA2, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
        values (${scopeA2.orgId}::uuid, ${scopeA2.communityId}::uuid, ${rsvpA2Id}::uuid, ${evA2.id}::uuid, ${adultA2}::uuid, 'attending', ${a.owner.userId}::uuid, ${CLOCK})
      `;
    });
    const evB1 = await plantEvent(scopeB1, b.owner.userId);
    const rsvpB1Id = newId();
    await inScope(scopeB1, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
        values (${scopeB1.orgId}::uuid, ${scopeB1.communityId}::uuid, ${rsvpB1Id}::uuid, ${evB1.id}::uuid, ${adultB1}::uuid, 'attending', ${b.owner.userId}::uuid, ${CLOCK})
      `;
    });

    // Cross-event RSVP delete in same community -> 404
    const wrongEventRsvp = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: evA1.id, rsvpId: rsvpOnSecond.id },
      both.accessToken,
    );
    expect(wrongEventRsvp.status).toBe(404);
    expect(wrongEventRsvp.text).toBe("");

    // Cross-community event & RSVP delete -> 404 and rows untouched
    for (const [foreignEv, foreignRsvp] of [
      [evA2.id, rsvpA2Id],
      [evB1.id, rsvpB1Id],
    ] as const) {
      const delEv = await post(
        `${BASE}/delete`,
        { communitySlug: a.slug, id: foreignEv },
        both.accessToken,
      );
      expect(delEv.status).toBe(404);
      expect(delEv.text).toBe("");

      const delRsvp = await post(
        `${BASE}/rsvps/delete`,
        { communitySlug: a.slug, eventId: foreignEv, rsvpId: foreignRsvp },
        both.accessToken,
      );
      expect(delRsvp.status).toBe(404);
      expect(delRsvp.text).toBe("");
    }
    expect(await storedEvent(a.orgId, evA2.id)).toBeDefined();
    expect(await countRsvps(a.orgId, evA2.id)).toBe(1);
    expect(await storedEvent(b.orgId, evB1.id)).toBeDefined();
    expect(await countRsvps(b.orgId, evB1.id)).toBe(1);

    // Positive control: own RSVP and own event delete succeed
    const okRsvp = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: evA1Second.id, rsvpId: rsvpOnSecond.id },
      both.accessToken,
    );
    expect(okRsvp.status).toBe(200);
    expect(eventRsvpsDeleteResponse.parse(json(okRsvp))).toEqual({ deleted: 1 });

    const okEv = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, id: evA1.id },
      both.accessToken,
    );
    expect(okEv.status).toBe(200);
    expect(eventsDeleteResponse.parse(json(okEv))).toEqual({ deleted: 1 });
  });

  async function rsvpActivity(orgId: string, personId: string) {
    const rows = await direct<{ actor_user_id: string | null; detail: unknown }[]>`
      select actor_user_id::text as actor_user_id, detail
      from app.person_activity
      where org_id = ${orgId}::uuid and person_id = ${personId}::uuid and kind = 'event_rsvp'
      order by occurred_at, id
    `;
    return rows.map((row) => ({
      actorUserId: row.actor_user_id,
      detail: typeof row.detail === "string" ? (JSON.parse(row.detail) as unknown) : row.detail,
    }));
  }

  it("pin 36: a staff add and a staff delete each write one event_rsvp line with ids only, and a public RSVP delete writes source public", async () => {
    const { a, manager, scopeA1, adultA2 } = world;
    // Fresh contacts: other tests in this file already wrote lines for the shared ones.
    const samA1 = await makeAdult(scopeA1, a.owner.userId, "Sentinel", "Alpha", null, null);
    const alexA1 = await makeAdult(scopeA1, a.owner.userId, "Sentinel", "Beta", null, null);
    const ev = await createEvent(manager.accessToken, a.slug);

    const added = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    expect(added.source).toBe("staff");
    expect(await rsvpActivity(a.orgId, samA1)).toEqual([
      {
        actorUserId: manager.userId,
        detail: { eventId: ev.id, action: "added", source: "staff" },
      },
    ]);

    const removedAnswer = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: ev.id, rsvpId: added.id },
      manager.accessToken,
    );
    expect(removedAnswer.status).toBe(200);
    expect(json(removedAnswer)).toEqual({ deleted: 1 });
    expect(await rsvpActivity(a.orgId, samA1)).toEqual([
      {
        actorUserId: manager.userId,
        detail: { eventId: ev.id, action: "added", source: "staff" },
      },
      {
        actorUserId: manager.userId,
        detail: { eventId: ev.id, action: "removed", source: "staff" },
      },
    ]);

    // A public RSVP (planted: the public route is a later task) shows its source in the list and
    // writes source public when staff delete it.
    const publicId = newId();
    await inScope(scopeA1, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
        values (${scopeA1.orgId}::uuid, ${scopeA1.communityId}::uuid, ${publicId}::uuid, ${ev.id}::uuid, ${alexA1}::uuid, 'attending', 'public', null, ${CLOCK})
      `;
    });
    const listed = await post(
      `${BASE}/rsvps/list`,
      { communitySlug: a.slug, timeZone: ZONE, eventId: ev.id },
      manager.accessToken,
    );
    expect(listed.status).toBe(200);
    const rows = (json(listed) as { rsvps: RsvpItem[] }).rsvps.map((row) => rsvpRow.parse(row));
    expect(rows.find((row) => row.id === publicId)?.source).toBe("public");

    const publicDelete = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: ev.id, rsvpId: publicId },
      manager.accessToken,
    );
    expect(publicDelete.status).toBe(200);
    expect(json(publicDelete)).toEqual({ deleted: 1 });
    expect(await rsvpActivity(a.orgId, alexA1)).toEqual([
      {
        actorUserId: manager.userId,
        detail: { eventId: ev.id, action: "removed", source: "public" },
      },
    ]);

    // A delete that finds no RSVP answers 404 and writes no line.
    const missing = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: ev.id, rsvpId: newId() },
      manager.accessToken,
    );
    expect(missing.status).toBe(404);
    expect(await rsvpActivity(a.orgId, adultA2)).toEqual([]);
  });

  // ---- minors, sibling community contacts, seat counts, views ----------------------------------

  it("pin 98: rsvps/add with a minor personId answers 404 empty body identical to an unknown id and writes nothing", async () => {
    const { a, manager, samA1, minorA1 } = world;
    const ev = await createEvent(manager.accessToken, a.slug);
    const positive = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    expect(positive.kind).toBe("contact");

    const rsvpsBefore = await countRsvps(a.orgId, ev.id);
    const auditBefore = (await auditRows(a.orgId)).length;
    const logStart = capturedLogs.length;

    const unknownRes = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: ev.id, personId: newId(), status: "attending" },
      manager.accessToken,
    );
    const minorRes = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: ev.id, personId: minorA1, status: "attending" },
      manager.accessToken,
    );

    expect(unknownRes.status).toBe(404);
    expect(unknownRes.text).toBe("");
    expect(minorRes.status).toBe(404);
    expect(minorRes.text).toBe("");
    expect(await countRsvps(a.orgId, ev.id)).toBe(rsvpsBefore);
    expect((await auditRows(a.orgId)).slice(auditBefore)).toEqual([]);

    const dump = [
      minorRes.text,
      JSON.stringify(capturedLogs.slice(logStart)),
      JSON.stringify((await auditRows(a.orgId)).slice(auditBefore)),
    ].join("\n");
    expect(dump).not.toContain(MINOR_GIVEN);
    expect(dump).not.toContain(MINOR_FAMILY);
  });

  it("pin 104: rsvps/add with a contact from another community in the same organisation answers 404 empty and writes no row", async () => {
    const { a, manager, samA1, adultA2 } = world;
    const ev = await createEvent(manager.accessToken, a.slug);
    const positive = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    expect(positive.kind).toBe("contact");

    const countBefore = await countRsvps(a.orgId, ev.id);
    const res = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: ev.id, personId: adultA2, status: "attending" },
      manager.accessToken,
    );
    expect(res.status).toBe(404);
    expect(res.text).toBe("");
    expect(await countRsvps(a.orgId, ev.id)).toBe(countBefore);
  });

  it("pin 105: editor with events.manage alone sees seatsTaken and rsvpTotal in list, get and view, and nothing else about RSVPs", async () => {
    const { a, manager, editor, samA1, alexA1 } = world;
    const third = await makeAdult(
      world.scopeA1,
      a.owner.userId,
      "Morgan",
      "Decliner",
      "morgan@example.test",
      null,
    );
    const title = unique("SeatsOnly");
    const ev = await createEvent(editor.accessToken, a.slug, { title, capacity: 10 });
    await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1, "attending");
    await addRsvpHttp(manager.accessToken, a.slug, ev.id, alexA1, "maybe");
    await addRsvpHttp(manager.accessToken, a.slug, ev.id, third, "declined");

    const listedRes = await post(
      `${BASE}/list`,
      { communitySlug: a.slug, timeZone: ZONE, search: title },
      editor.accessToken,
    );
    expect(listedRes.status).toBe(200);
    const listed = eventsListResponse.parse(json(listedRes));
    expect(listed.events[0]?.seatsTaken).toBe(2);
    expect(listed.events[0]?.rsvpTotal).toBe(3);

    for (const route of ["get", "view"] as const) {
      const res = await post(
        `${BASE}/${route}`,
        { communitySlug: a.slug, timeZone: ZONE, id: ev.id },
        editor.accessToken,
      );
      expect(res.status, route).toBe(200);
      const parsed = eventDetail.parse(json(res));
      expect(parsed.seatsTaken).toBe(2);
      expect(parsed.rsvpTotal).toBe(3);
      for (const forbidden of [
        "attending",
        "maybe",
        "pending",
        "declined",
        "rsvpCounts",
        "seatsLeft",
        SAM_GIVEN,
        SAM_EMAIL,
        SAM_PHONE,
        SAM_PHONE.replaceAll(" ", ""),
      ]) {
        expect(res.text).not.toContain(forbidden);
      }
    }
  });

  it("pin 102: views increments only on view over HTTP, get, list, export and RSVP routes count nothing, and no body sets views", async () => {
    const { a, manager, samA1 } = world;
    const ev = await createEvent(manager.accessToken, a.slug);
    expect(ev.views).toBe(0);

    const counted = await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1);
    const removed = await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: a.slug, eventId: ev.id, rsvpId: counted.id },
      manager.accessToken,
    );
    expect(removed.status).toBe(200);
    await post(
      `${BASE}/get`,
      { communitySlug: a.slug, timeZone: ZONE, id: ev.id },
      manager.accessToken,
    );
    await post(`${BASE}/list`, { communitySlug: a.slug, timeZone: ZONE }, manager.accessToken);
    await post(`${BASE}/export`, { communitySlug: a.slug, timeZone: ZONE }, manager.accessToken);
    await post(
      `${BASE}/rsvps/list`,
      { communitySlug: a.slug, timeZone: ZONE, eventId: ev.id },
      manager.accessToken,
    );
    await post(
      `${BASE}/rsvps/export`,
      { communitySlug: a.slug, timeZone: ZONE, eventId: ev.id },
      manager.accessToken,
    );
    expect((await getEvent(manager.accessToken, a.slug, ev.id)).views).toBe(0);

    const v1 = await post(
      `${BASE}/view`,
      { communitySlug: a.slug, timeZone: ZONE, id: ev.id },
      manager.accessToken,
    );
    expect(v1.status).toBe(200);
    expect(eventDetail.parse(json(v1)).views).toBe(1);
    const v2 = await post(
      `${BASE}/view`,
      { communitySlug: a.slug, timeZone: ZONE, id: ev.id },
      manager.accessToken,
    );
    expect(eventDetail.parse(json(v2)).views).toBe(2);
    expect((await getEvent(manager.accessToken, a.slug, ev.id)).views).toBe(2);

    const forged = await post(
      `${BASE}/create`,
      { ...createBody(a.slug), views: 99 },
      manager.accessToken,
    );
    expect(forged.status).toBe(400);
  });

  // ---- stale, capacity, RSVP conflicts, audit & usage ------------------------------------------

  it("returns 409 stale, capacity_below_seats, full, duplicate, not_open and limit over HTTP", async () => {
    const { a, manager, samA1, alexA1 } = world;
    const ev = await createEvent(manager.accessToken, a.slug, { capacity: 2 });
    const oldVersion = ev.updatedAt;
    const edited = await post(
      `${BASE}/update`,
      {
        ...createBody(a.slug, { title: unique("Updated"), capacity: 2 }),
        id: ev.id,
        expectedUpdatedAt: oldVersion,
      },
      manager.accessToken,
    );
    expect(edited.status).toBe(200);
    const current = eventDetail.parse(json(edited));

    const staleUpdate = await post(
      `${BASE}/update`,
      {
        ...createBody(a.slug, { title: unique("Stale") }),
        id: ev.id,
        expectedUpdatedAt: oldVersion,
      },
      manager.accessToken,
    );
    expect(staleUpdate.status).toBe(409);
    expect(json(staleUpdate)).toEqual({ error: "stale" });

    const staleUnpub = await post(
      `${BASE}/unpublish`,
      { communitySlug: a.slug, timeZone: ZONE, id: ev.id, expectedUpdatedAt: oldVersion },
      manager.accessToken,
    );
    expect(staleUnpub.status).toBe(409);
    expect(json(staleUnpub)).toEqual({ error: "stale" });

    // Add 2 seat-taking RSVPs -> duplicate and full
    await addRsvpHttp(manager.accessToken, a.slug, ev.id, samA1, "attending");
    const dup = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: ev.id, personId: samA1, status: "maybe" },
      manager.accessToken,
    );
    expect(dup.status).toBe(409);
    expect(json(dup)).toEqual({ error: "duplicate" });

    await addRsvpHttp(manager.accessToken, a.slug, ev.id, alexA1, "pending");
    const third = await makeAdult(world.scopeA1, a.owner.userId, "Pat", "Third", null, null);
    const full = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: ev.id, personId: third, status: "attending" },
      manager.accessToken,
    );
    expect(full.status).toBe(409);
    expect(json(full)).toEqual({ error: "full" });

    const belowSeats = await post(
      `${BASE}/update`,
      {
        ...createBody(a.slug, { capacity: 1 }),
        id: ev.id,
        expectedUpdatedAt: current.updatedAt,
      },
      manager.accessToken,
    );
    expect(belowSeats.status).toBe(409);
    expect(json(belowSeats)).toEqual({ error: "capacity_below_seats" });

    // Draft answers not_open
    const draft = await createEvent(manager.accessToken, a.slug, { action: "draft" });
    const notOpen = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: draft.id, personId: samA1, status: "attending" },
      manager.accessToken,
    );
    expect(notOpen.status).toBe(409);
    expect(json(notOpen)).toEqual({ error: "not_open" });

    // Limit (5,000 rows)
    const fullLimitEvent = await createEvent(manager.accessToken, a.slug, { capacity: null });
    await direct`
      insert into app.persons (
        id, org_id, community_id, is_minor, age_basis, given_name, family_name
      )
      select gen_random_uuid(), ${a.orgId}::uuid, ${world.scopeA1.communityId}::uuid, false, 'declared_adult',
             'Seed', 'Person ' || n
      from generate_series(1, 5000) as n
    `;
    await direct`
      insert into app.event_rsvps (
        org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
      )
      select ${a.orgId}::uuid, ${world.scopeA1.communityId}::uuid, gen_random_uuid(),
             ${fullLimitEvent.id}::uuid, id, 'attending', ${a.owner.userId}::uuid, ${CLOCK}
      from app.persons
      where org_id = ${a.orgId}::uuid and community_id = ${world.scopeA1.communityId}::uuid
        and given_name = 'Seed'
      limit 5000
    `;
    const limitRes = await post(
      `${BASE}/rsvps/add`,
      { communitySlug: a.slug, eventId: fullLimitEvent.id, personId: samA1, status: "attending" },
      manager.accessToken,
    );
    expect(limitRes.status).toBe(409);
    expect(json(limitRes)).toEqual({ error: "limit" });
  });

  it("a failing audit write answers 500 with an empty body and rolls the change back", async () => {
    const { a, manager, scopeA1 } = world;
    const positive = await createEvent(manager.accessToken, a.slug);
    expect(positive.id).toHaveLength(36);
    const eventsBefore = await countEvents(a.orgId, scopeA1.communityId);
    const usageBefore = await usageCount(a.orgId);
    const auditBefore = (await auditRows(a.orgId)).length;

    // Fails every audit insert of this organisation only; dropped again in `finally`.
    await direct
      .unsafe(
        `
      create function public.evt_test_audit_failure() returns trigger language plpgsql as
      $$ begin raise exception 'synthetic audit failure'; end $$;
      create trigger evt_test_audit_failure before insert on app.audit_events
      for each row when (new.org_id = '${a.orgId}'::uuid)
      execute function public.evt_test_audit_failure();
    `,
      )
      .simple();
    try {
      const failed = await post(`${BASE}/create`, createBody(a.slug), manager.accessToken);
      expect(failed.status).toBe(500);
      expect(failed.text).toBe("");
    } finally {
      await direct
        .unsafe(
          `
        drop trigger evt_test_audit_failure on app.audit_events;
        drop function public.evt_test_audit_failure();
      `,
        )
        .simple();
    }

    expect(await countEvents(a.orgId, scopeA1.communityId)).toBe(eventsBefore);
    expect(await usageCount(a.orgId)).toBe(usageBefore);
    expect((await auditRows(a.orgId)).length).toBe(auditBefore);
  });

  // ---- exports ---------------------------------------------------------------------------------

  it("pin 95: events export covers all 60 matching rows with filters, neutralises formulas, and answers 422 too_many_rows above 5,000", async () => {
    const e = await newOrg("exp", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 2,
    });
    const scopeE1 = e.scopes[0] as Scope;
    const scopeE2 = e.scopes[1] as Scope;
    const repo = createEventsRepository({
      sql: app,
      people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
      now,
    });
    const baseInput = (title: string, overrides: Record<string, unknown> = {}) => ({
      title,
      description: "Annual gathering.",
      categories: ["Social"],
      tags: [],
      startDate: TOMORROW,
      startTime: "10:00",
      endDate: TOMORROW,
      endTime: "12:00",
      locationType: "physical" as const,
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      capacity: 100,
      requireRsvp: true,
      action: "publish" as const,
      timeZone: ZONE,
      ...overrides,
    });

    for (let i = 0; i < 60; i += 1) {
      await repo.create(scopeE1, baseInput(`Harvest ${String(i).padStart(3, "0")}`), {
        actorUserId: e.owner.userId,
      });
    }
    // Rows excluded by one filter each
    await repo.create(scopeE1, baseInput("Harvest Draft", { action: "draft" }), {
      actorUserId: e.owner.userId,
    });
    await repo.create(scopeE1, baseInput("Harvest WrongCat", { categories: ["Prayer"] }), {
      actorUserId: e.owner.userId,
    });
    await repo.create(scopeE1, baseInput("Choir Practice"), { actorUserId: e.owner.userId });

    const filters = { search: "Harvest", category: "Social", status: "published" };
    const page = await post(
      `${BASE}/list`,
      { communitySlug: e.slug, timeZone: ZONE, ...filters },
      e.owner.accessToken,
    );
    const listed = eventsListResponse.parse(json(page));
    expect(listed.total).toBe(60);
    expect(listed.events).toHaveLength(25);

    const exported = await post(
      `${BASE}/export`,
      { communitySlug: e.slug, timeZone: ZONE, ...filters },
      e.owner.accessToken,
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(exported.headers.get("cache-control")).toBe("private, no-store");
    expect(exported.headers.get("content-disposition")).toBe('attachment; filename="events.csv"');
    const lines = exported.text.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(61);
    expect(lines[0]).toBe(
      '"Title","Categories","Status","Start Date","Start Time","End Date","End Time","Location","Cost","RSVP Count","Capacity","Organizer"',
    );
    for (const line of lines.slice(1)) {
      expect(line).toContain(
        `"Social","Published","${TOMORROW}","10:00","${TOMORROW}","12:00","12 Church St","Free","0","100","Unknown"`,
      );
    }

    await repo.create(scopeE1, baseInput("=SUM(A1) Harvest"), { actorUserId: e.owner.userId });
    const formula = await post(
      `${BASE}/export`,
      { communitySlug: e.slug, timeZone: ZONE, search: "SUM" },
      e.owner.accessToken,
    );
    expect(formula.text).toContain(`"'=SUM(A1) Harvest"`);

    // 5,001 events in second community -> 422 too_many_rows
    await direct`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, require_rsvp, status, publish_at, views,
        author_user_id, created_at, updated_at
      )
      select ${scopeE2.orgId}::uuid, ${scopeE2.communityId}::uuid, gen_random_uuid(),
             'Row ' || n, 'Description', array['Social']::text[], array[]::text[],
             ${TOMORROW}::date, '10:00'::time, ${TOMORROW}::date, '12:00'::time, 'physical',
             '12 Church St', 'Sydney', 'NSW', '2000', true, 'published', ${CLOCK}, 0,
             ${e.owner.userId}::uuid, ${CLOCK}, ${CLOCK}
      from generate_series(1, 5001) as n
    `;
    const tooMany = await post(
      `${BASE}/export`,
      { communitySlug: e.slug2, timeZone: ZONE },
      e.owner.accessToken,
    );
    expect(tooMany.status).toBe(422);
    expect(json(tooMany)).toEqual({ error: "too_many_rows" });
    expect(tooMany.headers.get("content-type")).not.toContain("text/csv");
  });

  it("rsvps/list and rsvps/export neutralise formulas, leave removed contact cells empty, follow timeZone, and audit appropriately", async () => {
    const e = await newOrg("rsvpcsv", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 1,
    });
    const scope = e.scopes[0] as Scope;
    const formulaContact = await makeAdult(
      scope,
      e.owner.userId,
      "=cmd",
      "Formula",
      "formula@example.test",
      "0491 570 160",
    );
    const removedContact = await makeAdult(
      scope,
      e.owner.userId,
      "Removed",
      "Hidden",
      "hidden@example.test",
      "0491 570 161",
    );

    // 2026-12-12T02:05:00.000Z is 2026-12-12 in Sydney and 2026-12-11 in America/Los_Angeles
    fixedClock = new Date("2026-12-12T02:05:00.000Z");
    try {
      const ev = await createEvent(e.owner.accessToken, e.slug, {
        startDate: NEXT_WEEK,
        endDate: NEXT_WEEK,
      });
      await addRsvpHttp(e.owner.accessToken, e.slug, ev.id, formulaContact, "attending");
      await addRsvpHttp(e.owner.accessToken, e.slug, ev.id, removedContact, "pending");

      await direct`update app.persons set deleted_at = now(), deleted_by = ${e.owner.userId}::uuid where id = ${removedContact}::uuid`;

      const reportSyd = await post(
        `${BASE}/rsvps/list`,
        { communitySlug: e.slug, timeZone: ZONE, eventId: ev.id },
        e.owner.accessToken,
      );
      expect(reportSyd.status).toBe(200);
      expect(reportSyd.headers.get("cache-control")).toContain("no-store");
      const sydParsed = rsvpsListResponse.parse(json(reportSyd));
      expect(sydParsed.rsvps.every((r) => r.appliedAt === "2026-12-12")).toBe(true);
      expect(sydParsed.rsvps.find((r) => r.kind === "removed")).toMatchObject({
        kind: "removed",
        name: null,
        email: null,
        phone: null,
      });

      const reportLa = await post(
        `${BASE}/rsvps/list`,
        { communitySlug: e.slug, timeZone: LA_ZONE, eventId: ev.id },
        e.owner.accessToken,
      );
      const laParsed = rsvpsListResponse.parse(json(reportLa));
      expect(laParsed.rsvps.every((r) => r.appliedAt === "2026-12-11")).toBe(true);

      const csv = await post(
        `${BASE}/rsvps/export`,
        { communitySlug: e.slug, timeZone: LA_ZONE, eventId: ev.id },
        e.owner.accessToken,
      );
      expect(csv.status).toBe(200);
      expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(csv.headers.get("cache-control")).toBe("private, no-store");
      const lines = csv.text.split("\n").filter((l) => l !== "");
      expect(lines[0]).toBe(
        '"Name Applicant","Date Of Apply","Phone Number","Email","RSVP Status"',
      );
      expect(
        lines.some((l) =>
          l.startsWith(
            `"'=cmd Formula","2026-12-11","0491570160","formula@example.test","Attending"`,
          ),
        ),
      ).toBe(true);
      expect(lines.some((l) => l === `"","2026-12-11","","","Pending"`)).toBe(true);
    } finally {
      fixedClock = undefined;
    }
  });

  // ---- organiser names, audit & usage ----------------------------------------------------------

  it("pin 97: organiser reads adult name for adult link and Unknown for minor, unlinked or hidden link in list, get and CSV", async () => {
    const e = await newOrg("orgname", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 1,
    });
    const scope = e.scopes[0] as Scope;
    const adultWriter = await holder(e, "ev_author_adult", ["events.manage"]);
    const minorWriter = await holder(e, "ev_author_minor", ["events.manage"]);
    const unlinkedWriter = await holder(e, "ev_author_none", ["events.manage"]);
    const goneWriter = await holder(e, "ev_author_gone", ["events.manage"]);

    const adultPerson = await makeAdult(
      scope,
      e.owner.userId,
      ADULT_GIVEN,
      ADULT_FAMILY,
      null,
      null,
    );
    const minorPerson = await makeMinor(scope, e.owner.userId);
    const gonePerson = await makeAdult(scope, e.owner.userId, "Gone", "Person", null, null);

    for (const [user, person] of [
      [adultWriter, adultPerson],
      [minorWriter, minorPerson],
      [goneWriter, gonePerson],
    ] as const) {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${user.userId}::uuid, ${person}::uuid)
      `;
    }
    await direct`update app.persons set deleted_at = now(), deleted_by = ${e.owner.userId}::uuid where id = ${gonePerson}::uuid`;

    const logStart = capturedLogs.length;
    const expected: [Session, string][] = [
      [adultWriter, `${ADULT_GIVEN} ${ADULT_FAMILY}`],
      [minorWriter, "Unknown"],
      [unlinkedWriter, "Unknown"],
      [goneWriter, "Unknown"],
    ];
    const made: [Detail, string][] = [];
    for (const [user, expectedName] of expected) {
      made.push([await createEvent(user.accessToken, e.slug), expectedName]);
    }

    const listRes = await post(
      `${BASE}/list`,
      { communitySlug: e.slug, timeZone: ZONE },
      e.owner.accessToken,
    );
    const listed = eventsListResponse.parse(json(listRes));
    const answers = [listRes];
    for (const [ev, expectedName] of made) {
      expect(listed.events.find((r) => r.id === ev.id)?.organiser, expectedName).toBe(expectedName);
      const got = await post(
        `${BASE}/get`,
        { communitySlug: e.slug, timeZone: ZONE, id: ev.id },
        e.owner.accessToken,
      );
      answers.push(got);
      expect(eventDetail.parse(json(got)).organiser, expectedName).toBe(expectedName);
    }

    const csv = await post(
      `${BASE}/export`,
      { communitySlug: e.slug, timeZone: ZONE },
      e.owner.accessToken,
    );
    answers.push(csv);
    expect(csv.status).toBe(200);
    const csvLines = csv.text
      .split("\n")
      .filter((l) => l !== "")
      .slice(1);
    expect(csvLines).toHaveLength(4);
    expect(csvLines.filter((l) => l.includes(`"${ADULT_GIVEN} ${ADULT_FAMILY}"`))).toHaveLength(1);
    expect(csvLines.filter((l) => l.includes('"Unknown"'))).toHaveLength(3);

    const everything = [
      ...answers.map((a) => a.text),
      JSON.stringify(capturedLogs.slice(logStart)),
      JSON.stringify(await auditRows(e.orgId)),
    ].join("\n");
    expect(everything).not.toContain(MINOR_FAMILY);
    expect(everything).not.toContain(`${MINOR_GIVEN} ${MINOR_FAMILY}`);
    expect(everything).not.toContain("Gone Person");
  });

  it("records audit rows with ids only, counts usage on create, update and duplicate only, and keeps logs free of personal data", async () => {
    const e = await newOrg("audit", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 1,
    });
    const scope = e.scopes[0] as Scope;
    const contactId = await makeAdult(
      scope,
      e.owner.userId,
      SAM_GIVEN,
      SAM_FAMILY,
      SAM_EMAIL,
      SAM_PHONE,
    );
    const logStart = capturedLogs.length;
    const usageBefore = await usageCount(e.orgId);
    const auditBefore = (await auditRows(e.orgId)).length;

    const made = await createEvent(e.owner.accessToken, e.slug, {
      title: TITLE_SENTINEL,
      description: DESC_SENTINEL,
      videoUrl: LINK_SENTINEL,
    });
    const updatedRes = await post(
      `${BASE}/update`,
      {
        ...createBody(e.slug, { title: TITLE_SENTINEL, description: "Edited desc" }),
        id: made.id,
        expectedUpdatedAt: made.updatedAt,
      },
      e.owner.accessToken,
    );
    expect(updatedRes.status).toBe(200);
    const updated = eventDetail.parse(json(updatedRes));

    const rsvp = await addRsvpHttp(e.owner.accessToken, e.slug, made.id, contactId, "attending");
    await post(
      `${BASE}/rsvps/list`,
      { communitySlug: e.slug, timeZone: ZONE, eventId: made.id },
      e.owner.accessToken,
    );
    await post(
      `${BASE}/rsvps/export`,
      { communitySlug: e.slug, timeZone: ZONE, eventId: made.id },
      e.owner.accessToken,
    );
    await post(
      `${BASE}/rsvps/delete`,
      { communitySlug: e.slug, eventId: made.id, rsvpId: rsvp.id },
      e.owner.accessToken,
    );
    await post(
      `${BASE}/unpublish`,
      { communitySlug: e.slug, timeZone: ZONE, id: made.id, expectedUpdatedAt: updated.updatedAt },
      e.owner.accessToken,
    );
    const dupRes = await post(
      `${BASE}/duplicate`,
      { communitySlug: e.slug, timeZone: ZONE, id: made.id },
      e.owner.accessToken,
    );
    expect(dupRes.status).toBe(200);
    const copyId = eventDetail.parse(json(dupRes)).id;
    await post(`${BASE}/delete`, { communitySlug: e.slug, id: copyId }, e.owner.accessToken);

    const added = (await auditRows(e.orgId)).slice(auditBefore);
    expect(added.map((r) => r.action)).toEqual([
      "engagement.event.saved",
      "engagement.event.saved",
      "engagement.event.rsvp_added",
      "engagement.event.rsvps_listed",
      "engagement.event.rsvps_exported",
      "engagement.event.rsvp_deleted",
      "engagement.event.unpublished",
      "engagement.event.duplicated",
      "engagement.event.deleted",
    ]);
    for (const row of added) {
      expect(row.purpose).toBe(row.action);
      expect(row.target_ids.length).toBeGreaterThan(0);
    }
    expect(await usageCount(e.orgId)).toBe(usageBefore + 3);

    const dump = [JSON.stringify(added), JSON.stringify(capturedLogs.slice(logStart))].join("\n");
    for (const secret of [
      TITLE_SENTINEL,
      DESC_SENTINEL,
      LINK_SENTINEL,
      SAM_GIVEN,
      SAM_FAMILY,
      SAM_EMAIL,
      SAM_PHONE,
      SAM_PHONE.replaceAll(" ", ""),
    ]) {
      expect(dump).not.toContain(secret);
    }
  });

  // ---- the Dashboard read ----------------------------------------------------------------------

  it("dash pin 3: recent events needs events.manage: a person holding every other engagement permission is refused with a denial row", async () => {
    const { a, manager } = world;
    const others = await holder(a, "ev_recent_others", [
      "service_times.manage",
      "bulletins.manage",
      "notices.manage",
      "notices.approve",
    ]);
    const denialsBefore = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === others.userId,
    ).length;

    const denied = await post(`${BASE}/recent`, { communitySlug: a.slug }, others.accessToken);
    expect(denied.status).toBe(403);
    expect(denied.text).toBe("");
    const denialsAfter = (await auditRows(a.orgId)).filter(
      (r) => r.action === "engagement.permission.denied" && r.actor_id === others.userId,
    ).length;
    expect(denialsAfter).toBe(denialsBefore + 1);

    await createEvent(manager.accessToken, a.slug);
    const ok = await post(`${BASE}/recent`, { communitySlug: a.slug }, manager.accessToken);
    expect(ok.status, ok.text).toBe(200);
    const parsed = eventsRecentResponse.parse(json(ok));
    expect(parsed.activeCount).toBeGreaterThanOrEqual(1);
  });

  it("dash pin 4: recent events needs the entitlement first: an unentitled, unpermitted person is refused as unentitled with no denial row", async () => {
    const { n } = world;
    const unpermitted = await holder(n, "ev_recent_n", ["people.view"]);
    const auditBefore = (await auditRows(n.orgId)).length;

    const res = await post(`${BASE}/recent`, { communitySlug: n.slug }, unpermitted.accessToken);
    expect(res.status).toBe(403);
    expect(res.text).toBe("");
    expect((await auditRows(n.orgId)).slice(auditBefore)).toEqual([]);
  });

  it("dash pin 21: recent organiser reads the adult name for an adult link and Unknown for a minor link", async () => {
    const e = await newOrg("recentorg", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 1,
    });
    const scope = e.scopes[0] as Scope;
    const adultWriter = await holder(e, "ev_recent_adult", ["events.manage"]);
    const minorWriter = await holder(e, "ev_recent_minor", ["events.manage"]);
    const adultPerson = await makeAdult(
      scope,
      e.owner.userId,
      ADULT_GIVEN,
      ADULT_FAMILY,
      null,
      null,
    );
    const minorPerson = await makeMinor(scope, e.owner.userId);
    for (const [user, person] of [
      [adultWriter, adultPerson],
      [minorWriter, minorPerson],
    ] as const) {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${user.userId}::uuid, ${person}::uuid)
      `;
    }
    const adultEvent = await createEvent(adultWriter.accessToken, e.slug);
    const minorEvent = await createEvent(minorWriter.accessToken, e.slug);

    const read = await post(`${BASE}/recent`, { communitySlug: e.slug }, e.owner.accessToken);
    expect(read.status, read.text).toBe(200);
    const parsed = eventsRecentResponse.parse(json(read));
    expect(parsed.events.find((r) => r.id === adultEvent.id)?.organiser).toBe(
      `${ADULT_GIVEN} ${ADULT_FAMILY}`,
    );
    expect(parsed.events.find((r) => r.id === minorEvent.id)?.organiser).toBe("Unknown");
    expect(read.text).not.toContain(MINOR_FAMILY);
  });

  it("dash pin 33: recent events reads the community's own zone: an event over in Sydney is still on in Perth, and the month turns by the community's clock", async () => {
    // 14:00 UTC on 12 December 2026 is 13 December in Sydney and 12 December in Perth. 14:00 UTC on
    // 31 December is 1 January in Sydney and 31 December in Perth.
    const z = await newOrg("zoneperth", {
      entitlements: ["module.engagement", "people.directory"],
      stripeStatus: "active",
      communities: 2,
    });
    const perth = z.scopes[0] as Scope;
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values
        (${perth.orgId}::uuid, ${perth.communityId}::uuid, 'Synthetic Perth', 'Australia/Perth', 1, ${CLOCK}, ${z.owner.userId}::uuid)
    `;
    const over = {
      startDate: "2026-12-12",
      endDate: "2026-12-12",
      startTime: "08:00",
      endTime: "09:00",
    };
    const newYear = {
      startDate: "2027-01-01",
      endDate: "2027-01-01",
      startTime: "08:00",
      endTime: "09:00",
    };
    const perthOver = await createEvent(z.owner.accessToken, z.slug, over);
    const perthNewYear = await createEvent(z.owner.accessToken, z.slug, newYear);
    await createEvent(z.owner.accessToken, z.slug2, over);
    const noneNewYear = await createEvent(z.owner.accessToken, z.slug2, newYear);
    // The owner signs in again at each instant read: a session from CLOCK would have expired.
    const ownerEmail = `evt-owner-zoneperth-${z.tag}@example.test`;
    // One sign-in per instant: a second one at the same time would reuse its one-time code.
    const tokenAt = new Map<number, string>();
    const read = async (at: Date, slug: string) => {
      fixedClock = at;
      let accessToken = tokenAt.get(at.getTime());
      if (accessToken === undefined) {
        accessToken = (await signInWithTotpInProcess(identity, kms, KEY_ARN, ownerEmail, at))
          .accessToken;
        tokenAt.set(at.getTime(), accessToken);
      }
      const answer = await post(`${BASE}/recent`, { communitySlug: slug }, accessToken);
      expect(answer.status, answer.text).toBe(200);
      return eventsRecentResponse.parse(json(answer));
    };

    try {
      const noon = new Date("2026-12-12T14:00:00Z");
      const perthNow = await read(noon, z.slug);
      expect(perthNow.activeCount).toBe(2);
      expect(perthNow.startingThisMonth).toBe(1);
      expect(perthNow.events.map((r) => r.id)).toEqual([perthOver.id, perthNewYear.id]);
      const noneNow = await read(noon, z.slug2);
      expect(noneNow.activeCount).toBe(1);
      expect(noneNow.startingThisMonth).toBe(0);
      expect(noneNow.events.map((r) => r.id)).toEqual([noneNewYear.id]);

      // The month boundary: Sydney has turned to January, Perth is still in December.
      const newYearEve = new Date("2026-12-31T14:00:00Z");
      const perthEnd = await read(newYearEve, z.slug);
      expect(perthEnd.activeCount).toBe(1);
      expect(perthEnd.startingThisMonth).toBe(0);
      expect(perthEnd.events.map((r) => r.id)).toEqual([perthNewYear.id]);
      const noneEnd = await read(newYearEve, z.slug2);
      expect(noneEnd.startingThisMonth).toBe(1);
      expect(noneEnd.events.map((r) => r.id)).toEqual([noneNewYear.id]);
    } finally {
      fixedClock = undefined;
    }
  });
});
