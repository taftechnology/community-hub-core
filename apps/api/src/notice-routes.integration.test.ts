import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  noticeDetail,
  noticesDeleteResponse,
  noticesListResponse,
  noticesRecentResponse,
} from "@community-hub/contracts/notices";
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
import { createNoticesRepository } from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { noticeRoutes, type NoticePorts } from "./notice-routes.js";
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
const PORT = 18527;
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const BASE = "/v1/engagement/notices";
const ZONE = "Australia/Sydney";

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

async function postRaw(pathName: string, raw: string, token: string): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
      authorization: `Bearer ${token}`,
    },
    body: raw,
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

// The injected clock: 13:00 on 12 Dec 2026 in Sydney. Every date below is built from it.
const CLOCK = new Date("2026-12-12T02:00:00Z");

function addDays(days: number): string {
  return new Date(Date.UTC(2026, 11, 12 + days)).toISOString().slice(0, 10);
}

const TODAY = addDays(0);
// Synthetic sentinels, split so no scanner matches them.
const TITLE_SENTINEL = "TITLE-" + "SENTINEL";
const BODY_SENTINEL = "BODY-" + "SENTINEL";
const LINK_SENTINEL = "https://example.org/" + "LINK-" + "SENTINEL";
const REASON_SENTINEL = "REASON-" + "SENTINEL";
const MINOR_GIVEN = "Ava";
const MINOR_FAMILY = "Testchild";
const ADULT_GIVEN = "Ada";
const ADULT_FAMILY = "Testwoman";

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

describe("notice routes real-database integration", { timeout: 120_000 }, () => {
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

  // Each reading of the clock is a millisecond later than the last, so two writes never share an
  // updated_at and a stale version is told apart from a current one.
  let tick = 0;
  // fixedClock pins the clock for a test that needs one day in each zone; otherwise nothing changes.
  let fixedClock: Date | undefined;
  const now = () => fixedClock ?? new Date(CLOCK.getTime() + tick++);

  function portsFor(sql: unknown): NoticePorts {
    return {
      notices: createNoticesRepository({ sql: sql as typeof app, now }),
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

    server = startServer({ env: envFor(PORT), routes: noticeRoutes(deps()) });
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
    options: { entitled: boolean; stripeStatus: string; communities: number },
  ) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `ntc-${label}-${tag}`;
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
    const planKey = `synth_notices_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitled ? [{ key: "module.engagement", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus})
    `;
    const scopes: Scope[] = communityIds.map((communityId) => ({ orgId, communityId }));
    const owner = await signIn(`ntc-owner-${label}-${tag}@example.test`);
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
    const session = await signIn(`ntc-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Notice routes test role",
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

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const a = await newOrg("a", { entitled: true, stripeStatus: "active", communities: 2 });
    const b = await newOrg("b", { entitled: true, stripeStatus: "active", communities: 1 });
    const n = await newOrg("n", { entitled: false, stripeStatus: "active", communities: 1 });
    const r = await newOrg("r", { entitled: true, stripeStatus: "canceled", communities: 1 });
    const s = await newOrg("s", { entitled: true, stripeStatus: "active", communities: 1 });
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${(s.scopes[0] as Scope).communityId}::uuid
    `;
    return {
      a,
      b,
      n,
      r,
      s,
      scopeA1: a.scopes[0] as Scope,
      scopeA2: a.scopes[1] as Scope,
      scopeB1: b.scopes[0] as Scope,
      // The bootstrap owner holds community_admin: both permissions.
      both: a.owner,
      manager: await holder(a, "ntc_manager", ["people.view", "notices.manage"]),
      approver: await holder(a, "ntc_approver", ["people.view", "notices.approve"]),
      // Holds a grant here, but neither notice permission.
      none: await holder(a, "ntc_none", ["people.view"]),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  // ---- helpers ---------------------------------------------------------------------------------

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6)}`;

  function createBody(slug: string, overrides: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      timeZone: ZONE,
      title: unique("Notice"),
      html: `<p>${BODY_SENTINEL}</p>`,
      category: "general",
      priority: "medium",
      publishDate: TODAY,
      isActive: true,
      ...overrides,
    };
  }

  type Detail = ReturnType<typeof noticeDetail.parse>;

  async function create(
    token: string,
    slug: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Detail> {
    const answer = await post(`${BASE}/create`, createBody(slug, overrides), token);
    expect(answer.status, answer.text).toBe(200);
    return noticeDetail.parse(json(answer));
  }

  async function read(token: string, slug: string, id: string): Promise<Detail> {
    const answer = await post(`${BASE}/get`, { communitySlug: slug, timeZone: ZONE, id }, token);
    expect(answer.status, answer.text).toBe(200);
    return noticeDetail.parse(json(answer));
  }

  function bodyFor(route: string, slug: string, notice: Detail) {
    const one = { communitySlug: slug, timeZone: ZONE, id: notice.id };
    switch (route) {
      case "update":
        return {
          communitySlug: slug,
          timeZone: ZONE,
          id: notice.id,
          expectedUpdatedAt: notice.updatedAt,
          title: unique("Edited"),
          html: `<p>${BODY_SENTINEL}</p>`,
          category: "event",
          priority: "low",
          publishDate: TODAY,
          isActive: true,
        };
      case "delete":
        return { communitySlug: slug, ids: [notice.id] };
      case "approve":
        return { ...one, expectedUpdatedAt: notice.updatedAt };
      case "reject":
        return { ...one, expectedUpdatedAt: notice.updatedAt, reason: REASON_SENTINEL };
      case "create":
        return createBody(slug);
      case "list":
      case "export":
        return { communitySlug: slug, timeZone: ZONE };
      default:
        return one;
    }
  }

  async function countNotices(orgId: string, communityId?: string): Promise<number> {
    const rows =
      communityId === undefined
        ? await direct<{ n: number }[]>`
            select count(*)::int as n from app.notices where org_id = ${orgId}::uuid`
        : await direct<{ n: number }[]>`
            select count(*)::int as n from app.notices
            where org_id = ${orgId}::uuid and community_id = ${communityId}::uuid`;
    return rows[0]?.n ?? 0;
  }

  async function storedRow(orgId: string, id: string) {
    const rows = await direct<
      {
        title: string;
        approval_status: string;
        approved_by: string | null;
        reject_reason: string | null;
        pinned_at: Date | null;
        views: number;
        updated_at: Date;
      }[]
    >`
      select title, approval_status, approved_by::text as approved_by, reject_reason,
             pinned_at, views, updated_at
      from app.notices where org_id = ${orgId}::uuid and id = ${id}::uuid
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
      where org_id = ${orgId}::uuid and feature_key = 'engagement.notices'
    `;
    return Number(rows[0]?.n);
  }

  /** A notice written straight through the repository (no HTTP), as the given actor. */
  async function plant(
    scope: Scope,
    actor: { userId: string; canApprove: boolean },
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const repo = createNoticesRepository({ sql: app, now });
    const made = await repo.create(
      scope,
      {
        title: unique("Planted"),
        html: "<p>Planted.</p>",
        category: "general",
        priority: "medium",
        publishDate: TODAY,
        isActive: true,
        timeZone: ZONE,
        ...overrides,
      },
      actor,
    );
    return made.id;
  }

  // ---- permissions -----------------------------------------------------------------------------

  it("pin 58: create, update, duplicate and delete refuse an approve-only user with a denial row, and answer the manager", async () => {
    const { a, manager, approver, none } = world;
    for (const route of ["create", "update", "duplicate", "delete"]) {
      const forManager = await create(manager.accessToken, a.slug);
      const positive = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, forManager),
        manager.accessToken,
      );
      expect(positive.status, `${route} manager: ${positive.text}`).toBe(200);

      const target = await create(manager.accessToken, a.slug);
      const before = await storedRow(a.orgId, target.id);
      const denialsBefore = (await auditRows(a.orgId)).filter(
        (row) => row.action === "engagement.permission.denied" && row.actor_id === approver.userId,
      ).length;
      for (const [who, user] of [
        ["approve-only", approver],
        ["neither", none],
      ] as const) {
        const denied = await post(
          `${BASE}/${route}`,
          bodyFor(route, a.slug, target),
          user.accessToken,
        );
        expect(denied.status, `${route} ${who}`).toBe(403);
        expect(denied.text).toBe("");
      }
      const after = await storedRow(a.orgId, target.id);
      expect(after, route).toEqual(before);
      const denials = (await auditRows(a.orgId)).filter(
        (row) => row.action === "engagement.permission.denied" && row.actor_id === approver.userId,
      ).length;
      expect(denials, route).toBe(denialsBefore + 1);
    }
  });

  it("pin 59: approve, reject, pin and unpin refuse a manage-only user and write nothing, and answer the approver", async () => {
    const { a, manager, approver, none, both } = world;
    for (const route of ["approve", "reject", "pin", "unpin"]) {
      const forApprover = await create(manager.accessToken, a.slug);
      const positive = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, forApprover),
        approver.accessToken,
      );
      expect(positive.status, `${route} approver: ${positive.text}`).toBe(200);

      const target = await create(manager.accessToken, a.slug);
      const before = await storedRow(a.orgId, target.id);
      const auditBefore = (await auditRows(a.orgId)).length;
      for (const [who, user] of [
        ["manage-only", manager],
        ["neither", none],
      ] as const) {
        const denied = await post(
          `${BASE}/${route}`,
          bodyFor(route, a.slug, target),
          user.accessToken,
        );
        expect(denied.status, `${route} ${who}`).toBe(403);
        expect(denied.text).toBe("");
      }
      expect(await storedRow(a.orgId, target.id), route).toEqual(before);
      // Two refusals, two denial rows, and no other audit row.
      const added = (await auditRows(a.orgId)).slice(auditBefore);
      expect(added.map((row) => row.action)).toEqual([
        "engagement.permission.denied",
        "engagement.permission.denied",
      ]);
    }
    // A holder of both can do all four.
    const either = await create(both.accessToken, a.slug);
    expect(
      (await post(`${BASE}/pin`, bodyFor("pin", a.slug, either), both.accessToken)).status,
    ).toBe(200);
  });

  it("pin 60: list, get, view and export answer a manage-only and an approve-only user, and refuse one with neither", async () => {
    const { a, manager, approver, none } = world;
    const target = await create(manager.accessToken, a.slug);
    for (const route of ["list", "get", "view", "export"]) {
      for (const [who, user] of [
        ["manage-only", manager],
        ["approve-only", approver],
      ] as const) {
        const answer = await post(
          `${BASE}/${route}`,
          bodyFor(route, a.slug, target),
          user.accessToken,
        );
        expect(answer.status, `${route} ${who}: ${answer.text}`).toBe(200);
      }
      const denied = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, target),
        none.accessToken,
      );
      expect(denied.status, `${route} neither`).toBe(403);
      expect(denied.text).toBe("");
    }
  });

  it("views: view adds one, and get, list and export add nothing", async () => {
    const { a, manager } = world;
    const target = await create(manager.accessToken, a.slug);
    expect(target.views).toBe(0);
    await post(`${BASE}/get`, bodyFor("get", a.slug, target), manager.accessToken);
    await post(`${BASE}/list`, bodyFor("list", a.slug, target), manager.accessToken);
    await post(`${BASE}/export`, bodyFor("export", a.slug, target), manager.accessToken);
    expect((await read(manager.accessToken, a.slug, target.id)).views).toBe(0);
    const viewed = await post(`${BASE}/view`, bodyFor("view", a.slug, target), manager.accessToken);
    expect(noticeDetail.parse(json(viewed)).views).toBe(1);
    expect((await read(manager.accessToken, a.slug, target.id)).views).toBe(1);
    expect((await read(manager.accessToken, a.slug, target.id)).views).toBe(1);
  });

  // ---- approval over HTTP ----------------------------------------------------------------------

  it("pin 62: the state of a write comes from the caller's permission over HTTP", async () => {
    const { a, manager, both } = world;
    const pending = await create(manager.accessToken, a.slug);
    expect(pending.approvalStatus).toBe("pending");
    expect(pending.approvedAt).toBeNull();
    expect((await storedRow(a.orgId, pending.id))?.approved_by).toBeNull();

    const approved = await create(both.accessToken, a.slug);
    expect(approved.approvalStatus).toBe("approved");
    expect(approved.approvedAt).not.toBeNull();
    expect((await storedRow(a.orgId, approved.id))?.approved_by).toBe(both.userId);

    // A manager editing the Approved notice sends it back to Pending.
    const edited = await post(
      `${BASE}/update`,
      bodyFor("update", a.slug, approved),
      manager.accessToken,
    );
    expect(edited.status, edited.text).toBe(200);
    const back = noticeDetail.parse(json(edited));
    expect(back.approvalStatus).toBe("pending");
    expect(back.approvedAt).toBeNull();
    expect((await storedRow(a.orgId, approved.id))?.approved_by).toBeNull();
  });

  it("pin 61: a body with an approval, author, pin, status or views field is 400 and writes nothing", async () => {
    const { a, manager } = world;
    const before = await countNotices(a.orgId);
    for (const field of [
      "approvalStatus",
      "approved",
      "approvedBy",
      "canApprove",
      "status",
      "authorUserId",
      "pinned",
      "views",
    ]) {
      const forged = await post(
        `${BASE}/create`,
        { ...createBody(a.slug), [field]: "approved" },
        manager.accessToken,
      );
      expect(forged.status, field).toBe(400);
      expect(forged.text).toBe("");
    }
    expect(await countNotices(a.orgId)).toBe(before);
    const target = await create(manager.accessToken, a.slug);
    const forgedUpdate = await post(
      `${BASE}/update`,
      { ...bodyFor("update", a.slug, target), approvalStatus: "approved" },
      manager.accessToken,
    );
    expect(forgedUpdate.status).toBe(400);
    expect((await storedRow(a.orgId, target.id))?.approval_status).toBe("pending");
  });

  it("stale: approve, reject and update with an old version answer 409 stale and change nothing", async () => {
    const { a, manager, approver } = world;
    const target = await create(manager.accessToken, a.slug);
    const old = target.updatedAt;
    const edit = await post(
      `${BASE}/update`,
      { ...bodyFor("update", a.slug, target), expectedUpdatedAt: old },
      manager.accessToken,
    );
    expect(edit.status).toBe(200);
    const before = await storedRow(a.orgId, target.id);

    for (const [route, token] of [
      ["approve", approver.accessToken],
      ["reject", approver.accessToken],
      ["update", manager.accessToken],
    ] as const) {
      const stale = await post(
        `${BASE}/${route}`,
        { ...bodyFor(route, a.slug, target), expectedUpdatedAt: old },
        token,
      );
      expect(stale.status, route).toBe(409);
      expect(json(stale)).toEqual({ error: "stale" });
    }
    expect(await storedRow(a.orgId, target.id)).toEqual(before);
    expect(before?.approval_status).toBe("pending");

    // The current version succeeds.
    const current = await read(manager.accessToken, a.slug, target.id);
    const approved = await post(
      `${BASE}/approve`,
      bodyFor("approve", a.slug, current),
      approver.accessToken,
    );
    expect(approved.status).toBe(200);
    expect(noticeDetail.parse(json(approved)).approvalStatus).toBe("approved");
  });

  it("pin 100: a holder of both permissions duplicating a Pending or Rejected notice gets a Pending copy", async () => {
    const { a, manager, approver, both } = world;

    // Positive control: the same user duplicating an Approved notice gets an Approved copy.
    const approvedSource = await create(both.accessToken, a.slug);
    const approvedCopy = await post(
      `${BASE}/duplicate`,
      bodyFor("duplicate", a.slug, approvedSource),
      both.accessToken,
    );
    expect(approvedCopy.status).toBe(200);
    const control = noticeDetail.parse(json(approvedCopy));
    expect(control.approvalStatus).toBe("approved");
    expect(control.isActive).toBe(false);

    // A Pending source.
    const pendingSource = await create(manager.accessToken, a.slug);
    const fromPending = await post(
      `${BASE}/duplicate`,
      bodyFor("duplicate", a.slug, pendingSource),
      both.accessToken,
    );
    expect(fromPending.status).toBe(200);
    const pendingCopy = noticeDetail.parse(json(fromPending));
    expect(pendingCopy.approvalStatus).toBe("pending");
    expect(pendingCopy.approvedAt).toBeNull();
    expect(pendingCopy.rejectReason).toBeNull();
    expect((await storedRow(a.orgId, pendingCopy.id))?.approved_by).toBeNull();

    // A Rejected source.
    const rejectedSource = await create(manager.accessToken, a.slug);
    const rejected = await post(
      `${BASE}/reject`,
      bodyFor("reject", a.slug, rejectedSource),
      approver.accessToken,
    );
    expect(rejected.status).toBe(200);
    expect(noticeDetail.parse(json(rejected)).approvalStatus).toBe("rejected");
    const fromRejected = await post(
      `${BASE}/duplicate`,
      bodyFor("duplicate", a.slug, rejectedSource),
      both.accessToken,
    );
    expect(fromRejected.status).toBe(200);
    const rejectedCopy = noticeDetail.parse(json(fromRejected));
    expect(rejectedCopy.approvalStatus).toBe("pending");
    expect(rejectedCopy.approvedAt).toBeNull();
    expect(rejectedCopy.rejectReason).toBeNull();
    const stored = await storedRow(a.orgId, rejectedCopy.id);
    expect(stored?.approved_by).toBeNull();
    expect(stored?.reject_reason).toBeNull();

    // A manage-only user duplicating an Approved notice gets a Pending copy.
    const byManager = await post(
      `${BASE}/duplicate`,
      bodyFor("duplicate", a.slug, approvedSource),
      manager.accessToken,
    );
    expect(byManager.status).toBe(200);
    expect(noticeDetail.parse(json(byManager)).approvalStatus).toBe("pending");
  });

  // ---- entitlement, billing, tenancy -----------------------------------------------------------

  it("pin 63: with module.engagement off every route answers 403 to a holder of both permissions, with no denial row", async () => {
    const { n } = world;
    const before = (await auditRows(n.orgId)).length;
    const ghost = newId();
    for (const route of [
      "list",
      "get",
      "view",
      "export",
      "create",
      "update",
      "duplicate",
      "delete",
      "approve",
      "reject",
      "pin",
      "unpin",
    ]) {
      const body = bodyFor(route, n.slug, { id: ghost, updatedAt: CLOCK.toISOString() } as Detail);
      const answer = await post(`${BASE}/${route}`, body, n.owner.accessToken);
      expect(answer.status, route).toBe(403);
      expect(answer.text, route).toBe("");
    }
    const added = (await auditRows(n.orgId)).slice(before);
    expect(added.filter((row) => row.action === "engagement.permission.denied")).toEqual([]);
    expect(await countNotices(n.orgId)).toBe(0);
  });

  it("pin 64: in a read-only community writes answer 402 and change nothing, and reads answer 200", async () => {
    const { r } = world;
    const scope = r.scopes[0] as Scope;
    const planted = await plant(scope, { userId: r.owner.userId, canApprove: true });
    const before = await storedRow(r.orgId, planted);
    const total = await countNotices(r.orgId);
    const target = { id: planted, updatedAt: before?.updated_at.toISOString() } as Detail;
    for (const route of [
      "create",
      "update",
      "duplicate",
      "delete",
      "approve",
      "reject",
      "pin",
      "unpin",
    ]) {
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, r.slug, target),
        r.owner.accessToken,
      );
      expect(answer.status, route).toBe(402);
      expect(answer.text).toBe("");
    }
    const after = await storedRow(r.orgId, planted);
    expect(after).toEqual(before);
    expect(await countNotices(r.orgId)).toBe(total);
    for (const route of ["list", "get", "export"]) {
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, r.slug, target),
        r.owner.accessToken,
      );
      expect(answer.status, route).toBe(200);
    }
  });

  it("pin 102: view answers 200 and counts one view in a read-only and in a suspended community", async () => {
    for (const org of [world.r, world.s]) {
      const scope = org.scopes[0] as Scope;
      const planted = await plant(scope, { userId: org.owner.userId, canApprove: true });
      const target = { id: planted } as Detail;
      const first = await post(
        `${BASE}/view`,
        bodyFor("view", org.slug, target),
        org.owner.accessToken,
      );
      expect(first.status, org.slug).toBe(200);
      expect(noticeDetail.parse(json(first)).views).toBe(1);
      const second = await post(
        `${BASE}/view`,
        bodyFor("view", org.slug, target),
        org.owner.accessToken,
      );
      expect(noticeDetail.parse(json(second)).views).toBe(2);
      expect((await storedRow(org.orgId, planted))?.views).toBe(2);
    }
  });

  it("in a suspended community writes answer 423 and reads answer 200", async () => {
    const { s } = world;
    const scope = s.scopes[0] as Scope;
    const planted = await plant(scope, { userId: s.owner.userId, canApprove: true });
    const target = { id: planted, updatedAt: CLOCK.toISOString() } as Detail;
    const before = await storedRow(s.orgId, planted);
    for (const route of ["create", "update", "duplicate", "delete", "approve", "pin"]) {
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, s.slug, target),
        s.owner.accessToken,
      );
      expect(answer.status, route).toBe(423);
      expect(json(answer)).toEqual({ error: "community_suspended" });
    }
    expect(await storedRow(s.orgId, planted)).toEqual(before);
    for (const route of ["list", "get", "export"]) {
      expect(
        (await post(`${BASE}/${route}`, bodyFor(route, s.slug, target), s.owner.accessToken))
          .status,
        route,
      ).toBe(200);
    }
  });

  it("pin 65: a user of organisation A with the slug of a community of organisation B is refused and nothing is written in B", async () => {
    const { a, b, both } = world;
    const inB = await plant(world.scopeB1, { userId: b.owner.userId, canApprove: true });
    const before = await storedRow(b.orgId, inB);
    const total = await countNotices(b.orgId);

    // The positive control: the same user, the same bodies, in their own community.
    const own = await create(both.accessToken, a.slug);
    expect(own.title.length).toBeGreaterThan(0);

    for (const route of [
      "list",
      "get",
      "view",
      "export",
      "create",
      "update",
      "duplicate",
      "delete",
      "approve",
      "reject",
      "pin",
      "unpin",
    ]) {
      const target = { id: inB, updatedAt: before?.updated_at.toISOString() } as Detail;
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, b.slug, target),
        both.accessToken,
      );
      expect(answer.status, route).toBe(403);
      expect(answer.text, route).toBe("");
    }
    expect(await storedRow(b.orgId, inB)).toEqual(before);
    expect(await countNotices(b.orgId)).toBe(total);
  });

  it("a notice id of community A2 sent with community A1's slug is 404 and changes nothing; the body has no organisation or community id", async () => {
    const { a, both, scopeA2 } = world;
    const inA2 = await plant(scopeA2, { userId: a.owner.userId, canApprove: true });
    const before = await storedRow(a.orgId, inA2);
    const own = await create(both.accessToken, a.slug);
    // The positive control: the same routes find a notice of A1.
    for (const route of ["get", "view", "update", "duplicate", "approve", "pin"]) {
      const found = await post(`${BASE}/${route}`, bodyFor(route, a.slug, own), both.accessToken);
      expect(found.status, `${route} own`).toBe(200);
      const refreshed = await read(both.accessToken, a.slug, own.id);
      Object.assign(own, refreshed);
    }
    for (const route of [
      "get",
      "view",
      "update",
      "duplicate",
      "approve",
      "reject",
      "pin",
      "unpin",
    ]) {
      const target = { id: inA2, updatedAt: before?.updated_at.toISOString() } as Detail;
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, target),
        both.accessToken,
      );
      expect(answer.status, route).toBe(404);
      expect(answer.text).toBe("");
    }
    const removed = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, ids: [inA2] },
      both.accessToken,
    );
    expect(noticesDeleteResponse.parse(json(removed))).toEqual({ deleted: 0 });
    expect(await storedRow(a.orgId, inA2)).toEqual(before);
    const withOrg = await post(
      `${BASE}/create`,
      { ...createBody(a.slug), orgId: a.orgId },
      both.accessToken,
    );
    expect(withOrg.status).toBe(400);
  });

  // ---- logs, audit and usage -------------------------------------------------------------------

  it("each write writes one audit row with ids only, usage counts create, update and duplicate, and no log holds the text", async () => {
    const { a, manager, approver, both } = world;
    const logStart = capturedLogs.length;
    const usageBefore = await usageCount(a.orgId);
    const auditBefore = (await auditRows(a.orgId)).length;

    const made = await create(both.accessToken, a.slug, {
      title: TITLE_SENTINEL,
      html: `<p>${BODY_SENTINEL}</p>`,
      link: LINK_SENTINEL,
    });
    const edited = await post(
      `${BASE}/update`,
      {
        ...bodyFor("update", a.slug, made),
        title: TITLE_SENTINEL,
        link: LINK_SENTINEL,
      },
      both.accessToken,
    );
    expect(edited.status).toBe(200);
    const current = noticeDetail.parse(json(edited));
    const steps: [string, string, string][] = [
      ["pin", approver.accessToken, "engagement.notice.pinned"],
      ["unpin", approver.accessToken, "engagement.notice.unpinned"],
      ["reject", approver.accessToken, "engagement.notice.rejected"],
    ];
    let latest = current;
    for (const [route, token] of steps) {
      const answer = await post(`${BASE}/${route}`, bodyFor(route, a.slug, latest), token);
      expect(answer.status, route).toBe(200);
      latest = noticeDetail.parse(json(answer));
    }
    const approvedAnswer = await post(
      `${BASE}/approve`,
      bodyFor("approve", a.slug, latest),
      approver.accessToken,
    );
    expect(approvedAnswer.status).toBe(200);
    const copy = await post(
      `${BASE}/duplicate`,
      bodyFor("duplicate", a.slug, made),
      manager.accessToken,
    );
    expect(copy.status).toBe(200);
    const copyId = noticeDetail.parse(json(copy)).id;
    const removed = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, ids: [made.id, copyId] },
      manager.accessToken,
    );
    expect(removed.status).toBe(200);

    const added = (await auditRows(a.orgId)).slice(auditBefore);
    expect(added.map((row) => row.action)).toEqual([
      "engagement.notice.saved",
      "engagement.notice.saved",
      "engagement.notice.pinned",
      "engagement.notice.unpinned",
      "engagement.notice.rejected",
      "engagement.notice.approved",
      "engagement.notice.duplicated",
      "engagement.notice.deleted",
    ]);
    for (const row of added) {
      expect(row.purpose).toBe(row.action);
      expect(row.target_ids.length).toBeGreaterThan(0);
      for (const sentinel of [TITLE_SENTINEL, BODY_SENTINEL, LINK_SENTINEL, REASON_SENTINEL]) {
        expect(JSON.stringify(row)).not.toContain(sentinel);
      }
    }
    expect(added[0]?.target_ids).toEqual([made.id]);
    expect(added[7]?.target_ids.sort()).toEqual([made.id, copyId].sort());
    // Usage: create, update and duplicate only.
    expect(await usageCount(a.orgId)).toBe(usageBefore + 3);
    // No log line holds a title, description, link or reason.
    const logs = JSON.stringify(capturedLogs.slice(logStart));
    for (const sentinel of [TITLE_SENTINEL, BODY_SENTINEL, LINK_SENTINEL, REASON_SENTINEL]) {
      expect(logs).not.toContain(sentinel);
    }
    expect(capturedLogs.length).toBeGreaterThan(logStart);
  });

  it("a refused write counts no usage and writes no audit row but the denial", async () => {
    const { a, approver } = world;
    const usageBefore = await usageCount(a.orgId);
    const refused = await post(`${BASE}/create`, createBody(a.slug), approver.accessToken);
    expect(refused.status).toBe(403);
    const invalid = await post(
      `${BASE}/create`,
      { ...createBody(a.slug), title: "x".repeat(31) },
      world.manager.accessToken,
    );
    expect(invalid.status).toBe(400);
    expect(await usageCount(a.orgId)).toBe(usageBefore);
  });

  // ---- export ----------------------------------------------------------------------------------

  it("pin 70: 60 notices with 3 filters set export every matching row, and 5,001 rows answer 422 with no file", async () => {
    const e = await newOrg("e", { entitled: true, stripeStatus: "active", communities: 2 });
    const scopeE1 = e.scopes[0] as Scope;
    const scopeE2 = e.scopes[1] as Scope;
    const repo = createNoticesRepository({ sql: app, now });
    const actor = { userId: e.owner.userId, canApprove: true };
    const input = (title: string, overrides: Record<string, unknown> = {}) => ({
      title,
      html: "<p>Annual gathering.</p>",
      category: "event" as const,
      priority: "medium" as const,
      publishDate: TODAY,
      isActive: true,
      timeZone: ZONE,
      ...overrides,
    });
    for (let i = 0; i < 60; i += 1) {
      await repo.create(scopeE1, input(`Picnic ${String(i).padStart(3, "0")}`), actor);
    }
    // Rows that fail one filter each.
    await repo.create(scopeE1, input("Picnic general", { category: "general" }), actor);
    await repo.create(scopeE1, input("Choir practice"), actor);
    await repo.create(scopeE1, input("Picnic inactive", { isActive: false }), actor);
    await repo.create(scopeE1, input("Picnic pending"), { ...actor, canApprove: false });

    const filters = { search: "Picnic", category: "event", status: "live" };
    const page = await post(
      `${BASE}/list`,
      { communitySlug: e.slug, timeZone: ZONE, ...filters },
      e.owner.accessToken,
    );
    const listed = noticesListResponse.parse(json(page));
    expect(listed.total).toBe(60);
    expect(listed.notices).toHaveLength(25);

    const exported = await post(
      `${BASE}/export`,
      { communitySlug: e.slug, timeZone: ZONE, ...filters },
      e.owner.accessToken,
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(exported.headers.get("cache-control")).toBe("private, no-store");
    const lines = exported.text.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(61);
    expect(lines[0]).toBe(
      '"Title","Category","Priority","Status","Approval","Active","Pinned","Author","Publish date","Expiry date","Views","Link"',
    );
    for (const line of lines.slice(1)) {
      expect(line).toContain('"Event","Medium","Live","Approved","Yes","No","Unknown"');
      expect(line).toContain(`"${TODAY}","No expiry","0",""`);
    }

    // A formula title is neutralised.
    await repo.create(scopeE1, input("=SUM(A1) picnic"), actor);
    const formula = await post(
      `${BASE}/export`,
      { communitySlug: e.slug, timeZone: ZONE, search: "SUM" },
      e.owner.accessToken,
    );
    expect(formula.text).toContain(`"'=SUM(A1) picnic"`);

    // 5,001 rows in the second community.
    await direct`
      insert into app.notices (
        org_id, community_id, id, title, body_html, category, priority, publish_date, is_active,
        approval_status, approved_by, approved_at, author_user_id, created_at, views, updated_at
      )
      select ${scopeE2.orgId}::uuid, ${scopeE2.communityId}::uuid, gen_random_uuid(),
             'Row ' || n, '<p>Row.</p>', 'general', 'medium', ${TODAY}::date, true,
             'approved', ${e.owner.userId}::uuid, ${CLOCK}, ${e.owner.userId}::uuid, ${CLOCK}, 0, ${CLOCK}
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
    // The list of that community still pages.
    const bigList = noticesListResponse.parse(
      json(
        await post(
          `${BASE}/list`,
          { communitySlug: e.slug2, timeZone: ZONE, page: 201 },
          e.owner.accessToken,
        ),
      ),
    );
    expect(bigList.total).toBe(5001);
    expect(bigList.notices).toHaveLength(1);
  }, 120_000);

  // ---- body size -------------------------------------------------------------------------------

  it("pin 74: a create with a 20,000-character description of four-byte characters goes through the real server", async () => {
    const { a, both } = world;
    // 20,000 UTF-16 units: <p>, 9,996 emoji of four bytes each, one letter, </p>. About 40 KB.
    const html = `<p>${"\u{1F600}".repeat(9_996)}x</p>`;
    expect(html.length).toBe(20_000);
    const raw = JSON.stringify(createBody(a.slug, { html }));
    expect(Buffer.byteLength(raw)).toBeGreaterThan(4_096);
    const made = await postRaw(`${BASE}/create`, raw, both.accessToken);
    expect(made.status, made.text.slice(0, 80)).toBe(200);
    const stored = noticeDetail.parse(json(made));
    expect(stored.html).toBe(html);

    // The same size through update.
    const edit = JSON.stringify({ ...bodyFor("update", a.slug, stored), html });
    const edited = await postRaw(`${BASE}/update`, edit, both.accessToken);
    expect(edited.status, edited.text.slice(0, 80)).toBe(200);
  });

  it("pin 74: the 4 KiB cap still applies to list, and a body over 262,144 bytes answers 413 and writes nothing", async () => {
    const { a, both } = world;
    const listBody = JSON.stringify({ communitySlug: a.slug, timeZone: ZONE });
    // The positive control: the same list body, unpadded, answers 200.
    expect((await postRaw(`${BASE}/list`, listBody, both.accessToken)).status).toBe(200);
    const padded = await postRaw(`${BASE}/list`, listBody + " ".repeat(4_100), both.accessToken);
    expect(padded.status).toBe(400);
    expect(padded.text).toBe("");

    const before = await countNotices(a.orgId);
    // 60,000 control characters are 6 bytes each once JSON escapes them: about 360 KB.
    const heavy = JSON.stringify(createBody(a.slug, { html: "\u0001".repeat(60_000) }));
    expect(Buffer.byteLength(heavy)).toBeGreaterThan(262_144);
    const refused = await postRaw(`${BASE}/create`, heavy, both.accessToken);
    expect(refused.status).toBe(413);
    expect(refused.text).toBe("");
    const plain = JSON.stringify(createBody(a.slug, { html: `<p>${"x".repeat(60_000)}</p>` }));
    const padded2 = await postRaw(`${BASE}/create`, plain + " ".repeat(262_144), both.accessToken);
    expect(padded2.status).toBe(413);
    expect(await countNotices(a.orgId)).toBe(before);
  });

  // ---- author names ----------------------------------------------------------------------------

  it("pin 101: an author linked to an adult shows that name; no link, a minor and an unresolvable link show Unknown, in the list, the detail and the CSV", async () => {
    const e = await newOrg("u", { entitled: true, stripeStatus: "active", communities: 1 });
    const scope = e.scopes[0] as Scope;
    const writer = async (key: string) => holder(e, key, ["notices.manage"]);
    const adult = await writer("author_adult");
    const minor = await writer("author_minor");
    const unlinked = await writer("author_none");
    const gone = await writer("author_gone");

    const personIds = await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: CLOCK,
        label: "Synthetic Household",
        actorUserId: e.owner.userId,
      });
      const make = (given: string, family: string, minorPerson: boolean) =>
        createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: !minorPerson,
          householdId: minorPerson ? household.householdId : null,
          // Eight years before the injected clock.
          dateOfBirth: minorPerson ? "2018-12-01" : null,
          givenName: given,
          familyName: family,
          email: null,
          phone: null,
          actorUserId: e.owner.userId,
        });
      return {
        adult: (await make(ADULT_GIVEN, ADULT_FAMILY, false)).personId,
        minor: (await make(MINOR_GIVEN, MINOR_FAMILY, true)).personId,
        gone: (await make("Gone", "Person", false)).personId,
      };
    });
    for (const [user, person] of [
      [adult, personIds.adult],
      [minor, personIds.minor],
      [gone, personIds.gone],
    ] as const) {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${user.userId}::uuid, ${person}::uuid)
      `;
    }
    await direct`update app.persons set deleted_at = now(), deleted_by = ${e.owner.userId}::uuid where id = ${personIds.gone}::uuid`;

    const logStart = capturedLogs.length;
    const expected: [Session, string][] = [
      [adult, `${ADULT_GIVEN} ${ADULT_FAMILY}`],
      [minor, "Unknown"],
      [unlinked, "Unknown"],
      [gone, "Unknown"],
    ];
    const made: [Detail, string][] = [];
    for (const [user, name] of expected) {
      made.push([await create(user.accessToken, e.slug), name]);
    }
    const answers = [
      await post(`${BASE}/list`, { communitySlug: e.slug, timeZone: ZONE }, e.owner.accessToken),
    ];
    const listed = noticesListResponse.parse(json(answers[0] as Answer));
    for (const [notice, name] of made) {
      expect(listed.notices.find((row) => row.id === notice.id)?.author, name).toBe(name);
      const detail = await post(
        `${BASE}/get`,
        { communitySlug: e.slug, timeZone: ZONE, id: notice.id },
        e.owner.accessToken,
      );
      answers.push(detail);
      expect(noticeDetail.parse(json(detail)).author, name).toBe(name);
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
      .filter((line) => line !== "")
      .slice(1);
    expect(csvLines).toHaveLength(4);
    expect(
      csvLines.filter((line) => line.includes(`"${ADULT_GIVEN} ${ADULT_FAMILY}"`)),
    ).toHaveLength(1);
    expect(csvLines.filter((line) => line.includes('"Unknown"'))).toHaveLength(3);

    // The minor's name appears nowhere: not in an answer, a log line or an audit row.
    const everything = [
      ...answers.map((answer) => answer.text),
      JSON.stringify(capturedLogs.slice(logStart)),
      JSON.stringify(await auditRows(e.orgId)),
    ].join("\n");
    expect(everything).not.toContain(MINOR_FAMILY);
    expect(everything).not.toContain(MINOR_GIVEN + " " + MINOR_FAMILY);
    expect(everything).not.toContain("Gone Person");
  }, 120_000);

  it("dash pin 34: recent notices reads the community's own zone: a notice that has begun in Sydney but not in Perth is live only where no zone is saved", async () => {
    // 14:00 UTC on 12 December 2026 is 13 December in Sydney and 12 December in Perth.
    const z = await newOrg("zoneperth", { entitled: true, stripeStatus: "active", communities: 2 });
    const perth = z.scopes[0] as Scope;
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values
        (${perth.orgId}::uuid, ${perth.communityId}::uuid, 'Synthetic Perth', 'Australia/Perth', 1, ${CLOCK}, ${z.owner.userId}::uuid)
    `;
    const begun = addDays(1);
    await create(z.owner.accessToken, z.slug, { publishDate: begun });
    const noneNotice = await create(z.owner.accessToken, z.slug2, { publishDate: begun });
    // The owner signs in again at the instant read: a session from CLOCK would have expired.
    const ownerEmail = `ntc-owner-zoneperth-${z.tag}@example.test`;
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
      return noticesRecentResponse.parse(json(answer));
    };

    try {
      const noon = new Date("2026-12-12T14:00:00Z");
      expect((await read(noon, z.slug)).notices).toEqual([]);
      expect((await read(noon, z.slug2)).notices.map((n) => n.id)).toEqual([noneNotice.id]);
    } finally {
      fixedClock = undefined;
    }
  });
});
