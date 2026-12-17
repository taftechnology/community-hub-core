import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  createApp,
  findAppByKeyOrAlias,
  getApp,
  listApps,
  listEligibleCommunities,
  listListings,
  setListing,
  updateApp,
  type AppFields,
  type SetListingInput,
} from "../public/index.js";

type Runtime = { productOnlyUrl: string; passwords: { platform: string } };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

const runtime = loadRuntime();
const sql = createPlaintextPlatformSql(
  `postgres://platform:${encodeURIComponent(runtime.passwords.platform)}@127.0.0.1:5432/hub_product_only`,
);

beforeAll(async () => {
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

afterAll(async () => {
  await sql.end({ timeout: 1 });
});

const SENTINEL = new Error("rollback");

// Each test runs in a transaction that is rolled back, so no row outlives it.
async function rolledBack(work: (tx: TransactionSql, prefix: string) => Promise<void>) {
  const prefix = `t${newId().replaceAll("-", "").slice(-8)}`;
  try {
    await sql.begin(async (tx) => {
      await work(tx, prefix);
      throw SENTINEL;
    });
  } catch (error) {
    if (error !== SENTINEL) throw error;
  }
}

const now = new Date("2026-12-16T01:00:00Z");

function appFields(over: Partial<AppFields> = {}): AppFields {
  return {
    name: "Synthetic App",
    aliases: [],
    communityTypes: ["church"],
    vertical: "faith-church",
    bundleIds: { ios: "org.example.synthetic" },
    pushAppId: null,
    minSupportedVersion: "1.0.0",
    ...over,
  };
}

async function community(
  tx: TransactionSql,
  prefix: string,
  over: { typeKey?: string; suspended?: boolean; name?: string | null } = {},
): Promise<string> {
  const orgId = newId();
  const id = newId();
  await tx`
    insert into platform.organisations (id, slug, region, kind, created_at)
    values (${orgId}, ${`${prefix}-${id.slice(-8)}`}, 'au', 'implicit', null)
  `;
  await tx`
    insert into platform.communities (id, organisation_id, slug, region, name, type_key)
    values (${id}, ${orgId}, ${`${prefix}-c-${id.slice(-8)}`}, 'au',
            ${over.name === undefined ? "Synthetic Parish" : over.name}, ${over.typeKey ?? "church"})
  `;
  if (over.suspended) {
    await tx`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${id}`;
  }
  return id;
}

function listing(
  over: Partial<SetListingInput> & { appId: string; communityId: string },
): SetListingInput {
  return {
    id: newId(),
    version: null,
    status: "draft",
    featured: false,
    sortOrder: 0,
    suburb: "Synthetic Hill",
    state: "NSW",
    postcode: null,
    streetAddress: null,
    latitude: -33.8688,
    longitude: 151.2093,
    verified: false,
    operatorUserId: newId(),
    now,
    entitled: true,
    ...over,
  };
}

describe("apps", () => {
  it("lists the seeded Parish Hub app and finds it by key and by alias", async () => {
    await rolledBack(async (tx) => {
      const apps = await listApps(tx);
      expect(apps.some((a) => a.key === "parish-hub-au")).toBe(true);
      expect((await findAppByKeyOrAlias(tx, "parish-hub-au"))?.key).toBe("parish-hub-au");
      expect((await findAppByKeyOrAlias(tx, "parish-hub"))?.key).toBe("parish-hub-au");
      expect(await findAppByKeyOrAlias(tx, "no-such-app")).toBeNull();
    });
  });

  it("creates an app, rounds nothing, and counts its live listings", async () => {
    await rolledBack(async (tx, prefix) => {
      const id = newId();
      const key = `${prefix}-app`;
      expect(await createApp(tx, { ...appFields(), id, key, now })).toEqual({
        ok: true,
        id,
        version: 1,
      });
      const app = await getApp(tx, id);
      expect(app?.key).toBe(key);
      expect(app?.version).toBe(1);
      expect((await listApps(tx)).find((a) => a.id === id)?.liveListings).toBe(0);
    });
  });

  it("refuses a community type the platform does not have", async () => {
    await rolledBack(async (tx, prefix) => {
      const result = await createApp(tx, {
        ...appFields({ communityTypes: ["church", "no-such-type"] }),
        id: newId(),
        key: `${prefix}-app`,
        now,
      });
      expect(result).toEqual({ ok: false, error: "unknown_community_type" });
    });
  });

  it("refuses an alias equal to another app's key, and a key equal to another's alias", async () => {
    await rolledBack(async (tx, prefix) => {
      expect(
        await createApp(tx, {
          ...appFields({ aliases: ["parish-hub-au"] }),
          id: newId(),
          key: `${prefix}-app`,
          now,
        }),
      ).toEqual({ ok: false, error: "alias_taken", field: "aliases" });
      expect(await createApp(tx, { ...appFields(), id: newId(), key: "parish-hub", now })).toEqual({
        ok: false,
        error: "alias_taken",
        field: "key",
      });
    });
  });

  it("a second create of the same key gives one row and a conflict, not an error", async () => {
    await rolledBack(async (tx, prefix) => {
      const key = `${prefix}-app`;
      const first = await createApp(tx, { ...appFields(), id: newId(), key, now });
      const second = await createApp(tx, { ...appFields(), id: newId(), key, now });
      expect(first.ok).toBe(true);
      expect(second).toEqual({ ok: false, error: "alias_taken", field: "key" });
      const rows = await tx`select 1 from platform.mobile_apps where key = ${key}`;
      expect(rows).toHaveLength(1);
    });
  });

  it("updates with the right version, bumps it, and never changes the key", async () => {
    await rolledBack(async (tx, prefix) => {
      const id = newId();
      const key = `${prefix}-app`;
      await createApp(tx, { ...appFields(), id, key, now });
      const result = await updateApp(tx, {
        ...appFields({ name: "Renamed" }),
        id,
        version: 1,
        now,
      });
      expect(result).toEqual({ ok: true, id, version: 2 });
      const app = await getApp(tx, id);
      expect(app?.name).toBe("Renamed");
      expect(app?.key).toBe(key);
    });
  });

  it("a stale version is version_conflict and writes nothing", async () => {
    await rolledBack(async (tx, prefix) => {
      const id = newId();
      await createApp(tx, { ...appFields(), id, key: `${prefix}-app`, now });
      await updateApp(tx, { ...appFields({ name: "Second" }), id, version: 1, now });
      const stale = await updateApp(tx, { ...appFields({ name: "Third" }), id, version: 1, now });
      expect(stale).toEqual({ ok: false, error: "version_conflict" });
      expect((await getApp(tx, id))?.name).toBe("Second");
    });
  });

  it("refuses an update that takes another app's alias or names an unknown type", async () => {
    await rolledBack(async (tx, prefix) => {
      const id = newId();
      await createApp(tx, { ...appFields(), id, key: `${prefix}-app`, now });
      expect(
        await updateApp(tx, { ...appFields({ aliases: ["parish-hub"] }), id, version: 1, now }),
      ).toEqual({ ok: false, error: "alias_taken", field: "aliases" });
      expect(
        await updateApp(tx, {
          ...appFields({ communityTypes: ["nope-type"] }),
          id,
          version: 1,
          now,
        }),
      ).toEqual({ ok: false, error: "unknown_community_type" });
      expect(await updateApp(tx, { ...appFields(), id: newId(), version: 1, now })).toEqual({
        ok: false,
        error: "not_found",
      });
    });
  });
});

describe("listings", () => {
  async function newApp(tx: TransactionSql, prefix: string): Promise<string> {
    const id = newId();
    await createApp(tx, { ...appFields(), id, key: `${prefix}-app`, now });
    return id;
  }

  it("creates a draft, rounds the coordinates to two places and lists it", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const communityId = await community(tx, prefix);
      const result = await setListing(tx, listing({ appId, communityId }));
      expect(result.ok).toBe(true);
      const rows = await listListings(tx, { appId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: "draft",
        latitude: -33.87,
        longitude: 151.21,
        version: 1,
        communityId,
      });
    });
  });

  it("filters by status", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      await setListing(tx, listing({ appId, communityId: await community(tx, prefix) }));
      await setListing(
        tx,
        listing({ appId, communityId: await community(tx, prefix), status: "hidden" }),
      );
      expect(await listListings(tx, { appId, status: "hidden" })).toHaveLength(1);
      expect(await listListings(tx, { appId })).toHaveLength(2);
    });
  });

  it("two creates of the same listing give one row and one conflict, not an error", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const communityId = await community(tx, prefix);
      const first = await setListing(tx, listing({ appId, communityId }));
      const second = await setListing(tx, listing({ appId, communityId }));
      expect(first.ok).toBe(true);
      expect(second).toEqual({ ok: false, error: "version_conflict" });
      expect(await listListings(tx, { appId })).toHaveLength(1);
    });
  });

  it("a stale version is version_conflict and writes nothing", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const communityId = await community(tx, prefix);
      await setListing(tx, listing({ appId, communityId }));
      const saved = await setListing(
        tx,
        listing({ appId, communityId, version: 1, sortOrder: 5, status: "hidden" }),
      );
      expect(saved).toMatchObject({ ok: true, version: 2 });
      const stale = await setListing(tx, listing({ appId, communityId, version: 1, sortOrder: 9 }));
      expect(stale).toEqual({ ok: false, error: "version_conflict" });
      expect((await listListings(tx, { appId }))[0]).toMatchObject({ sortOrder: 5, version: 2 });
    });
  });

  it("saving a listing that does not exist is not_found", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const communityId = await community(tx, prefix);
      expect(await setListing(tx, listing({ appId, communityId, version: 1 }))).toEqual({
        ok: false,
        error: "not_found",
      });
    });
  });

  it("refuses a community the app does not allow", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      await tx`insert into platform.community_types (key, label, default_vertical_pack, created_at)
               values (${`${prefix}ty`}, 'Synthetic type', 'faith-church', now())`;
      const mosque = await community(tx, prefix, { typeKey: `${prefix}ty` });
      expect(await setListing(tx, listing({ appId, communityId: mosque }))).toEqual({
        ok: false,
        error: "community_not_eligible",
      });
    });
  });

  it("refuses going live without the entitlement, when suspended, or without a location", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const ok = await community(tx, prefix);
      const suspended = await community(tx, prefix, { suspended: true });
      expect(
        await setListing(tx, listing({ appId, communityId: ok, status: "live", entitled: false })),
      ).toEqual({ ok: false, error: "entitlement_missing" });
      expect(
        await setListing(tx, listing({ appId, communityId: suspended, status: "live" })),
      ).toEqual({ ok: false, error: "community_suspended" });
      for (const gap of [
        { suburb: null },
        { state: null },
        { latitude: null },
        { longitude: null },
      ]) {
        expect(
          await setListing(tx, listing({ appId, communityId: ok, status: "live", ...gap })),
          JSON.stringify(gap),
        ).toEqual({ ok: false, error: "location_required" });
      }
      expect(await listListings(tx, { appId })).toHaveLength(0);
      expect(
        await setListing(tx, listing({ appId, communityId: ok, status: "live" })),
      ).toMatchObject({
        ok: true,
      });
    });
  });

  it("a stale version of a listing going live is version_conflict, not a go-live refusal", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const communityId = await community(tx, prefix);
      const saved = await setListing(tx, listing({ appId, communityId, status: "hidden" }));
      expect(saved).toMatchObject({ ok: true, version: 1 });
      await setListing(tx, listing({ appId, communityId, status: "hidden", version: 1 }));
      expect(
        await setListing(
          tx,
          listing({
            appId,
            communityId,
            status: "live",
            version: 1,
            suburb: null,
            entitled: false,
          }),
        ),
      ).toEqual({ ok: false, error: "version_conflict" });
    });
  });

  it("draft and hidden listings need no entitlement, location or running community", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const suspended = await community(tx, prefix, { suspended: true });
      const bare = { suburb: null, state: null, latitude: null, longitude: null, entitled: false };
      expect(
        await setListing(tx, listing({ appId, communityId: suspended, status: "hidden", ...bare })),
      ).toMatchObject({ ok: true });
    });
  });

  it("offers only communities the app allows and does not list yet, matched on name or slug", async () => {
    await rolledBack(async (tx, prefix) => {
      const appId = await newApp(tx, prefix);
      const free = await community(tx, prefix, { name: `${prefix} Findable` });
      const listed = await community(tx, prefix, { name: `${prefix} Listed` });
      await tx`insert into platform.community_types (key, label, default_vertical_pack, created_at)
               values (${`${prefix}ty`}, 'Synthetic type', 'faith-church', now())`;
      await community(tx, prefix, { typeKey: `${prefix}ty`, name: `${prefix} Wrongtype` });
      await setListing(tx, listing({ appId, communityId: listed }));
      const found = await listEligibleCommunities(tx, { appId, search: prefix });
      expect(found.map((c) => c.id)).toEqual([free]);
      expect(await listEligibleCommunities(tx, { appId, search: "" })).toEqual([]);
      expect(await listEligibleCommunities(tx, { appId, search: "   " })).toEqual([]);
      expect(await listEligibleCommunities(tx, { appId, search: "%" })).toEqual([]);
    });
  });
});
