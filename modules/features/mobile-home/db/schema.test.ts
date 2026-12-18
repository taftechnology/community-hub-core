import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import mobileHomeModule from "../module.manifest.js";
import { mobileHomeTables, WELCOME_STYLES } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(HERE, "../../../../packages/db/drizzle/0051_mobile_home.sql");

function tables() {
  const app = pgSchema("app");
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return mobileHomeTables(app, { files });
}

const PUBLIC_COLUMNS = [
  "mobile_home.logo_public_key",
  "mobile_home.welcome_show",
  "mobile_home.welcome_style",
  "mobile_home.welcome_title",
  "mobile_home.welcome_description",
  "mobile_home.welcome_show_tag",
  "mobile_home.welcome_picture_public_key",
  "mobile_home.tiles",
  "mobile_home.navigation",
  "mobile_home_posts.id",
  "mobile_home_posts.title",
  "mobile_home_posts.text",
  "mobile_home_posts.picture_public_key",
  "mobile_home_posts.created_at",
];

describe("mobile home schema", () => {
  it("has org_id and community_id on both tables", () => {
    for (const table of Object.values(tables())) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, the published ones public and the rest internal", () => {
    const { mobileHome, mobileHomePosts } = tables();
    const declared = [
      ...Object.values(getTableColumns(mobileHome)).map((c) => `mobile_home.${c.name}`),
      ...Object.values(getTableColumns(mobileHomePosts)).map((c) => `mobile_home_posts.${c.name}`),
    ];
    expect(Object.keys(mobileHomeModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    for (const [column, cls] of Object.entries(mobileHomeModule.dataClasses ?? {})) {
      expect(cls, column).toBe(PUBLIC_COLUMNS.includes(column) ? "public" : "internal");
    }
  });

  it("keeps every file id and every stored object key class apart: ids internal, keys public", () => {
    for (const [column, cls] of Object.entries(mobileHomeModule.dataClasses ?? {})) {
      if (column.endsWith("_file_id")) {
        expect(cls, column).toBe("internal");
      }
      if (column.endsWith("_public_key")) {
        expect(cls, column).toBe("public");
      }
    }
  });

  it("declares the mobile.listing feature, no permission, event or website key", () => {
    expect(mobileHomeModule.key).toBe("mobile-home");
    expect(mobileHomeModule.features).toEqual(["mobile.listing"]);
    expect(mobileHomeModule.permissions).toEqual([]);
    expect(mobileHomeModule.publishes).toEqual([]);
    expect(mobileHomeModule.subscribes).toEqual([]);
    expect(mobileHomeModule.website).toBeUndefined();
  });

  it("has the two welcome styles", () => {
    expect(WELCOME_STYLES).toEqual(["text", "picture"]);
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(path.join(HERE, "schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("mobile home migration 0051 text", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("enables and forces row level security on both tables, with one community policy each", () => {
    for (const table of ["mobile_home", "mobile_home_posts"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });

  it("makes every picture foreign key composite and restrict", () => {
    const keys = sql.match(/FOREIGN KEY \("org_id","community_id","[a-z_]+"\)[^;]*;/g) ?? [];
    expect(keys).toHaveLength(3);
    for (const key of keys) {
      expect(key).toContain(
        'REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict',
      );
    }
  });

  it("widens the file purpose and pairing checks with mobile_home_picture", () => {
    expect(sql).toContain(
      '"files_purpose" CHECK ("app"."files"."purpose" in (\'bulletin_pdf\', \'community_logo\', \'mobile_home_picture\'))',
    );
    expect(sql).toContain("in ('community_logo', 'mobile_home_picture')");
  });
});
