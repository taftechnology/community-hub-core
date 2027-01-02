import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blindIndexColumn, encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import givingModule from "../module.manifest.js";
import { givingTables } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.resolve(HERE, "../../../../packages/db/drizzle");
const SCHEMA = path.resolve(HERE, "schema.ts");

const APP_TABLES = [
  "giving_campaigns",
  "payments",
  "payment_refunds",
  "payment_events",
  "donations",
  "giving_recurring",
  "giving_receipts",
  "giving_settings",
] as const;

const STATEMENT_TABLES = [
  "giving_statement_runs",
  "giving_statements",
  "giving_statement_gifts",
] as const;

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return givingTables(app, { persons, encryptedColumn, blindIndexColumn });
}

function columnsByTable(): Record<
  (typeof APP_TABLES)[number] | (typeof STATEMENT_TABLES)[number],
  string[]
> {
  const t = tables();
  const names = (table: Parameters<typeof getTableColumns>[0]) =>
    Object.values(getTableColumns(table)).map((column) => column.name);
  return {
    giving_campaigns: names(t.givingCampaigns),
    payments: names(t.payments),
    payment_refunds: names(t.paymentRefunds),
    payment_events: names(t.paymentEvents),
    donations: names(t.donations),
    giving_recurring: names(t.givingRecurring),
    giving_receipts: names(t.givingReceipts),
    giving_settings: names(t.givingSettings),
    giving_statement_runs: names(t.givingStatementRuns),
    giving_statements: names(t.givingStatements),
    giving_statement_gifts: names(t.givingStatementGifts),
  };
}

function migrationSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) =>
    readFileSync(path.join(DRIZZLE, name), "utf8").includes(
      'CREATE TABLE "app"."giving_campaigns"',
    ),
  );
  expect(matches).toHaveLength(1);
  expect(matches[0]).toBe("0040_giving.sql");
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

function createBody(sql: string, qualified: string): string {
  const marker = `CREATE TABLE ${qualified}`;
  const start = sql.indexOf(marker);
  expect(start, qualified).toBeGreaterThanOrEqual(0);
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
  throw new Error(`unclosed create table ${qualified}`);
}

describe("giving manifest", () => {
  it("classifies every column of every app table, and nothing else", () => {
    const expected = [
      ...Object.entries(columnsByTable()),
      [
        "giving_rate_limits",
        Object.values(getTableColumns(tables().givingRateLimits)).map((column) => column.name),
      ] as const,
    ].flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`));
    expect(Object.keys(givingModule.dataClasses ?? {}).sort()).toEqual([...expected].sort());
  });

  it("declares the five permissions, the three ops permissions and the entitlement", () => {
    expect(givingModule.key).toBe("giving");
    expect(givingModule.features).toEqual(["module.giving"]);
    expect(givingModule.permissions).toEqual([
      "giving.view",
      "giving.manage",
      "giving.refund",
      "giving.export",
      "giving.settings",
      "ops.giving.receipt_default.view",
      "ops.giving.receipt_default.edit",
      "ops.giving.stripe_emails_off",
    ]);
  });

  it("holds the donor's name and email and the note as the only confidential columns", () => {
    const classes = givingModule.dataClasses ?? {};
    expect(classes["donations.donor_name"]).toBe("confidential");
    expect(classes["donations.donor_email"]).toBe("confidential-blind");
    expect(classes["donations.donor_email_bidx"]).toBe("confidential-blind");
    expect(classes["donations.note"]).toBe("confidential");
    expect(classes["donations.person_id"]).toBe("internal");
    expect(classes["donations.donor_erased"]).toBe("internal");
    const sensitive = Object.entries(classes)
      .filter(([, value]) => value.startsWith("confidential") || value === "restricted")
      .map(([key]) => key)
      .sort();
    expect(sensitive).toEqual([
      "donations.donor_email",
      "donations.donor_email_bidx",
      "donations.donor_name",
      "donations.note",
    ]);
  });

  it("marks only the campaign's website fields, and the printed receipt details, public", () => {
    const publics = Object.entries(givingModule.dataClasses ?? {})
      .filter(([, value]) => value === "public")
      .map(([key]) => key)
      .sort();
    expect(publics).toEqual(
      [
        "giving_campaigns.title",
        "giving_campaigns.description",
        "giving_campaigns.slug",
        "giving_campaigns.goal_cents",
        "giving_campaigns.start_date",
        "giving_campaigns.end_date",
        "giving_campaigns.preset_amounts_cents",
        "giving_campaigns.allow_recurring",
        "giving_campaigns.show_goal",
        "giving_campaigns.show_raised",
        "giving_campaigns.splits",
        "giving_settings.legal_name",
        "giving_settings.abn",
        "giving_settings.is_dgr",
      ].sort(),
    );
  });
});

describe("giving schema", () => {
  it("makes donor_name and donor_email encrypted columns under the giving labels", () => {
    const t = tables();
    expect(t.donations.donorName.getSQLType()).toBe("bytea");
    expect(t.donations.donorEmail.getSQLType()).toBe("bytea");
    expect(t.donations.donorEmailBidx.getSQLType()).toBe("bytea");
    expect(labelOf(t.donations.donorName)).toBe("giving.donations.donor_name");
    expect(labelOf(t.donations.donorEmail)).toBe("giving.donations.donor_email");
    expect(t.donations.note.getSQLType()).toBe("bytea");
    expect(labelOf(t.donations.note)).toBe("giving.donations.note");
  });

  it("gives payment_events no payload column and no payload hash", () => {
    const columns = columnsByTable().payment_events;
    expect(columns).toEqual([
      "org_id",
      "community_id",
      "payment_id",
      "provider_event_id",
      "type",
      "received_at",
    ]);
    for (const column of columns) {
      expect(column).not.toMatch(/payload|hash|body|data|raw/);
    }
  });

  it("puts org_id and community_id on every app table", () => {
    for (const [table, columns] of Object.entries(columnsByTable())) {
      expect(columns, table).toContain("org_id");
      expect(columns, table).toContain("community_id");
    }
  });

  it("keeps donor name and email out of every non-encrypted column name", () => {
    for (const [table, columns] of Object.entries(columnsByTable())) {
      for (const column of columns) {
        if (
          /name|email/.test(column) &&
          !["donor_name", "donor_email", "donor_email_bidx", "legal_name"].includes(column)
        ) {
          throw new Error(`unexpected personal-looking column ${table}.${column}`);
        }
      }
    }
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(SCHEMA, "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("giving migration 0040", () => {
  it("creates the eight app tables with ENABLE and FORCE ROW LEVEL SECURITY and a community policy", () => {
    const sql = migrationSql();
    for (const table of APP_TABLES) {
      expect(sql, table).toContain(`CREATE TABLE "app"."${table}"`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY;`);
      const policy = sql
        .split("--> statement-breakpoint")
        .map((statement) => statement.replace(/\s+/g, " ").trim())
        .find((statement) =>
          statement.startsWith(`CREATE POLICY "community_isolation" ON "app"."${table}" `),
        );
      expect(policy, table).toBeDefined();
      expect(policy, table).toContain(
        `"app"."${table}"."org_id" = current_setting('app.org_id')::uuid`,
      );
      expect(policy, table).toContain(
        `"app"."${table}"."community_id" = current_setting('app.community_id')::uuid`,
      );
    }
  });

  it("creates the two platform tables without org_id and without row level security", () => {
    const sql = migrationSql();
    for (const table of ["giving_accounts", "giving_receipt_default"]) {
      const body = createBody(sql, `"platform"."${table}"`);
      expect(body, table).not.toMatch(/\borg_id\b/);
      expect(sql).not.toContain(`ALTER TABLE "platform"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).not.toContain(`ALTER TABLE "platform"."${table}" FORCE ROW LEVEL SECURITY`);
    }
  });

  it("widens the custom_role_permissions check with the five giving permissions", () => {
    const sql = migrationSql();
    expect(sql).toContain("custom_role_permissions_permission");
    expect(sql).toContain(
      "'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings'",
    );
  });

  it("makes the ledger append-only for the app role", () => {
    const sql = migrationSql();
    expect(sql).toContain("REVOKE DELETE ON app.payments FROM app;");
    expect(sql).toContain("REVOKE UPDATE, DELETE ON app.payment_events FROM app;");
    expect(sql).toContain("REVOKE DELETE ON app.payment_refunds FROM app;");
    expect(sql).toContain("REVOKE DELETE ON app.donations FROM app;");
    expect(sql).toContain("REVOKE DELETE ON app.giving_receipts FROM app;");
  });
});

describe("giving migration 0084", () => {
  it("creates the three statement tables with forced row security, and keeps no text", () => {
    const sql = readFileSync(path.join(DRIZZLE, "0084_statements_for_all_donors.sql"), "utf8");
    for (const table of STATEMENT_TABLES) {
      expect(sql, table).toContain(`CREATE TABLE "app"."${table}"`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
      expect(createBody(sql, `"app"."${table}"`), table).not.toMatch(/"bytea"|name|email|body/);
    }
  });

  it("classes every column of the three tables internal", () => {
    const columns = columnsByTable();
    for (const table of STATEMENT_TABLES) {
      for (const column of columns[table]) {
        expect(givingModule.dataClasses?.[`${table}.${column}`], `${table}.${column}`).toBe(
          "internal",
        );
      }
    }
  });
});

describe("giving migration 0042", () => {
  const sql = readFileSync(path.join(DRIZZLE, "0042_giving_rate_limits.sql"), "utf8");
  const limitColumns = () =>
    Object.values(getTableColumns(tables().givingRateLimits)).map((column) => column.name);

  it("creates the rate limit table with ENABLE and FORCE ROW LEVEL SECURITY and a community policy", () => {
    expect(sql).toContain('CREATE TABLE "app"."giving_rate_limits"');
    expect(sql).toContain('ALTER TABLE "app"."giving_rate_limits" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "app"."giving_rate_limits" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE POLICY "community_isolation" ON "app"."giving_rate_limits"');
  });

  it("keys the counter on the community, a hash and a window, and holds no address column", () => {
    expect(sql).toContain('PRIMARY KEY("org_id","community_id","key_hash","window_start")');
    expect(limitColumns()).toEqual(["org_id", "community_id", "key_hash", "window_start", "count"]);
    expect(sql).not.toMatch(/\bip\b|address/i);
  });

  it("creates nothing but the one table and touches no other", () => {
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(1);
    expect(sql).not.toMatch(/DROP |ALTER TABLE "(?!app"\."giving_rate_limits)/);
  });
});
