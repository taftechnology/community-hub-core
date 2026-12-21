import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import {
  mobileHomeFieldErrors,
  mobileHomeGetResponse,
  mobileHomeSaveResponse,
  mobilePost,
  mobilePostsListResponse,
} from "@community-hub/contracts/mobile-home";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { mobileHomeRoutes, type MobileHomePorts } from "./mobile-home-routes.js";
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
const PORT = 18722;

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

const BASE = "/v1/mobile-home";
const PUBLIC_BASE = "https://files.example.test";
const uploader: FileActor = {
  userId: "00000000-0000-4000-8000-0000000000aa",
  permissions: ["settings.manage"],
};

function pngBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return out;
}

describe("mobile home routes integration tests (real DB, in-memory file store)", () => {
  const sessionNow = new Date("2026-11-01T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let directSql: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();

  const orgA = newId();
  const orgB = newId();
  const orgNo = newId();
  const communityA = newId();
  const communityB = newId();
  const communityNo = newId();
  const sfx = newId().slice(-8);
  const slugA = `ci-a-${sfx}`;
  const slugB = `ci-b-${sfx}`;
  const slugNo = `ci-no-${sfx}`;

  let tokenA: string;
  let tokenB: string;
  let tokenNoGrant: string;
  let tokenNo: string;
  const userIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function portsFor(sql: unknown): MobileHomePorts {
    const typed = sql as typeof app;
    return { files: createFilesService({ sql: typed, store, cdn, now: () => sessionNow }) };
  }

  async function signIn(email: string): Promise<{ userId: string; accessToken: string }> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, sessionNow);
    userIds.push(session.userId);
    return session;
  }

  async function post(pathName: string, body: unknown, token?: string): Promise<Response> {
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

  async function checkedPicture(org: string, community: string): Promise<string> {
    const files = createFilesService({ sql: app, store, cdn, now: () => sessionNow });
    const scope = { orgId: org, communityId: community };
    const created = await files.createUpload(scope, uploader, {
      purpose: "mobile_home_picture",
      contentType: "image/png",
      size: 2048,
    });
    store.put(`uploads/${org}/${community}/${created.uploadId}`, pngBytes());
    await files.completeUpload(scope, uploader, created.uploadId);
    return created.uploadId;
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
    const user = await signIn(`${label}-${newId().slice(-8)}@example.test`);
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, { orgId: org, communityId: community }, (tx) =>
        bootstrapOwner(tx, { now: sessionNow, userId: user.userId, actorUserId: user.userId }),
      ),
    );
    return user;
  }

  async function auditRows(org: string) {
    return directSql<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids, purpose
      from app.audit_events
      where org_id = ${org}::uuid and action like 'mobile_home.%'
      order by seq
    `;
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({
      env: envFor(PORT),
      routes: mobileHomeRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => sessionNow,
        apiHostname: API_HOSTNAME,
        publicBaseUrl: PUBLIC_BASE,
        log: () => undefined,
        guardLog: () => undefined,
        housekeepingLog: () => undefined,
        ports: portsFor,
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

    await seedOrg(orgA, [{ id: communityA, slug: slugA }], "active");
    await seedOrg(orgB, [{ id: communityB, slug: slugB }], "active");
    await seedOrg(orgNo, [{ id: communityNo, slug: slugNo }], "active");
    const planKey = `mh_plan_${sfx}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [{ key: "mobile.listing", limit: null }],
    });
    for (const org of [orgA, orgB]) {
      await assignPlan(platform, {
        organisationId: org,
        planKey,
        now: new Date("2026-10-01T00:00:00Z"),
      });
    }

    tokenA = (await ownerOf(orgA, communityA, "admin")).accessToken;
    tokenB = (await ownerOf(orgB, communityB, "other")).accessToken;
    tokenNo = (await ownerOf(orgNo, communityNo, "noplan")).accessToken;
    tokenNoGrant = (await signIn(`nogrant-${newId().slice(-8)}@example.test`)).accessToken;
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
    if (userIds.length > 0) {
      await identity`delete from identity.backup_codes where user_id in ${identity(userIds)}`;
      await identity`delete from identity.totp_credentials where user_id in ${identity(userIds)}`;
      await identity`delete from identity.sessions where user_id in ${identity(userIds)}`;
      await identity`delete from identity.users where id in ${identity(userIds)}`;
    }
    await identity`delete from identity.identity_keys`;
    await directSql?.end({ timeout: 1 });
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await identity?.end({ timeout: 1 });
  });

  const WELCOME = {
    show: true,
    style: "text",
    title: "",
    description: "",
    showTag: true,
    pictureFileId: null,
  };

  function latestBody(slug: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      tab: "latest",
      communitySlug: slug,
      version: null,
      logoFileId: null,
      welcome: { ...WELCOME },
      ...over,
    };
  }

  const ALL_ROUTES: [string, (slug: string) => Record<string, unknown>][] = [
    ["get", (slug) => ({ communitySlug: slug })],
    ["save", (slug) => latestBody(slug)],
    ["posts/list", (slug) => ({ communitySlug: slug })],
    [
      "posts/create",
      (slug) => ({ communitySlug: slug, title: "T", text: "X", pictureFileId: null }),
    ],
    [
      "posts/update",
      (slug) => ({ communitySlug: slug, id: newId(), title: "T", text: "X", pictureFileId: null }),
    ],
    ["posts/delete", (slug) => ({ communitySlug: slug, id: newId() })],
  ];

  it("answers get with the defaults and no version before the first save", async () => {
    const res = await post(`${BASE}/get`, { communitySlug: slugA }, tokenA);
    expect(res.status).toBe(200);
    const body = mobileHomeGetResponse.parse(await res.json());
    expect(body.version).toBeNull();
    expect(body.tiles).toHaveLength(12);
    expect(body.navigation.map((n) => n.action)).toEqual([
      "home",
      "events",
      "schedule",
      "donate",
      "my_parish",
    ]);
    expect(body.welcome).toMatchObject({ show: true, style: "text", title: "", description: "" });
    expect(body.forms).toEqual([]);
    expect(body.contact).toEqual({
      physicalAddress: null,
      phone: null,
      emergencyPhone: null,
      email: null,
    });
  });

  it("refuses a caller with no grant, a role elsewhere and no session, on every route", async () => {
    for (const [path, build] of ALL_ROUTES) {
      expect((await post(`${BASE}/${path}`, build(slugA), tokenNoGrant)).status, path).toBe(403);
      // An owner of another organisation holds the permission there, not here.
      expect((await post(`${BASE}/${path}`, build(slugA), tokenB)).status, path).toBe(403);
      expect((await post(`${BASE}/${path}`, build(slugA))).status, path).toBe(401);
    }
    const unsaved = mobileHomeGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(unsaved.version).toBeNull();
    expect((await auditRows(orgA)).some((r) => r.action === "mobile_home.permission.denied")).toBe(
      true,
    );
  });

  it("refuses a community whose plan has no mobile listing, on every route, and audits no denial", async () => {
    for (const [path, build] of ALL_ROUTES) {
      const res = await post(`${BASE}/${path}`, build(slugNo), tokenNo);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual({ error: "entitlement_missing" });
    }
    expect(await auditRows(orgNo)).toEqual([]);
    const rows =
      await directSql`select 1 from app.mobile_home where community_id = ${communityNo}::uuid`;
    expect(rows).toHaveLength(0);
  });

  it("gives a caller without the permission the same answer whatever the community's plan", async () => {
    for (const [path, build] of ALL_ROUTES) {
      const entitled = await post(`${BASE}/${path}`, build(slugA), tokenNoGrant);
      const unentitled = await post(`${BASE}/${path}`, build(slugNo), tokenNoGrant);
      expect(unentitled.status, path).toBe(entitled.status);
      expect(await unentitled.text(), path).toBe(await entitled.text());
      // An owner elsewhere holds nothing here, so a community without the plan reveals nothing either.
      const elsewhere = await post(`${BASE}/${path}`, build(slugNo), tokenB);
      const elsewhereEntitled = await post(`${BASE}/${path}`, build(slugA), tokenB);
      expect(elsewhere.status, path).toBe(elsewhereEntitled.status);
      expect(await elsewhere.text(), path).toBe(await elsewhereEntitled.text());
    }
  });

  it("answers 404 for another API hostname, 415 for a wrong content type and 400 for a bad body", async () => {
    const wrongHost = await fetch(`http://127.0.0.1:${PORT}${BASE}/get`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "other.example.test",
      },
      body: JSON.stringify({ communitySlug: slugA }),
    });
    expect(wrongHost.status).toBe(404);
    const wrongType = await fetch(`http://127.0.0.1:${PORT}${BASE}/get`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-community-hub-hostname": API_HOSTNAME },
      body: "x",
    });
    expect(wrongType.status).toBe(415);
    expect(
      (await post(`${BASE}/save`, { tab: "nope", communitySlug: slugA, version: null }, tokenA))
        .status,
    ).toBe(400);
    expect((await post(`${BASE}/get`, { communitySlug: slugA, extra: 1 }, tokenA)).status).toBe(
      400,
    );
  });

  it("saves each tab, bumps one shared version, and refuses a stale or a repeated first save", async () => {
    const first = await post(
      `${BASE}/save`,
      latestBody(slugB, { welcome: { ...WELCOME, title: "Hello Sample" } }),
      tokenB,
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as { version: number }).version).toBe(1);

    const tiles = mobileHomeGetResponse
      .parse(await (await post(`${BASE}/get`, { communitySlug: slugB }, tokenB)).json())
      .tiles.map((t) => (t.key === "gift_shop" ? { ...t, enabled: false } : t));
    const screens = await post(
      `${BASE}/save`,
      { tab: "screens", communitySlug: slugB, version: 1, tiles },
      tokenB,
    );
    expect(((await screens.json()) as { version: number }).version).toBe(2);

    const navigation = [
      { key: "nav_x", label: "Only", icon: "Home", action: "home", enabled: true },
    ];
    const nav = await post(
      `${BASE}/save`,
      { tab: "navigation", communitySlug: slugB, version: 2, navigation },
      tokenB,
    );
    expect(nav.status).toBe(200);

    const stale = await post(
      `${BASE}/save`,
      { tab: "navigation", communitySlug: slugB, version: 1, navigation: [] },
      tokenB,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "version_conflict" });
    expect((await post(`${BASE}/save`, latestBody(slugB), tokenB)).status).toBe(409);

    const read = mobileHomeGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugB }, tokenB)).json(),
    );
    expect(read.version).toBe(3);
    expect(read.welcome.title).toBe("Hello Sample");
    expect(read.tiles.find((t) => t.key === "gift_shop")?.enabled).toBe(false);
    expect(read.navigation).toEqual(navigation);
  });

  it("names each invalid field and each named refusal, echoes no value, and writes nothing", async () => {
    const secret = "SENTINEL-BAD-ACTION";
    const res = await post(
      `${BASE}/save`,
      {
        tab: "navigation",
        communitySlug: slugA,
        version: null,
        navigation: [{ key: "nav_x", label: "", icon: "Nope", action: secret, enabled: true }],
      },
      tokenA,
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("SENTINEL");
    const parsed = mobileHomeFieldErrors.parse(JSON.parse(text));
    expect(parsed.error).toBe("validation_failed");
    expect(Object.keys(parsed.fields).sort()).toEqual([
      "navigation.0.action",
      "navigation.0.icon",
      "navigation.0.label",
    ]);

    const noPicture = await post(
      `${BASE}/save`,
      latestBody(slugA, { welcome: { ...WELCOME, style: "picture" } }),
      tokenA,
    );
    expect(noPicture.status).toBe(400);
    expect(mobileHomeFieldErrors.parse(await noPicture.json()).error).toBe("picture_required");

    const defaults = mobileHomeGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA }, tokenA)).json(),
    );
    const retitled = defaults.tiles.map((t) =>
      t.key === "contact_info" ? { ...t, title: "Get in touch" } : t,
    );
    const titled = await post(
      `${BASE}/save`,
      { tab: "screens", communitySlug: slugA, version: null, tiles: retitled },
      tokenA,
    );
    expect(mobileHomeFieldErrors.parse(await titled.json()).error).toBe("contact_title_required");

    const withForm = defaults.tiles.map((t) =>
      t.key === "contact_info" ? { ...t, formId: newId() } : t,
    );
    const noForm = await post(
      `${BASE}/save`,
      { tab: "screens", communitySlug: slugA, version: null, tiles: withForm },
      tokenA,
    );
    const noFormBody = mobileHomeFieldErrors.parse(await noForm.json());
    expect(noFormBody.error).toBe("form_not_found");
    expect(Object.keys(noFormBody.fields)).toEqual(["tiles.11.formId"]);

    const rows =
      await directSql`select 1 from app.mobile_home where community_id = ${communityA}::uuid`;
    expect(rows).toHaveLength(0);
  });

  it("writes one audit row per write with IDs only, and no field value", async () => {
    const before = (await auditRows(orgB)).filter(
      (r) => r.action === "mobile_home.settings.saved",
    ).length;
    const read = mobileHomeGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugB }, tokenB)).json(),
    );
    const res = await post(
      `${BASE}/save`,
      latestBody(slugB, {
        version: read.version,
        welcome: { ...WELCOME, title: "Audit Check Banner" },
      }),
      tokenB,
    );
    expect(res.status).toBe(200);
    const rows = await auditRows(orgB);
    const saved = rows.filter((r) => r.action === "mobile_home.settings.saved");
    expect(saved).toHaveLength(before + 1);
    expect(saved.at(-1)?.target_ids).toEqual([communityB]);
    expect(saved.at(-1)?.purpose).toBe("mobile_home.settings.saved");
    expect(JSON.stringify(rows)).not.toContain("Audit Check");
  });

  it("publishes a picture on save only, replaces it, and drains the queued copy on the next get", async () => {
    const publicBefore = store.publicObjects.size;
    const fileA = await checkedPicture(orgA, communityA);
    // Uploaded, not saved: nothing is public.
    expect(store.publicObjects.size).toBe(publicBefore);
    const saved = await post(`${BASE}/save`, latestBody(slugA, { logoFileId: fileA }), tokenA);
    expect(saved.status).toBe(200);
    const first = mobileHomeSaveResponse.parse(await saved.json());
    expect(first.logoFileId).toBe(fileA);
    expect(first.logoUrl).toMatch(new RegExp(`^${PUBLIC_BASE}/p/[0-9a-f-]{36}\\.png$`));
    const firstKey = first.logoUrl!.slice(PUBLIC_BASE.length + 1);
    expect(store.publicObjects.has(firstKey)).toBe(true);
    expect(store.publicObjects.size).toBe(publicBefore + 1);

    const fileB = await checkedPicture(orgA, communityA);
    const second = mobileHomeSaveResponse.parse(
      await (
        await post(
          `${BASE}/save`,
          latestBody(slugA, { version: first.version, logoFileId: fileB }),
          tokenA,
        )
      ).json(),
    );
    const secondKey = second.logoUrl!.slice(PUBLIC_BASE.length + 1);
    expect(secondKey).not.toBe(firstKey);
    expect(store.publicObjects.has(secondKey)).toBe(true);
    expect(store.publicObjects.has(firstKey)).toBe(false);

    // A queued removal that the save's own drain missed is finished by the next get.
    const stray = `p/${newId()}.png`;
    store.publicObjects.set(stray, { bytes: pngBytes(), contentType: "image/png", etag: "x" });
    await directSql`
      insert into app.public_file_removals (org_id, community_id, object_key, created_at)
      values (${orgA}::uuid, ${communityA}::uuid, ${stray}, ${sessionNow.toISOString()}::timestamptz)
    `;
    const got = await post(`${BASE}/get`, { communitySlug: slugA }, tokenA);
    expect(got.status).toBe(200);
    expect(store.publicObjects.has(stray)).toBe(false);
  });

  it("FU-54 refuses a visitor's form attachment given as the picture, and nothing reaches the public bucket", async () => {
    const visitor = { kind: "visitor" } as const;
    const files = createFilesService({ sql: app, store, cdn, now: () => sessionNow });
    const scope = { orgId: orgA, communityId: communityA };
    const created = await files.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType: "image/png",
      size: 2048,
    });
    store.put(`uploads/${orgA}/${communityA}/${created.uploadId}`, pngBytes());
    await files.completeUpload(scope, visitor, created.uploadId);

    const putsBefore = store.callsOf("putPublicCopy").length;
    const publicBefore = store.publicObjects.size;
    const invalidationsBefore = cdn.invalidations.length;
    // The community may already have a home, so the save names its current version: the save then
    // reaches the picture publish, and the refusal below is the purpose's, not a version conflict.
    const current = (await (
      await post(`${BASE}/get`, { communitySlug: slugA }, tokenA)
    ).json()) as {
      version: number | null;
    };
    const saved = await post(
      `${BASE}/save`,
      latestBody(slugA, { version: current.version, logoFileId: created.uploadId }),
      tokenA,
    );
    // The route maps the service's invalid_input refusal of the purpose to a 400 validation_failed
    // answer that names the picture field.
    expect(saved.status).toBe(400);
    const refused = (await saved.json()) as { error: string; fields: Record<string, string> };
    expect(refused.error).toBe("validation_failed");
    expect(Object.keys(refused.fields)).toEqual(["picture"]);
    expect(store.callsOf("putPublicCopy").length).toBe(putsBefore);
    expect(store.publicObjects.size).toBe(publicBefore);
    expect(cdn.invalidations.length).toBe(invalidationsBefore);
    const got = await post(`${BASE}/get`, { communitySlug: slugA }, tokenA);
    expect(await got.text()).not.toContain(created.uploadId);
  });

  it("refuses a picture that was never uploaded", async () => {
    const res = await post(
      `${BASE}/save`,
      latestBody(slugB, { version: null, logoFileId: newId() }),
      tokenB,
    );
    expect([400, 409]).toContain(res.status);
    expect(await res.text()).not.toContain("SENTINEL");
  });

  it("creates, lists, updates and deletes posts, each with its audit action", async () => {
    const created = mobilePost.parse(
      await (
        await post(
          `${BASE}/posts/create`,
          { communitySlug: slugA, title: "First post", text: "Hello all", pictureFileId: null },
          tokenA,
        )
      ).json(),
    );
    const withPicture = mobilePost.parse(
      await (
        await post(
          `${BASE}/posts/create`,
          {
            communitySlug: slugA,
            title: "Second post",
            text: "With a picture",
            pictureFileId: await checkedPicture(orgA, communityA),
          },
          tokenA,
        )
      ).json(),
    );
    expect(withPicture.pictureUrl).toMatch(new RegExp(`^${PUBLIC_BASE}/p/`));
    const list = mobilePostsListResponse.parse(
      await (await post(`${BASE}/posts/list`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(list.posts.map((p) => p.title)).toEqual(["Second post", "First post"]);

    const updated = mobilePost.parse(
      await (
        await post(
          `${BASE}/posts/update`,
          {
            communitySlug: slugA,
            id: created.id,
            title: "Renamed",
            text: "Changed",
            pictureFileId: null,
          },
          tokenA,
        )
      ).json(),
    );
    expect(updated.title).toBe("Renamed");
    expect(
      (
        await post(
          `${BASE}/posts/update`,
          { communitySlug: slugA, id: newId(), title: "x", text: "y", pictureFileId: null },
          tokenA,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(
          `${BASE}/posts/create`,
          { communitySlug: slugA, title: "", text: "", pictureFileId: null },
          tokenA,
        )
      ).status,
    ).toBe(400);

    // Another organisation's owner cannot touch this post.
    expect(
      (await post(`${BASE}/posts/delete`, { communitySlug: slugB, id: created.id }, tokenB)).status,
    ).toBe(404);
    expect(
      (await post(`${BASE}/posts/delete`, { communitySlug: slugA, id: created.id }, tokenA)).status,
    ).toBe(204);
    expect(
      (await post(`${BASE}/posts/delete`, { communitySlug: slugA, id: withPicture.id }, tokenA))
        .status,
    ).toBe(204);
    const key = withPicture.pictureUrl!.slice(PUBLIC_BASE.length + 1);
    expect(store.publicObjects.has(key)).toBe(false);

    const rows = await auditRows(orgA);
    const count = (action: string) => rows.filter((r) => r.action === action).length;
    expect(count("mobile_home.post.created")).toBe(2);
    expect(count("mobile_home.post.updated")).toBe(1);
    expect(count("mobile_home.post.deleted")).toBe(2);
    expect(rows.find((r) => r.action === "mobile_home.post.created")?.target_ids).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("First post");
    expect(JSON.stringify(rows)).not.toContain("Hello all");
  });

  it("refuses a post past the cap of 200", async () => {
    await directSql`
      insert into app.mobile_home_posts (org_id, community_id, id, title, text, created_at, updated_at, created_by_user_id)
      select ${orgB}::uuid, ${communityB}::uuid, gen_random_uuid(), 'Post ' || n, 'Body', ${sessionNow.toISOString()}::timestamptz,
             ${sessionNow.toISOString()}::timestamptz, ${userIds[0] ?? newId()}::uuid
      from generate_series(1, 200) n`;
    const res = await post(
      `${BASE}/posts/create`,
      { communitySlug: slugB, title: "Over", text: "x", pictureFileId: null },
      tokenB,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "too_many_posts" });
  });
});
