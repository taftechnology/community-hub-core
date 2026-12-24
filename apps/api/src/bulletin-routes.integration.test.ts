import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import {
  bulletinDetail,
  bulletinsListResponse,
  bulletinsRecentResponse,
  bulletinsUrlResponse,
} from "@community-hub/contracts/bulletins";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createBulletinsRepository } from "@community-hub/engagement";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createHousehold, createPerson } from "@community-hub/people";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { createItemAnnouncer } from "./item-announcer.js";
import { bulletinRoutes, type BulletinPorts } from "./bulletin-routes.js";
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
const PORT = 18491;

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

const SYNTHETIC_TITLE = "Baptism of Ava Testchild, 4";
const ZONE = "Australia/Sydney";
const BASE = "/v1/engagement/bulletins";
const manager: FileActor = {
  userId: "00000000-0000-4000-8000-0000000000aa",
  permissions: ["bulletins.manage"],
};

function pdfBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

describe("bulletin routes integration tests (real DB, in-memory file store)", () => {
  const sessionNow = new Date("2026-11-01T12:00:00Z");
  let repoClock = new Date("2026-11-01T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let directSql: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const housekeepingFailures: string[] = [];

  const orgA = newId();
  const orgNoEnt = newId();
  const orgRo = newId();
  const communityA = newId();
  const communityB = newId();
  const communityNoEnt = newId();
  const communityRo = newId();
  const sfx = newId().slice(-8);
  const slugA = `bul-a-${sfx}`;
  const slugB = `bul-b-${sfx}`;
  const slugNoEnt = `bul-noent-${sfx}`;
  const slugRo = `bul-ro-${sfx}`;
  const slugNoGrant = `bul-nogrant-${sfx}`;
  const communityNoGrant = newId();

  let tokenA: string;
  let userA: string;
  let tokenNoEnt: string;
  let tokenNoGrant: string;
  let tokenRo: string;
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

  function portsFor(sql: unknown): BulletinPorts {
    const typed = sql as typeof app;
    const files = createFilesService({ sql: typed, store, cdn, now: () => repoClock });
    return {
      files,
      bulletins: createBulletinsRepository({
        sql: typed,
        files,
        publicBaseUrl: "https://files.example.test",
        announcer: createItemAnnouncer(),
        now: () => repoClock,
      }),
    };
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

  function fullFiles() {
    return createFilesService({ sql: app, store, cdn, now: () => repoClock });
  }

  async function checkedFile(org: string, community: string): Promise<string> {
    const files = fullFiles();
    const scope = { orgId: org, communityId: community };
    const created = await files.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 2048,
    });
    store.put(`uploads/${org}/${community}/${created.uploadId}`, pdfBytes());
    await files.completeUpload(scope, manager, created.uploadId);
    return created.uploadId;
  }

  function textBody(
    slug: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      communitySlug: slug,
      title: "Notices",
      kind: "text",
      html: "<p>Picnic <b>Sunday</b></p>",
      status: "draft",
      timeZone: ZONE,
      ...overrides,
    };
  }

  /** A scheduled bulletin whose email staff have chosen. */
  async function scheduleWithEmail(
    bulletins: BulletinPorts["bulletins"],
    scope: { orgId: string; communityId: string },
    publishAt: Date,
  ) {
    const saved = await withRequest({ requestId: newId() }, () =>
      bulletins.save(scope, {
        title: "Scheduled with email",
        kind: "text",
        html: "<p>x</p>",
        status: "publish",
        publishAt,
        publishDate: "2026-11-01",
        timeZone: ZONE,
        actorUserId: newId(),
        announcement: {
          setting: { email: true, audience: "everyone", ids: [] },
          confirmed: true,
          actorKind: "user",
        },
      }),
    );
    expect(saved.status).toBe("scheduled");
    return saved;
  }

  async function emailOf(id: string) {
    const [row] = await directSql<{ broadcasts: number; outcome: string | null }[]>`
      select
        (select count(*)::int from app.broadcasts where item_id = ${id}::uuid) as broadcasts,
        (select outcome from app.announcements where item_id = ${id}::uuid) as outcome
    `;
    return row;
  }

  async function setBilling(org: string, status: string) {
    await platform`
      update platform.billing_accounts set stripe_status = ${status}
      where organisation_id = ${org}::uuid
    `;
  }

  async function auditRows(
    org: string,
  ): Promise<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]> {
    return directSql<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids, purpose
      from app.audit_events
      where org_id = ${org}::uuid and action like 'engagement.%'
      order by seq
    `;
  }

  async function seedOrg(
    org: string,
    communities: { id: string; slug: string }[],
    planEntitled: boolean,
    stripeStatus: string,
  ): Promise<void> {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${org}::uuid, ${`bul-org-${org.slice(-8)}`}, 'au', 'implicit')
      `;
      for (const c of communities) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${c.id}::uuid, ${org}::uuid, ${c.slug}, 'au')
        `;
      }
    });
    const planKey = `bul_plan_${org.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: planEntitled ? [{ key: "module.engagement", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: org, planKey, now: sessionNow });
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
      routes: bulletinRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => sessionNow,
        apiHostname: API_HOSTNAME,
        sendingEnabled: () => true,
        pushSendingEnabled: async () => false,
        log: () => undefined,
        guardLog: () => undefined,
        housekeepingLog: ({ errorClass }) => {
          housekeepingFailures.push(errorClass);
        },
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
        { id: communityA, slug: slugA },
        { id: communityB, slug: slugB },
        { id: communityNoGrant, slug: slugNoGrant },
      ],
      true,
      "active",
    );
    await seedOrg(orgNoEnt, [{ id: communityNoEnt, slug: slugNoEnt }], false, "active");
    await seedOrg(orgRo, [{ id: communityRo, slug: slugRo }], true, "canceled");

    const a = await ownerOf(orgA, communityA, "admin");
    tokenA = a.accessToken;
    userA = a.userId;
    tokenNoEnt = (await ownerOf(orgNoEnt, communityNoEnt, "noent")).accessToken;
    tokenRo = (await ownerOf(orgRo, communityRo, "ro")).accessToken;
    // Signed in, but with no grant in community A's sibling community.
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

  it("runs a text bulletin through save, get, view, set-status, duplicate and delete", async () => {
    const saved = await post(`${BASE}/save`, textBody(slugA), tokenA);
    expect(saved.status).toBe(200);
    const detail = bulletinDetail.parse(await saved.json());
    expect(detail).toMatchObject({
      title: "Notices",
      kind: "text",
      status: "draft",
      html: "<p>Picnic <strong>Sunday</strong></p>",
      author: "Unknown",
      views: 0,
    });

    const get = bulletinDetail.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA, id: detail.id }, tokenA)).json(),
    );
    expect(get.views).toBe(0);
    const viewed = bulletinDetail.parse(
      await (await post(`${BASE}/view`, { communitySlug: slugA, id: detail.id }, tokenA)).json(),
    );
    expect(viewed.views).toBe(1);
    const again = bulletinDetail.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA, id: detail.id }, tokenA)).json(),
    );
    expect(again.views).toBe(1);

    const published = bulletinDetail.parse(
      await (
        await post(
          `${BASE}/set-status`,
          { communitySlug: slugA, id: detail.id, status: "published", timeZone: ZONE },
          tokenA,
        )
      ).json(),
    );
    expect(published.status).toBe("published");

    const copy = bulletinDetail.parse(
      await (
        await post(`${BASE}/duplicate`, { communitySlug: slugA, id: detail.id }, tokenA)
      ).json(),
    );
    expect(copy.id).not.toBe(detail.id);
    expect(copy.status).toBe("draft");

    const listed = bulletinsListResponse.parse(
      await (await post(`${BASE}/list`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(listed.bulletins.map((b) => b.id)).toEqual(expect.arrayContaining([detail.id, copy.id]));
    expect(listed.stats.total).toBe(listed.bulletins.length);

    const removed = await post(
      `${BASE}/delete`,
      { communitySlug: slugA, ids: [detail.id, copy.id] },
      tokenA,
    );
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ deleted: 2 });
    expect(
      (await post(`${BASE}/get`, { communitySlug: slugA, id: detail.id }, tokenA)).status,
    ).toBe(404);
  });

  it("opens and downloads a PDF with the fixed filename, counting a download only for download", async () => {
    const fileId = await checkedFile(orgA, communityA);
    const saved = bulletinDetail.parse(
      await (
        await post(
          `${BASE}/save`,
          {
            communitySlug: slugA,
            title: "Weekly",
            kind: "pdf",
            fileId,
            status: "publish",
            timeZone: ZONE,
          },
          tokenA,
        )
      ).json(),
    );
    expect(saved).toMatchObject({ kind: "pdf", status: "published", fileId });
    expect(store.publicObjects.size).toBeGreaterThan(0);

    const before = store.callsOf("presignGet").length;
    const open = bulletinsUrlResponse.parse(
      await (await post(`${BASE}/open`, { communitySlug: slugA, id: saved.id }, tokenA)).json(),
    );
    expect(open.url).toMatch(/^https:\/\//);
    const afterOpen = bulletinDetail.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA, id: saved.id }, tokenA)).json(),
    );
    expect(afterOpen.downloads).toBe(0);
    expect(afterOpen.views).toBe(0);

    bulletinsUrlResponse.parse(
      await (await post(`${BASE}/download`, { communitySlug: slugA, id: saved.id }, tokenA)).json(),
    );
    const afterDownload = bulletinDetail.parse(
      await (await post(`${BASE}/get`, { communitySlug: slugA, id: saved.id }, tokenA)).json(),
    );
    expect(afterDownload.downloads).toBe(1);

    const gets = store.callsOf("presignGet").slice(before);
    expect(gets).toHaveLength(2);
    // Open shows the PDF in the browser; Download saves it.
    expect(gets.map((c) => (c.args as { disposition: string }).disposition)).toEqual([
      "inline",
      "attachment",
    ]);
    for (const call of gets) {
      expect((call.args as { filename: string }).filename).toBe("bulletin.pdf");
    }
  });

  it("promotes a scheduled bulletin on list once the clock passes its time", async () => {
    const publishAt = new Date(repoClock.getTime() + 60 * 60 * 1000);
    const saved = bulletinDetail.parse(
      await (
        await post(
          `${BASE}/save`,
          textBody(slugA, {
            title: "Scheduled notices",
            status: "publish",
            publishAt: publishAt.toISOString(),
            publishDate: "2026-11-01",
          }),
          tokenA,
        )
      ).json(),
    );
    expect(saved.status).toBe("scheduled");
    const early = bulletinsListResponse.parse(
      await (await post(`${BASE}/list`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(early.bulletins.find((b) => b.id === saved.id)?.status).toBe("scheduled");

    repoClock = new Date(publishAt.getTime() + 1000);
    try {
      const late = bulletinsListResponse.parse(
        await (await post(`${BASE}/list`, { communitySlug: slugA }, tokenA)).json(),
      );
      expect(late.bulletins.find((b) => b.id === saved.id)?.status).toBe("published");
    } finally {
      repoClock = new Date("2026-11-01T12:00:00Z");
    }
  });

  it("answers 403 and audits the denial when the caller holds no grant", async () => {
    const response = await post(`${BASE}/list`, { communitySlug: slugNoGrant }, tokenNoGrant);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
    const denied = (await auditRows(orgA)).filter(
      (row) => row.action === "engagement.permission.denied",
    );
    expect(denied.length).toBeGreaterThanOrEqual(1);
  });

  it("answers 403 for a community without module.engagement", async () => {
    for (const name of ["list", "save"]) {
      const body = name === "save" ? textBody(slugNoEnt) : { communitySlug: slugNoEnt };
      expect((await post(`${BASE}/${name}`, body, tokenNoEnt)).status).toBe(403);
    }
  });

  it("keeps community B's bulletins invisible from community A", async () => {
    const { bulletins } = portsFor(app);
    const other = await bulletins.save(
      { orgId: orgA, communityId: communityB },
      {
        title: "Other community",
        kind: "text",
        html: "<p>x</p>",
        status: "draft",
        publishAt: null,
        publishDate: null,
        timeZone: ZONE,
        actorUserId: userA,
      },
    );
    for (const name of ["get", "view", "open", "download", "duplicate"]) {
      const response = await post(
        `${BASE}/${name}`,
        { communitySlug: slugA, id: other.id },
        tokenA,
      );
      expect(response.status, name).toBe(404);
    }
    expect(
      (
        await post(
          `${BASE}/set-status`,
          { communitySlug: slugA, id: other.id, status: "published", timeZone: ZONE },
          tokenA,
        )
      ).status,
    ).toBe(404);
    const listed = bulletinsListResponse.parse(
      await (await post(`${BASE}/list`, { communitySlug: slugA }, tokenA)).json(),
    );
    expect(listed.bulletins.some((b) => b.id === other.id)).toBe(false);
    const deleted = await post(`${BASE}/delete`, { communitySlug: slugA, ids: [other.id] }, tokenA);
    expect(await deleted.json()).toEqual({ deleted: 0 });
    expect((await bulletins.get({ orgId: orgA, communityId: communityB }, other.id)).id).toBe(
      other.id,
    );
  });

  it("refuses 101 ids in one delete with 400", async () => {
    const ids = Array.from({ length: 101 }, () => newId());
    expect((await post(`${BASE}/delete`, { communitySlug: slugA, ids }, tokenA)).status).toBe(400);
  });

  it("audits save, status change, duplicate and delete with IDs only, never a title, and records usage", async () => {
    const saved = bulletinDetail.parse(
      await (
        await post(`${BASE}/save`, textBody(slugA, { title: SYNTHETIC_TITLE }), tokenA)
      ).json(),
    );
    await post(
      `${BASE}/set-status`,
      { communitySlug: slugA, id: saved.id, status: "published", timeZone: ZONE },
      tokenA,
    );
    const copy = bulletinDetail.parse(
      await (
        await post(`${BASE}/duplicate`, { communitySlug: slugA, id: saved.id }, tokenA)
      ).json(),
    );
    await post(`${BASE}/delete`, { communitySlug: slugA, ids: [saved.id, copy.id] }, tokenA);

    const rows = await auditRows(orgA);
    const mine = rows.filter((row) => row.target_ids.includes(saved.id));
    expect(mine.map((row) => row.action)).toEqual([
      "engagement.bulletin.saved",
      "engagement.bulletin.status_changed",
      "engagement.bulletin.deleted",
    ]);
    const dup = rows.filter((row) => row.target_ids.includes(copy.id)).map((row) => row.action);
    expect(dup).toEqual(["engagement.bulletin.duplicated", "engagement.bulletin.deleted"]);
    for (const row of rows) {
      expect(row.purpose).toBe(row.action);
      expect(JSON.stringify(row)).not.toContain("Baptism");
      expect(JSON.stringify(row)).not.toContain("Testchild");
    }
    expect(mine.every((row) => row.actor_id === userA)).toBe(true);

    const usage = await directSql<{ n: string }[]>`
      select coalesce(sum(success_count), 0)::text as n
      from app.usage_facts_daily
      where org_id = ${orgA}::uuid and feature_key = 'engagement.bulletins'
    `;
    expect(Number(usage[0]?.n)).toBeGreaterThanOrEqual(2);
  });

  it("in a read-only community, list still clears removals and writes are refused with 402", async () => {
    const { bulletins } = portsFor(app);
    const files = fullFiles();
    const scope = { orgId: orgRo, communityId: communityRo };
    const publishAt = new Date(repoClock.getTime() + 60 * 60 * 1000);
    const scheduled = await scheduleWithEmail(bulletins, scope, publishAt);

    // A removal queued before the community went read-only.
    const key = `p/${newId()}.pdf`;
    store.publicObjects.set(key, {
      bytes: pdfBytes(),
      contentType: "application/pdf",
      etag: '"x"',
    });
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, scope, (tx) => files.queueRemoval(tx, scope, key)),
    );

    repoClock = new Date(publishAt.getTime() + 1000);
    try {
      const response = await post(`${BASE}/list`, { communitySlug: slugRo }, tokenRo);
      expect(response.status).toBe(200);
      const listed = bulletinsListResponse.parse(await response.json());
      // Due, and waiting: nothing is queued or settled while the community can't write.
      expect(listed.bulletins.find((b) => b.id === scheduled.id)?.status).toBe("scheduled");
      expect(await emailOf(scheduled.id)).toEqual({ broadcasts: 0, outcome: null });
      expect(store.publicObjects.has(key)).toBe(false);
      expect(listed.pendingRemovals).toBe(0);

      expect((await post(`${BASE}/save`, textBody(slugRo), tokenRo)).status).toBe(402);
      expect(
        (await post(`${BASE}/duplicate`, { communitySlug: slugRo, id: scheduled.id }, tokenRo))
          .status,
      ).toBe(402);

      await setBilling(orgRo, "active");
      const after = bulletinsListResponse.parse(
        await (await post(`${BASE}/list`, { communitySlug: slugRo }, tokenRo)).json(),
      );
      expect(after.bulletins.find((b) => b.id === scheduled.id)?.status).toBe("published");
      expect(await emailOf(scheduled.id)).toEqual({ broadcasts: 1, outcome: "queued" });
    } finally {
      await setBilling(orgRo, "canceled");
      repoClock = new Date("2026-11-01T12:00:00Z");
    }
  });

  it("in a suspended community, a due bulletin and its email wait for the suspension to end", async () => {
    const scope = { orgId: orgA, communityId: communityA };
    const publishAt = new Date(repoClock.getTime() + 60 * 60 * 1000);
    const scheduled = await scheduleWithEmail(portsFor(app).bulletins, scope, publishAt);
    repoClock = new Date(publishAt.getTime() + 1000);
    const list = async () => {
      const response = await post(`${BASE}/list`, { communitySlug: slugA }, tokenA);
      expect(response.status).toBe(200);
      return bulletinsListResponse
        .parse(await response.json())
        .bulletins.find((b) => b.id === scheduled.id)?.status;
    };
    try {
      await platform`
        update platform.communities set suspended_at = now(), suspended_reason = 'other'
        where id = ${communityA}::uuid
      `;
      expect(await list()).toBe("scheduled");
      expect(await emailOf(scheduled.id)).toEqual({ broadcasts: 0, outcome: null });

      await platform`
        update platform.communities set suspended_at = null, suspended_reason = null
        where id = ${communityA}::uuid
      `;
      expect(await list()).toBe("published");
      expect(await emailOf(scheduled.id)).toEqual({ broadcasts: 1, outcome: "queued" });
    } finally {
      await platform`
        update platform.communities set suspended_at = null, suspended_reason = null
        where id = ${communityA}::uuid
      `;
      repoClock = new Date("2026-11-01T12:00:00Z");
    }
  });

  it("keeps answering a list with 200 when the store cannot delete a public copy, and keeps the row", async () => {
    store.failOn.add("deletePublic");
    try {
      const files = fullFiles();
      const scope = { orgId: orgA, communityId: communityA };
      const key = `p/${newId()}.pdf`;
      store.publicObjects.set(key, {
        bytes: pdfBytes(),
        contentType: "application/pdf",
        etag: '"x"',
      });
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, scope, (tx) => files.queueRemoval(tx, scope, key)),
      );
      const response = await post(`${BASE}/list`, { communitySlug: slugA }, tokenA);
      expect(response.status).toBe(200);
      const listed = bulletinsListResponse.parse(await response.json());
      expect(listed.pendingRemovals).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(housekeepingFailures)).not.toContain(SYNTHETIC_TITLE);
    } finally {
      store.failOn.delete("deletePublic");
    }
  });

  it("dash pin 10: the recent read promotes nothing: a due scheduled bulletin stays scheduled afterwards", async () => {
    const dueId = newId();
    await directSql`
      insert into app.bulletins (
        org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at,
        views, downloads, author_user_id, created_at, updated_at
      ) values (
        ${orgA}::uuid, ${communityA}::uuid, ${dueId}::uuid, 'Due scheduled', 'text', '<p>Due.</p>',
        'scheduled', '2026-11-01'::date, '2026-11-01T11:00:00.000Z'::timestamptz,
        0, 0, ${userA}::uuid, ${sessionNow}, ${sessionNow}
      )
    `;

    const response = await post(`${BASE}/recent`, { communitySlug: slugA }, tokenA);
    expect(response.status).toBe(200);
    const recent = bulletinsRecentResponse.parse(await response.json());
    expect(recent.bulletins.map((b) => b.id)).not.toContain(dueId);

    const stored = await directSql<
      { status: string; published_at: Date | null; public_object_key: string | null }[]
    >`
      select status, published_at, public_object_key from app.bulletins where id = ${dueId}::uuid
    `;
    expect(stored).toEqual([{ status: "scheduled", published_at: null, public_object_key: null }]);
  });

  it("dash pin 21: the recent author follows the list's name rule: a user linked to a minor shows Unknown, and the minor's name is never sent", async () => {
    const scope = { orgId: orgA, communityId: communityA };
    const minorName = "Testchild Minor";
    const personId = await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now: sessionNow,
          label: "Synthetic Household",
          actorUserId: userA,
        });
        return (
          await createPerson(tx, kms, KEY_ARN, {
            now: sessionNow,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2022-05-01",
            givenName: "Testchild",
            familyName: "Minor",
            email: null,
            phone: null,
            actorUserId: userA,
          })
        ).personId;
      }),
    );
    // The bulletin is saved before the link exists, so set-up does not depend on the link.
    const saved = bulletinDetail.parse(
      await (
        await post(
          `${BASE}/save`,
          textBody(slugA, { title: "Minor's author", status: "publish" }),
          tokenA,
        )
      ).json(),
    );
    const linkId = newId();
    await directSql`
      insert into app.user_links (id, org_id, community_id, user_id, person_id)
      values (${linkId}::uuid, ${orgA}::uuid, ${communityA}::uuid, ${userA}::uuid, ${personId}::uuid)
    `;
    try {
      const response = await post(`${BASE}/recent`, { communitySlug: slugA }, tokenA);
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(raw).not.toContain(minorName);
      const recent = bulletinsRecentResponse.parse(JSON.parse(raw));
      expect(recent.bulletins.find((b) => b.id === saved.id)?.author).toBe("Unknown");
    } finally {
      await post(`${BASE}/delete`, { communitySlug: slugA, ids: [saved.id] }, tokenA);
      await directSql`delete from app.user_links where id = ${linkId}::uuid`;
    }
  });
});
