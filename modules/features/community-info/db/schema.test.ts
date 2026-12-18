import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import communityInfoModule from "../module.manifest.js";
import { communityInfoTables, DENOMINATIONS } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.resolve(HERE, "../../../../packages/db/drizzle");
const MIGRATION = path.join(DRIZZLE, "0049_community_info.sql");

function tables() {
  const app = pgSchema("app");
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return communityInfoTables(app, { files });
}

describe("community info schema", () => {
  it("has org_id and community_id on community_profiles", () => {
    const columns = Object.values(getTableColumns(tables().communityProfiles)).map((c) => c.name);
    expect(columns).toContain("org_id");
    expect(columns).toContain("community_id");
  });

  // The App Registry's public directory serves the first three (spec 2026-12-16-app-registry); the
  // Parish Hub app's contact screen serves the last four (spec 2026-12-17-mobile-home).
  const PUBLIC_COLUMNS = [
    "community_profiles.site_title",
    "community_profiles.site_description",
    "community_profiles.logo_public_key",
    "community_profiles.physical_address",
    "community_profiles.phone",
    "community_profiles.emergency_phone",
    "community_profiles.general_email",
  ];

  it("classifies exactly the columns the schema declares, seven public and the rest internal", () => {
    const declared = Object.values(getTableColumns(tables().communityProfiles)).map(
      (c) => `community_profiles.${c.name}`,
    );
    expect(Object.keys(communityInfoModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    for (const [column, cls] of Object.entries(communityInfoModule.dataClasses ?? {})) {
      expect(cls, column).toBe(PUBLIC_COLUMNS.includes(column) ? "public" : "internal");
    }
  });

  it("declares the settings.manage permission and no event, entitlement or website key", () => {
    expect(communityInfoModule.key).toBe("community-info");
    expect(communityInfoModule.permissions).toEqual(["settings.manage"]);
    expect(communityInfoModule.publishes).toEqual([]);
    expect(communityInfoModule.subscribes).toEqual([]);
    expect(communityInfoModule.entitlement).toBeUndefined();
    expect(communityInfoModule.website).toBeUndefined();
  });

  it("has Laravel's nine denominations", () => {
    expect(DENOMINATIONS).toHaveLength(9);
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(path.join(HERE, "schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("community info migration 0049", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("creates the table with ENABLE and FORCE ROW LEVEL SECURITY, the community policy and the definer read policy", () => {
    expect(sql).toContain('CREATE TABLE "app"."community_profiles"');
    expect(sql).toContain('ALTER TABLE "app"."community_profiles" ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('ALTER TABLE "app"."community_profiles" FORCE ROW LEVEL SECURITY');
    expect(sql).toContain('CREATE POLICY "community_isolation" ON "app"."community_profiles"');
    expect(sql).toContain(
      'CREATE POLICY "community_profiles_definer_read" ON "app"."community_profiles" AS PERMISSIVE FOR SELECT TO migrator USING (true);',
    );
  });

  it("restores the function's privileges as 0033 set them", () => {
    const body = sql.slice(sql.indexOf("CREATE FUNCTION app.user_role_communities"));
    expect(body).toContain("SECURITY DEFINER");
    expect(body).toContain("SET search_path = pg_catalog, app");
    expect(body).toContain("REVOKE ALL ON FUNCTION app.user_role_communities(uuid) FROM PUBLIC;");
    expect(body).toContain("GRANT EXECUTE ON FUNCTION app.user_role_communities(uuid) TO app;");
    expect(body).toContain(
      "RETURNS TABLE(community_id uuid, slug text, site_title text, name text)",
    );
    expect(body).toContain("tenant scope must not be set");
  });

  it("recreates the custom role permission check with settings.manage and every older key", () => {
    const forms = readFileSync(path.join(DRIZZLE, "0045_forms.sql"), "utf8");
    const old =
      /ADD CONSTRAINT "custom_role_permissions_permission" CHECK[^;]*?in \(([^)]*)\)/.exec(
        forms,
      )?.[1];
    const next =
      /ADD CONSTRAINT "custom_role_permissions_permission" CHECK[^;]*?in \(([^)]*)\)/.exec(
        sql,
      )?.[1];
    expect(old).toBeDefined();
    expect(next).toBe(`${old}, 'settings.manage'`);
  });

  it("makes the logo file foreign key validated and restrict", () => {
    expect(sql).toMatch(
      /"community_profiles_logo_file_fk" FOREIGN KEY \("org_id","community_id","logo_file_id"\) REFERENCES "app"\."files"\("org_id","community_id","id"\) ON DELETE restrict ON UPDATE no action;/,
    );
  });

  it("pairs each file purpose with its content types and keeps the function owned by migrator", () => {
    expect(sql).toContain('"files_purpose_content_type"');
    expect(sql).toContain("ALTER FUNCTION app.user_role_communities(uuid) OWNER TO migrator;");
  });

  it("widens the files purpose and content type checks", () => {
    expect(sql).toContain(
      '"files_purpose" CHECK ("app"."files"."purpose" in (\'bulletin_pdf\', \'community_logo\'))',
    );
    expect(sql).toContain("'application/pdf', 'image/png', 'image/jpeg', 'image/webp'");
  });

  it("ends with a recovery note", () => {
    expect(sql.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
