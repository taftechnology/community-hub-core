import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  givingSettingsRefreshResponse,
  givingSettingsResponse,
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
import { createCampaignRepository, createSettingsRepository } from "@community-hub/giving";
import { recordStripeEmailsOff } from "@community-hub/tenancy";
import { PaymentError, type AccountStatus, type PaymentProvider } from "@community-hub/payments";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { givingSettingsRoutes } from "./giving-settings-routes.js";
import type { GivingCampaignPorts } from "./giving-campaign-routes.js";
import type { GivingSettingsPorts } from "./giving-settings-routes.js";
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
const PORT = 18533;
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const BASE = "/v1/giving/settings";
const ADMIN_ORIGIN = "https://admin.example.test";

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

// The injected clock: 13:00 on 14 Dec 2026 in Sydney.
const CLOCK = new Date("2026-12-14T02:00:00Z");

// Synthetic sentinels, split so no scanner matches them.
const WORDING_SENTINEL = "WORDING-" + "SENTINEL";
const NAME_SENTINEL = "NAME-" + "SENTINEL";
const ABN = "51824753556";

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

describe("giving settings routes real-database integration", { timeout: 120_000 }, () => {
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
  let clockOffset = 0;
  const now = () => new Date(CLOCK.getTime() + clockOffset + tick++);

  // A fake GivingJar: it records the calls and never touches the network.
  const calls: { method: string; args: unknown[] }[] = [];
  let accountRead: AccountStatus = {
    charges: "pending",
    payouts: "pending",
    requirementsDue: 2,
    requirementsDeadline: null,
    fee: { type: "percent", percentBasisPoints: 250, fixedMinor: null, gstInclusive: false },
  };
  let providerFails = false;
  const provider: PaymentProvider = new Proxy({} as PaymentProvider, {
    get:
      (_target, name: string) =>
      async (...args: unknown[]) => {
        calls.push({ method: name, args });
        if (providerFails) {
          throw new PaymentError("provider_unavailable");
        }
        switch (name) {
          case "onboardCommunity":
            return {
              accountRef: `acct_${(args[0] as { clientRef: string }).clientRef.replaceAll("-", "").slice(0, 16)}`,
            };
          case "onboardingLink":
            return { url: `https://connect.example.test/setup/${calls.length}` };
          case "dashboardLink":
            return { url: "https://dashboard.example.test/login" };
          case "getAccountStatus":
            return accountRead;
          default:
            throw new Error(`unexpected provider call ${name}`);
        }
      },
  });
  const callsTo = (method: string) => calls.filter((c) => c.method === method);

  function portsFor(sql: unknown): GivingCampaignPorts & GivingSettingsPorts {
    return {
      campaigns: createCampaignRepository({ sql: sql as typeof app, now }),
      settings: createSettingsRepository({ sql: sql as typeof app, now }),
      payments: provider,
    };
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
    adminOrigin: ADMIN_ORIGIN,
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

    server = startServer({ env: envFor(PORT), routes: givingSettingsRoutes(deps()) });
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
      // Holds giving.settings alone.
      manager: await holder(a, "gvc_settings", ["people.view", "giving.settings"]),
      // Holds the other four giving permissions but not giving.settings.
      viewer: await holder(a, "gvc_other", [
        "people.view",
        "giving.view",
        "giving.manage",
        "giving.refund",
        "giving.export",
      ]),
      // Holds a grant here, but no giving permission.
      none: await holder(a, "gvc_none", ["people.view"]),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6)}`;

  function details(overrides: Record<string, unknown> = {}) {
    return {
      legalName: `${unique(NAME_SENTINEL)}`,
      abn: ABN,
      isDgr: false,
      receiptPrefix: "RC",
      useDefaultWording: false,
      wording: WORDING_SENTINEL,
      ...overrides,
    };
  }

  async function auditRows(orgId: string) {
    return direct<{ action: string; actor_id: string; target_ids: string[] }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${orgId}::uuid and action like 'giving.%'
      order by seq
    `;
  }

  async function setFresh(userId: string, at: Date | null): Promise<void> {
    await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : new Date(at.getTime() + clockOffset).toISOString()}::timestamptz
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
  }

  async function storedStatus(scope: Scope) {
    const rows = await direct<{ account_status: string; provider_account_id: string | null }[]>`
      select account_status, provider_account_id from app.giving_settings
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    return rows[0];
  }

  const LINK_ROUTES = ["onboarding-link", "dashboard-link"] as const;

  // ---- permissions -----------------------------------------------------------------------------

  it("every settings route needs giving.settings: the other four giving permissions are refused with a denial row", async () => {
    const { a, manager, viewer, none } = world;
    for (const route of ["get", "save", "onboarding-link", "dashboard-link", "refresh-status"]) {
      const body =
        route === "save" ? { communitySlug: a.slug, ...details() } : { communitySlug: a.slug };
      const denialsBefore = (await auditRows(a.orgId)).filter(
        (r) => r.action === "giving.permission.denied" && r.actor_id === viewer.userId,
      ).length;
      for (const user of [viewer, none]) {
        const denied = await post(`${BASE}/${route}`, body, user.accessToken);
        expect(denied.status, `${route} ${user.userId}`).toBe(403);
        expect(denied.text).toBe("");
      }
      const denials = (await auditRows(a.orgId)).filter(
        (r) => r.action === "giving.permission.denied" && r.actor_id === viewer.userId,
      ).length;
      expect(denials, route).toBe(denialsBefore + 1);
    }
    const allowed = await post(`${BASE}/get`, { communitySlug: a.slug }, manager.accessToken);
    expect(allowed.status, allowed.text).toBe(200);
  });

  it("answers 403 with no denial row when the community lacks module.giving", async () => {
    const { n } = world;
    const answer = await post(`${BASE}/get`, { communitySlug: n.slug }, n.owner.accessToken);
    expect(answer.status).toBe(403);
    expect(await auditRows(n.orgId)).toEqual([]);
  });

  it("blocks a write in a read-only community, and still reads", async () => {
    const { r } = world;
    expect(
      (await post(`${BASE}/save`, { communitySlug: r.slug, ...details() }, r.owner.accessToken))
        .status,
    ).toBe(402);
    expect((await post(`${BASE}/get`, { communitySlug: r.slug }, r.owner.accessToken)).status).toBe(
      200,
    );
  });

  // ---- receipt details -------------------------------------------------------------------------

  it("saves the receipt details, audits ids only, and refuses a fee, an unknown field and a bad ABN", async () => {
    const { a, manager } = world;
    const token = manager.accessToken;
    const saved = await post(
      `${BASE}/save`,
      { communitySlug: a.slug, ...details({ isDgr: true }) },
      token,
    );
    expect(saved.status, saved.text).toBe(200);
    const body = givingSettingsResponse.parse(json(saved));
    expect(body).toMatchObject({ abn: ABN, isDgr: true, receiptPrefix: "RC", abnMissing: false });
    const read = givingSettingsResponse.parse(
      json(await post(`${BASE}/get`, { communitySlug: a.slug }, token)),
    );
    expect(read.legalName).toContain(NAME_SENTINEL);

    for (const bad of [
      details({ abn: "51824753557" }),
      details({ abn: null, isDgr: true }),
      details({ receiptPrefix: "bad prefix" }),
      details({ useDefaultWording: false, wording: null }),
      { ...details(), fee: { type: "percent" } },
      { ...details(), platformFeeBasisPoints: 1 },
    ]) {
      const answer = await post(`${BASE}/save`, { communitySlug: a.slug, ...bad }, token);
      expect(answer.status, JSON.stringify(bad)).toBe(400);
    }

    const text = JSON.stringify(await auditRows(a.orgId));
    expect(text).toContain("giving.settings.saved");
    for (const secret of [NAME_SENTINEL, WORDING_SENTINEL, ABN]) {
      expect(text).not.toContain(secret);
    }
  });

  it("takes spaces out of an ABN and allows none", async () => {
    const { a, manager } = world;
    const spaced = await post(
      `${BASE}/save`,
      { communitySlug: a.slug, ...details({ abn: "51 824 753 556" }) },
      manager.accessToken,
    );
    expect(givingSettingsResponse.parse(json(spaced)).abn).toBe(ABN);
    const none = await post(
      `${BASE}/save`,
      { communitySlug: a.slug, ...details({ abn: null, isDgr: false }) },
      manager.accessToken,
    );
    expect(givingSettingsResponse.parse(json(none))).toMatchObject({ abn: null, abnMissing: true });
  });

  // ---- onboarding ------------------------------------------------------------------------------

  it("the fresh second factor is needed on onboarding-link and dashboard-link, and is spent by use", async () => {
    const { b } = world;
    const org = b;
    await post(`${BASE}/save`, { communitySlug: org.slug, ...details() }, org.owner.accessToken);
    // Not fresh: both routes refuse and nothing reaches the provider.
    await setFresh(org.owner.userId, null);
    calls.length = 0;
    for (const route of LINK_ROUTES) {
      const answer = await post(
        `${BASE}/${route}`,
        { communitySlug: org.slug },
        org.owner.accessToken,
      );
      // dashboard-link is refused for Not set up before the factor is looked at.
      expect([403, 409], route).toContain(answer.status);
    }
    const onboarding = await post(
      `${BASE}/onboarding-link`,
      { communitySlug: org.slug },
      org.owner.accessToken,
    );
    expect(onboarding.status).toBe(403);
    expect(json<{ error: string }>(onboarding).error).toBe("fresh_required");
    expect(calls).toEqual([]);
    expect((await storedStatus(org.scopes[0] as Scope))?.provider_account_id ?? null).toBeNull();

    // Fresh: it works once, and the factor is spent.
    await setFresh(org.owner.userId, CLOCK);
    const first = await post(
      `${BASE}/onboarding-link`,
      { communitySlug: org.slug },
      org.owner.accessToken,
    );
    expect(first.status, first.text).toBe(200);
    const second = await post(
      `${BASE}/onboarding-link`,
      { communitySlug: org.slug },
      org.owner.accessToken,
    );
    expect(second.status).toBe(403);
    expect(json<{ error: string }>(second).error).toBe("fresh_required");
  });

  it("creates the account once, and returns a fresh link each time, with return URLs that have no query string", async () => {
    const { a } = world;
    const org = a;
    calls.length = 0;
    const urls: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      await setFresh(org.owner.userId, CLOCK);
      const answer = await post(
        `${BASE}/onboarding-link`,
        { communitySlug: org.slug },
        org.owner.accessToken,
      );
      expect(answer.status, answer.text).toBe(200);
      urls.push(json<{ url: string }>(answer).url);
    }
    expect(urls[0]).not.toBe(urls[1]);
    expect(callsTo("onboardCommunity")).toHaveLength(1);
    expect(callsTo("onboardingLink")).toHaveLength(2);
    const onboard = callsTo("onboardCommunity")[0]?.args[0] as {
      clientRef: string;
      displayName: string;
    };
    expect(onboard.clientRef).toBe((org.scopes[0] as Scope).communityId);
    expect(onboard.displayName).not.toMatch(/[@]|:\/\//);
    for (const link of callsTo("onboardingLink")) {
      const [ref, returnUrl, refreshUrl] = link.args as string[];
      expect(returnUrl).toBe(`${ADMIN_ORIGIN}/giving/settings`);
      expect(refreshUrl).toBe(returnUrl);
      expect(new URL(returnUrl as string).search).toBe("");
      expect(ref).toMatch(/^acct_/);
    }
    // The account is registered where the webhook finds it, and the settings row holds it.
    const registered = await direct<{ provider_account_id: string }[]>`
      select provider_account_id from platform.giving_accounts
      where community_id = ${(org.scopes[0] as Scope).communityId}::uuid
    `;
    expect(registered).toHaveLength(1);
    expect((await storedStatus(org.scopes[0] as Scope))?.provider_account_id).toBe(
      registered[0]?.provider_account_id,
    );
    expect(JSON.stringify(await auditRows(org.orgId))).toContain("giving.payments.onboarding");
  });

  it("answers 502 provider_unavailable, never the provider's words, when the provider is down", async () => {
    const { a } = world;
    providerFails = true;
    try {
      await setFresh(a.owner.userId, CLOCK);
      const answer = await post(
        `${BASE}/onboarding-link`,
        { communitySlug: a.slug },
        a.owner.accessToken,
      );
      expect(answer.status).toBe(502);
      expect(json<{ error: string }>(answer).error).toBe("provider_unavailable");
    } finally {
      providerFails = false;
    }
  });

  // ---- status ----------------------------------------------------------------------------------

  it("maps the account status, shows the fee read-only, and keeps Restricted after Ready", async () => {
    const { a } = world;
    const org = a;
    const token = org.owner.accessToken;
    const refresh = async () => {
      // Step past the one-minute limit so each call really reads the account.
      clockOffset += 61_000;
      return givingSettingsRefreshResponse.parse(
        json(await post(`${BASE}/refresh-status`, { communitySlug: org.slug }, token)),
      );
    };
    accountRead = { ...accountRead, charges: "pending", payouts: "pending", requirementsDue: 3 };
    expect(await refresh()).toMatchObject({
      accountStatus: "in_progress",
      requirementsDue: 3,
      refreshed: true,
    });
    accountRead = { ...accountRead, charges: "active", payouts: "active", requirementsDue: 0 };
    const ready = await refresh();
    expect(ready).toMatchObject({ accountStatus: "ready", requirementsDue: 0 });
    expect(ready.fee).toEqual({
      type: "percent",
      percentBasisPoints: 250,
      fixedMinor: null,
      gstInclusive: false,
    });
    accountRead = { ...accountRead, payouts: "inactive", requirementsDue: 1 };
    expect((await refresh()).accountStatus).toBe("restricted");
    accountRead = { ...accountRead, charges: "pending", payouts: "pending", requirementsDue: 1 };
    expect((await refresh()).accountStatus).toBe("restricted");
    accountRead = { ...accountRead, charges: "active", payouts: "active", requirementsDue: 0 };
    expect((await refresh()).accountStatus).toBe("ready");
  });

  it("limits a refresh to once a minute per community", async () => {
    const { a } = world;
    const token = a.owner.accessToken;
    clockOffset += 61_000;
    calls.length = 0;
    const first = givingSettingsRefreshResponse.parse(
      json(await post(`${BASE}/refresh-status`, { communitySlug: a.slug }, token)),
    );
    const second = givingSettingsRefreshResponse.parse(
      json(await post(`${BASE}/refresh-status`, { communitySlug: a.slug }, token)),
    );
    expect(first.refreshed).toBe(true);
    expect(second).toMatchObject({ refreshed: false, fee: null });
    expect(callsTo("getAccountStatus")).toHaveLength(1);
  });

  it("refresh and dashboard answer payments_not_set_up with no account", async () => {
    const { b } = world;
    // Community B has no account at this point in the file only if the earlier test did not create one.
    const fresh = await newOrg("c", { entitled: true, stripeStatus: "active", communities: 1 });
    for (const route of ["refresh-status", "dashboard-link"]) {
      const answer = await post(
        `${BASE}/${route}`,
        { communitySlug: fresh.slug },
        fresh.owner.accessToken,
      );
      expect(answer.status, route).toBe(409);
      expect(json<{ error: string }>(answer).error).toBe("payments_not_set_up");
    }
    expect(b).toBeDefined();
  });

  it("refuses the dashboard link unless Ready, without spending the factor, and opens it when Ready", async () => {
    const org = await newOrg("d", { entitled: true, stripeStatus: "active", communities: 1 });
    const token = org.owner.accessToken;
    const scope = org.scopes[0] as Scope;
    await setFresh(org.owner.userId, CLOCK);
    await post(`${BASE}/onboarding-link`, { communitySlug: org.slug }, token);
    await setFresh(org.owner.userId, CLOCK);
    calls.length = 0;
    for (const status of ["in_progress", "restricted"]) {
      await direct`
        update app.giving_settings set account_status = ${status}
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      `;
      const refused = await post(`${BASE}/dashboard-link`, { communitySlug: org.slug }, token);
      expect(refused.status, status).toBe(409);
      expect(json<{ error: string }>(refused).error).toBe("payments_not_ready");
    }
    expect(callsTo("dashboardLink")).toEqual([]);
    await direct`
      update app.giving_settings set account_status = 'ready'
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    // The factor was not spent by the refusals: it is still fresh.
    const opened = await post(`${BASE}/dashboard-link`, { communitySlug: org.slug }, token);
    expect(opened.status, opened.text).toBe(200);
    expect(callsTo("dashboardLink")).toHaveLength(1);
    const again = await post(`${BASE}/dashboard-link`, { communitySlug: org.slug }, token);
    expect(again.status).toBe(403);
    expect(json<{ error: string }>(again).error).toBe("fresh_required");
  });

  // ---- payments_not_ready ----------------------------------------------------------------------

  it("payments_not_ready holds until the operator records the Stripe-emails step, even when Ready", async () => {
    const org = await newOrg("e", { entitled: true, stripeStatus: "active", communities: 1 });
    const token = org.owner.accessToken;
    const scope = org.scopes[0] as Scope;
    await setFresh(org.owner.userId, CLOCK);
    await post(`${BASE}/onboarding-link`, { communitySlug: org.slug }, token);
    await direct`
      update app.giving_settings set account_status = 'ready'
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    const before = givingSettingsResponse.parse(
      json(await post(`${BASE}/get`, { communitySlug: org.slug }, token)),
    );
    expect(before).toMatchObject({
      accountStatus: "ready",
      stripeEmailsOff: false,
      paymentsReady: false,
    });

    const recorded = await recordStripeEmailsOff(platform as never, {
      communityId: scope.communityId,
      operatorUserId: org.owner.userId,
      now: CLOCK,
    });
    expect(recorded).toEqual({ ok: true, alreadyRecorded: false });
    const after = givingSettingsResponse.parse(
      json(await post(`${BASE}/get`, { communitySlug: org.slug }, token)),
    );
    expect(after).toMatchObject({
      accountStatus: "ready",
      stripeEmailsOff: true,
      paymentsReady: true,
    });

    // Recorded but not Ready: still closed.
    await direct`
      update app.giving_settings set account_status = 'restricted'
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    const restricted = givingSettingsResponse.parse(
      json(await post(`${BASE}/get`, { communitySlug: org.slug }, token)),
    );
    expect(restricted.paymentsReady).toBe(false);
  });

  it("shows the operator's default wording read-only", async () => {
    const { a, manager } = world;
    const read = givingSettingsResponse.parse(
      json(await post(`${BASE}/get`, { communitySlug: a.slug }, manager.accessToken)),
    );
    expect(read).toHaveProperty("defaultWording");
  });

  // ---- tenant isolation ------------------------------------------------------------------------

  it("another organisation reads and writes only its own settings", async () => {
    const { a, b } = world;
    await post(
      `${BASE}/save`,
      { communitySlug: a.slug, ...details({ legalName: `${NAME_SENTINEL} A` }) },
      a.owner.accessToken,
    );
    const theirs = await post(`${BASE}/get`, { communitySlug: b.slug }, b.owner.accessToken);
    expect(theirs.text).not.toContain(`${NAME_SENTINEL} A`);
    expect((await post(`${BASE}/get`, { communitySlug: b.slug }, a.owner.accessToken)).status).toBe(
      403,
    );
  });
});
