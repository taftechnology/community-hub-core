import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createApp, createImplicitOrganisation, setListing } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDirectoryReader, type DirectoryReader } from "./app-directory.js";
import type { Checkout } from "./checkout.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const T0 = new Date("2026-12-16T00:00:00.000Z");
const CDN = "https://media.example.test/";

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let clock = T0;
let failing = false;
let calls: string[] = [];

const checkout: Checkout<unknown> = async (role, run) => {
  calls.push(role);
  if (failing) {
    throw new Error("synthetic read failure");
  }
  return run(role === "app" ? appSql : platform);
};

function tail(): string {
  return newId().replaceAll("-", "").slice(-10);
}

function url(runtime: Runtime, role: "app" | "platform"): string {
  return `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(url(runtime, "platform"));
  appSql = createPlaintextAppSql(url(runtime, "app"));
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await platform.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

type World = {
  prefix: string;
  appId: string;
  appKey: string;
  otherAppId: string;
  planKey: string;
  reader: DirectoryReader;
};

async function world(): Promise<World> {
  const prefix = `d${tail()}`;
  const appId = newId();
  const otherAppId = newId();
  const fields = {
    name: "Synthetic Directory",
    aliases: [],
    communityTypes: ["church"],
    vertical: "faith-church",
    bundleIds: {},
    pushAppId: null,
    minSupportedVersion: "1.0.0",
  };
  await createApp(platform, { ...fields, id: appId, key: `${prefix}-app`, now: T0 });
  await createApp(platform, { ...fields, id: otherAppId, key: `${prefix}-other`, now: T0 });
  const planKey = `${prefix}_plan`;
  await upsertPlan(platform, {
    key: planKey,
    entitlements: [{ key: "mobile.listing", limit: null }],
  });
  clock = T0;
  failing = false;
  calls = [];
  return {
    prefix,
    appId,
    appKey: `${prefix}-app`,
    otherAppId,
    planKey,
    reader: createDirectoryReader({
      checkout,
      now: () => clock,
      publicBaseUrl: CDN,
      communityHostZone: "example.test",
    }),
  };
}

type Fixture = {
  appId?: string;
  status?: "draft" | "live" | "hidden";
  entitled?: boolean;
  suspended?: boolean;
  typeKey?: string;
  opsName?: string | null;
  siteTitle?: string | null;
  logoKey?: string | null;
  featured?: boolean;
  sortOrder?: number;
};

async function addCommunity(w: World, fixture: Fixture = {}) {
  const slug = `${w.prefix}-${tail()}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const { organisationId, communityId } = created;
  if (fixture.typeKey !== undefined) {
    await direct`update platform.communities set type_key = ${fixture.typeKey} where id = ${communityId}`;
  }
  if (fixture.opsName !== undefined) {
    await direct`update platform.communities set name = ${fixture.opsName} where id = ${communityId}`;
  }
  if (fixture.entitled !== false) {
    await assignPlan(platform, { organisationId, planKey: w.planKey, now: T0 });
  }
  if (fixture.suspended) {
    await direct`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${communityId}`;
  }
  if (fixture.siteTitle !== null) {
    const fileId = fixture.logoKey === undefined || fixture.logoKey === null ? null : newId();
    await withAppTransaction(appSql, { orgId: organisationId, communityId }, async (tx) => {
      if (fileId !== null) {
        await tx`
          insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
          values (${organisationId}, ${communityId}, ${fileId}, 'community_logo', 'image/png', 10, 'ready', 'k', ${newId()}, now(), now())
        `;
      }
      await tx`
        insert into app.community_profiles
          (org_id, community_id, site_title, site_description, time_zone, version, updated_at,
           updated_by_user_id, logo_file_id, logo_public_key)
        values (${organisationId}, ${communityId}, ${fixture.siteTitle ?? "Synthetic Parish"},
          'A synthetic description', 'Australia/Sydney', 1, now(), ${newId()},
          ${fileId}, ${fixture.logoKey ?? null})
      `;
    });
  }
  const status = fixture.status ?? "live";
  // A listing for a type the app does not allow cannot be made through setListing, so the rows are
  // inserted as the migrator when the fixture needs that.
  await direct`
    insert into platform.app_listings
      (id, app_id, community_id, status, featured, sort_order, suburb, state, postcode,
       street_address, latitude, longitude, verified, version, created_at, updated_at)
    values (${newId()}, ${fixture.appId ?? w.appId}, ${communityId}, ${status},
      ${fixture.featured ?? false}, ${fixture.sortOrder ?? 0}, 'Synthetic Hill', 'NSW', '2000',
      null, -33.87, 151.21, false, 1, ${T0.toISOString()}::timestamptz, ${T0.toISOString()}::timestamptz)
  `;
  return { slug, communityId, organisationId };
}

async function ids(w: World): Promise<string[]> {
  const result = await w.reader.read(w.appKey);
  return (result?.communities ?? []).map((c) => c.id);
}

describe("the directory reader", () => {
  it("returns a live, entitled church of the app's type and region", async () => {
    const w = await world();
    const church = await addCommunity(w, { siteTitle: "St Synthetic", logoKey: "logos/a.png" });
    const result = await w.reader.read(w.appKey);
    expect(result?.communities).toHaveLength(1);
    expect(result?.communities[0]).toMatchObject({
      id: church.communityId,
      slug: church.slug,
      name: "St Synthetic",
      description: "A synthetic description",
      typeKey: "church",
      typeLabel: expect.any(String),
      logoUrl: "https://media.example.test/logos/a.png",
      suburb: "Synthetic Hill",
      state: "NSW",
      postcode: "2000",
      latitude: -33.87,
      longitude: 151.21,
      siteUrl: `https://${church.slug}.example.test`,
    });
  });

  it("finds the app by an alias and answers null for an unknown name", async () => {
    const w = await world();
    await direct`update platform.mobile_apps set aliases = ${[`${w.prefix}-alias`]}::text[] where id = ${w.appId}`;
    expect((await w.reader.read(`${w.prefix}-alias`))?.app.id).toBe(w.appId);
    expect(await w.reader.read(`${w.prefix}-nothing`)).toBeNull();
  });

  it("leaves out a draft and a hidden listing", async () => {
    const w = await world();
    const live = await addCommunity(w);
    await addCommunity(w, { status: "draft" });
    await addCommunity(w, { status: "hidden" });
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("leaves out a live community whose type the app does not list", async () => {
    const w = await world();
    const live = await addCommunity(w);
    const typeKey = `${w.prefix}ty`;
    await direct`insert into platform.community_types (key, label, default_vertical_pack, created_at)
                 values (${typeKey}, 'Synthetic type', 'faith-church', now())`;
    await addCommunity(w, { typeKey });
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("leaves out a church that is listed live on another app only", async () => {
    const w = await world();
    const live = await addCommunity(w);
    await addCommunity(w, { appId: w.otherAppId });
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("leaves out a suspended community", async () => {
    const w = await world();
    const live = await addCommunity(w);
    await addCommunity(w, { suspended: true });
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("leaves out a community without mobile.listing", async () => {
    const w = await world();
    const live = await addCommunity(w);
    await addCommunity(w, { entitled: false });
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("drops a community whose entitlement lapses once the one-minute cache expires", async () => {
    const w = await world();
    const stays = await addCommunity(w);
    const lapses = await addCommunity(w);
    expect(new Set(await ids(w))).toEqual(new Set([stays.communityId, lapses.communityId]));

    await direct`delete from platform.organisation_plans where organisation_id = ${lapses.organisationId}`;
    clock = new Date(T0.getTime() + 59_000);
    expect(new Set(await ids(w))).toEqual(new Set([stays.communityId, lapses.communityId]));
    clock = new Date(T0.getTime() + 61_000);
    expect(await ids(w)).toEqual([stays.communityId]);
  });

  it("reads once a minute per app, not once per call", async () => {
    const w = await world();
    await addCommunity(w);
    await w.reader.read(w.appKey);
    const first = calls.length;
    await w.reader.read(w.appKey);
    await w.reader.read(w.appKey);
    expect(calls.length).toBe(first);
  });

  it("keeps the real app cached while a stream of made-up names passes through", async () => {
    const w = await world();
    await addCommunity(w);
    await w.reader.read(w.appKey);
    for (let i = 0; i < 450; i += 1) {
      expect(await w.reader.read(`${w.prefix}-made-up-${i}`)).toBeNull();
    }
    const before = calls.length;
    await w.reader.read(w.appKey);
    expect(calls.length).toBe(before);
  });

  it("falls back from Site Title to the ops name to the slug", async () => {
    const w = await world();
    const titled = await addCommunity(w, { siteTitle: "Titled", opsName: "Ops Name" });
    const named = await addCommunity(w, { siteTitle: null, opsName: "Ops Name" });
    const bare = await addCommunity(w, { siteTitle: null, opsName: null });
    const result = await w.reader.read(w.appKey);
    const nameOf = (id: string) => result?.communities.find((c) => c.id === id)?.name;
    expect(nameOf(titled.communityId)).toBe("Titled");
    expect(nameOf(named.communityId)).toBe("Ops Name");
    expect(nameOf(bare.communityId)).toBe(bare.slug);
  });

  it("gives a null logo URL when no logo is published", async () => {
    const w = await world();
    await addCommunity(w, { logoKey: null });
    expect((await w.reader.read(w.appKey))?.communities[0]?.logoUrl).toBeNull();
  });

  it("orders by featured, then sort order, then name", async () => {
    const w = await world();
    const c = await addCommunity(w, { siteTitle: "Charlie" });
    const a = await addCommunity(w, { siteTitle: "Alpha" });
    const f = await addCommunity(w, { siteTitle: "Zulu", featured: true, sortOrder: 9 });
    const s = await addCommunity(w, { siteTitle: "Yankee", sortOrder: 1 });
    expect(await ids(w)).toEqual([f.communityId, a.communityId, c.communityId, s.communityId]);
  });

  it("throws on a failed read, never answers an empty list, and does not cache the failure", async () => {
    const w = await world();
    const live = await addCommunity(w);
    failing = true;
    await expect(w.reader.read(w.appKey)).rejects.toThrow("synthetic read failure");
    failing = false;
    expect(await ids(w)).toEqual([live.communityId]);
  });

  it("setListing for a community of the right type works alongside, so the fixtures match the real path", async () => {
    const w = await world();
    const slug = `${w.prefix}-real`;
    const created = await createImplicitOrganisation(platform, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    await assignPlan(platform, {
      organisationId: created.organisationId,
      planKey: w.planKey,
      now: T0,
    });
    const saved = await setListing(platform, {
      id: newId(),
      appId: w.appId,
      communityId: created.communityId,
      version: null,
      status: "live",
      featured: false,
      sortOrder: 0,
      suburb: "Synthetic Hill",
      state: "NSW",
      postcode: null,
      streetAddress: null,
      latitude: -33.87,
      longitude: 151.21,
      verified: true,
      operatorUserId: newId(),
      now: T0,
      entitled: true,
    });
    expect(saved.ok).toBe(true);
    const result = await w.reader.read(w.appKey);
    expect(result?.communities.map((c) => c.id)).toEqual([created.communityId]);
    expect(result?.communities[0]?.verified).toBe(true);
    expect(result?.communities[0]?.name).toBe(slug);
  });
});
