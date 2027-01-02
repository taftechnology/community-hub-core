import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createEventsRepository } from "@community-hub/engagement";
import { createFilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { eventRoutes } from "./event-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { filesRoutes } from "./files-routes.js";
import type { GateRoute } from "./gate.js";
import { productionRoutes } from "./index.js";
import { SUPPORT_SESSION_ROUTES, SUPPORT_WRITE_PURPOSES } from "./support-actor.js";

// Task 6 of the admin sessions plan: the routes a support session may call, with the caller's actor
// kind in every audit row, the support action row per write, the fixed permission set, and the
// session's one community. Everything runs through productionRoutes, as the second-factor gate does.

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const ZONE = "Australia/Sydney";
const hour = 3_600_000;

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
function roleUrl(runtime: Runtime, role: Role): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const runtimeState = loadRuntime();
const appSql = createPlaintextAppSql(roleUrl(runtimeState, "app"));
const identitySql = createPlaintextIdentitySql(roleUrl(runtimeState, "identity"));
const platformSql = createPlaintextPlatformSql(roleUrl(runtimeState, "platform"));
const directSql = createPlaintextDirectSql(runtimeState.productOnlyUrl);
const localKms = createLocalKmsPort();

vi.mock("./checkout.js", () => ({
  createCheckout:
    () =>
    async <T>(role: Role, run: (sql: unknown) => Promise<T>) => {
      const db = role === "app" ? appSql : role === "identity" ? identitySql : platformSql;
      return run(db);
    },
}));
vi.mock("./kms/aws-kms-adapter.js", () => ({
  createAwsKmsPort: () => localKms,
}));

function buildEnv(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: "18498",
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
      PGPASSWORD_APP: runtimeState.passwords.app,
      PGPASSWORD_IDENTITY: runtimeState.passwords.identity,
      PGPASSWORD_PLATFORM: runtimeState.passwords.platform,
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
      FILES_BUCKET: "synthetic-private-files",
      PUBLIC_FILES_BUCKET: "synthetic-public-files",
      PUBLIC_FILES_BASE_URL: "https://files.example.test",
      PUBLIC_FILES_DISTRIBUTION_ID: "ESYNTHETIC0001",
      ADMIN_ORIGIN: "https://admin.au.example.test",
      BILLING_SECRET_ARN:
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:staging-billing-123456",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("invalid synthetic env");
  }
  return read.env;
}

type Community = { orgId: string; communityId: string; slug: string };

describe("the routes an admin session may call", () => {
  const routes = productionRoutes(buildEnv(), pem);
  const now = new Date();
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let a: Community;
  let b: Community;
  let readOnly: Community;
  let operatorUserId: string;
  let token: string;
  let readOnlyToken: string;
  const created: { event?: { id: string; updatedAt: string } } = {};

  async function seedCommunity(label: string, stripeStatus: string): Promise<Community> {
    const slug = `ss-${label}-${newId().replaceAll("-", "").slice(-8)}`;
    const org = await createImplicitOrganisation(platformSql, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    orgIds.push(org.organisationId);
    const planKey = `ss_plan_${slug.replaceAll("-", "_")}`;
    await upsertPlan(platformSql, {
      key: planKey,
      entitlements: [
        { key: "module.engagement", limit: null },
        { key: "module.giving", limit: null },
        { key: "groups.basic", limit: null },
      ],
    });
    await assignPlan(platformSql, { organisationId: org.organisationId, planKey, now });
    await platformSql`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${org.organisationId}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, ${stripeStatus})
    `;
    return { orgId: org.organisationId, communityId: org.communityId, slug };
  }

  async function supportTokenFor(community: Community): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identitySql, localKms, KEY_ARN, {
      email: `op-${newId().slice(-8)}@ops.example.test`,
    });
    userIds.push(userId);
    await directSql`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(now.getTime() - 2 * hour).toISOString()}::timestamptz,
        ${new Date(now.getTime() - hour).toISOString()}::timestamptz,
        ${new Date(now.getTime() - hour).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSession(identitySql, localKms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * hour),
    });
    const fam = await directSql<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identitySql, localKms, KEY_ARN, {
      operatorFamily: fam[0]!.refresh_family,
      operatorUserId: userId,
      orgId: community.orgId,
      communityId: community.communityId,
      now,
    });
    const claimed = await claimSupportHandoff(identitySql, localKms, KEY_ARN, {
      code: started.handoffCode,
      now,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    if (community === a) {
      operatorUserId = userId;
    }
    return claimed.accessToken;
  }

  function routeFor(pattern: string): GateRoute {
    const route = routes.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`no route ${pattern}`);
    }
    return route;
  }

  async function call(
    pattern: string,
    body: unknown,
    bearer: string,
    hostname = API_HOSTNAME,
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const route = routeFor(pattern);
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${pattern}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": hostname,
              authorization: `Bearer ${bearer}`,
            },
            body: JSON.stringify(body),
          }),
          { billing: route.billing, pattern: route.pattern },
        ),
      ),
    );
    const text = await response.text();
    return { status: response.status, json: text === "" ? null : JSON.parse(text) };
  }

  async function auditFor(
    community: Community,
    where: string,
  ): Promise<{ action: string; actor_kind: string; actor_id: string; purpose: string }[]> {
    return directSql.unsafe(
      `select action, actor_kind, actor_id::text as actor_id, purpose from app.audit_events
       where org_id = '${community.orgId}'::uuid ${where}
       order by seq`,
    ) as unknown as Promise<
      { action: string; actor_kind: string; actor_id: string; purpose: string }[]
    >;
  }

  beforeAll(async () => {
    await applyProductMigrations(directSql);
    // The shared database may hold an identity key another file wrapped with its own local KMS key.
    await directSql`delete from identity.identity_keys`;
    a = await seedCommunity("a", "active");
    b = await seedCommunity("b", "active");
    readOnly = await seedCommunity("ro", "canceled");
    token = await supportTokenFor(a);
    readOnlyToken = await supportTokenFor(readOnly);
    // The operator's identity user also holds tenant grants of its own, in this community and in
    // the other: a support caller must never use them.
    for (const community of [a, b]) {
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(
          appSql,
          { orgId: community.orgId, communityId: community.communityId },
          (tx) => bootstrapOwner(tx, { now, userId: operatorUserId, actorUserId: operatorUserId }),
        ),
      );
    }
  });

  afterAll(async () => {
    await directSql`delete from identity.support_handoffs`;
    if (userIds.length > 0) {
      await directSql.unsafe(
        "delete from identity.operator_events where user_id = any($1::uuid[])",
        [userIds],
      );
      await directSql.unsafe(
        "delete from identity.operator_grants where user_id = any($1::uuid[])",
        [userIds],
      );
      await directSql.unsafe("delete from identity.sessions where user_id = any($1::uuid[])", [
        userIds,
      ]);
    }
    await appSql.end({ timeout: 1 });
    await identitySql.end({ timeout: 1 });
    await platformSql.end({ timeout: 1 });
    await directSql.end({ timeout: 1 });
  });

  it("shows a support caller the shell: only its community, and only the fixed permission set", async () => {
    const list = await call("/v1/access/communities/list", {}, token);
    expect(list.status).toBe(200);
    // The operator's user holds an owner grant in both communities. The list is still the one.
    expect(list.json).toEqual({
      communities: [{ id: a.communityId, slug: a.slug, label: a.slug }],
    });

    // Once the community has saved a Site Title, the shell shows it, as the staff list does.
    await directSql`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${a.orgId}::uuid, ${a.communityId}::uuid, 'Synthetic Site Title', 'Australia/Sydney', 1, now(), ${operatorUserId}::uuid)
    `;
    try {
      const titled = await call("/v1/access/communities/list", {}, token);
      expect(titled.json).toEqual({
        communities: [{ id: a.communityId, slug: a.slug, label: "Synthetic Site Title" }],
      });
    } finally {
      await directSql`delete from app.community_profiles where community_id = ${a.communityId}::uuid`;
    }

    const caps = await call("/v1/access/capabilities", { communitySlug: a.slug }, token);
    expect(caps.status).toBe(200);
    expect(caps.json?.supportSession).toEqual({ communityName: a.slug });
    expect(caps.json?.roles).toEqual({ communityAdmin: false, orgOwner: false, orgAdmin: false });
    expect(caps.json?.supportRequests).toBe(false);
    expect(caps.json?.hasPlan).toBe(true);
    const held = Object.entries(caps.json?.permissions as Record<string, boolean>)
      .filter(([, value]) => value)
      .map(([key]) => key)
      .sort();
    expect(held).toEqual([
      "bulletins.manage",
      "events.manage",
      "giving.manage",
      "notices.approve",
      "notices.manage",
      "service_times.manage",
    ]);
  });

  it("reads and writes each opted-in module, with the operator as a support actor in every audit row", async () => {
    // Module toggles.
    expect((await call("/v1/entitlements/list", { communitySlug: a.slug }, token)).status).toBe(
      200,
    );
    expect(
      (
        await call(
          "/v1/entitlements/toggle",
          { communitySlug: a.slug, key: "groups.basic", enabled: false },
          token,
        )
      ).status,
    ).toBe(200);

    // Service times.
    const times = await call("/v1/engagement/service-times/get", { communitySlug: a.slug }, token);
    expect(times.status).toBe(200);
    expect(
      (
        await call(
          "/v1/engagement/service-times/save",
          { communitySlug: a.slug, html: "<p>Sunday 9am</p>", version: times.json?.version },
          token,
        )
      ).status,
    ).toBe(200);

    // Bulletins.
    expect(
      (await call("/v1/engagement/bulletins/list", { communitySlug: a.slug }, token)).status,
    ).toBe(200);
    const bulletin = await call(
      "/v1/engagement/bulletins/save",
      {
        communitySlug: a.slug,
        title: "Notices",
        kind: "text",
        html: "<p>Picnic</p>",
        status: "draft",
        timeZone: ZONE,
      },
      token,
    );
    expect(bulletin.status).toBe(200);

    // Notice Board: create, then approve.
    const notice = await call(
      "/v1/engagement/notices/create",
      {
        communitySlug: a.slug,
        timeZone: ZONE,
        title: "Roof repair",
        html: "<p>The hall is closed.</p>",
        category: "facility",
        priority: "medium",
        publishDate: "2026-12-14",
        isActive: true,
      },
      token,
    );
    expect(notice.status).toBe(200);
    expect(
      (await call("/v1/engagement/notices/list", { communitySlug: a.slug, timeZone: ZONE }, token))
        .status,
    ).toBe(200);

    // Events.
    const event = await call(
      "/v1/engagement/events/create",
      { communitySlug: a.slug, timeZone: ZONE, title: "Christmas market", action: "draft" },
      token,
    );
    expect(event.status).toBe(200);
    created.event = {
      id: String(event.json?.id),
      updatedAt: String(event.json?.updatedAt),
    };
    expect(
      (await call("/v1/engagement/events/list", { communitySlug: a.slug, timeZone: ZONE }, token))
        .status,
    ).toBe(200);

    // Giving campaigns.
    const campaign = await call(
      "/v1/giving/campaigns/create",
      {
        communitySlug: a.slug,
        title: "Roof appeal",
        description: "A new roof for the hall.",
        status: "active",
        presetAmountsCents: [1000, 2500],
        allowRecurring: false,
        showGoal: false,
        showRaised: false,
        splits: [],
      },
      token,
    );
    expect(campaign.status).toBe(200);
    expect((await call("/v1/giving/campaigns/list", { communitySlug: a.slug }, token)).status).toBe(
      200,
    );

    // Every audit row these writes made names the operator with actor kind support. None names
    // the operator as a user, even though the operator's user holds grants here.
    // The owner grants the test gave the operator's user (the setup) are not rows of the session.
    const rows = await auditFor(
      a,
      "and actor_id = '" + operatorUserId + "'::uuid and action <> 'access.owner.bootstrapped'",
    );
    const asUser = rows.filter((row) => row.actor_kind === "user");
    expect(asUser).toEqual([]);
    const actions = rows.filter((row) => row.action === "support.session.action");
    expect(actions.map((row) => row.purpose).sort()).toEqual([
      "support.action.bulletins_save",
      "support.action.campaigns_create",
      "support.action.entitlements_toggle",
      "support.action.events_create",
      "support.action.notices_create",
      "support.action.service_times_save",
    ]);
    expect(rows.every((row) => row.actor_kind === "support")).toBe(true);
    for (const wanted of [
      "engagement.service_times.saved",
      "engagement.bulletin.saved",
      "engagement.notice.saved",
      "engagement.event.saved",
      "giving.campaign.saved",
      "entitlements.toggle.changed",
    ]) {
      expect(
        rows.some((row) => row.action === wanted),
        wanted,
      ).toBe(true);
    }
  });

  it("lets a support caller upload a bulletin PDF, and records both steps as support actions", async () => {
    // The production files service needs S3. These routes take the in-memory store the bulletin
    // tests use, and the same permission and audit code.
    const store = new FakeObjectStore();
    const fileRoutes = filesRoutes({
      checkout: (async (role: Role, run: (sql: unknown) => Promise<unknown>) =>
        run(role === "app" ? appSql : role === "identity" ? identitySql : platformSql)) as never,
      kms: localKms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
      files: (sql) =>
        createFilesService({
          sql: sql as never,
          store,
          cdn: new FakePublicFileCdn(),
          now: () => now,
        }),
    });
    const post = async (pattern: string, body: unknown) => {
      const route = fileRoutes.find((r) => r.pattern === pattern)!;
      const response = await withRequest({ requestId: REQUEST_ID }, () =>
        Promise.resolve(
          route.handle(
            new Request(`http://127.0.0.1${pattern}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-community-hub-hostname": API_HOSTNAME,
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(body),
            }),
            { billing: route.billing, pattern: route.pattern },
          ),
        ),
      );
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
    const started = await post("/v1/files/uploads", {
      communitySlug: a.slug,
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 2048,
    });
    expect(started.status).toBe(200);
    const bytes = new Uint8Array(2048).fill(0x20);
    bytes.set(new TextEncoder().encode("%PDF-1.7"), 0);
    store.put(`uploads/${a.orgId}/${a.communityId}/${String(started.json.uploadId)}`, bytes);
    const done = await post("/v1/files/uploads/complete", {
      communitySlug: a.slug,
      uploadId: started.json.uploadId,
    });
    expect(done.status).toBe(200);
    const rows = await auditFor(
      a,
      "and actor_id = '" + operatorUserId + "'::uuid and action = 'support.session.action'",
    );
    expect(rows.map((row) => row.purpose)).toEqual(
      expect.arrayContaining(["support.action.files_upload", "support.action.files_complete"]),
    );
    expect(rows.every((row) => row.actor_kind === "support")).toBe(true);
  });

  it("rolls a support upload step back when its audit row cannot be written", async () => {
    const store = new FakeObjectStore();
    const fileRoutes = filesRoutes({
      checkout: (async (role: Role, run: (sql: unknown) => Promise<unknown>) =>
        run(role === "app" ? appSql : role === "identity" ? identitySql : platformSql)) as never,
      kms: localKms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
      files: (sql) =>
        createFilesService({
          sql: sql as never,
          store,
          cdn: new FakePublicFileCdn(),
          now: () => now,
        }),
    });
    const post = async (pattern: string, body: unknown) => {
      const route = fileRoutes.find((r) => r.pattern === pattern)!;
      const response = await withRequest({ requestId: REQUEST_ID }, () =>
        Promise.resolve(
          route.handle(
            new Request(`http://127.0.0.1${pattern}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-community-hub-hostname": API_HOSTNAME,
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(body),
            }),
            { billing: route.billing, pattern: route.pattern },
          ),
        ),
      );
      const text = await response.text();
      return { status: response.status, json: text === "" ? {} : JSON.parse(text) };
    };
    const failAudit = async (purpose: string): Promise<void> => {
      await dropAuditSeam();
      await directSql.unsafe(`
        create function app.test_as_fail_audit() returns trigger
        language plpgsql security definer as $$
        begin
          if new.purpose = '${purpose}' then
            raise exception 'seam: audit write failed';
          end if;
          return new;
        end;
        $$
      `);
      await directSql.unsafe(`
        create trigger test_as_fail_audit before insert on app.audit_events
        for each row execute function app.test_as_fail_audit()
      `);
    };
    const dropAuditSeam = async (): Promise<void> => {
      await directSql.unsafe("drop trigger if exists test_as_fail_audit on app.audit_events");
      await directSql.unsafe("drop function if exists app.test_as_fail_audit()");
    };
    const fileStatuses = async (): Promise<string[]> =>
      (
        (await directSql.unsafe(
          `select status from app.files where org_id = '${a.orgId}'::uuid order by created_at, id`,
        )) as unknown as { status: string }[]
      ).map((r) => r.status);
    try {
      const before = await fileStatuses();
      await failAudit("support.action.files_upload");
      const refused = await post("/v1/files/uploads", {
        communitySlug: a.slug,
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 2048,
      });
      expect(refused.status).toBe(500);
      expect(await fileStatuses()).toEqual(before);

      await dropAuditSeam();
      const started = await post("/v1/files/uploads", {
        communitySlug: a.slug,
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 2048,
      });
      expect(started.status).toBe(200);
      const bytes = new Uint8Array(2048).fill(0x20);
      bytes.set(new TextEncoder().encode("%PDF-1.7"), 0);
      store.put(`uploads/${a.orgId}/${a.communityId}/${String(started.json.uploadId)}`, bytes);
      const pending = await fileStatuses();
      await failAudit("support.action.files_complete");
      const notDone = await post("/v1/files/uploads/complete", {
        communitySlug: a.slug,
        uploadId: started.json.uploadId,
      });
      expect(notDone.status).toBe(500);
      expect(await fileStatuses()).toEqual(pending);
    } finally {
      await dropAuditSeam();
    }
  });

  it("refuses a support session a life event photo, to start and to complete", async () => {
    const store = new FakeObjectStore();
    const scope = { orgId: a.orgId, communityId: a.communityId };
    const files = (sql: unknown) =>
      createFilesService({
        sql: sql as never,
        store,
        cdn: new FakePublicFileCdn(),
        now: () => now,
      });
    const fileRoutes = filesRoutes({
      checkout: (async (role: Role, run: (sql: unknown) => Promise<unknown>) =>
        run(role === "app" ? appSql : role === "identity" ? identitySql : platformSql)) as never,
      kms: localKms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
      files,
    });
    const post = async (pattern: string, body: unknown) => {
      const route = fileRoutes.find((r) => r.pattern === pattern)!;
      const response = await withRequest({ requestId: REQUEST_ID }, () =>
        Promise.resolve(
          route.handle(
            new Request(`http://127.0.0.1${pattern}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-community-hub-hostname": API_HOSTNAME,
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(body),
            }),
            { billing: route.billing, pattern: route.pattern },
          ),
        ),
      );
      return { status: response.status, text: await response.text() };
    };
    // Family Records on, so the refusal is the permissions' and not the module's. assignPlan also
    // clears the cached entitlements.
    const planKey = `ss_plan_records_${a.orgId.slice(-8)}`;
    await upsertPlan(platformSql, {
      key: planKey,
      entitlements: ["module.engagement", "module.giving", "groups.basic", "people.households"].map(
        (key) => ({ key, limit: null }),
      ),
    });
    await assignPlan(platformSql, { organisationId: a.orgId, planKey, now });
    const staff = {
      userId: newId(),
      permissions: ["people.manage", "people.restricted.read"],
    };
    const upload = await files(appSql).createUpload(scope, staff, {
      purpose: "life_event_photo",
      contentType: "image/jpeg",
      size: jpeg().length,
      sweep: false,
    });
    store.put(`uploads/${a.orgId}/${a.communityId}/${upload.uploadId}`, jpeg(), "image/jpeg");
    const rows = async (): Promise<string[]> =>
      (
        (await directSql.unsafe(
          `select status from app.files where org_id = '${a.orgId}'::uuid and purpose = 'life_event_photo'`,
        )) as unknown as { status: string }[]
      ).map((row) => row.status);

    const refusals = async (): Promise<number> =>
      (
        await auditFor(
          a,
          "and actor_id = '" + operatorUserId + "'::uuid and action = 'support.session.refused'",
        )
      ).length;
    const refusedBefore = await refusals();
    const started = await post("/v1/files/uploads", {
      communitySlug: a.slug,
      purpose: "life_event_photo",
      contentType: "image/jpeg",
      size: 100,
    });
    expect(started).toEqual({ status: 403, text: "" });
    const done = await post("/v1/files/uploads/complete", {
      communitySlug: a.slug,
      uploadId: upload.uploadId,
    });
    expect(done).toEqual({ status: 403, text: "" });
    expect(await rows()).toEqual(["pending"]);
    // Refused by the permissions, not by the module: each attempt is on the community's record.
    expect((await refusals()) - refusedBefore).toBe(2);
  });

  it("does not count an operator's view of a bulletin, a notice or an event", async () => {
    const bulletin = await call(
      "/v1/engagement/bulletins/save",
      {
        communitySlug: a.slug,
        title: "Views check",
        kind: "text",
        html: "<p>Picnic</p>",
        status: "draft",
        timeZone: ZONE,
      },
      token,
    );
    expect(bulletin.status).toBe(200);
    const notice = await call(
      "/v1/engagement/notices/create",
      {
        communitySlug: a.slug,
        timeZone: ZONE,
        title: "Views check",
        html: "<p>The hall is closed.</p>",
        category: "facility",
        priority: "medium",
        publishDate: "2026-12-14",
        isActive: true,
      },
      token,
    );
    expect(notice.status).toBe(200);
    const event = await call(
      "/v1/engagement/events/create",
      { communitySlug: a.slug, timeZone: ZONE, title: "Views check", action: "draft" },
      token,
    );
    expect(event.status).toBe(200);
    const viewsOf = async (table: string, id: unknown): Promise<number> => {
      const rows = (await directSql.unsafe(
        `select views from app.${table} where id = '${String(id)}'::uuid`,
      )) as unknown as { views: number }[];
      return Number(rows[0]?.views);
    };
    for (const [table, pattern, payload] of [
      ["bulletins", "/v1/engagement/bulletins/view", {}],
      ["notices", "/v1/engagement/notices/view", { timeZone: ZONE }],
      ["events", "/v1/engagement/events/view", { timeZone: ZONE }],
    ] as const) {
      const id = { bulletins: bulletin, notices: notice, events: event }[table].json?.id;
      const before = await viewsOf(table, id);
      const viewed = await call(pattern, { communitySlug: a.slug, id, ...payload }, token);
      expect(viewed.status, pattern).toBe(200);
      expect(viewed.json?.id, pattern).toBe(id);
      expect(await viewsOf(table, id), pattern).toBe(before);
    }
  });

  it("answers 404 for any other community's slug on every opted-in route", async () => {
    const bodies: Record<string, Record<string, unknown>> = {
      "/v1/access/capabilities": {},
      "/v1/entitlements/list": {},
      "/v1/entitlements/toggle": { key: "groups.basic", enabled: true },
      "/v1/engagement/service-times/get": {},
      "/v1/engagement/service-times/save": { html: "<p>x</p>", version: 0 },
      "/v1/files/uploads": {
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 2048,
      },
      "/v1/files/uploads/complete": { uploadId: newId() },
      "/v1/engagement/bulletins/list": {},
      "/v1/engagement/bulletins/recent": {},
      "/v1/engagement/notices/recent": {},
      "/v1/engagement/bulletins/get": { id: newId() },
      "/v1/engagement/bulletins/view": { id: newId() },
      "/v1/engagement/bulletins/open": { id: newId() },
      "/v1/engagement/bulletins/download": { id: newId() },
      "/v1/engagement/bulletins/save": {
        title: "T",
        kind: "text",
        html: "<p>x</p>",
        status: "draft",
        timeZone: ZONE,
      },
      "/v1/engagement/bulletins/set-status": { id: newId(), status: "draft", timeZone: ZONE },
      "/v1/engagement/bulletins/duplicate": { id: newId() },
      "/v1/engagement/bulletins/delete": { ids: [newId()] },
      "/v1/engagement/notices/list": { timeZone: ZONE },
      "/v1/engagement/notices/get": { timeZone: ZONE, id: newId() },
      "/v1/engagement/notices/view": { timeZone: ZONE, id: newId() },
      "/v1/engagement/notices/create": {
        timeZone: ZONE,
        title: "T",
        html: "<p>x</p>",
        category: "general",
        priority: "low",
        publishDate: "2026-12-14",
        isActive: true,
      },
      "/v1/engagement/notices/update": {
        timeZone: ZONE,
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
        title: "T",
        html: "<p>x</p>",
        category: "general",
        priority: "low",
        publishDate: "2026-12-14",
        isActive: true,
      },
      "/v1/engagement/notices/duplicate": { timeZone: ZONE, id: newId() },
      "/v1/engagement/notices/delete": { ids: [newId()] },
      "/v1/engagement/notices/approve": {
        timeZone: ZONE,
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
      },
      "/v1/engagement/notices/reject": {
        timeZone: ZONE,
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
      },
      "/v1/engagement/notices/pin": { timeZone: ZONE, id: newId() },
      "/v1/engagement/notices/unpin": { timeZone: ZONE, id: newId() },
      "/v1/engagement/events/list": { timeZone: ZONE },
      "/v1/engagement/events/recent": {},
      "/v1/engagement/events/get": { timeZone: ZONE, id: newId() },
      "/v1/engagement/events/view": { timeZone: ZONE, id: newId() },
      "/v1/engagement/events/create": { timeZone: ZONE, title: "T", action: "draft" },
      "/v1/engagement/events/update": {
        timeZone: ZONE,
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
        title: "T",
        action: "draft",
      },
      "/v1/engagement/events/unpublish": {
        timeZone: ZONE,
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
      },
      "/v1/engagement/events/duplicate": { timeZone: ZONE, id: newId() },
      "/v1/engagement/events/delete": { id: newId() },
      "/v1/giving/campaigns/list": {},
      "/v1/giving/campaigns/get": { id: newId() },
      "/v1/giving/campaigns/create": {
        title: "T",
        description: "D",
        status: "active",
        presetAmountsCents: [1000],
        allowRecurring: false,
        showGoal: false,
        showRaised: false,
        splits: [],
      },
      "/v1/giving/campaigns/update": {
        id: newId(),
        expectedUpdatedAt: now.toISOString(),
        title: "T",
        description: "D",
        status: "active",
        presetAmountsCents: [1000],
        allowRecurring: false,
        showGoal: false,
        showRaised: false,
        splits: [],
      },
      "/v1/giving/campaigns/delete": { id: newId() },
    };
    const covered = new Set(Object.keys(bodies));
    covered.add("/v1/access/communities/list");
    covered.add("/v1/auth/session/end");
    for (const key of SUPPORT_SESSION_ROUTES) {
      expect(covered.has(key.slice("POST ".length)), `${key} has no scope body`).toBe(true);
    }
    for (const [pattern, body] of Object.entries(bodies)) {
      const answer = await call(pattern, { communitySlug: b.slug, ...body }, token);
      expect(answer.status, `${pattern} for another community`).toBe(404);
    }
    // And a slug that names no community answers the same for a support caller.
    expect(
      (await call("/v1/entitlements/list", { communitySlug: "no-such-community" }, token)).status,
    ).toBe(404);
  });

  // AGENTS section 1 rule 4: an operator never sees a picture nobody at the community has
  // confirmed, and never gives that confirmation.
  describe("event pictures for a support session", () => {
    const store = new FakeObjectStore();
    const cdn = new FakePublicFileCdn();
    const linkedFiles: string[] = [];
    const filesFor = (sql: unknown) => {
      const files = createFilesService({ sql: sql as never, store, cdn, now: () => now });
      return {
        ...files,
        openUrl: (...args: Parameters<typeof files.openUrl>) => {
          linkedFiles.push(args[1]);
          return files.openUrl(...args);
        },
      };
    };
    const repositoryFor = (sql: unknown) =>
      createEventsRepository({
        sql: sql as never,
        people: createEventRsvpPeoplePort({ kms: localKms, keyArn: KEY_ARN }),
        now: () => now,
        pictures: { files: filesFor(sql), publicBaseUrl: "https://files.example.test" },
      });
    const events = eventRoutes({
      checkout: (async (role: Role, run: (sql: unknown) => Promise<unknown>) =>
        run(role === "app" ? appSql : role === "identity" ? identitySql : platformSql)) as never,
      kms: localKms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      sendingEnabled: () => true,
      pushSendingEnabled: async () => false,
      log: () => undefined,
      guardLog: () => undefined,
      ports: (sql) => ({ events: repositoryFor(sql) }),
    });

    async function send(name: string, body: Record<string, unknown>) {
      const route = events.find((r) => r.pattern === `/v1/engagement/events/${name}`)!;
      const response = await withRequest({ requestId: REQUEST_ID }, () =>
        Promise.resolve(
          route.handle(
            new Request(`http://127.0.0.1${route.pattern}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-community-hub-hostname": API_HOSTNAME,
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ communitySlug: a.slug, ...body }),
            }),
            { billing: route.billing, pattern: route.pattern },
          ),
        ),
      );
      const text = await response.text();
      return { status: response.status, json: text === "" ? null : JSON.parse(text) };
    }

    const whole = {
      timeZone: ZONE,
      title: "Harvest supper",
      description: "Supper in the hall.",
      categories: ["Community"],
      startDate: "2099-03-01",
      startTime: "18:00",
      endDate: "2099-03-01",
      endTime: "20:00",
      locationType: "physical",
      address: "1 Synthetic Street",
      city: "Parramatta",
      state: "NSW",
      postcode: "2150",
    };

    async function upload(): Promise<string> {
      const scope = { orgId: a.orgId, communityId: a.communityId };
      const files = filesFor(appSql);
      const editor = { userId: operatorUserId, permissions: ["events.manage"] };
      const bytes = jpeg();
      const started = await files.createUpload(scope, editor, {
        purpose: "event_picture",
        contentType: "image/jpeg",
        size: bytes.length,
      });
      store.put(`uploads/${a.orgId}/${a.communityId}/${started.uploadId}`, bytes);
      return withRequest({ requestId: REQUEST_ID }, () =>
        files.completeUpload(scope, editor, started.uploadId),
      );
    }

    const eventCount = async () =>
      (
        await directSql<{ count: number }[]>`
          select count(*)::int as count from app.events where org_id = ${a.orgId}::uuid
        `
      )[0]!.count;

    /** An event the community's own staff published, its banner confirmed. */
    async function confirmed() {
      const banner = await upload();
      const saved = await withRequest({ requestId: REQUEST_ID }, () =>
        repositoryFor(appSql).create(
          { orgId: a.orgId, communityId: a.communityId },
          {
            ...whole,
            action: "publish",
            banner: { fileId: banner },
            noChildrenConfirmed: true,
          },
          { actorUserId: operatorUserId },
        ),
      );
      return { banner, id: saved.id, updatedAt: saved.updatedAt.toISOString() };
    }

    it("deletes an event as before, and is refused the Deleted list, Restore and Delete now", async () => {
      const { id } = await confirmed();
      expect((await send("delete", { id })).status).toBe(200);
      for (const [name, body] of [
        ["deleted/list", {}],
        ["restore", { id }],
        ["delete-now", { id }],
      ] as const) {
        expect((await send(name, body)).status, name).toBe(401);
      }
    });

    it("makes no link to an unconfirmed picture in any answer, and keeps a confirmed one", async () => {
      const banner = await upload();
      const second = await upload();
      const hidden = [
        { fileId: banner, confirmed: false, url: null },
        { fileId: second, confirmed: false, url: null },
      ];
      type Picture = { fileId: string; confirmed: boolean; url: string | null };
      const shown = (answer: { json: unknown }) => {
        const { banner, gallery } = answer.json as { banner: Picture; gallery: Picture[] };
        return [banner, ...gallery].map(({ fileId, confirmed, url }) => ({
          fileId,
          confirmed,
          url,
        }));
      };
      linkedFiles.length = 0;

      const created = await send("create", {
        ...whole,
        action: "draft",
        banner: { fileId: banner },
        gallery: [{ fileId: second }],
      });
      expect(created.status).toBe(200);
      expect(shown(created)).toEqual(hidden);
      const id = created.json.id as string;
      for (const name of ["get", "view"]) {
        const answer = await send(name, { timeZone: ZONE, id });
        expect(shown(answer), name).toEqual(hidden);
      }
      const updated = await send("update", {
        ...whole,
        title: "Harvest lunch",
        action: "draft",
        id,
        expectedUpdatedAt: created.json.updatedAt,
      });
      expect(shown(updated)).toEqual(hidden);
      const unpublished = await send("unpublish", {
        timeZone: ZONE,
        id,
        expectedUpdatedAt: updated.json.updatedAt,
      });
      expect(shown(unpublished)).toEqual(hidden);
      const duplicated = await send("duplicate", { timeZone: ZONE, id });
      expect(shown(duplicated).map((p) => p.url)).toEqual([null, null]);
      expect(linkedFiles).toEqual([]);

      const staff = await confirmed();
      linkedFiles.length = 0;
      const read = await send("get", { timeZone: ZONE, id: staff.id });
      expect(shown(read)).toEqual([
        { fileId: staff.banner, confirmed: true, url: "https://download.invalid/signed" },
      ]);
      // Moving it to drafts takes the confirmation away, and the link with it.
      linkedFiles.length = 0;
      const drafted = await send("unpublish", {
        timeZone: ZONE,
        id: staff.id,
        expectedUpdatedAt: read.json.updatedAt,
      });
      expect(shown(drafted)).toEqual([{ fileId: staff.banner, confirmed: false, url: null }]);
      expect(linkedFiles).toEqual([]);
    });

    it("refuses the confirmation before anything is written, and audits the refusal", async () => {
      const banner = await upload();
      const draft = await send("create", { ...whole, action: "draft", banner: { fileId: banner } });
      const before = await eventCount();
      const refusals = async () =>
        (await auditFor(a, "and action = 'support.session.refused'")).length;
      const refusedBefore = await refusals();

      const attempts: [string, Record<string, unknown>][] = [
        ["create", { ...whole, action: "publish", banner: { fileId: await upload() } }],
        [
          "update",
          {
            ...whole,
            action: "publish",
            id: draft.json.id,
            expectedUpdatedAt: draft.json.updatedAt,
          },
        ],
      ];
      for (const [name, body] of attempts) {
        const refused = await send(name, { ...body, noChildrenConfirmed: true });
        expect(refused, name).toEqual({
          status: 403,
          json: { error: "support_session_refused" },
        });
        const without = await send(name, body);
        expect(without, name).toEqual({
          status: 422,
          json: { error: "confirm_no_children", field: "noChildrenConfirmed" },
        });
      }
      expect(await eventCount()).toBe(before);
      expect(await refusals()).toBe(refusedBefore + 2);
      const [stored] = await directSql<{ status: string; confirmed: number }[]>`
        select e.status, count(p.no_children_confirmed_at)::int as confirmed
        from app.events e join app.event_pictures p on p.event_id = e.id
        where e.id = ${String(draft.json.id)}::uuid group by e.status
      `;
      expect(stored).toEqual({ status: "draft", confirmed: 0 });
      const rows = await auditFor(a, "and action = 'support.session.refused'");
      expect(rows.every((row) => row.actor_kind === "support")).toBe(true);
    });

    it("still saves a draft, and a published event whose pictures are left alone", async () => {
      const staff = await confirmed();
      const saved = await send("update", {
        ...whole,
        title: "Harvest tea",
        action: "publish",
        id: staff.id,
        expectedUpdatedAt: staff.updatedAt,
      });
      expect(saved.status).toBe(200);
      expect(saved.json.banner).toMatchObject({
        confirmed: true,
        url: "https://download.invalid/signed",
      });
      expect(
        (await send("create", { ...whole, action: "draft", banner: { fileId: await upload() } }))
          .status,
      ).toBe(200);
    });
  });

  it("gives every write route an audit purpose for its support action row", () => {
    for (const key of SUPPORT_SESSION_ROUTES) {
      const pattern = key.slice("POST ".length);
      const route = routeFor(pattern);
      if (route.billing === "write") {
        expect(
          SUPPORT_WRITE_PURPOSES.has(pattern),
          `${pattern} has no support action purpose`,
        ).toBe(true);
      }
    }
  });

  it("holds a support write to billing read-only, as it holds staff", async () => {
    const answer = await call(
      "/v1/engagement/service-times/save",
      { communitySlug: readOnly.slug, html: "<p>x</p>", version: 0 },
      readOnlyToken,
    );
    expect(answer.status).toBe(402);
    // A read still answers.
    expect(
      (
        await call(
          "/v1/engagement/service-times/get",
          { communitySlug: readOnly.slug },
          readOnlyToken,
        )
      ).status,
    ).toBe(200);
  });

  it("refuses a support token on the export and RSVP routes", async () => {
    const outside: [string, Record<string, unknown>][] = [
      ["/v1/engagement/events/export", { communitySlug: a.slug, timeZone: ZONE }],
      ["/v1/engagement/notices/export", { communitySlug: a.slug, timeZone: ZONE }],
      [
        "/v1/engagement/events/rsvps/list",
        { communitySlug: a.slug, timeZone: ZONE, eventId: newId() },
      ],
    ];
    for (const [pattern, body] of outside) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${pattern}`)).toBe(false);
      expect((await call(pattern, body, token)).status, pattern).toBe(401);
    }
  });
});
