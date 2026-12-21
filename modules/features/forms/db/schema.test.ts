import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import formsModule from "../module.manifest.js";
import { formsTables } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.resolve(HERE, "../../../../packages/db/drizzle");
const MIGRATION = path.join(DRIZZLE, "0045_forms.sql");

const APP_TABLES = [
  "forms",
  "form_versions",
  "form_submissions",
  "form_submission_keys",
  "form_recipients",
  "public_site_origins",
  "public_rate_limits",
] as const;

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", {
    orgId: uuid("org_id"),
    id: uuid("id"),
  });
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return formsTables(app, { persons, files });
}

describe("forms schema", () => {
  it("has the seven tables, each with org_id and community_id", () => {
    const t = tables();
    const byName: Record<string, string[]> = {
      forms: Object.values(getTableColumns(t.forms)).map((c) => c.name),
      form_versions: Object.values(getTableColumns(t.formVersions)).map((c) => c.name),
      form_submissions: Object.values(getTableColumns(t.formSubmissions)).map((c) => c.name),
      form_submission_keys: Object.values(getTableColumns(t.formSubmissionKeys)).map((c) => c.name),
      form_recipients: Object.values(getTableColumns(t.formRecipients)).map((c) => c.name),
      public_site_origins: Object.values(getTableColumns(t.publicSiteOrigins)).map((c) => c.name),
      public_rate_limits: Object.values(getTableColumns(t.publicRateLimits)).map((c) => c.name),
      form_submission_files: Object.values(getTableColumns(t.formSubmissionFiles)).map(
        (c) => c.name,
      ),
    };
    expect(Object.keys(byName).sort()).toEqual([...APP_TABLES, "form_submission_files"].sort());
    for (const [table, columns] of Object.entries(byName)) {
      expect(columns, table).toContain("org_id");
      expect(columns, table).toContain("community_id");
    }
  });

  it("classifies exactly the columns the schema declares", () => {
    const t = tables();
    const all = [
      ["forms", t.forms],
      ["form_versions", t.formVersions],
      ["form_submissions", t.formSubmissions],
      ["form_submission_keys", t.formSubmissionKeys],
      ["form_recipients", t.formRecipients],
      ["public_site_origins", t.publicSiteOrigins],
      ["public_rate_limits", t.publicRateLimits],
      ["form_submission_files", t.formSubmissionFiles],
    ] as const;
    const declared = all.flatMap(([name, table]) =>
      Object.values(getTableColumns(table)).map((c) => `${name}.${c.name}`),
    );
    expect(Object.keys(formsModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
  });

  it("declares the link table's eleven columns in the spec's order", () => {
    expect(Object.values(getTableColumns(tables().formSubmissionFiles)).map((c) => c.name)).toEqual(
      [
        "org_id",
        "community_id",
        "id",
        "form_id",
        "version_id",
        "field_key",
        "file_id",
        "submission_id",
        "created_at",
        "expires_at",
        "claimed_at",
      ],
    );
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(path.join(HERE, "schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("forms migration 0045", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("creates the seven tables with ENABLE and FORCE ROW LEVEL SECURITY and a community policy", () => {
    for (const table of APP_TABLES) {
      expect(sql, table).toContain(`CREATE TABLE "app"."${table}"`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql, table).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });

  it("makes the person foreign key NOT VALID and restrict, and the key foreign key cascade", () => {
    expect(sql).toMatch(
      /"form_submissions_person_fk" FOREIGN KEY \("org_id","person_id"\) REFERENCES "app"\."persons"\("org_id","id"\) ON DELETE restrict ON UPDATE no action NOT VALID;/,
    );
    expect(sql).toMatch(/"form_submission_keys_submission_fk"[^;]*ON DELETE cascade/);
    for (const name of [
      "form_versions_form_fk",
      "form_submissions_form_fk",
      "form_submissions_version_fk",
      "form_recipients_form_fk",
    ]) {
      expect(sql, name).toMatch(new RegExp(`"${name}"[^;]*ON DELETE restrict`));
    }
  });

  it("recreates the custom role permission check with the three new keys and every older one", () => {
    const giving = readFileSync(path.join(DRIZZLE, "0040_giving.sql"), "utf8");
    const old =
      /ADD CONSTRAINT "custom_role_permissions_permission" CHECK[^;]*?in \(([^)]*)\)/.exec(
        giving,
      )?.[1];
    const next =
      /ADD CONSTRAINT "custom_role_permissions_permission" CHECK[^;]*?in \(([^)]*)\)/.exec(
        sql,
      )?.[1];
    expect(old).toBeDefined();
    expect(next).toBe(`${old}, 'forms.manage', 'enquiries.view', 'enquiries.export'`);
    expect(sql.indexOf('DROP CONSTRAINT "custom_role_permissions_permission"')).toBeGreaterThan(-1);
  });

  it("redefines the purge to delete submissions before persons, scoped by organisation and community", () => {
    const body = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION app.purge_deleted_persons"));
    const submissions = body.indexOf("DELETE FROM app.form_submissions");
    const persons = body.indexOf("DELETE FROM app.persons");
    expect(submissions).toBeGreaterThan(-1);
    expect(persons).toBeGreaterThan(submissions);
    expect(body.slice(submissions, persons)).toMatch(
      /DELETE FROM app\.form_submissions\s+WHERE org_id = v_org_uuid\s+AND community_id = v_community_uuid\s+AND person_id = ANY\(v_target_ids\);/,
    );
    expect(body).toContain("SECURITY DEFINER");
    expect(body).toContain("SET search_path = pg_catalog, app");
    expect(body).toContain(
      "REVOKE ALL ON FUNCTION app.purge_deleted_persons(integer) FROM PUBLIC;",
    );
    expect(body).toContain("GRANT EXECUTE ON FUNCTION app.purge_deleted_persons(integer) TO app;");
  });

  it("ends with a recovery note", () => {
    expect(sql.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
