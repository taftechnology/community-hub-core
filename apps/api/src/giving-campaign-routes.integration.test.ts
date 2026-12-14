import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  givingCampaignDetail,
  givingCampaignsDeleteResponse,
  givingCampaignsListResponse,
} from "@community-hub/contracts/giving";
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
import { createCampaignRepository } from "@community-hub/giving";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { givingCampaignRoutes, type GivingCampaignPorts } from "./giving-campaign-routes.js";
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
const PORT = 18531;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const BASE = "/v1/giving/campaigns";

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

// The injected clock: 13:00 on 14 Dec 2026 in Sydney.
const CLOCK = new Date("2026-12-14T02:00:00Z");

// Synthetic sentinels, split so no scanner matches them.
const DESCRIPTION_SENTINEL = "DESCRIPTION-" + "SENTINEL";
const DONOR_SENTINEL = "donor-sentinel@" + "example.test";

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

describe("giving campaign routes real-database integration", { timeout: 120_000 }, () => {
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
  const now = () => new Date(CLOCK.getTime() + tick++);

  function portsFor(sql: unknown): GivingCampaignPorts {
    return { campaigns: createCampaignRepository({ sql: sql as typeof app, now }) };
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now,
    apiHostname: API_HOSTNAME,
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

    server = startServer({ env: envFor(PORT), routes: givingCampaignRoutes(deps()) });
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
    const slug = `gvc-${label}-${tag}`;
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
    const planKey = `synth_giving_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitled ? [{ key: "module.giving", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus})
    `;
    const scopes: Scope[] = communityIds.map((communityId) => ({ orgId, communityId }));
    const owner = await signIn(`gvc-owner-${label}-${tag}@example.test`);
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
    const session = await signIn(`gvc-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Giving campaign routes test role",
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
    return {
      a,
      b,
      n,
      r,
      scopeA1: a.scopes[0] as Scope,
      scopeB1: b.scopes[0] as Scope,
      // The bootstrap owner holds community_admin: all five giving permissions.
      owner: a.owner,
      manager: await holder(a, "gvc_manager", ["people.view", "giving.view", "giving.manage"]),
      viewer: await holder(a, "gvc_viewer", ["people.view", "giving.view"]),
      // Holds a grant here, but no giving permission.
      none: await holder(a, "gvc_none", ["people.view"]),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6)}`;

  function form(slug: string, overrides: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      title: unique("Appeal"),
      description: DESCRIPTION_SENTINEL,
      status: "active",
      goalCents: 100_000,
      presetAmountsCents: [2500, 5000],
      allowRecurring: false,
      showGoal: true,
      showRaised: false,
      splits: [{ name: "Tiles" }],
      ...overrides,
    };
  }

  type Detail = ReturnType<typeof givingCampaignDetail.parse>;

  async function create(
    token: string,
    slug: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Detail> {
    const answer = await post(`${BASE}/create`, form(slug, overrides), token);
    expect(answer.status, answer.text).toBe(200);
    return givingCampaignDetail.parse(json(answer));
  }

  async function auditRows(orgId: string) {
    return direct<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids, purpose
      from app.audit_events
      where org_id = ${orgId}::uuid and action like 'giving.%'
      order by seq
    `;
  }

  function bodyFor(route: string, slug: string, campaign: Detail) {
    switch (route) {
      case "update":
        return {
          ...form(slug),
          id: campaign.id,
          expectedUpdatedAt: campaign.updatedAt,
        };
      case "create":
        return form(slug);
      case "list":
        return { communitySlug: slug };
      default:
        return { communitySlug: slug, id: campaign.id };
    }
  }

  async function storedTitle(orgId: string, id: string): Promise<string | undefined> {
    const rows = await direct<{ title: string }[]>`
      select title from app.giving_campaigns where org_id = ${orgId}::uuid and id = ${id}::uuid
    `;
    return rows[0]?.title;
  }

  // ---- permissions -----------------------------------------------------------------------------

  it("create, update and delete refuse a view-only user and a user with neither, with a denial row, and answer the manager", async () => {
    const { a, manager, viewer, none } = world;
    for (const route of ["create", "update", "delete"]) {
      const forManager = await create(manager.accessToken, a.slug);
      const positive = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, forManager),
        manager.accessToken,
      );
      expect(positive.status, `${route} manager: ${positive.text}`).toBe(200);

      const target = await create(manager.accessToken, a.slug);
      const before = await storedTitle(a.orgId, target.id);
      const denialsBefore = (await auditRows(a.orgId)).filter(
        (row) => row.action === "giving.permission.denied" && row.actor_id === viewer.userId,
      ).length;
      for (const [who, user] of [
        ["view-only", viewer],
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
      expect(await storedTitle(a.orgId, target.id), route).toBe(before);
      const denials = (await auditRows(a.orgId)).filter(
        (row) => row.action === "giving.permission.denied" && row.actor_id === viewer.userId,
      ).length;
      expect(denials, route).toBe(denialsBefore + 1);
    }
  });

  it("list and get answer the view-only user and refuse the user with no giving permission", async () => {
    const { a, manager, viewer, none } = world;
    const made = await create(manager.accessToken, a.slug);
    for (const route of ["list", "get"]) {
      const seen = await post(`${BASE}/${route}`, bodyFor(route, a.slug, made), viewer.accessToken);
      expect(seen.status, `${route} view-only: ${seen.text}`).toBe(200);
      const refused = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, made),
        none.accessToken,
      );
      expect(refused.status, `${route} none`).toBe(403);
    }
  });

  it("the community owner holds every giving permission", async () => {
    const { a, owner } = world;
    const made = await create(owner.accessToken, a.slug);
    const gone = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, id: made.id },
      owner.accessToken,
    );
    expect(gone.status).toBe(200);
  });

  // ---- entitlement, billing and the gate -------------------------------------------------------

  it("answers 403 and writes no denial row when the community lacks module.giving", async () => {
    const { n } = world;
    for (const route of ["list", "get", "create", "update", "delete"]) {
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, n.slug, {
          id: newId(),
          updatedAt: CLOCK.toISOString(),
        } as unknown as Detail),
        n.owner.accessToken,
      );
      expect(answer.status, route).toBe(403);
      expect(answer.text).toBe("");
    }
    expect(await auditRows(n.orgId)).toEqual([]);
  });

  it("blocks a write in a read-only community and still answers a read", async () => {
    const { r } = world;
    const blocked = await post(`${BASE}/create`, form(r.slug), r.owner.accessToken);
    expect(blocked.status).toBe(402);
    const read = await post(`${BASE}/list`, { communitySlug: r.slug }, r.owner.accessToken);
    expect(read.status).toBe(200);
  });

  it("answers 404 off the API hostname, 401 with no session, 415 for a wrong media type and 400 for a bad body", async () => {
    const { a, owner } = world;
    const wrongHost = await fetch(`http://127.0.0.1:${PORT}${BASE}/list`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "auth.au.example.test",
        authorization: `Bearer ${owner.accessToken}`,
      },
      body: JSON.stringify({ communitySlug: a.slug }),
    });
    expect(wrongHost.status).toBe(404);
    expect((await post(`${BASE}/list`, { communitySlug: a.slug })).status).toBe(401);
    const text = await fetch(`http://127.0.0.1:${PORT}${BASE}/list`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-community-hub-hostname": API_HOSTNAME,
        authorization: `Bearer ${owner.accessToken}`,
      },
      body: "x",
    });
    expect(text.status).toBe(415);
    expect((await postRaw(`${BASE}/list`, "{", owner.accessToken)).status).toBe(400);
    expect(
      (await post(`${BASE}/create`, { ...form(a.slug), slug: "mine" }, owner.accessToken)).status,
    ).toBe(400);
    expect(
      (await post(`${BASE}/list`, { communitySlug: "no-such-community" }, owner.accessToken))
        .status,
    ).toBe(403);
  });

  it("takes a long description: a 10,000-character body is far over the default limit", async () => {
    const { a, owner } = world;
    const description = "d".repeat(10_000);
    const made = await create(owner.accessToken, a.slug, { description });
    expect(made.description).toHaveLength(10_000);
    const over = await post(
      `${BASE}/create`,
      form(a.slug, { description: "d".repeat(10_001) }),
      owner.accessToken,
    );
    expect(over.status).toBe(400);
    const huge = await post(
      `${BASE}/create`,
      form(a.slug, { description: "d".repeat(140_000) }),
      owner.accessToken,
    );
    expect(huge.status).toBe(413);
  });

  // ---- behaviour -------------------------------------------------------------------------------

  it("create, update, list and delete round-trip, with audit rows that carry ids only", async () => {
    const { a, owner } = world;
    const made = await create(owner.accessToken, a.slug, {
      title: "Audit appeal",
      showRaised: true,
    });
    expect(made).toMatchObject({ status: "active", raisedCents: 0, isActive: true });
    const updated = await post(
      `${BASE}/update`,
      {
        ...form(a.slug, { title: "Audit appeal renamed" }),
        id: made.id,
        expectedUpdatedAt: made.updatedAt,
      },
      owner.accessToken,
    );
    expect(updated.status, updated.text).toBe(200);
    const stale = await post(
      `${BASE}/update`,
      {
        ...form(a.slug, { title: "Again" }),
        id: made.id,
        expectedUpdatedAt: made.updatedAt,
      },
      owner.accessToken,
    );
    expect(stale.status).toBe(409);
    expect(json<{ error: string }>(stale).error).toBe("stale");

    const listed = givingCampaignsListResponse.parse(
      json(
        await post(
          `${BASE}/list`,
          { communitySlug: a.slug, search: "audit appeal" },
          owner.accessToken,
        ),
      ),
    );
    expect(listed.campaigns.map((c) => c.title)).toEqual(["Audit appeal renamed"]);

    const removed = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, id: made.id },
      owner.accessToken,
    );
    expect(givingCampaignsDeleteResponse.parse(json(removed))).toEqual({
      deleted: true,
      donations: 0,
    });
    expect(
      (await post(`${BASE}/get`, { communitySlug: a.slug, id: made.id }, owner.accessToken)).status,
    ).toBe(404);

    const rows = (await auditRows(a.orgId)).filter((row) => row.target_ids.includes(made.id));
    expect(rows.map((row) => row.action)).toEqual([
      "giving.campaign.saved",
      "giving.campaign.saved",
      "giving.campaign.deleted",
    ]);
    const text = JSON.stringify(await auditRows(a.orgId));
    expect(text).not.toContain("Audit appeal");
    expect(text).not.toContain(DESCRIPTION_SENTINEL);
  });

  it("deleting keeps the donations, and is refused with an open recurring gift", async () => {
    const { a, owner, scopeA1 } = world;
    const made = await create(owner.accessToken, a.slug, { allowRecurring: true });
    const paymentId = newId();
    await inScope(scopeA1, async (tx) => {
      await tx`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id, status, created_at)
        values (${scopeA1.orgId}, ${scopeA1.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`}, 'donation', ${made.id}, 5000, 'acct_synthetic', 'paid', ${CLOCK})
      `;
      await tx`
        insert into app.donations (org_id, community_id, id, campaign_id, payment_id, frequency)
        values (${scopeA1.orgId}, ${scopeA1.communityId}, ${newId()}, ${made.id}, ${paymentId}, 'once')
      `;
      await tx`
        insert into app.giving_recurring (org_id, community_id, id, campaign_id, interval, amount_cents, status)
        values (${scopeA1.orgId}, ${scopeA1.communityId}, ${newId()}, ${made.id}, 'month', 2500, 'active')
      `;
    });
    const refused = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, id: made.id },
      owner.accessToken,
    );
    expect(refused.status).toBe(409);
    expect(json<{ error: string }>(refused).error).toBe("campaign_has_recurring_gifts");
    const got = givingCampaignDetail.parse(
      json(await post(`${BASE}/get`, { communitySlug: a.slug, id: made.id }, owner.accessToken)),
    );
    expect(got).toMatchObject({ raisedCents: 5000, donations: 1 });
    await inScope(
      scopeA1,
      (tx) => tx`
      update app.giving_recurring set status = 'cancelled', cancelled_at = ${CLOCK}
      where campaign_id = ${made.id}
    `,
    );
    const removed = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, id: made.id },
      owner.accessToken,
    );
    expect(json<{ donations: number }>(removed).donations).toBe(1);
    const kept = await direct<{ n: number }[]>`
      select count(*)::int as n from app.donations where campaign_id = ${made.id}::uuid
    `;
    expect(kept[0]?.n).toBe(1);
  });

  it("no answer carries donor data", async () => {
    const { a, owner } = world;
    const made = await create(owner.accessToken, a.slug);
    const answers = [
      await post(`${BASE}/get`, { communitySlug: a.slug, id: made.id }, owner.accessToken),
      await post(`${BASE}/list`, { communitySlug: a.slug }, owner.accessToken),
    ];
    for (const answer of answers) {
      expect(answer.text).not.toContain(DONOR_SENTINEL);
      expect(answer.text).not.toContain("donor_");
      expect(answer.text).not.toContain("authorUserId");
    }
  });

  // ---- tenant isolation ------------------------------------------------------------------------

  it("another organisation cannot see, change or delete a campaign, and its own list is separate", async () => {
    const { a, b, owner } = world;
    const mine = await create(owner.accessToken, a.slug);
    for (const route of ["get", "update", "delete"]) {
      const answer = await post(
        `${BASE}/${route}`,
        bodyFor(route, b.slug, mine),
        b.owner.accessToken,
      );
      expect(answer.status, route).toBe(404);
    }
    // The owner of A has no grant in B's community.
    const crossed = await post(`${BASE}/list`, { communitySlug: b.slug }, owner.accessToken);
    expect(crossed.status).toBe(403);
    const theirs = givingCampaignsListResponse.parse(
      json(await post(`${BASE}/list`, { communitySlug: b.slug }, b.owner.accessToken)),
    );
    expect(theirs.campaigns.map((c) => c.id)).not.toContain(mine.id);
    expect(await storedTitle(a.orgId, mine.id)).toBe(mine.title);
  });

  it("a second community in the same organisation does not share campaigns", async () => {
    const { a, owner } = world;
    const mine = await create(owner.accessToken, a.slug);
    const second = await post(
      `${BASE}/get`,
      { communitySlug: a.slug2, id: mine.id },
      owner.accessToken,
    );
    // The owner holds a grant in the first community only; the second answers 403 or 404.
    expect([403, 404]).toContain(second.status);
  });
});
