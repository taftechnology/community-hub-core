import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { PURPOSES } from "../domain/purposes.js";
import { filesTables } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.resolve(HERE, "../../../../packages/db/drizzle");
const SCHEMA = path.resolve(HERE, "schema.ts");
const RUNTIME = path.resolve(HERE, "../../../../packages/db/test/.runtime.json");

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function appUrl(runtime: Runtime): string {
  return `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;
}

function filesMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) =>
    readFileSync(path.join(DRIZZLE, name), "utf8").includes('CREATE TABLE "app"."files"'),
  );
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function statementsFor(sql: string, table: string, prefix: string): string[] {
  return sql
    .split("--> statement-breakpoint")
    .map((statement) => normalise(statement))
    .filter((s) => s.startsWith(prefix) && s.includes(`"app"."${table}"`));
}

const PREDICATE = (table: string) =>
  `"app"."${table}"."org_id" = current_setting('app.org_id')::uuid and "app"."${table}"."community_id" = current_setting('app.community_id')::uuid`;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("core.files schema", () => {
  it("has the spec's columns in order", () => {
    const tables = filesTables(pgSchema("app"));
    expect(Object.values(getTableColumns(tables.files)).map((c) => c.name)).toEqual([
      "org_id",
      "community_id",
      "id",
      "purpose",
      "content_type",
      "size_bytes",
      "status",
      "etag",
      "object_key",
      "created_by",
      "created_at",
      "updated_at",
    ]);
    expect(Object.values(getTableColumns(tables.publicFileRemovals)).map((c) => c.name)).toEqual([
      "org_id",
      "community_id",
      "object_key",
      "created_at",
      "not_before",
    ]);
  });

  it("pins the checks, keys and policies in the migration", () => {
    const sql = filesMigrationSql();
    expect(sql).toContain('"files_purpose" CHECK ("app"."files"."purpose" in (\'bulletin_pdf\'))');
    expect(sql).toContain(
      '"files_content_type" CHECK ("app"."files"."content_type" in (\'application/pdf\'))',
    );
    expect(sql).toContain(
      '"files_size_bytes" CHECK ("app"."files"."size_bytes" between 1 and 52428800)',
    );
    expect(sql).toContain(
      "\"files_status\" CHECK (\"app\".\"files\".\"status\" in ('pending', 'checked', 'ready', 'discarded'))",
    );
    expect(sql).toContain('CONSTRAINT "files_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(sql).toContain(
      'CONSTRAINT "public_file_removals_community_id_object_key_pk" PRIMARY KEY("community_id","object_key")',
    );
    for (const table of ["files", "public_file_removals"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY;`);
      const policies = statementsFor(sql, table, "CREATE POLICY ");
      expect(policies, table).toHaveLength(1);
      expect(policies[0], table).toBe(
        `CREATE POLICY "community_isolation" ON "app"."${table}" AS PERMISSIVE FOR ALL TO public USING (${PREDICATE(table)}) WITH CHECK (${PREDICATE(table)});`,
      );
    }
  });

  it("has RLS and FORCE RLS on the live tables", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      const rows = await directSql<
        { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
      >`
        select c.relname, c.relrowsecurity, c.relforcerowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ('files', 'public_file_removals')
        order by c.relname
      `;
      expect(rows).toEqual([
        { relname: "files", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "public_file_removals", relrowsecurity: true, relforcerowsecurity: true },
      ]);
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("refuses bad purpose, type, size and status values at the database", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const org = "a1111111-1111-4111-8111-111111111111";
    const community = "a2222222-2222-4222-8222-222222222222";
    const good = {
      purpose: "bulletin_pdf",
      content_type: "application/pdf",
      size: 10,
      status: "pending",
    };
    const insert = (over: Partial<typeof good>) => {
      const v = { ...good, ...over };
      return directSql`
        insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
        values (${org}, ${community}, gen_random_uuid(), ${v.purpose}, ${v.content_type}, ${v.size}, ${v.status}, 'k', gen_random_uuid(), now(), now())
      `;
    };
    try {
      await insert({});
      await expect(insert({ purpose: "profile_photo" })).rejects.toMatchObject({ code: "23514" });
      await expect(insert({ content_type: "image/gif" })).rejects.toMatchObject({ code: "23514" });
      await insert({ purpose: "community_logo", content_type: "image/png" });
      await insert({ purpose: "community_logo", content_type: "image/jpeg" });
      await insert({ purpose: "community_logo", content_type: "image/webp" });
      await insert({ purpose: "mobile_home_picture", content_type: "image/png" });
      await insert({ purpose: "mobile_home_picture", content_type: "image/jpeg" });
      await insert({ purpose: "mobile_home_picture", content_type: "image/webp" });
      await expect(
        insert({ purpose: "mobile_home_picture", content_type: "application/pdf" }),
      ).rejects.toMatchObject({ code: "23514" });
      await insert({ purpose: "certificate_pdf", content_type: "application/pdf" });
      await expect(
        insert({ purpose: "certificate_pdf", content_type: "image/png" }),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(insert({ size: 0 })).rejects.toMatchObject({ code: "23514" });
      await expect(insert({ size: 52428801 })).rejects.toMatchObject({ code: "23514" });
      await insert({ size: 52428800, status: "checked" });
      await expect(insert({ status: "gone" })).rejects.toMatchObject({ code: "23514" });
    } finally {
      await directSql`delete from app.files where org_id = ${org}`.catch(() => {});
      await directSql.end({ timeout: 1 });
    }
  });

  it("isolates files and public_file_removals by organisation and community", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const appSql = createPlaintextAppSql(appUrl(runtime));
    const orgA = "b1111111-1111-4111-8111-111111111111";
    const commA = "b2222222-2222-4222-8222-222222222222";
    const commA2 = "b3333333-3333-4333-8333-333333333333";
    const orgB = "b4444444-4444-4444-8444-444444444444";
    const commB = "b5555555-5555-4555-8555-555555555555";
    const fileA = "b6666666-6666-4666-8666-666666666666";
    try {
      await withAppTransaction(appSql, { orgId: orgA, communityId: commA }, async (tx) => {
        await tx`
          insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
          values (${orgA}, ${commA}, ${fileA}, 'bulletin_pdf', 'application/pdf', 5, 'pending', 'k', gen_random_uuid(), now(), now())
        `;
        await tx`insert into app.public_file_removals (org_id, community_id, object_key, created_at) values (${orgA}, ${commA}, 'public/k', now())`;
      });
      for (const scope of [
        { orgId: orgA, communityId: commA2 },
        { orgId: orgB, communityId: commB },
      ]) {
        await withAppTransaction(appSql, scope, async (tx) => {
          expect(await tx`select id from app.files`).toHaveLength(0);
          expect(await tx`select object_key from app.public_file_removals`).toHaveLength(0);
          expect(
            await tx`update app.files set status = 'ready' where id = ${fileA} returning id`,
          ).toHaveLength(0);
          expect(await tx`delete from app.files where id = ${fileA} returning id`).toHaveLength(0);
          expect(
            await tx`delete from app.public_file_removals where object_key = 'public/k' returning object_key`,
          ).toHaveLength(0);
        });
      }
      // An insert that names another tenant's scope is refused by RLS (the transaction aborts).
      await expect(
        withAppTransaction(appSql, { orgId: orgB, communityId: commB }, async (tx) => {
          await tx`
            insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
            values (${orgA}, ${commA}, gen_random_uuid(), 'bulletin_pdf', 'application/pdf', 5, 'pending', 'k2', gen_random_uuid(), now(), now())
          `;
        }),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withAppTransaction(appSql, { orgId: orgB, communityId: commB }, async (tx) => {
          await tx`insert into app.public_file_removals (org_id, community_id, object_key, created_at) values (${orgA}, ${commA}, 'public/x', now())`;
        }),
      ).rejects.toMatchObject({ code: "42501" });
      await withAppTransaction(appSql, { orgId: orgA, communityId: commA }, async (tx) => {
        expect(await tx`select status from app.files where id = ${fileA}`).toHaveLength(1);
      });
    } finally {
      await directSql`delete from app.public_file_removals where org_id in (${orgA}, ${orgB})`.catch(
        () => {},
      );
      await directSql`delete from app.files where org_id in (${orgA}, ${orgB})`.catch(() => {});
      await appSql.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("FU-58 both CHECKs accept every purpose in PURPOSES and form_attachment; created_by is null only for form_attachment", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const org = "a9999999-9999-4999-8999-999999999999";
    const community = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const user = "ab000000-0000-4000-8000-000000000001";
    const FORM_TYPES = [
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "text/plain",
      "text/csv",
    ];
    const NEW_TYPES = FORM_TYPES.filter(
      (type) => !["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(type),
    );
    const insert = (purpose: string, contentType: string, createdBy: string | null) => directSql`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${org}, ${community}, gen_random_uuid(), ${purpose}, ${contentType}, 10, 'pending', 'k', ${createdBy}, now(), now())
    `;
    // Every PURPOSES entry, form_attachment included (its first type is the PDF).
    const purposes: [string, string][] = Object.entries(PURPOSES).map(
      ([purpose, rule]): [string, string] => [purpose, rule.contentTypes[0]],
    );
    try {
      for (const [purpose, contentType] of purposes) {
        await insert(purpose, contentType, user);
        if (purpose === "form_attachment") {
          await insert(purpose, contentType, null);
        } else {
          await expect(insert(purpose, contentType, null), purpose).rejects.toMatchObject({
            code: "23514",
          });
        }
      }
      for (const contentType of FORM_TYPES) {
        await insert("form_attachment", contentType, null);
      }
      // The seven new types are for form_attachment only, and five of them for a record document;
      // every other purpose refuses them.
      for (const [purpose, rule] of Object.entries(PURPOSES)) {
        if (purpose === "form_attachment") {
          continue;
        }
        const own: readonly string[] = rule.contentTypes;
        for (const contentType of NEW_TYPES) {
          if (own.includes(contentType)) {
            await insert(purpose, contentType, user);
            continue;
          }
          await expect(
            insert(purpose, contentType, user),
            `${purpose} ${contentType}`,
          ).rejects.toMatchObject({
            code: "23514",
          });
        }
      }
    } finally {
      await directSql`delete from app.files where org_id = ${org}`.catch(() => {});
      await directSql.end({ timeout: 1 });
    }
  });

  it("has no pgSchema call and no db import in the schema source", () => {
    const text = readFileSync(SCHEMA, "utf8");
    expect(text).not.toContain("pgSchema(");
    expect(text).not.toMatch(/from\s+["']@community-hub\/db/);
  });
});
