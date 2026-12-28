import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole, linkUser } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createBroadcast } from "@community-hub/communications";
import {
  broadcastDetail,
  broadcastsAudienceCountResponse,
  broadcastsCreateResponse,
  broadcastsDeleteResponse,
  broadcastsListResponse,
} from "@community-hub/contracts/broadcasts";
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
import { withRequest } from "@community-hub/kernel";
import { createMembershipIn, createPlanIn, parsePlan } from "@community-hub/membership";
import { createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMembershipsSealer } from "./memberships-sealer.js";
import { broadcastRoutes } from "./broadcast-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { startServer } from "./server.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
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
const PORT = 18760;
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const BASE = "/v1/broadcasts";
const ROUTES = ["list", "read", "audience-count", "create", "delete"] as const;
type RouteName = (typeof ROUTES)[number];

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

async function postRaw(
  name: string,
  raw: string,
  token?: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${PORT}${BASE}/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: raw,
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const post = (name: string, body: unknown, token?: string) =>
  postRaw(name, JSON.stringify(body), token);

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

// The injected clock: 13:00 on 12 Dec 2026 in Sydney.
const CLOCK = new Date("2026-12-12T02:00:00Z");
// Synthetic sentinels, split so no scanner matches them.
const SUBJECT = "SUBJECT-" + "SENTINEL";
const BODY = "BODY-" + "SENTINEL";
const RECIPIENT = "recipient.one@mail.example.test";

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

describe("broadcast routes real-database integration", { timeout: 120_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  let sendingOn = true;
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

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, CLOCK);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  async function newOrg(
    label: string,
    options: {
      entitled?: boolean;
      membership?: boolean;
      stripeStatus?: string;
      communities?: number;
    } = {},
  ) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `bc-${label}-${tag}`;
    const communityIds = Array.from({ length: options.communities ?? 1 }, () => newId());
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
    const planKey = `synth_bc_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements:
        options.entitled === false
          ? []
          : [
              { key: "communications.email", limit: null },
              ...(options.membership === true ? [{ key: "module.membership", limit: null }] : []),
            ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus ?? "active"})
    `;
    const scopes: Scope[] = communityIds.map((communityId) => ({ orgId, communityId }));
    const owner = await signIn(`bc-owner-${label}-${tag}@example.test`);
    await inScope(scopes[0] as Scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    return { orgId, tag, slug, slug2: `${slug}-2`, scope: scopes[0] as Scope, scopes, owner };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(org: Org, key: string, permissions: string[]): Promise<Session> {
    const session = await signIn(`bc-${key}-${org.tag}@example.test`);
    await inScope(org.scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Broadcast routes test role",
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

  function person(
    scope: Scope,
    given: string,
    family: string,
    email: string,
    actorUserId: string,
  ): Promise<{ personId: string }> {
    return inScope(scope, (tx) =>
      createPerson(tx, kms, KEY_ARN, {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: given,
        familyName: family,
        email,
        phone: null,
        actorUserId,
      }),
    );
  }

  /** A message made by the module itself, for a community whose routes refuse a write. */
  async function queued(scope: Scope, userId: string): Promise<string> {
    const made = await inScope(scope, (tx) =>
      createBroadcast(
        tx,
        { ...scope, userId, kms, keyArn: KEY_ARN, now: CLOCK },
        { clientKey: newId(), subject: SUBJECT, body: BODY, scheduledAt: null },
      ),
    );
    return made.id;
  }

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const a = await newOrg("a", { communities: 2 });
    const b = await newOrg("b");
    const n = await newOrg("n", { entitled: false });
    const r = await newOrg("r", { stripeStatus: "canceled" });
    const s = await newOrg("s");
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${s.scope.communityId}::uuid
    `;
    // The owner is linked to an adult contact, so the history names them.
    const contact = await person(
      a.scope,
      "Ada",
      "Testwoman",
      "ada.staff@mail.example.test",
      a.owner.userId,
    );
    await inScope(a.scope, (tx) =>
      linkUser(tx, {
        now: CLOCK,
        userId: a.owner.userId,
        personId: contact.personId,
        actorUserId: a.owner.userId,
      }),
    );
    const recipient = await person(a.scope, "Ray", "Testperson", RECIPIENT, a.owner.userId);
    return {
      a,
      b,
      n,
      r,
      s,
      contact,
      recipient,
      // Holds the permission and has no contact of their own.
      sender: await holder(a, "bc_sender", ["broadcasts.send"]),
      // Holds a grant here, but not the permission.
      none: await holder(a, "bc_none", ["people.view"]),
    };
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now: () => CLOCK,
    apiHostname: API_HOSTNAME,
    enabled: () => sendingOn,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
  });

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({ env: envFor(PORT), routes: broadcastRoutes(deps()) });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
    world = await buildWorld();
  }, 240_000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    // Nothing made here may be claimed by another file's sender.
    await direct`
      update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
    `;
    for (const uid of userIds) {
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await direct.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  // ---- helpers ---------------------------------------------------------------------------------

  function createBody(slug: string, overrides: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      clientKey: newId(),
      subject: SUBJECT,
      body: BODY,
      schedule: null,
      ...overrides,
    };
  }

  function bodyFor(name: RouteName, slug: string, id: string) {
    switch (name) {
      case "create":
        return createBody(slug);
      case "read":
      case "delete":
        return { communitySlug: slug, id };
      default:
        return { communitySlug: slug };
    }
  }

  async function create(token: string, slug: string, overrides: Record<string, unknown> = {}) {
    const answer = await post("create", createBody(slug, overrides), token);
    expect(answer.status, answer.text).toBe(200);
    return broadcastsCreateResponse.parse(json(answer));
  }

  async function read(token: string, slug: string, id: string) {
    const answer = await post("read", { communitySlug: slug, id }, token);
    expect(answer.status, answer.text).toBe(200);
    return broadcastDetail.parse(json(answer));
  }

  async function list(token: string, slug: string, extra: Record<string, unknown> = {}) {
    const answer = await post("list", { communitySlug: slug, ...extra }, token);
    expect(answer.status, answer.text).toBe(200);
    return broadcastsListResponse.parse(json(answer));
  }

  async function stored(orgId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from app.broadcasts
      where org_id = ${orgId}::uuid and deleted_at is null
    `;
    return rows[0]?.n ?? 0;
  }

  async function auditCount(orgId: string, action: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from app.audit_events
      where org_id = ${orgId}::uuid and action = ${action}
    `;
    return rows[0]?.n ?? 0;
  }

  // ---- composing and history -------------------------------------------------------------------

  it("queues a message, lists it with the sender's name and reads it back", async () => {
    const { a, sender } = world;
    const mine = await create(a.owner.accessToken, a.slug);
    const theirs = await create(sender.accessToken, a.slug);
    expect(mine.created).toBe(true);

    const page = await list(a.owner.accessToken, a.slug);
    expect(page.sendingEnabled).toBe(true);
    expect(page.timeZone).toBe("Australia/Sydney");
    expect(page.totals).toEqual({ total: 2, sent: 0, scheduled: 2 });
    expect(page.nextCursor).toBeNull();
    expect(page.broadcasts.map((row) => [row.id, row.sender])).toEqual([
      [theirs.id, "Unknown"],
      [mine.id, "Ada Testwoman"],
    ]);
    expect(page.broadcasts[1]).toMatchObject({
      status: "scheduled",
      stopReason: null,
      subject: SUBJECT,
      scheduledAt: CLOCK.toISOString(),
      startedAt: null,
      finishedAt: null,
      counts: { people: 0, sent: 0, failed: 0, unsure: 0, notSent: 0 },
    });
    expect((await list(a.owner.accessToken, a.slug, { status: "sent" })).broadcasts).toEqual([]);

    const detail = await read(a.owner.accessToken, a.slug, mine.id);
    expect(detail).toMatchObject({ body: BODY, sender: "Ada Testwoman", mayHaveIt: 0 });
  });

  it("answers no address and no recipient, and logs none of the text", async () => {
    const { a, recipient } = world;
    const made = await create(a.owner.accessToken, a.slug);
    await direct`
      insert into app.broadcast_recipients
        (org_id, community_id, broadcast_id, person_id, status)
      values (${a.orgId}::uuid, ${a.scope.communityId}::uuid, ${made.id}::uuid,
        ${recipient.personId}::uuid, 'sent')
    `;
    const answers: Answer[] = [];
    for (const name of ["list", "read", "audience-count"] as const) {
      answers.push(await post(name, bodyFor(name, a.slug, made.id), a.owner.accessToken));
    }
    for (const answer of answers) {
      expect(answer.status, answer.text).toBe(200);
      expect(answer.text).not.toContain("@");
      expect(answer.text).not.toContain(recipient.personId);
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
    }
    const logs = JSON.stringify(capturedLogs);
    for (const secret of [SUBJECT, BODY, "@", "Testwoman", recipient.personId]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("queues one message for a key used twice, and refuses it for other text", async () => {
    const org = await newOrg("key");
    const body = createBody(org.slug, { schedule: { date: "2027-01-15", time: "09:30" } });
    const first = await post("create", body, org.owner.accessToken);
    const again = await post("create", body, org.owner.accessToken);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(json<{ id: string }>(again).id).toBe(json<{ id: string }>(first).id);
    expect(json<{ created: boolean }>(again).created).toBe(false);
    const other = await post("create", { ...body, subject: "Other" }, org.owner.accessToken);
    expect(other.status).toBe(409);
    expect(json(other)).toEqual({ error: "key_reused" });
    expect(await stored(org.orgId)).toBe(1);
  });

  it("reads a schedule on the community's clock, across a clock change", async () => {
    const org = await newOrg("zone");
    const at = async (date: string, time: string) => {
      const made = await create(org.owner.accessToken, org.slug, { schedule: { date, time } });
      return (await read(org.owner.accessToken, org.slug, made.id)).scheduledAt;
    };
    // Sydney until Community Info is saved. 02:30 is skipped on 3 October and repeated on 4 April.
    expect(await at("2027-01-15", "09:30")).toBe("2027-01-14T22:30:00.000Z");
    expect(await at("2027-10-03", "02:30")).toBe("2027-10-02T16:30:00.000Z");
    expect(await at("2027-04-04", "02:30")).toBe("2027-04-03T16:30:00.000Z");
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${org.orgId}, ${org.scope.communityId}, 'Synthetic Parish', 'Australia/Perth', 1,
        now(), ${org.owner.userId})
    `;
    expect(await at("2027-01-15", "09:30")).toBe("2027-01-15T01:30:00.000Z");
    expect((await list(org.owner.accessToken, org.slug)).timeZone).toBe("Australia/Perth");
  });

  it("refuses bad input and queues nothing", async () => {
    const org = await newOrg("bad");
    for (const overrides of [
      { subject: "  " },
      { subject: "a".repeat(151) },
      { body: "a".repeat(10_001) },
      { schedule: { date: "2026-12-12", time: "13:00" } },
      { schedule: { date: "2028-01-15", time: "09:30" } },
      { schedule: { date: "2027-02-30", time: "09:30" } },
      { schedule: "2027-01-15T09:30:00Z" },
      { orgId: org.orgId },
    ]) {
      const answer = await post("create", createBody(org.slug, overrides), org.owner.accessToken);
      expect(answer.status, JSON.stringify(overrides).slice(0, 60)).toBe(400);
    }
    expect(await stored(org.orgId)).toBe(0);
  });

  it("counts who would get it and who is left out", async () => {
    const org = await newOrg("count");
    await person(org.scope, "One", "Testperson", "one@mail.example.test", org.owner.userId);
    const out = await person(
      org.scope,
      "Two",
      "Testperson",
      "two@mail.example.test",
      org.owner.userId,
    );
    await direct`
      insert into app.email_unsubscribes
        (org_id, community_id, email_bidx, person_id, created_at, source)
      select org_id, community_id, email_bidx, id, now(), 'link'
      from app.persons where id = ${out.personId}::uuid
    `;
    const answer = await post("audience-count", { communitySlug: org.slug }, org.owner.accessToken);
    expect(answer.status, answer.text).toBe(200);
    expect(broadcastsAudienceCountResponse.parse(json(answer))).toEqual({
      recipients: 1,
      unsubscribed: 1,
    });
  });

  async function membership(org: Org, personId: string): Promise<void> {
    const sealer = createMembershipsSealer({ kms: () => kms, keyArn: KEY_ARN });
    const today = CLOCK.toISOString().slice(0, 10);
    await inScope(org.scope, async (tx) => {
      const actorUserId = org.owner.userId;
      const plan = await createPlanIn(tx, {
        actorUserId,
        now: CLOCK,
        fields: parsePlan({
          name: "Synthetic plan",
          type: "annual",
          priceCents: 1000,
          partYearPrice: false,
          status: "published",
        }),
      });
      await createMembershipIn(
        tx,
        { sealer },
        {
          actorUserId,
          now: CLOCK,
          today,
          personId,
          planId: plan.id,
          startsOn: today,
          status: "active",
          notes: null,
        },
      );
    });
  }

  it("counts, queues and shows a message to the active members, without ids", async () => {
    const org = await newOrg("mem", { membership: true });
    // Sending takes broadcasts.send alone, as for an event's RSVPs.
    const sender = await holder(org, "mem_sender", ["broadcasts.send"]);
    const add = (given: string) =>
      person(
        org.scope,
        given,
        "Testperson",
        `${given.toLowerCase()}@mail.example.test`,
        org.owner.userId,
      );
    await membership(org, (await add("Mem")).personId);
    await add("Other");

    const answer = await post(
      "audience-count",
      { communitySlug: org.slug, audience: "members" },
      sender.accessToken,
    );
    expect(answer.status, answer.text).toBe(200);
    expect(broadcastsAudienceCountResponse.parse(json(answer))).toEqual({
      recipients: 1,
      unsubscribed: 0,
    });

    const made = await create(sender.accessToken, org.slug, { audience: "members" });
    const detail = await read(sender.accessToken, org.slug, made.id);
    expect(detail.audience).toEqual({ audience: "members" });
    const listed = await post("list", { communitySlug: org.slug }, sender.accessToken);
    expect(broadcastsListResponse.parse(json(listed)).broadcasts[0]?.audience).toEqual({
      audience: "members",
    });
  });

  it("answers no count and queues nothing for members without the Membership plan", async () => {
    const org = await newOrg("nomem");
    await membership(
      org,
      (await person(org.scope, "Mem", "Testperson", "nomem@mail.example.test", org.owner.userId))
        .personId,
    );
    for (const [name, body] of [
      ["audience-count", { communitySlug: org.slug, audience: "members" }],
      ["create", createBody(org.slug, { audience: "members" })],
    ] as const) {
      const answer = await post(name, body, org.owner.accessToken);
      expect([answer.status, answer.text]).toEqual([403, ""]);
    }
    expect(await stored(org.orgId)).toBe(0);
  });

  it("deletes a message, which then reads as if it never was", async () => {
    const org = await newOrg("del");
    const made = await create(org.owner.accessToken, org.slug);
    const one = { communitySlug: org.slug, id: made.id };
    for (let time = 0; time < 2; time += 1) {
      const answer = await post("delete", one, org.owner.accessToken);
      expect(answer.status, answer.text).toBe(200);
      expect(broadcastsDeleteResponse.parse(json(answer))).toEqual({ deleted: true });
    }
    const gone = await post("read", one, org.owner.accessToken);
    const unknown = await post("read", { ...one, id: newId() }, org.owner.accessToken);
    expect([gone.status, gone.text]).toEqual([404, ""]);
    expect([unknown.status, unknown.text]).toEqual([404, ""]);
    expect((await list(org.owner.accessToken, org.slug)).broadcasts).toEqual([]);
    expect((await post("delete", { ...one, id: newId() }, org.owner.accessToken)).status).toBe(404);
  });

  it("answers another community's id as an unknown one", async () => {
    const { a, b } = world;
    const made = await create(a.owner.accessToken, a.slug);
    for (const [token, slug] of [
      [a.owner.accessToken, a.slug2],
      [b.owner.accessToken, b.slug],
    ] as const) {
      for (const name of ["read", "delete"] as const) {
        const answer = await post(name, { communitySlug: slug, id: made.id }, token);
        expect([answer.status, answer.text], `${name} ${slug}`).toEqual([404, ""]);
      }
      expect((await list(token, slug)).broadcasts).toEqual([]);
    }
    expect((await read(a.owner.accessToken, a.slug, made.id)).body).toBe(BODY);
    // Naming a community the caller holds nothing in is refused.
    const outsider = await post(
      "read",
      { communitySlug: a.slug, id: made.id },
      b.owner.accessToken,
    );
    expect(outsider.status).toBe(403);
  });

  // ---- who may ---------------------------------------------------------------------------------

  for (const name of ROUTES) {
    it(`${name} needs broadcasts.send, and records the refusal`, async () => {
      const { a, none } = world;
      const made = await queued(a.scope, a.owner.userId);
      const before = await stored(a.orgId);
      const denied = await auditCount(a.orgId, "communications.permission.denied");
      const answer = await post(name, bodyFor(name, a.slug, made), none.accessToken);
      expect([answer.status, answer.text]).toEqual([403, ""]);
      expect(await stored(a.orgId)).toBe(before);
      expect(await auditCount(a.orgId, "communications.permission.denied")).toBe(denied + 1);
    });

    it(`${name} needs the plan's email`, async () => {
      const { n } = world;
      const made = await queued(n.scope, n.owner.userId);
      const before = await stored(n.orgId);
      const answer = await post(name, bodyFor(name, n.slug, made), n.owner.accessToken);
      expect([answer.status, answer.text]).toEqual([403, ""]);
      expect(await stored(n.orgId)).toBe(before);
      expect(await auditCount(n.orgId, "communications.permission.denied")).toBe(0);
    });

    const writes = name === "create" || name === "delete";

    it(`${name} ${writes ? "is refused" : "still answers"} in a read-only community`, async () => {
      const { r } = world;
      const made = await queued(r.scope, r.owner.userId);
      const before = await stored(r.orgId);
      const answer = await post(name, bodyFor(name, r.slug, made), r.owner.accessToken);
      expect(answer.status, answer.text).toBe(writes ? 402 : 200);
      expect(await stored(r.orgId)).toBe(before);
    });

    it(`${name} ${writes ? "is refused" : "still answers"} in a suspended community`, async () => {
      const { s } = world;
      const made = await queued(s.scope, s.owner.userId);
      const before = await stored(s.orgId);
      const answer = await post(name, bodyFor(name, s.slug, made), s.owner.accessToken);
      expect(answer.status, answer.text).toBe(writes ? 423 : 200);
      if (writes) {
        expect(json(answer)).toEqual({ error: "community_suspended" });
      }
      expect(await stored(s.orgId)).toBe(before);
    });

    it(`${name} needs a signed-in staff member on the API hostname`, async () => {
      const { a } = world;
      const raw = JSON.stringify(bodyFor(name, a.slug, newId()));
      expect((await postRaw(name, raw)).status).toBe(401);
      expect(
        (await postRaw(name, raw, a.owner.accessToken, { "x-community-hub-hostname": "other" }))
          .status,
      ).toBe(404);
      expect(
        (await postRaw(name, raw, a.owner.accessToken, { "content-type": "text/plain" })).status,
      ).toBe(415);
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}/${name}`)).toBe(false);
    });
  }

  // ---- the switch ------------------------------------------------------------------------------

  it("queues nothing while sending is off, and says so", async () => {
    const org = await newOrg("off");
    const made = await create(org.owner.accessToken, org.slug);
    sendingOn = false;
    try {
      const answer = await post("create", createBody(org.slug), org.owner.accessToken);
      expect(answer.status).toBe(503);
      expect(json(answer)).toEqual({ error: "sending_off" });
      expect(await stored(org.orgId)).toBe(1);
      expect((await list(org.owner.accessToken, org.slug)).sendingEnabled).toBe(false);
      expect((await read(org.owner.accessToken, org.slug, made.id)).body).toBe(BODY);
    } finally {
      sendingOn = true;
    }
  });

  // ---- size ------------------------------------------------------------------------------------

  it("takes the longest message on create, and no more than 64 KiB", async () => {
    const org = await newOrg("size");
    for (const character of ["\u{1F600}", '"', "\\"]) {
      const raw = JSON.stringify(
        createBody(org.slug, {
          subject: "\u{1F600}".repeat(150),
          body: character.repeat(10_000),
        }),
      );
      expect(Buffer.byteLength(raw)).toBeLessThan(65_536);
      const answer = await postRaw("create", raw, org.owner.accessToken);
      expect(answer.status, character).toBe(200);
    }
    const lines = "a" + "\n".repeat(9_998) + "a";
    const made = await create(org.owner.accessToken, org.slug, { body: lines });
    expect((await read(org.owner.accessToken, org.slug, made.id)).body).toBe(lines);

    const at = JSON.stringify(createBody(org.slug));
    const padded = (bytes: number) => at + " ".repeat(bytes - Buffer.byteLength(at));
    expect((await postRaw("create", padded(65_536), org.owner.accessToken)).status).toBe(200);
    expect((await postRaw("create", padded(65_537), org.owner.accessToken)).status).toBe(413);
    for (const name of ["list", "read", "audience-count", "delete"] as const) {
      const raw = JSON.stringify(bodyFor(name, org.slug, made.id));
      const answer = await postRaw(name, raw + " ".repeat(4_097), org.owner.accessToken);
      expect(answer.status, name).toBe(400);
    }
    expect(await stored(org.orgId)).toBe(5);
  });
});
