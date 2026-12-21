import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import {
  communityInfoFieldErrors,
  communityInfoGetResponse,
  communityInfoProfile,
} from "@community-hub/contracts/community-info";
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
import { communityInfoRoutes, type CommunityInfoPorts } from "./community-info-routes.js";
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
const PORT = 18721;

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

const BASE = "/v1/community-info";
const ZONE = "Australia/Sydney";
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

describe("community info routes integration tests (real DB, in-memory file store)", () => {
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
  const orgRo = newId();
  const communityA = newId();
  const communityA2 = newId();
  const communityB = newId();
  const communityRo = newId();
  const sfx = newId().slice(-8);
  const slugA = `ci-a-${sfx}`;
  const slugA2 = `ci-a2-${sfx}`;
  const slugB = `ci-b-${sfx}`;
  const slugRo = `ci-ro-${sfx}`;

  let tokenA: string;
  let tokenB: string;
  let tokenRo: string;
  let tokenNoGrant: string;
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

  function portsFor(sql: unknown): CommunityInfoPorts {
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

  function saveBody(slug: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      communitySlug: slug,
      version: null,
      siteTitle: "St Synthetic Parish",
      siteDescription: null,
      denomination: "Catholic",
      missionStatement: null,
      description: null,
      physicalAddress: "1 Example St, Sampletown",
      mailingAddress: null,
      phone: "02 9000 0000",
      emergencyPhone: null,
      fax: null,
      generalEmail: "office@example.org",
      website: "https://example.org",
      timeZone: ZONE,
      logoFileId: null,
      ...over,
    };
  }

  async function checkedLogo(org: string, community: string): Promise<string> {
    const files = createFilesService({ sql: app, store, cdn, now: () => sessionNow });
    const scope = { orgId: org, communityId: community };
    const created = await files.createUpload(scope, uploader, {
      purpose: "community_logo",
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
      where org_id = ${org}::uuid and action like 'community_info.%'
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
      routes: communityInfoRoutes({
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

    await seedOrg(
      orgA,
      [
        { id: communityA, slug: slugA, name: "Ops Name Of A" },
        { id: communityA2, slug: slugA2 },
      ],
      "active",
    );
    await seedOrg(orgB, [{ id: communityB, slug: slugB }], "active");
    await seedOrg(orgRo, [{ id: communityRo, slug: slugRo }], "canceled");

    tokenA = (await ownerOf(orgA, communityA, "admin")).accessToken;
    tokenB = (await ownerOf(orgB, communityB, "other")).accessToken;
    tokenRo = (await ownerOf(orgRo, communityRo, "ro")).accessToken;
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

  it("answers get with no profile and the ops name before the first save", async () => {
    const res = await post(`${BASE}/get`, { communitySlug: slugA }, tokenA);
    expect(res.status).toBe(200);
    expect(communityInfoGetResponse.parse(await res.json())).toEqual({
      profile: null,
      opsName: "Ops Name Of A",
    });
    const noName = communityInfoGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA2 }, tokenA)).json(),
    );
    expect(noName.opsName).toBeNull();
  });

  it("refuses a caller with no grant, a role elsewhere and no session, and audits the denial", async () => {
    for (const path of ["get", "save"]) {
      const body = path === "get" ? { communitySlug: slugA } : saveBody(slugA);
      expect((await post(`${BASE}/${path}`, body, tokenNoGrant)).status).toBe(403);
      // An owner of another organisation holds the permission there, not here.
      expect((await post(`${BASE}/${path}`, body, tokenB)).status).toBe(403);
      expect((await post(`${BASE}/${path}`, body)).status).toBe(401);
    }
    const unsaved = communityInfoGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(unsaved.profile).toBeNull();
  });

  it("saves the first profile at version 1, then bumps it, and refuses a stale or a repeated first save", async () => {
    const first = await post(`${BASE}/save`, saveBody(slugA2), tokenA);
    expect(first.status).toBe(200);
    expect(communityInfoProfile.parse(await first.json())).toMatchObject({
      siteTitle: "St Synthetic Parish",
      version: 1,
      timeZone: ZONE,
      logoUrl: null,
    });
    const second = communityInfoProfile.parse(
      await (
        await post(
          `${BASE}/save`,
          saveBody(slugA2, { version: 1, siteTitle: "Renamed Parish" }),
          tokenA,
        )
      ).json(),
    );
    expect(second).toMatchObject({ siteTitle: "Renamed Parish", version: 2 });

    const stale = await post(`${BASE}/save`, saveBody(slugA2, { version: 1 }), tokenA);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "version_conflict" });
    const again = await post(`${BASE}/save`, saveBody(slugA2), tokenA);
    expect(again.status).toBe(409);

    const read = communityInfoGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA2 }, tokenA)).json(),
    );
    expect(read.profile).toMatchObject({ siteTitle: "Renamed Parish", version: 2 });
  });

  it("names each invalid field, echoes no value, and writes nothing", async () => {
    const secret = "SENTINEL-NOT-AN-EMAIL";
    const res = await post(
      `${BASE}/save`,
      saveBody(slugB, { generalEmail: secret, phone: "abc", siteTitle: "  " }),
      tokenB,
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("SENTINEL");
    const parsed = communityInfoFieldErrors.parse(JSON.parse(text));
    expect(Object.keys(parsed.fields).sort()).toEqual(["generalEmail", "phone", "siteTitle"]);
    const rows =
      await directSql`select 1 from app.community_profiles where community_id = ${communityB}::uuid`;
    expect(rows).toHaveLength(0);
  });

  it("writes one audit row with IDs only, and no field value", async () => {
    const res = await post(
      `${BASE}/save`,
      saveBody(slugB, { siteTitle: "Audit Check Parish", phone: "02 9111 1111" }),
      tokenB,
    );
    expect(res.status).toBe(200);
    const rows = await auditRows(orgB);
    const saved = rows.filter((r) => r.action === "community_info.profile.saved");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.target_ids).toEqual([communityB]);
    expect(JSON.stringify(rows)).not.toContain("Audit Check");
    expect(JSON.stringify(rows)).not.toContain("9111");
    const denied = await auditRows(orgA);
    expect(denied.some((r) => r.action === "community_info.permission.denied")).toBe(true);
  });

  it("publishes a logo, replaces it and queues the old public copy for removal, and removes it", async () => {
    const fileA = await checkedLogo(orgA, communityA);
    const first = communityInfoProfile.parse(
      await (await post(`${BASE}/save`, saveBody(slugA, { logoFileId: fileA }), tokenA)).json(),
    );
    expect(first.logoFileId).toBe(fileA);
    expect(first.logoUrl).toMatch(new RegExp(`^${PUBLIC_BASE}/p/[0-9a-f-]{36}\\.png$`));
    const firstKey = first.logoUrl!.slice(PUBLIC_BASE.length + 1);
    expect(store.publicObjects.has(firstKey)).toBe(true);
    expect(store.publicObjects.get(firstKey)?.contentType).toBe("image/png");

    const fileB = await checkedLogo(orgA, communityA);
    const second = communityInfoProfile.parse(
      await (
        await post(
          `${BASE}/save`,
          saveBody(slugA, { version: first.version, logoFileId: fileB }),
          tokenA,
        )
      ).json(),
    );
    const secondKey = second.logoUrl!.slice(PUBLIC_BASE.length + 1);
    expect(secondKey).not.toBe(firstKey);
    expect(store.publicObjects.has(secondKey)).toBe(true);
    const queued = await directSql`
      select 1 from app.public_file_removals where community_id = ${communityA}::uuid and object_key = ${firstKey}
    `;
    expect(queued.length > 0 || !store.publicObjects.has(firstKey)).toBe(true);

    // Saving again without touching the logo keeps it.
    const kept = communityInfoProfile.parse(
      await (
        await post(
          `${BASE}/save`,
          saveBody(slugA, { version: second.version, logoFileId: fileB, siteTitle: "Kept Logo" }),
          tokenA,
        )
      ).json(),
    );
    expect(kept.logoUrl).toBe(second.logoUrl);

    const removed = communityInfoProfile.parse(
      await (
        await post(
          `${BASE}/save`,
          saveBody(slugA, { version: kept.version, logoFileId: null }),
          tokenA,
        )
      ).json(),
    );
    expect(removed).toMatchObject({ logoFileId: null, logoUrl: null });
    const queuedSecond = await directSql`
      select 1 from app.public_file_removals where community_id = ${communityA}::uuid and object_key = ${secondKey}
    `;
    expect(queuedSecond.length > 0 || !store.publicObjects.has(secondKey)).toBe(true);
  });

  it("FU-54 refuses a visitor's form attachment given as the logo, and nothing reaches the public bucket", async () => {
    const visitor = { kind: "visitor" } as const;
    const files = createFilesService({ sql: app, store, cdn, now: () => sessionNow });
    const scope = { orgId: orgA, communityId: communityA2 };
    const created = await files.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType: "image/png",
      size: 2048,
    });
    store.put(`uploads/${orgA}/${communityA2}/${created.uploadId}`, pngBytes());
    await files.completeUpload(scope, visitor, created.uploadId);

    const putsBefore = store.callsOf("putPublicCopy").length;
    const publicBefore = store.publicObjects.size;
    const invalidationsBefore = cdn.invalidations.length;
    const res = await post(
      `${BASE}/save`,
      saveBody(slugA2, { version: 2, logoFileId: created.uploadId }),
      tokenA,
    );
    // The route maps the files service's invalid_input refusal to a 400 invalid answer on the logo.
    expect(res.status).toBe(400);
    const refused = communityInfoFieldErrors.parse(await res.json());
    expect(refused.error).toBe("invalid");
    expect(Object.keys(refused.fields)).toEqual(["logo"]);
    expect(store.callsOf("putPublicCopy").length).toBe(putsBefore);
    expect(store.publicObjects.size).toBe(publicBefore);
    expect(cdn.invalidations.length).toBe(invalidationsBefore);
  });

  it("refuses a logo file of another community, and a file that is not a logo", async () => {
    const foreign = await checkedLogo(orgB, communityB);
    const res = await post(
      `${BASE}/save`,
      saveBody(slugA2, { version: 2, logoFileId: foreign }),
      tokenA,
    );
    expect(res.status).toBe(400);
    expect(communityInfoFieldErrors.parse(await res.json()).fields).toHaveProperty("logo");
    const unknown = await post(
      `${BASE}/save`,
      saveBody(slugA2, { version: 2, logoFileId: newId() }),
      tokenA,
    );
    expect(unknown.status).toBe(400);
    const read = communityInfoGetResponse.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA2 }, tokenA)).json(),
    );
    expect(read.profile?.logoFileId).toBeNull();
  });

  it("refuses a save in a read-only community with 402, and still answers get", async () => {
    expect((await post(`${BASE}/save`, saveBody(slugRo), tokenRo)).status).toBe(402);
    expect((await post(`${BASE}/get`, { communitySlug: slugRo }, tokenRo)).status).toBe(200);
  });
});
