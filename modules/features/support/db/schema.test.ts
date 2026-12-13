import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { supportTables } from "./schema.js";

const DRIZZLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);
const SCHEMA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "schema.ts");

function supportMigrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => /^0036_.*\.sql$/.test(name));
  expect(files).toHaveLength(1);
  const sql = readFileSync(path.join(DRIZZLE, files[0] ?? ""), "utf8");
  expect(sql).toContain('CREATE TABLE "app"."support_requests"');
  return sql;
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

function columnNames(sql: string, table: string): string[] {
  return createBody(sql, table)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith('"') && !line.startsWith("CONSTRAINT"))
    .map((line) => line.match(/^"([^"]+)"/)?.[1])
    .filter((name): name is string => name !== undefined);
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

describe("support schema", () => {
  const tables = supportTables(pgSchema("app"), { encryptedColumn });

  it("has the exact columns, in the order of the generated SQL, with the two sealed columns labelled", () => {
    const requests = getTableColumns(tables.supportRequests);
    const messages = getTableColumns(tables.supportRequestMessages);
    const requestNames = Object.values(requests).map((column) => column.name);
    const messageNames = Object.values(messages).map((column) => column.name);
    expect(requestNames).toEqual([
      "org_id",
      "community_id",
      "id",
      "reference",
      "created_by_user_id",
      "category",
      "status",
      "subject",
      "created_at",
      "updated_at",
      "closed_at",
      // Added by 0038 (an operator can remove text; removal is one way).
      "subject_removed_at",
      "subject_removed_by_kind",
    ]);
    expect(messageNames).toEqual([
      "org_id",
      "community_id",
      "id",
      "request_id",
      "author_kind",
      "author_user_id",
      "body",
      "created_at",
      "removed_at",
      "removed_by_kind",
    ]);
    expect(requests.subject.notNull).toBe(false);
    expect(messages.body.notNull).toBe(false);
    expect(requests.subject.getSQLType()).toBe("bytea");
    expect(messages.body.getSQLType()).toBe("bytea");
    expect(labelOf(requests.subject)).toBe("support.requests.subject");
    expect(labelOf(messages.body)).toBe("support.request_messages.body");

    const sql = supportMigrationSql();
    // 0036 created the first columns; 0038 appended the removal markers, so the created columns are
    // the leading ones of the schema and the last ones are added by 0038.
    expect(columnNames(sql, "support_requests")).toEqual(requestNames.slice(0, -2));
    expect(columnNames(sql, "support_request_messages")).toEqual(messageNames.slice(0, -2));
    const later = readFileSync(path.join(DRIZZLE, "0038_support_operator.sql"), "utf8");
    for (const column of [
      'ALTER TABLE "app"."support_requests" ADD COLUMN "subject_removed_at"',
      'ALTER TABLE "app"."support_requests" ADD COLUMN "subject_removed_by_kind"',
      'ALTER TABLE "app"."support_request_messages" ADD COLUMN "removed_at"',
      'ALTER TABLE "app"."support_request_messages" ADD COLUMN "removed_by_kind"',
    ]) {
      expect(later).toContain(column);
    }
  });

  it("gives no timestamp a default", () => {
    const sql = supportMigrationSql();
    for (const table of ["support_requests", "support_request_messages"]) {
      expect(createBody(sql, table)).not.toMatch(/DEFAULT/i);
    }
  });

  it("pins the keys, the foreign key and the checks in the SQL", () => {
    const sql = supportMigrationSql();
    expect(sql).toContain('CONSTRAINT "support_requests_org_id_id_pk" PRIMARY KEY("org_id","id")');
    expect(sql).toContain(
      'CONSTRAINT "support_request_messages_org_id_id_pk" PRIMARY KEY("org_id","id")',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_requests_community_id_unique" UNIQUE("org_id","community_id","id")',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_requests_reference_unique" UNIQUE("org_id","reference")',
    );
    expect(sql).toContain(
      'ALTER TABLE "app"."support_request_messages" ADD CONSTRAINT "support_request_messages_request_fk" FOREIGN KEY ("org_id","community_id","request_id") REFERENCES "app"."support_requests"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;',
    );
    expect(normalise(sql)).toContain(
      '"support_requests_closed_at" CHECK (("app"."support_requests"."status" = \'closed\') = ("app"."support_requests"."closed_at" is not null))',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_requests_status" CHECK ("app"."support_requests"."status" in (\'open\', \'closed\'))',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_request_messages_author_kind" CHECK ("app"."support_request_messages"."author_kind" = \'staff\')',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_requests_subject_len" CHECK (octet_length("subject") <= 700)',
    );
    expect(sql).toContain(
      'CONSTRAINT "support_request_messages_body_len" CHECK (octet_length("body") <= 20100)',
    );
  });

  it("pins the policy text on both tables", () => {
    const sql = supportMigrationSql();
    for (const table of ["support_requests", "support_request_messages"] as const) {
      const statements = sql
        .split("--> statement-breakpoint")
        .map((statement) => normalise(statement))
        .filter(
          (statement) =>
            statement.startsWith("CREATE POLICY ") && statement.includes(` ON "app"."${table}" `),
        );
      expect(statements).toHaveLength(1);
      const expected = `"app"."${table}"."org_id" = current_setting('app.org_id')::uuid and "app"."${table}"."community_id" = current_setting('app.community_id')::uuid`;
      expect(statements[0]).toBe(
        `CREATE POLICY "community_isolation" ON "app"."${table}" AS PERMISSIVE FOR ALL TO public USING (${expected}) WITH CHECK (${expected});`,
      );
    }
  });

  it("enables and forces row level security and narrows the grants", () => {
    const sql = supportMigrationSql();
    for (const table of ["support_requests", "support_request_messages"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY;`);
    }
    expect(sql).toContain(
      "REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.support_requests FROM app;",
    );
    expect(sql).toContain(
      "REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.support_request_messages FROM app;",
    );
    expect(sql).toContain("GRANT SELECT, INSERT ON app.support_requests TO app;");
    expect(sql).toContain("GRANT SELECT, INSERT ON app.support_request_messages TO app;");
    expect(sql).toContain(
      "GRANT UPDATE (status, updated_at, closed_at) ON app.support_requests TO app;",
    );
    expect(sql).toMatch(/-- Recovery note:/);
  });

  it("takes the column constructors as an argument and imports nothing from the db package at run time", () => {
    const text = readFileSync(SCHEMA, "utf8");
    expect(text).not.toContain("pgSchema(");
    const pkg = "@community-hub/" + "db";
    const valueImport = new RegExp(`^import\\s+(?!type\\b)[^;]*from\\s+["']${pkg}`, "m");
    expect(valueImport.test(text)).toBe(false);
    expect(text).toContain(`import type { encryptedColumn } from "${pkg}"`);
  });
});
