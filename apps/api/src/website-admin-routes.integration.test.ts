import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import {
  websiteAddressCheckResponse,
  websiteErrorResponse,
  websiteResponse,
} from "@community-hub/contracts/website";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  appendAuditEvent,
  applyProductMigrations,
  newId,
  withAppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  findOrCreateUserByEmail,
  startSupportSession,
  claimSupportHandoff,
} from "@community-hub/identity";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { withRequest } from "@community-hub/kernel";
import { createWebsiteService, type WebsiteService } from "@community-hub/website";
import { FakeProvider } from "@community-hub/website/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { startServer } from "./server.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { websiteAdminRoutes } from "./website-admin-routes.js";
import { checkDueWebsites } from "./website-timer.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const API_HOSTNAME = "au.api.example.test";
const PORT = 18781;
const DIR = path.dirname(fileURLToPath(import.meta.url));
const pem = readFileSync(path.join(DIR, "../certs/rds-ap-southeast-2-bundle.pem"), "utf8");

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};
const loadRuntime = () =>
  JSON.parse(
    readFileSync(path.join(DIR, "../../../packages/db/test/.runtime.json"), "utf8"),
  ) as Runtime;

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

describe("website admin routes (real database, Jellycube in memory)", () => {
  const sessionNow = new Date("2026-11-01T12:00:00Z");
  let clock = sessionNow.getTime();
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let directSql: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  let provider: FakeProvider;
  let service: WebsiteService | undefined;
  const logged: [string, unknown][] = [];

  const sfx = newId().slice(-8);
  const parish = (name: string) => ({ org: newId(), id: newId(), slug: `ws-${name}-${sfx}` });
  const a = parish("a");
  const b = parish("b");
  const noPlan = parish("noplan");
  const readOnly = parish("readonly");
  const suspended = parish("suspended");
  const tokens = new Map<string, string>();
  const userIds: string[] = [];
  let owner = "";

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    run((role === "identity" ? identity : role === "platform" ? platform : app) as never);

  async function signIn(label: string): Promise<{ userId: string; accessToken: string }> {
    const email = `${label}-${newId().slice(-8)}@example.test`;
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, sessionNow);
    userIds.push(session.userId);
    return session;
  }

  async function post(pathName: string, body: unknown, token?: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${String(PORT)}/v1/website/${pathName}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
  }

  async function seedOrg(
    org: string,
    communities: { id: string; slug: string; name?: string }[],
    stripeStatus: string,
  ): Promise<void> {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${org}::uuid, ${`ci-org-${org.slice(-8)}`}, 'au', 'implicit')
      `;
      for (const c of communities) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region, name)
          values (${c.id}::uuid, ${org}::uuid, ${c.slug}, 'au', ${c.name ?? null})
        `;
      }
    });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${org}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, ${stripeStatus})
    `;
  }

  async function ownerOf(org: string, community: string, label: string) {
    const user = await signIn(label);
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, { orgId: org, communityId: community }, (tx) =>
        bootstrapOwner(tx, { now: sessionNow, userId: user.userId, actorUserId: user.userId }),
      ),
    );
    return user;
  }

  /** A person with one built-in role in the first parish. */
  async function withRole(role: string): Promise<string> {
    const person = await signIn(role.replaceAll("_", "-"));
    await directSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${a.org}, true)`;
      await tx`select set_config('app.community_id', ${a.id}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${a.org}, ${person.userId}, 'invitation', now())
        on conflict do nothing
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${newId()}, ${a.org}, ${a.id}, ${person.userId}, ${role})
      `;
    });
    return person.accessToken;
  }

  const auditRows = (org: string) => directSql<
    { action: string; actor_id: string; target_ids: string[] }[]
  >`
    select action, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${org}::uuid and action like 'website.%'
    order by seq
  `;

  beforeAll(async () => {
    const runtime = loadRuntime();
    directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(directSql);
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({
      env: envFor(PORT),
      routes: websiteAdminRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => sessionNow,
        apiHostname: API_HOSTNAME,
        log: (message, fields) => logged.push([message, fields]),
        guardLog: () => undefined,
        get service() {
          return service;
        },
      }),
    });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });

    const planKey = `ws_plan_${sfx}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [{ key: "website.jellycube", limit: null }],
    });
    for (const one of [a, b, noPlan, readOnly, suspended]) {
      await seedOrg(
        one.org,
        [{ id: one.id, slug: one.slug }],
        one === readOnly ? "canceled" : "active",
      );
      if (one !== noPlan) {
        await assignPlan(platform, {
          organisationId: one.org,
          planKey,
          now: new Date("2026-10-01T00:00:00Z"),
        });
      }
      const person = await ownerOf(one.org, one.id, "owner");
      tokens.set(one.slug, person.accessToken);
      if (one === a) {
        owner = person.userId;
      }
    }
    await directSql`
      update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${suspended.id}::uuid
    `;
  }, 60_000);

  beforeEach(async () => {
    await directSql`delete from app.websites`;
    provider = new FakeProvider();
    clock = sessionNow.getTime();
    const event =
      (action: string) =>
      async (
        tx: Parameters<typeof appendAuditEvent>[0],
        scope: { communityId: string },
        { userId }: { userId: string },
      ) => {
        await appendAuditEvent(tx, {
          actorKind: "user",
          actorId: userId,
          action,
          purpose: action,
          targetIds: [scope.communityId],
        });
      };
    service = createWebsiteService({
      transact: (scope, work) => withAppTransaction(app, scope, work),
      provider,
      now: () => new Date(clock),
      onCreated: event("website.site.created"),
      onRemoved: event("website.site.removed"),
      log: () => undefined,
    });
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
    if (userIds.length > 0) {
      await directSql`delete from identity.support_handoffs where session_id in (
        select id from identity.sessions where user_id in ${directSql(userIds)}
      )`;
      await directSql`delete from identity.operator_events where user_id in ${directSql(userIds)}`;
      await directSql`delete from identity.operator_grants where user_id in ${directSql(userIds)}`;
      await identity`delete from identity.backup_codes where user_id in ${identity(userIds)}`;
      await identity`delete from identity.totp_credentials where user_id in ${identity(userIds)}`;
      await identity`delete from identity.sessions where user_id in ${identity(userIds)}`;
      await identity`delete from identity.users where id in ${identity(userIds)}`;
    }
    await identity`delete from identity.identity_keys`;
    for (const sql of [directSql, app, platform, identity]) {
      await sql?.end({ timeout: 1 });
    }
  });

  const get = async (slug: string, token = tokens.get(slug)) => {
    const response = await post("get", { communitySlug: slug }, token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return websiteResponse.parse(await response.json());
  };
  const createIn = (slug: string, label = "st-anne", token = tokens.get(slug)) =>
    post("create", { communitySlug: slug, label }, token);
  const errorOf = async (response: Response) => ({
    status: response.status,
    ...websiteErrorResponse.parse(await response.json()),
  });

  async function supportToken(): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-${newId().slice(-8)}@ops.example.test`,
    });
    userIds.push(userId);
    await directSql`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(sessionNow.getTime() - 2 * 3_600_000).toISOString()}::timestamptz,
        ${new Date(sessionNow.getTime() - 3_600_000).toISOString()}::timestamptz,
        ${new Date(sessionNow.getTime() - 3_600_000).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSession(identity, kms, KEY_ARN, {
      userId,
      now: sessionNow,
      kind: "operator",
      absoluteExpiresAt: new Date(sessionNow.getTime() + 8 * 3_600_000),
    });
    const fam = await directSql<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: fam[0]!.refresh_family,
      operatorUserId: userId,
      orgId: a.org,
      communityId: a.id,
      now: sessionNow,
    });
    const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: sessionNow,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return claimed.accessToken;
  }

  it("creates a website, shows its progress, and removes it", async () => {
    expect(await get(a.slug)).toMatchObject({ state: "none", suggestedLabel: a.slug });

    const made = await createIn(a.slug);
    expect(made.status).toBe(200);
    expect(websiteResponse.parse(await made.json())).toMatchObject({
      state: "building",
      address: "https://st-anne.example.test",
      reachable: true,
    });

    provider.of(a.id).percent = 40;
    clock += 3_000;
    expect(await get(a.slug)).toMatchObject({ percent: 40, stage: "Building the pages" });
    provider.become(a.id, { state: "ready" });
    clock += 3_000;
    expect(await get(a.slug)).toMatchObject({ state: "ready", publishedAt: null });

    const removed = await post("remove", { communitySlug: a.slug }, tokens.get(a.slug));
    expect(websiteResponse.parse(await removed.json())).toMatchObject({ state: "none" });

    expect((await auditRows(a.org)).map((row) => ({ ...row }))).toEqual(
      ["website.site.created", "website.site.removed"].map((action) => ({
        action,
        actor_id: owner,
        target_ids: [a.id],
      })),
    );
  });

  it("answers with free addresses when one is taken, and leaves nothing behind", async () => {
    provider.taken.add("st-anne");
    const check = await post(
      "address/check",
      { communitySlug: a.slug, label: "st-anne" },
      tokens.get(a.slug),
    );
    expect(websiteAddressCheckResponse.parse(await check.json())).toEqual({
      available: false,
      reason: "taken",
      suggestions: ["st-anne-1"],
    });
    expect(await errorOf(await createIn(a.slug))).toEqual({
      status: 409,
      code: "address_taken",
      suggestions: ["st-anne-1"],
    });
    expect(await get(a.slug)).toMatchObject({ state: "none" });
  });

  it("answers each refusal by its name", async () => {
    expect(await errorOf(await createIn(a.slug, "St Anne"))).toMatchObject({
      status: 400,
      code: "address_invalid",
    });
    provider.next.set("create", "limit_reached");
    expect(await errorOf(await createIn(a.slug))).toMatchObject({
      status: 409,
      code: "limit_reached",
    });
    const remove = () => post("remove", { communitySlug: a.slug }, tokens.get(a.slug));
    expect((await remove()).status).toBe(404);
    await createIn(a.slug);
    expect(await errorOf(await remove())).toMatchObject({ status: 409, code: "busy" });
    expect(await errorOf(await createIn(a.slug))).toMatchObject({
      status: 409,
      code: "already_exists",
    });
    provider.become(a.id, { state: "ready", publishedAt: sessionNow });
    clock += 3_000;
    expect(await get(a.slug)).toMatchObject({ publishedAt: sessionNow.toISOString() });
    expect(await errorOf(await remove())).toMatchObject({ status: 409, code: "published" });
  });

  it("makes one website when two admins press Create at once", async () => {
    const answers = await Promise.all([createIn(a.slug), createIn(a.slug, "st-anne-parish")]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    provider.of(a.id);
  });

  it("the timer finishes what was cut off, and records who asked", async () => {
    provider.loseNextCreate = true;
    const lost = websiteResponse.parse(await (await createIn(b.slug)).json());
    expect(lost).toMatchObject({ state: "building", address: null, reachable: false });

    // The list goes by the database's own clock.
    await directSql`update app.websites set checked_at = now() - interval '31 seconds'`;
    clock = Date.now();
    const failures: unknown[] = [];
    await checkDueWebsites({
      checkout: checkout as never,
      refresh: (scope) => (service as WebsiteService).refresh(scope),
      log: (...line) => failures.push(line),
    });
    expect(failures).toEqual([]);
    provider.of(b.id);
    expect(await get(b.slug)).toMatchObject({ state: "building", reachable: true });
    expect(await auditRows(b.org)).toHaveLength(1);
  });

  it("the timer goes on after one website fails", async () => {
    await createIn(a.slug, "st-anne");
    await createIn(b.slug, "st-bede");
    await directSql`update app.websites set checked_at = now() - interval '31 seconds'`;
    const seen: string[] = [];
    const lines: unknown[] = [];
    await checkDueWebsites({
      checkout: checkout as never,
      refresh: (scope) => {
        seen.push(scope.communityId);
        return seen.length === 1 ? Promise.reject(new TypeError("synthetic")) : Promise.resolve();
      },
      log: (...line) => lines.push(line),
    });
    expect(seen.sort()).toEqual([a.id, b.id].sort());
    expect(lines).toEqual([["website_check_failed", { errorClass: "TypeError" }]]);
  });

  it("lets a content editor see the website and change nothing", async () => {
    const editor = await withRole("content_editor");
    await createIn(a.slug);
    expect(await get(a.slug, editor)).toMatchObject({ state: "building" });
    const asked = provider.calls.length;
    for (const [route, body] of [
      ["address/check", { label: "st-anne" }],
      ["create", { label: "st-anne" }],
      ["remove", {}],
    ] as const) {
      const response = await post(route, { communitySlug: a.slug, ...body }, editor);
      expect(response.status, route).toBe(403);
    }
    expect(provider.calls).toHaveLength(asked);
    const denied = (await auditRows(a.org)).filter(
      (row) => row.action === "website.permission.denied",
    );
    expect(denied).toHaveLength(3);
  });

  it("refuses everyone else, on every route", async () => {
    const staff = await withRole("staff");
    const routes = [
      ["get", {}],
      ["address/check", { label: "st-anne" }],
      ["create", { label: "st-anne" }],
      ["remove", {}],
    ] as const;
    for (const [route, body] of routes) {
      const as = (token?: string, slug = a.slug) =>
        post(route, { communitySlug: slug, ...body }, token);
      expect((await as()).status, route).toBe(401);
      expect((await as(staff)).status, route).toBe(403);
      expect((await as(tokens.get(b.slug))).status, route).toBe(403);
      expect((await as(tokens.get(a.slug), "no-such-parish")).status, route).toBe(403);
      const unplanned = await as(tokens.get(noPlan.slug), noPlan.slug);
      expect(unplanned.status, route).toBe(403);
      expect(await unplanned.json()).toEqual({ error: "entitlement_missing" });
    }
    expect(provider.calls).toEqual([]);
  });

  it("answers a support session as if it weren't signed in", async () => {
    const token = await supportToken();
    for (const [route, body] of [
      ["get", {}],
      ["address/check", { label: "st-anne" }],
      ["create", { label: "st-anne" }],
      ["remove", {}],
    ] as const) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST /v1/website/${route}`)).toBe(false);
      const response = await post(route, { communitySlug: a.slug, ...body }, token);
      expect(response.status, route).toBe(401);
    }
    expect(provider.calls).toEqual([]);
  });

  it("writes nothing for a suspended or a read-only community, which can still look", async () => {
    for (const [one, status] of [
      [readOnly, 402],
      [suspended, 423],
    ] as const) {
      expect(await get(one.slug)).toMatchObject({ state: "none" });
      expect((await createIn(one.slug)).status).toBe(status);
      const remove = await post("remove", { communitySlug: one.slug }, tokens.get(one.slug));
      expect(remove.status).toBe(status);
    }
    expect(provider.calls).toEqual([]);
  });

  it("says so where Jellycube isn't connected", async () => {
    service = undefined;
    expect(await get(a.slug)).toMatchObject({ state: "not_set_up" });
    expect(await errorOf(await createIn(a.slug))).toMatchObject({
      status: 503,
      code: "not_set_up",
    });
  });

  it("keeps the address and the community out of its log", () => {
    const text = JSON.stringify(logged);
    expect(logged.length).toBeGreaterThan(20);
    expect(text).not.toContain("st-anne");
    expect(text).not.toContain(a.slug);
    expect(text).not.toContain(a.id);
  });
});
