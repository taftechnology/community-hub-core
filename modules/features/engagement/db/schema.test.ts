import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { engagementTables } from "./schema.js";

// The files and persons tables live in core modules; the engagement schema only needs their key columns.
function filesRefs(app: ReturnType<typeof pgSchema>) {
  return {
    files: app.table("files", {
      orgId: uuid("org_id").notNull(),
      communityId: uuid("community_id").notNull(),
      id: uuid("id").notNull(),
    }),
    persons: app.table("persons", {
      orgId: uuid("org_id").notNull(),
      id: uuid("id").notNull(),
    }),
  };
}

const DRIZZLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);

const SCHEMA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "schema.ts");

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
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

function engagementMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) => {
    const text = readFileSync(path.join(DRIZZLE, name), "utf8");
    return text.includes('CREATE TABLE "app"."service_times"');
  });
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

function createBody(sql: string, table: string): string {
  const marker = `CREATE TABLE "app"."${table}"`;
  const start = sql.indexOf(marker);
  expect(start, table).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf("(", start);
  let depth = 0;
  for (let i = open; i < sql.length; i += 1) {
    if (sql[i] === "(") {
      depth += 1;
    } else if (sql[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return sql.slice(open + 1, i);
      }
    }
  }
  throw new Error(`unclosed create table ${table}`);
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function policyStatements(sql: string, table: string): string[] {
  return sql
    .split("--> statement-breakpoint")
    .map((statement) => normalise(statement))
    .filter(
      (statement) =>
        statement.startsWith(`CREATE POLICY `) && statement.includes(` ON "app"."${table}" `),
    );
}

const DB_PACKAGE_NAME = "@community-hub/" + "db";

export function hasDbImportOrExport(
  source: string,
  packageName: string = DB_PACKAGE_NAME,
): boolean {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `\\b(?:import|export)\\s+(?!type\\b)(?:(?!\\bfrom\\b)[^;'"])*?\\bfrom\\s+['"]${escaped}(?:\\/[^'"]*)?['"]|\\bimport\\s+['"]${escaped}(?:\\/[^'"]*)?['"]`,
    "m",
  );
  return pattern.test(source);
}

type Privilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE";

async function privilege(
  sql: ReturnType<typeof createPlaintextDirectSql>,
  role: "app" | "identity" | "platform",
  table: string,
  kind: Privilege,
): Promise<boolean> {
  const rows = await sql<{ granted: boolean }[]>`
    select has_table_privilege(${role}, ${`app.${table}`}, ${kind}) as granted
  `;
  return rows[0]?.granted ?? false;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("engagement service_times schema and privileges", () => {
  it("has exact column list for service_times with expected types (pin 13)", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, filesRefs(app));
    const serviceTimesCols = Object.values(getTableColumns(tables.serviceTimes)).map((c) => c.name);
    expect(serviceTimesCols).toEqual([
      "org_id",
      "community_id",
      "content_html",
      "version",
      "created_at",
      "updated_at",
    ]);

    const sql = engagementMigrationSql();
    const serviceTimesBody = createBody(sql, "service_times");
    const sqlCols = serviceTimesBody
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('"') && !line.startsWith("CONSTRAINT"))
      .map((line) => line.match(/^"([^"]+)"/)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(sqlCols).toEqual(serviceTimesCols);
  });

  it("pins primary key (org_id, community_id) starting with org_id", () => {
    const sql = engagementMigrationSql();
    expect(sql).toContain(
      'CONSTRAINT "service_times_org_id_community_id_pk" PRIMARY KEY("org_id","community_id")',
    );
  });

  it("pins the CHECK constraint for content_html length <= 20000", () => {
    const sql = engagementMigrationSql();
    expect(sql).toMatch(
      /CONSTRAINT "service_times_content_html_len" CHECK \(char_length\("app"\."service_times"\."content_html"\) <= 20000\)/,
    );
  });

  it("pins the policy text (pin 13)", () => {
    const sql = engagementMigrationSql();
    const statements = policyStatements(sql, "service_times");
    expect(statements).toHaveLength(1);
    const match = (statements[0] ?? "").match(
      new RegExp(
        `^CREATE POLICY "community_isolation" ON "app"\\."service_times" AS PERMISSIVE FOR ALL TO public USING \\((.*?)\\) WITH CHECK \\((.*)\\);?$`,
      ),
    );
    expect(match, "service_times policy shape").not.toBeNull();
    const expected = `"app"."service_times"."org_id" = current_setting('app.org_id')::uuid and "app"."service_times"."community_id" = current_setting('app.community_id')::uuid`;
    expect(match?.[1], "service_times USING").toBe(expected);
    expect(match?.[2], "service_times WITH CHECK").toBe(expected);
    expect(match?.[1]).toBe(match?.[2]);
  });

  it("has FORCE ROW LEVEL SECURITY in migration and relforcerowsecurity true on live table (pin 13)", async () => {
    const sql = engagementMigrationSql();
    expect(sql).toContain('ALTER TABLE "app"."service_times" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "app"."service_times" FORCE ROW LEVEL SECURITY;');

    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const [rel] = await directSql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'service_times'
      `;
      expect(rel, "service_times RLS").toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("contains the three literal grant statements in migration SQL (pins 14 and 15)", () => {
    const sql = engagementMigrationSql();
    expect(sql).toContain("REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.service_times FROM app;");
    expect(sql).toContain("GRANT SELECT, INSERT ON app.service_times TO app;");
    expect(sql).toContain(
      "GRANT UPDATE (content_html, version, updated_at) ON app.service_times TO app;",
    );
  });

  it("against live test DB: app cannot TRUNCATE or DELETE FROM service_times (pin 15)", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      expect(await privilege(directSql, "app", "service_times", "TRUNCATE")).toBe(false);
      expect(await privilege(directSql, "app", "service_times", "DELETE")).toBe(false);
      expect(await privilege(directSql, "app", "service_times", "SELECT")).toBe(true);
      expect(await privilege(directSql, "app", "service_times", "INSERT")).toBe(true);
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("against live test DB: UPDATE works only on content_html, version, updated_at (pin 14)", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const updatable = ["content_html", "version", "updated_at"] as const;
      const nonUpdatable = ["org_id", "community_id", "created_at"] as const;

      for (const col of updatable) {
        const [row] = await directSql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.service_times', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column ${col} to be updatable by app`).toBe(true);
      }

      for (const col of nonUpdatable) {
        const [row] = await directSql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.service_times', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column ${col} NOT to be updatable by app`).toBe(false);
      }

      const updatableRows = await directSql<{ attname: string }[]>`
        select attname
        from pg_attribute
        where attrelid = 'app.service_times'::regclass
          and attnum > 0
          and not attisdropped
          and has_column_privilege('app', 'app.service_times', attname, 'UPDATE')
        order by attname
      `;
      expect(updatableRows.map((r) => r.attname).sort()).toEqual([...updatable].sort());
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("against live test DB: identity and platform have no privileges on service_times", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      for (const role of ["identity", "platform"] as const) {
        for (const kind of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
          expect(
            await privilege(directSql, role, "service_times", kind),
            `${role} ${kind} on service_times`,
          ).toBe(false);
        }
      }
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("enforces content_html length check (<= 20000) at the database level", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const orgId = "44444444-4444-4444-8444-444444444444";
    const commId = "55555555-5555-4555-8555-555555555555";
    try {
      await directSql`insert into platform.organisations (id, slug, region, kind) values (${orgId}, 'len-check-org', 'au', 'implicit') on conflict do nothing`;
      await directSql`insert into platform.communities (id, organisation_id, slug, region) values (${commId}, ${orgId}, 'len-check-comm', 'au') on conflict do nothing`;

      // 20000 characters should succeed
      const okText = "x".repeat(20000);
      await directSql`
        insert into app.service_times (org_id, community_id, content_html, created_at, updated_at)
        values (${orgId}, ${commId}, ${okText}, now(), now())
      `;

      // 20001 characters should fail with check constraint violation (code 23514)
      const tooLongText = "x".repeat(20001);
      const commId2 = "66666666-6666-4666-8666-666666666666";
      await directSql`insert into platform.communities (id, organisation_id, slug, region) values (${commId2}, ${orgId}, 'len-check-comm-2', 'au') on conflict do nothing`;

      await expect(
        directSql`
          insert into app.service_times (org_id, community_id, content_html, created_at, updated_at)
          values (${orgId}, ${commId2}, ${tooLongText}, now(), now())
        `,
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await directSql`delete from app.service_times where org_id = ${orgId}`.catch(() => {});
      await directSql`delete from platform.communities where organisation_id = ${orgId}`.catch(
        () => {},
      );
      await directSql`delete from platform.organisations where id = ${orgId}`.catch(() => {});
      await directSql.end({ timeout: 1 });
    }
  });

  it("enforces tenant isolation across organisations and communities (pin 13)", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const appSql = createPlaintextAppSql(roleUrl(runtime, "app"));

    const org1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const org1Comm1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const org1Comm2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    const org2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const org2Comm1 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    try {
      await directSql`insert into platform.organisations (id, slug, region, kind) values (${org1}, 'iso-org-1', 'au', 'implicit') on conflict do nothing`;
      await directSql`insert into platform.communities (id, organisation_id, slug, region) values (${org1Comm1}, ${org1}, 'iso-comm-1-1', 'au') on conflict do nothing`;
      await directSql`insert into platform.communities (id, organisation_id, slug, region) values (${org1Comm2}, ${org1}, 'iso-comm-1-2', 'au') on conflict do nothing`;

      await directSql`insert into platform.organisations (id, slug, region, kind) values (${org2}, 'iso-org-2', 'au', 'implicit') on conflict do nothing`;
      await directSql`insert into platform.communities (id, organisation_id, slug, region) values (${org2Comm1}, ${org2}, 'iso-comm-2-1', 'au') on conflict do nothing`;

      // Scope 1: org1, comm1 inserts row
      await withAppTransaction(appSql, { orgId: org1, communityId: org1Comm1 }, async (tx) => {
        await tx`
          insert into app.service_times (org_id, community_id, content_html, created_at, updated_at)
          values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid, 'org1-comm1 content', now(), now())
        `;
      });

      // Scope 2: org1, comm2 (same org, different community) cannot see or update org1, comm1 row
      await withAppTransaction(appSql, { orgId: org1, communityId: org1Comm2 }, async (tx) => {
        const rows = await tx<
          { content_html: string }[]
        >`select content_html from app.service_times`;
        expect(rows).toHaveLength(0);

        const updated = await tx<{ org_id: string }[]>`
          update app.service_times set content_html = 'hacked' where org_id = ${org1}::uuid returning org_id
        `;
        expect(updated).toHaveLength(0);
      });

      // Scope 3: org2, comm1 (different org) cannot see or update org1, comm1 row
      await withAppTransaction(appSql, { orgId: org2, communityId: org2Comm1 }, async (tx) => {
        const rows = await tx<
          { content_html: string }[]
        >`select content_html from app.service_times`;
        expect(rows).toHaveLength(0);

        const updated = await tx<{ org_id: string }[]>`
          update app.service_times set content_html = 'hacked' where org_id = ${org1}::uuid returning org_id
        `;
        expect(updated).toHaveLength(0);
      });

      // Verify org1, comm1 content remains intact
      await withAppTransaction(appSql, { orgId: org1, communityId: org1Comm1 }, async (tx) => {
        const rows = await tx<
          { content_html: string }[]
        >`select content_html from app.service_times`;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.content_html).toBe("org1-comm1 content");
      });
    } finally {
      await directSql`delete from app.service_times where org_id in (${org1}, ${org2})`.catch(
        () => {},
      );
      await directSql`delete from platform.communities where organisation_id in (${org1}, ${org2})`.catch(
        () => {},
      );
      await directSql`delete from platform.organisations where id in (${org1}, ${org2})`.catch(
        () => {},
      );
      await appSql.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("has no pgSchema and no db import in the schema source (pin 27)", () => {
    const text = readFileSync(SCHEMA, "utf8");
    expect(text).not.toContain("pgSchema(");
    expect(hasDbImportOrExport(text)).toBe(false);
  });
});

function bulletinsMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) =>
    readFileSync(path.join(DRIZZLE, name), "utf8").includes('CREATE TABLE "app"."bulletins"'),
  );
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

const FILE_INSERT_SQL = `insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)`;

describe("engagement bulletins schema", () => {
  it("has the spec's columns in order", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, filesRefs(app));
    expect(Object.values(getTableColumns(tables.bulletins)).map((c) => c.name)).toEqual([
      "org_id",
      "community_id",
      "id",
      "title",
      "kind",
      "body_html",
      "file_id",
      "status",
      "publish_date",
      "publish_at",
      "published_at",
      "public_object_key",
      "views",
      "downloads",
      "author_user_id",
      "created_at",
      "updated_at",
      "deleted_at",
      "deleted_by",
    ]);
  });

  it("pins checks, the unique file_id, the composite foreign key and the policy", () => {
    const sql = bulletinsMigrationSql();
    const body = createBody(sql, "bulletins");
    expect(body).toContain('CONSTRAINT "bulletins_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(body).toContain('CONSTRAINT "bulletins_file_id_unique" UNIQUE("file_id")');
    expect(normalise(body)).toContain(
      '"bulletins_kind" CHECK ("app"."bulletins"."kind" in (\'pdf\', \'text\'))',
    );
    expect(normalise(body)).toContain(
      "\"bulletins_status\" CHECK (\"app\".\"bulletins\".\"status\" in ('draft', 'scheduled', 'published', 'archived'))",
    );
    expect(normalise(body)).toContain('char_length("app"."bulletins"."title") between 1 and 255');
    expect(normalise(sql)).toContain(
      'ALTER TABLE "app"."bulletins" ADD CONSTRAINT "bulletins_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict',
    );
    expect(sql).not.toMatch(/author_user_id[^;]*REFERENCES/);
    expect(sql).toContain('ALTER TABLE "app"."bulletins" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "app"."bulletins" FORCE ROW LEVEL SECURITY;');
    const policies = policyStatements(sql, "bulletins");
    expect(policies).toHaveLength(1);
    const predicate = `"app"."bulletins"."org_id" = current_setting('app.org_id')::uuid and "app"."bulletins"."community_id" = current_setting('app.community_id')::uuid`;
    expect(policies[0]).toBe(
      `CREATE POLICY "community_isolation" ON "app"."bulletins" AS PERMISSIVE FOR ALL TO public USING (${predicate}) WITH CHECK (${predicate});`,
    );
  });

  it("widens the custom_role_permissions check with bulletins.manage", () => {
    const sql = bulletinsMigrationSql();
    expect(sql).toContain('DROP CONSTRAINT "custom_role_permissions_permission"');
    expect(sql).toContain("'people.delete', 'bulletins.manage')");
  });

  it("has RLS and FORCE RLS on the live table", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      const [rel] = await directSql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'bulletins'
      `;
      expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("refuses a second bulletin with the same file_id (one file, one bulletin)", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const org = "c1111111-1111-4111-8111-111111111111";
    const community = "c2222222-2222-4222-8222-222222222222";
    const file = "c3333333-3333-4333-8333-333333333333";
    const insertBulletin = () => directSql`
      insert into app.bulletins (org_id, community_id, id, title, kind, file_id, status, publish_date, author_user_id, created_at, updated_at)
      values (${org}, ${community}, gen_random_uuid(), 'Synthetic bulletin', 'pdf', ${file}, 'draft', current_date, gen_random_uuid(), now(), now())
    `;
    try {
      await directSql.unsafe(
        `${FILE_INSERT_SQL} values ('${org}', '${community}', '${file}', 'bulletin_pdf', 'application/pdf', 5, 'ready', 'k', gen_random_uuid(), now(), now())`,
      );
      await insertBulletin();
      await expect(insertBulletin()).rejects.toMatchObject({ code: "23505" });
    } finally {
      await directSql`delete from app.bulletins where org_id = ${org}`.catch(() => {});
      await directSql`delete from app.files where org_id = ${org}`.catch(() => {});
      await directSql.end({ timeout: 1 });
    }
  });

  it("refuses a file from another community and a bad kind, status or title", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const org = "d1111111-1111-4111-8111-111111111111";
    const communityA = "d2222222-2222-4222-8222-222222222222";
    const communityB = "d3333333-3333-4333-8333-333333333333";
    const file = "d4444444-4444-4444-8444-444444444444";
    const insert = (
      community: string,
      over: { kind?: string; status?: string; title?: string; fileId?: string | null },
    ) => directSql`
      insert into app.bulletins (org_id, community_id, id, title, kind, file_id, status, publish_date, author_user_id, created_at, updated_at)
      values (${org}, ${community}, gen_random_uuid(), ${over.title ?? "Synthetic"}, ${over.kind ?? "pdf"}, ${over.fileId === undefined ? file : over.fileId}, ${over.status ?? "draft"}, current_date, gen_random_uuid(), now(), now())
    `;
    try {
      await directSql.unsafe(
        `${FILE_INSERT_SQL} values ('${org}', '${communityA}', '${file}', 'bulletin_pdf', 'application/pdf', 5, 'ready', 'k', gen_random_uuid(), now(), now())`,
      );
      await expect(insert(communityB, {})).rejects.toMatchObject({ code: "23503" });
      await expect(insert(communityA, { kind: "image" })).rejects.toMatchObject({ code: "23514" });
      await expect(insert(communityA, { status: "live", fileId: null })).rejects.toMatchObject({
        code: "23514",
      });
      await expect(insert(communityA, { title: "", fileId: null })).rejects.toMatchObject({
        code: "23514",
      });
      await expect(
        insert(communityA, { title: "x".repeat(256), fileId: null }),
      ).rejects.toMatchObject({ code: "23514" });
      await insert(communityA, { title: "x".repeat(255) });
    } finally {
      await directSql`delete from app.bulletins where org_id = ${org}`.catch(() => {});
      await directSql`delete from app.files where org_id = ${org}`.catch(() => {});
      await directSql.end({ timeout: 1 });
    }
  });

  it("isolates bulletins by organisation and community", async () => {
    const runtime = loadRuntime();
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const appSql = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = "e1111111-1111-4111-8111-111111111111";
    const commA = "e2222222-2222-4222-8222-222222222222";
    const commA2 = "e3333333-3333-4333-8333-333333333333";
    const orgB = "e4444444-4444-4444-8444-444444444444";
    const commB = "e5555555-5555-4555-8555-555555555555";
    const bulletin = "e6666666-6666-4666-8666-666666666666";
    try {
      await withAppTransaction(appSql, { orgId: orgA, communityId: commA }, async (tx) => {
        await tx`
          insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, author_user_id, created_at, updated_at)
          values (${orgA}, ${commA}, ${bulletin}, 'Synthetic', 'text', '<p>x</p>', 'draft', current_date, gen_random_uuid(), now(), now())
        `;
      });
      for (const scope of [
        { orgId: orgA, communityId: commA2 },
        { orgId: orgB, communityId: commB },
      ]) {
        await withAppTransaction(appSql, scope, async (tx) => {
          expect(await tx`select id from app.bulletins`).toHaveLength(0);
          expect(
            await tx`update app.bulletins set title = 'hacked' where id = ${bulletin} returning id`,
          ).toHaveLength(0);
          expect(
            await tx`delete from app.bulletins where id = ${bulletin} returning id`,
          ).toHaveLength(0);
        });
      }
      await expect(
        withAppTransaction(appSql, { orgId: orgB, communityId: commB }, async (tx) => {
          await tx`
            insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, author_user_id, created_at, updated_at)
            values (${orgA}, ${commA}, gen_random_uuid(), 'Synthetic', 'text', '<p>x</p>', 'draft', current_date, gen_random_uuid(), now(), now())
          `;
        }),
      ).rejects.toMatchObject({ code: "42501" });
      await withAppTransaction(appSql, { orgId: orgA, communityId: commA }, async (tx) => {
        const rows = await tx<{ title: string }[]>`select title from app.bulletins`;
        expect(rows.map((r) => r.title)).toEqual(["Synthetic"]);
      });
    } finally {
      await directSql`delete from app.bulletins where org_id in (${orgA}, ${orgB})`.catch(() => {});
      await appSql.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });
});

function noticesMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) =>
    readFileSync(path.join(DRIZZLE, name), "utf8").includes('CREATE TABLE "app"."notices"'),
  );
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

describe("engagement notices schema", () => {
  it("has the spec's columns in order, and every column of the migration matches", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, filesRefs(app));
    const columns = Object.values(getTableColumns(tables.notices)).map((c) => c.name);
    expect(columns).toEqual([
      "org_id",
      "community_id",
      "id",
      "title",
      "body_html",
      "link",
      "category",
      "priority",
      "publish_date",
      "expiry_date",
      "is_active",
      "approval_status",
      "approved_by",
      "approved_at",
      "reject_reason",
      "pinned_at",
      "author_user_id",
      "created_at",
      "views",
      "updated_at",
      "deleted_at",
      "deleted_by",
    ]);
    const body = createBody(noticesMigrationSql(), "notices");
    const sqlColumns = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('"') && !line.startsWith("CONSTRAINT"))
      .map((line) => line.match(/^"([^"]+)"/)?.[1]);
    // The two added by 0083 are checked by the deleted lists migration test.
    expect(sqlColumns).toEqual(columns.filter((name) => !name.startsWith("deleted_")));
  });

  it("pins the primary key, the checks and the index in the migration", () => {
    const sql = noticesMigrationSql();
    const body = normalise(createBody(sql, "notices"));
    expect(body).toContain('CONSTRAINT "notices_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(body).not.toContain("UNIQUE");
    for (const fragment of [
      'char_length("app"."notices"."title") between 1 and 30',
      'char_length("app"."notices"."body_html") between 1 and 20000',
      '"app"."notices"."views" >= 0',
      "('announcement', 'ministry', 'facility', 'event', 'general', 'emergency')",
      "in ('high', 'medium', 'low')",
      "in ('pending', 'approved', 'rejected')",
    ]) {
      expect(body, fragment).toContain(fragment);
    }
    expect(normalise(sql)).toContain(
      'CREATE INDEX "notices_list_idx" ON "app"."notices" USING btree ("org_id","community_id","publish_date" DESC NULLS FIRST,"id")',
    );
    expect(sql).not.toMatch(/REFERENCES "app"\."notices"/);
    expect(createBody(sql, "notices")).not.toMatch(/REFERENCES/);
  });

  it("pins the policy text, RLS and FORCE RLS in the migration", () => {
    const sql = noticesMigrationSql();
    expect(sql).toContain('ALTER TABLE "app"."notices" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "app"."notices" FORCE ROW LEVEL SECURITY;');
    const policies = policyStatements(sql, "notices");
    expect(policies).toHaveLength(1);
    const predicate = `"app"."notices"."org_id" = current_setting('app.org_id')::uuid and "app"."notices"."community_id" = current_setting('app.community_id')::uuid`;
    expect(policies[0]).toBe(
      `CREATE POLICY "community_isolation" ON "app"."notices" AS PERMISSIVE FOR ALL TO public USING (${predicate}) WITH CHECK (${predicate});`,
    );
  });

  it("widens the custom_role_permissions check with both notice permissions", () => {
    const sql = noticesMigrationSql();
    expect(sql).toContain('DROP CONSTRAINT "custom_role_permissions_permission"');
    expect(sql).toContain("'groups.manage', 'groups.export', 'notices.manage', 'notices.approve')");
  });

  it("has RLS and FORCE RLS on the live table", async () => {
    const directSql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      const [rel] = await directSql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'notices'
      `;
      expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await directSql.end({ timeout: 1 });
    }
  });

  it("has no db value import in the schema source", () => {
    expect(hasDbImportOrExport(readFileSync(SCHEMA, "utf8"))).toBe(false);
  });
});

function eventsMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) =>
    readFileSync(path.join(DRIZZLE, name), "utf8").includes('CREATE TABLE "app"."events"'),
  );
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

describe("engagement events and event_rsvps schema", () => {
  it("has the spec's columns in order for events and event_rsvps, and every column of the migration matches", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, filesRefs(app));

    const eventColumns = Object.values(getTableColumns(tables.events)).map((c) => c.name);
    expect(eventColumns).toEqual([
      "org_id",
      "community_id",
      "id",
      "title",
      "description",
      "categories",
      "tags",
      "start_date",
      "start_time",
      "end_date",
      "end_time",
      "location_type",
      "address",
      "city",
      "state",
      "postcode",
      "online_platform",
      "meeting_link",
      "capacity",
      "require_rsvp",
      "external_ticketing_url",
      "video_url",
      "status",
      "publish_at",
      "views",
      "author_user_id",
      "created_at",
      "updated_at",
      "deleted_at",
      "deleted_by",
    ]);

    const rsvpColumns = Object.values(getTableColumns(tables.eventRsvps)).map((c) => c.name);
    expect(rsvpColumns).toEqual([
      "org_id",
      "community_id",
      "id",
      "event_id",
      "person_id",
      "status",
      "added_by_user_id",
      "created_at",
      "source",
    ]);

    // Columns added after 0039 are checked by the tests of 0048 and 0083, not against 0039's CREATE.
    const addedLater: Record<string, string[]> = {
      events: ["deleted_at", "deleted_by"],
      event_rsvps: ["source"],
    };
    const sql = eventsMigrationSql();
    for (const [tableName, expected] of [
      ["events", eventColumns],
      ["event_rsvps", rsvpColumns],
    ] as const) {
      const body = createBody(sql, tableName);
      const sqlColumns = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith('"') && !line.startsWith("CONSTRAINT"))
        .map((line) => line.match(/^"([^"]+)"/)?.[1]);
      expect(sqlColumns, tableName).toEqual(
        expected.filter((name) => !(addedLater[tableName] ?? []).includes(name)),
      );
    }
  });

  it("pins keys, checks, indexes, foreign keys, RLS, FORCE RLS, policy, purge and recovery note in 0039", () => {
    const sql = eventsMigrationSql();
    const eventsBody = normalise(createBody(sql, "events"));
    expect(eventsBody).toContain('CONSTRAINT "events_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(eventsBody).toContain(
      'CONSTRAINT "events_org_community_id_unique" UNIQUE("org_id","community_id","id")',
    );
    expect(normalise(sql)).toContain(
      'CREATE INDEX "events_list_idx" ON "app"."events" USING btree ("org_id","community_id","start_date" DESC NULLS FIRST,"id")',
    );

    const rsvpsBody = normalise(createBody(sql, "event_rsvps"));
    expect(rsvpsBody).toContain('CONSTRAINT "event_rsvps_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(normalise(sql)).toContain(
      'CREATE UNIQUE INDEX "event_rsvps_event_person_unique" ON "app"."event_rsvps" USING btree ("org_id","event_id","person_id")',
    );
    expect(normalise(sql)).toContain(
      'CREATE INDEX "event_rsvps_event_status_idx" ON "app"."event_rsvps" USING btree ("org_id","community_id","event_id","status")',
    );
    expect(normalise(sql)).toContain(
      'ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_event_fk" FOREIGN KEY ("org_id","community_id","event_id") REFERENCES "app"."events"("org_id","community_id","id") ON DELETE restrict',
    );
    expect(normalise(sql)).toContain(
      'ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict',
    );

    for (const table of ["events", "event_rsvps"] as const) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY;`);
      const policies = policyStatements(sql, table);
      expect(policies, table).toHaveLength(1);
      const predicate = `"app"."${table}"."org_id" = current_setting('app.org_id')::uuid and "app"."${table}"."community_id" = current_setting('app.community_id')::uuid`;
      expect(policies[0]).toBe(
        `CREATE POLICY "community_isolation" ON "app"."${table}" AS PERMISSIVE FOR ALL TO public USING (${predicate}) WITH CHECK (${predicate});`,
      );
    }

    expect(sql).toContain('DROP CONSTRAINT "custom_role_permissions_permission"');
    expect(sql).toContain("'notices.manage', 'notices.approve', 'events.manage')");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION app.purge_deleted_persons(p_limit integer)");
    expect(sql).toContain("DELETE FROM app.event_rsvps");
    expect(sql).toContain("REVOKE ALL ON FUNCTION app.purge_deleted_persons(integer) FROM PUBLIC;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION app.purge_deleted_persons(integer) TO app;");
    expect(sql).toContain("-- Recovery note:");
  });

  it("has no db value import in the schema source", () => {
    expect(hasDbImportOrExport(readFileSync(SCHEMA, "utf8"))).toBe(false);
  });
});

describe("engagement event_pictures schema", () => {
  const org = "f1111111-1111-4111-8111-111111111111";
  const community = "f2222222-2222-4222-8222-222222222222";
  const otherCommunity = "f3333333-3333-4333-8333-333333333333";
  const event = "f4444444-4444-4444-8444-444444444444";
  const scope = { orgId: org, communityId: community };

  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;

  async function file(communityId = community, id: string = randomUUID()): Promise<string> {
    await direct.unsafe(
      `${FILE_INSERT_SQL} values ('${org}', '${communityId}', '${id}', 'event_picture', 'image/jpeg', 5, 'ready', 'k', gen_random_uuid(), now(), now())`,
    );
    return id;
  }

  type Over = {
    role?: string;
    position?: number;
    alt?: string | null;
    fileId?: string;
    key?: string | null;
    at?: Date | null;
    by?: string | null;
  };

  async function picture(over: Over = {}) {
    const fileId = over.fileId ?? (await file());
    return direct`
      insert into app.event_pictures (org_id, community_id, id, event_id, role, position, file_id, alt, public_object_key, no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
      values (${org}, ${community}, gen_random_uuid(), ${event}, ${over.role ?? "gallery"}, ${over.position ?? 0}, ${fileId}, ${over.alt ?? null}, ${over.key ?? null}, ${over.at ?? null}, ${over.by ?? null}, now())
    `;
  }

  async function clean() {
    await direct`delete from app.events where org_id = ${org}`;
    await direct`delete from app.files where org_id = ${org}`;
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    appSql = createPlaintextAppSql(roleUrl(runtime, "app"));
  });

  afterAll(async () => {
    await appSql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  beforeEach(async () => {
    await clean();
    await direct`
      insert into app.events (org_id, community_id, id, title, status, author_user_id, created_at, updated_at)
      values (${org}, ${community}, ${event}, 'Synthetic', 'draft', gen_random_uuid(), now(), now())
    `;
  });

  afterEach(clean);

  it("has the spec's columns in order", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, filesRefs(app));
    expect(Object.values(getTableColumns(tables.eventPictures)).map((c) => c.name)).toEqual([
      "org_id",
      "community_id",
      "id",
      "event_id",
      "role",
      "position",
      "file_id",
      "alt",
      "public_object_key",
      "no_children_confirmed_at",
      "no_children_confirmed_by_user_id",
      "created_at",
    ]);
  });

  it("has RLS and FORCE RLS on the live table", async () => {
    const [rel] = await direct<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname = 'event_pictures'
    `;
    expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("shows another community nothing", async () => {
    await picture();
    await withAppTransaction(appSql, scope, async (tx) => {
      expect(await tx`select id from app.event_pictures`).toHaveLength(1);
    });
    await withAppTransaction(appSql, { orgId: org, communityId: otherCommunity }, async (tx) => {
      expect(await tx`select id from app.event_pictures`).toHaveLength(0);
      expect(await tx`delete from app.event_pictures returning id`).toHaveLength(0);
    });
  });

  it("A public key without a confirmation is refused", async () => {
    await expect(picture({ key: "k/1.jpg" })).rejects.toMatchObject({ code: "23514" });
    await picture({ key: "k/2.jpg", at: new Date(), by: randomUUID() });
  });

  it("refuses a second banner, a 13th position, half a confirmation and a bad description", async () => {
    await picture({ role: "banner" });
    await expect(picture({ role: "banner" })).rejects.toMatchObject({ code: "23505" });
    await picture({ position: 11 });
    for (const bad of [
      { position: 12 },
      { position: -1 },
      { role: "poster" },
      { at: new Date() },
      { by: randomUUID() },
      { alt: "" },
      { alt: "x".repeat(201) },
    ]) {
      await expect(picture(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "23514" });
    }
    await picture({ alt: "x".repeat(200) });
  });

  it("holds a file once, and refuses a file of another community", async () => {
    const id = await file();
    await picture({ fileId: id });
    await expect(picture({ fileId: id, position: 1 })).rejects.toMatchObject({ code: "23505" });
    const foreign = await file(otherCommunity);
    await expect(picture({ fileId: foreign })).rejects.toMatchObject({ code: "23503" });
  });

  it("drops the picture rows with their event", async () => {
    await picture();
    await direct`delete from app.events where org_id = ${org}`;
    expect(await direct`select id from app.event_pictures where org_id = ${org}`).toHaveLength(0);
  });
});
