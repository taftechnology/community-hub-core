import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// Statements as the platform role does (it writes the registry), and as the app role under one
// scope, as the service does.
async function asPlatform<T>(sql: Sql, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role platform");
    return work(tx);
  })) as T;
}

async function asApp<T>(sql: Sql, scope: Scope | null, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    } else {
      // withUnscopedAppTransaction sets both to the empty string.
      await tx`select set_config('app.org_id', '', true)`;
      await tx`select set_config('app.community_id', '', true)`;
    }
    return work(tx);
  })) as T;
}

describe("app registry migration 0050", () => {
  let database: FreshDatabase;
  let sql: Sql;

  const operatorId = newId();
  const appId = newId();

  async function community(): Promise<Scope & { slug: string }> {
    const orgId = newId();
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await asPlatform(sql, async (tx) => {
      await tx`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`ar-o-${t}`}, 'au', 'implicit')`;
      await tx`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`ar-c-${t}`}, 'au')`;
    });
    return { orgId, communityId, slug: `ar-c-${t}` };
  }

  async function profile(scope: Scope, title: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.community_profiles
          (org_id, community_id, site_title, site_description, time_zone, version, updated_at,
           updated_by_user_id, mission_statement, phone)
        values (${scope.orgId}, ${scope.communityId}, ${title}, 'A synthetic description',
          'Australia/Sydney', 1, now(), ${newId()}, 'Secret mission', '0400 000 000')
      `;
    });
  }

  type Listing = {
    status?: string;
    suburb?: string | null;
    state?: string | null;
    latitude?: string | number | null;
    longitude?: string | number | null;
    sortOrder?: number;
    postcode?: string | null;
    app?: string;
    communityId: string;
  };

  async function listing(input: Listing): Promise<void> {
    await asPlatform(sql, async (tx) => {
      await tx`
        insert into platform.app_listings
          (id, app_id, community_id, status, sort_order, suburb, state, postcode, latitude,
           longitude, created_at, updated_at)
        values (${newId()}, ${input.app ?? appId}, ${input.communityId}, ${input.status ?? "draft"},
          ${input.sortOrder ?? 0}, ${input.suburb ?? null}, ${input.state ?? null},
          ${input.postcode ?? null}, ${input.latitude ?? null}, ${input.longitude ?? null},
          now(), now())
      `;
    });
  }

  async function insertApp(
    id: string,
    over: Partial<{
      key: string;
      aliases: string[];
      mode: string;
      region: string;
      types: string[];
      version: string;
    }> = {},
  ): Promise<void> {
    await asPlatform(sql, async (tx) => {
      await tx`
        insert into platform.mobile_apps
          (id, key, aliases, name, mode, region, community_types, vertical, bundle_ids,
           min_supported_version, created_at, updated_at)
        values (${id}, ${over.key ?? `test-app-${id.slice(-8)}`}, ${over.aliases ?? []}::text[],
          'Test App', ${over.mode ?? "directory"}, ${over.region ?? "au"},
          ${over.types ?? ["church"]}::text[], 'faith-church', '{"ios":"x.y"}'::jsonb,
          ${over.version ?? "1.0.0"}, now(), now())
      `;
    });
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
    await insertApp(appId);
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await database?.drop();
  }, 120_000);

  describe("the tables", () => {
    it("seeds parish-hub-au with its alias", async () => {
      const [row] = await sql<
        {
          key: string;
          aliases: string[];
          name: string;
          mode: string;
          region: string;
          community_types: string[];
          vertical: string;
          push_app_id: string | null;
          min_supported_version: string;
        }[]
      >`select * from platform.mobile_apps where key = 'parish-hub-au'`;
      expect(row).toMatchObject({
        key: "parish-hub-au",
        aliases: ["parish-hub"],
        name: "Parish Hub",
        mode: "directory",
        region: "au",
        community_types: ["church"],
        vertical: "faith-church",
        push_app_id: null,
        min_supported_version: "1.0.0",
      });
    });

    it("has no org_id column, and only the platform role writes", async () => {
      const columns = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.columns
        where table_schema = 'platform' and table_name in ('mobile_apps', 'app_listings')
          and column_name = 'org_id'
      `;
      expect(columns).toEqual([]);
      for (const table of ["mobile_apps", "app_listings"]) {
        const rows = await sql<{ app_write: boolean; platform_write: boolean }[]>`
          select has_table_privilege('app', ${`platform.${table}`}, 'INSERT') as app_write,
                 has_table_privilege('platform', ${`platform.${table}`}, 'INSERT') as platform_write
        `;
        expect(rows, table).toEqual([{ app_write: false, platform_write: true }]);
      }
    });

    it.each([
      ["a key that is too short", { key: "ab" }, "mobile_apps_key"],
      ["a key with capitals", { key: "Parish-Hub" }, "mobile_apps_key"],
      ["a mode other than directory", { mode: "single" }, "mobile_apps_mode"],
      ["a region other than au", { region: "ca" }, "mobile_apps_region"],
      ["an empty type list", { types: [] }, "mobile_apps_community_types"],
      ["a malformed type", { types: ["Church"] }, "mobile_apps_community_types"],
      ["a malformed alias", { aliases: ["Bad Alias"] }, "mobile_apps_aliases"],
      ["a version that is not semver", { version: "1.0" }, "mobile_apps_min_supported_version"],
    ])("refuses %s", async (_label, over, constraint) => {
      await expect(insertApp(newId(), over)).rejects.toMatchObject({
        code: "23514",
        constraint_name: constraint,
      });
    });

    it("refuses a second app with the same key", async () => {
      await expect(insertApp(newId(), { key: "parish-hub-au" })).rejects.toMatchObject({
        code: "23505",
      });
    });

    it("refuses a status other than draft, live or hidden", async () => {
      const scope = await community();
      await expect(
        listing({ communityId: scope.communityId, status: "pending" }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "app_listings_status",
      });
    });

    it("refuses a sort order outside 0 to 9999", async () => {
      const scope = await community();
      for (const sortOrder of [-1, 10_000]) {
        await expect(listing({ communityId: scope.communityId, sortOrder })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "app_listings_sort_order",
        });
      }
    });

    it("refuses coordinates out of range", async () => {
      const scope = await community();
      await expect(
        listing({ communityId: scope.communityId, latitude: 90.5, longitude: 0 }),
      ).rejects.toMatchObject({ code: "23514", constraint_name: "app_listings_latitude" });
      await expect(
        listing({ communityId: scope.communityId, latitude: 0, longitude: -180.5 }),
      ).rejects.toMatchObject({ code: "23514", constraint_name: "app_listings_longitude" });
    });

    it("stores coordinates to two decimal places", async () => {
      const scope = await community();
      await listing({
        communityId: scope.communityId,
        latitude: "-33.81567",
        longitude: "151.00349",
      });
      const [row] = await sql<{ latitude: string; longitude: string }[]>`
        select latitude::text, longitude::text from platform.app_listings
        where community_id = ${scope.communityId}
      `;
      expect(row).toEqual({ latitude: "-33.82", longitude: "151.00" });
    });

    it("refuses a state that is not an Australian state or territory, and a postcode that is not four digits", async () => {
      const scope = await community();
      await expect(listing({ communityId: scope.communityId, state: "CA" })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "app_listings_state",
      });
      await expect(
        listing({ communityId: scope.communityId, postcode: "20" }),
      ).rejects.toMatchObject({ code: "23514", constraint_name: "app_listings_postcode" });
    });

    it("refuses live without a suburb, a state, a latitude or a longitude, and accepts it with all four", async () => {
      const scope = await community();
      const full = {
        status: "live",
        suburb: "Parramatta",
        state: "NSW",
        latitude: "-33.81",
        longitude: "151.00",
      };
      for (const missing of ["suburb", "state", "latitude", "longitude"] as const) {
        await expect(
          listing({ communityId: scope.communityId, ...full, [missing]: null }),
        ).rejects.toMatchObject({ code: "23514", constraint_name: "app_listings_live_location" });
      }
      // Draft and hidden need none of them.
      await expect(
        listing({ communityId: scope.communityId, status: "hidden" }),
      ).resolves.toBeUndefined();
      const other = await community();
      await expect(listing({ communityId: other.communityId, ...full })).resolves.toBeUndefined();
    });

    it("allows one listing per app and community", async () => {
      const scope = await community();
      await listing({ communityId: scope.communityId });
      await expect(listing({ communityId: scope.communityId })).rejects.toMatchObject({
        code: "23505",
        constraint_name: "app_listings_app_community_unique",
      });
      // The same community may be listed on another app.
      const second = newId();
      await insertApp(second);
      await expect(
        listing({ communityId: scope.communityId, app: second }),
      ).resolves.toBeUndefined();
    });
  });

  describe("the operator audit", () => {
    async function event(
      action: string,
      over: { app?: string | null; community?: string | null; ticket?: string | null } = {},
    ): Promise<void> {
      await sql`
        insert into identity.operator_events
          (id, user_id, action, request_id, occurred_at, ticket_reference, target_community_id,
           target_app_id)
        values (${newId()}, ${operatorId}, ${action}, ${newId()}, now(), ${over.ticket ?? null},
          ${over.community ?? null}, ${over.app ?? null})
      `;
    }

    it.each([
      ["app_create", false],
      ["app_update", false],
      ["app_listing_set", true],
    ])(
      "%s needs an app, a ticket and (listing only) a community",
      async (action, withCommunity) => {
        const good = {
          app: newId(),
          ticket: "OPS-4001",
          community: withCommunity ? newId() : null,
        };
        await event(action, good);
        await expect(event(action, { ...good, app: null })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_app",
        });
        await expect(event(action, { ...good, ticket: null })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_ticket",
        });
        await expect(
          event(action, { ...good, community: withCommunity ? null : newId() }),
        ).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_community",
        });
      },
    );

    it("refuses an app target on an older action", async () => {
      await expect(event("signed_in", { app: newId() })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_app",
      });
    });
  });

  describe("app.app_directory_profiles", () => {
    async function call(ids: string[] | null, scope: Scope | null = null) {
      return asApp(
        sql,
        scope,
        async (tx) =>
          tx<Record<string, unknown>[]>`select * from app.app_directory_profiles(${ids}::uuid[])`,
      );
    }

    async function liveCommunity(title: string): Promise<Scope> {
      const scope = await community();
      await profile(scope, title);
      await listing({
        communityId: scope.communityId,
        status: "live",
        suburb: "Parramatta",
        state: "NSW",
        latitude: "-33.81",
        longitude: "151.00",
      });
      return scope;
    }

    it("returns the title, description and logo key of a community with a live listing, and nothing else", async () => {
      const scope = await liveCommunity("St Synthetic");
      const rows = await call([scope.communityId]);
      expect(rows).toEqual([
        {
          community_id: scope.communityId,
          site_title: "St Synthetic",
          site_description: "A synthetic description",
          logo_public_key: null,
        },
      ]);
      expect(Object.keys(rows[0] ?? {})).toEqual([
        "community_id",
        "site_title",
        "site_description",
        "logo_public_key",
      ]);
      expect(JSON.stringify(rows)).not.toContain("Secret mission");
      expect(JSON.stringify(rows)).not.toContain("0400 000 000");
    });

    it("returns nothing for a community without a live listing, a draft or a hidden one", async () => {
      const none = await community();
      await profile(none, "Unlisted Parish");
      const draft = await community();
      await profile(draft, "Draft Parish");
      await listing({ communityId: draft.communityId, status: "draft" });
      const hidden = await community();
      await profile(hidden, "Hidden Parish");
      await listing({ communityId: hidden.communityId, status: "hidden" });
      const live = await liveCommunity("Live Parish");
      const rows = await call([
        none.communityId,
        draft.communityId,
        hidden.communityId,
        live.communityId,
      ]);
      expect(rows.map((row) => row.community_id)).toEqual([live.communityId]);
      expect(JSON.stringify(rows)).not.toMatch(/Unlisted|Draft Parish|Hidden Parish/);
    });

    it("raises on a null array and on more than 1,000 ids, and accepts exactly 1,000", async () => {
      await expect(call(null)).rejects.toThrow(/community_ids is required/);
      const ids = Array.from({ length: 1001 }, () => newId());
      await expect(call(ids)).rejects.toThrow(/too many community ids/);
      await expect(call(ids.slice(0, 1000))).resolves.toEqual([]);
    });

    it("refuses to run inside a tenant scope", async () => {
      const scope = await liveCommunity("Scoped Parish");
      await expect(call([scope.communityId], scope)).rejects.toThrow(
        /tenant scope must not be set/,
      );
    });

    it("returns no row for a suspended community, even with a live listing", async () => {
      const scope = await liveCommunity("Suspended Parish");
      await sql`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${scope.communityId}`;
      expect(await call([scope.communityId])).toEqual([]);
    });

    it("returns no row when the community's type is not one the app lists", async () => {
      const scope = await liveCommunity("Other Type Parish");
      await sql`insert into platform.community_types (key, label, default_vertical_pack, created_at)
                values ('ar-other-type', 'Other type', 'faith-church', now()) on conflict do nothing`;
      await sql`update platform.communities set type_key = 'ar-other-type' where id = ${scope.communityId}`;
      expect(await call([scope.communityId])).toEqual([]);
    });

    it("is a definer function owned by migrator with a pinned search_path", async () => {
      const [def] = await sql<{ prosecdef: boolean; owner: string; config: string[] }[]>`
        select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig as config
        from pg_proc p where p.oid = 'app.app_directory_profiles(uuid[])'::regprocedure
      `;
      expect(def?.prosecdef).toBe(true);
      expect(def?.owner).toBe("migrator");
      expect(def?.config).toEqual(["search_path=pg_catalog, app"]);
    });

    it("can be executed by app only", async () => {
      for (const [role, expected] of [
        ["app", true],
        ["platform", false],
        ["identity", false],
        ["public", false],
      ] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_function_privilege(${role}, 'app.app_directory_profiles(uuid[])', 'EXECUTE') as granted
        `;
        expect(row?.granted, `${role} execute`).toBe(expected);
      }
      await expect(
        sql.begin(async (tx) => {
          await tx.unsafe("set local role platform");
          await tx`select * from app.app_directory_profiles(${[newId()]}::uuid[])`;
        }),
      ).rejects.toThrow(/permission denied/);
    });

    it("runs with the owner's rights: the app role still cannot read the profile table across organisations", async () => {
      const scope = await liveCommunity("Another Parish");
      const other = await community();
      await expect(
        asApp(sql, other, async (tx) => {
          const rows =
            await tx`select * from app.community_profiles where community_id = ${scope.communityId}`;
          return rows.length;
        }),
      ).resolves.toBe(0);
    });
  });
});
