import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/index.js";
import { applyMigrations, applyProductMigrations, type MigrationReport } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
};

type Journal = {
  entries: {
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }[];
};

type Sql = ReturnType<typeof createPlaintextDirectSql>;

type Scope = {
  orgId: string;
  communityId: string;
};

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function findPostgresError(
  error: unknown,
): { code?: string; constraint_name?: string; message?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string; message?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

// Every statement here runs as the app role under one scope, in one transaction, exactly as the
// service does (set_config with is_local = true). The migrator has FORCE RLS and no BYPASSRLS, so
// a migrator control would prove nothing; the positive control is the owning scope itself.
async function asApp<T>(
  sql: Sql,
  scope: Scope,
  work: (tx: Parameters<Parameters<Sql["begin"]>[1]>[0]) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

async function failureOf(work: () => Promise<unknown>): Promise<{
  code?: string;
  constraint_name?: string;
}> {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  const found = findPostgresError(caught);
  expect(found, "the statement was expected to be refused").not.toBeNull();
  return found ?? {};
}

const BASE_TIME = "2026-12-12T00:00:00.000Z";

type NoticeOverrides = {
  id?: string;
  orgId?: string;
  communityId?: string;
  title?: string;
  bodyHtml?: string;
  link?: string | null;
  category?: string;
  priority?: string;
  publishDate?: string;
  expiryDate?: string | null;
  approvalStatus?: string;
  approvedBy?: string | null;
  approvedAt?: string | null;
  rejectReason?: string | null;
  views?: number;
  omitViews?: boolean;
};

// The default row is a valid Pending notice. Each refusal below changes exactly one thing, so the
// refusal can only come from the rule under test (the constraint name is asserted too).
async function insertNotice(
  sql: Sql,
  scope: Scope,
  overrides: NoticeOverrides = {},
): Promise<{ id: string }> {
  const id = overrides.id ?? newId();
  await asApp(sql, scope, async (tx) => {
    const orgId = overrides.orgId ?? scope.orgId;
    const communityId = overrides.communityId ?? scope.communityId;
    const title = overrides.title ?? "Synthetic notice";
    const bodyHtml = overrides.bodyHtml ?? "<p>Synthetic body</p>";
    const link = overrides.link === undefined ? null : overrides.link;
    const category = overrides.category ?? "general";
    const priority = overrides.priority ?? "medium";
    const publishDate = overrides.publishDate ?? "2026-12-12";
    const expiryDate = overrides.expiryDate === undefined ? null : overrides.expiryDate;
    const approvalStatus = overrides.approvalStatus ?? "pending";
    const approvedBy = overrides.approvedBy === undefined ? null : overrides.approvedBy;
    const approvedAt = overrides.approvedAt === undefined ? null : overrides.approvedAt;
    const rejectReason = overrides.rejectReason === undefined ? null : overrides.rejectReason;
    if (overrides.omitViews === true) {
      await tx`
        insert into app.notices (
          org_id, community_id, id, title, body_html, link, category, priority, publish_date,
          expiry_date, is_active, approval_status, approved_by, approved_at, reject_reason,
          pinned_at, author_user_id, created_at, updated_at
        ) values (
          ${orgId}, ${communityId}, ${id}, ${title}, ${bodyHtml}, ${link}, ${category},
          ${priority}, ${publishDate}::date, ${expiryDate}::date, true, ${approvalStatus},
          ${approvedBy}, ${approvedAt}::timestamptz, ${rejectReason}, null, ${newId()},
          ${BASE_TIME}::timestamptz, ${BASE_TIME}::timestamptz
        )
      `;
      return;
    }
    await tx`
      insert into app.notices (
        org_id, community_id, id, title, body_html, link, category, priority, publish_date,
        expiry_date, is_active, approval_status, approved_by, approved_at, reject_reason,
        pinned_at, author_user_id, created_at, views, updated_at
      ) values (
        ${orgId}, ${communityId}, ${id}, ${title}, ${bodyHtml}, ${link}, ${category},
        ${priority}, ${publishDate}::date, ${expiryDate}::date, true, ${approvalStatus},
        ${approvedBy}, ${approvedAt}::timestamptz, ${rejectReason}, null, ${newId()},
        ${BASE_TIME}::timestamptz, ${overrides.views ?? 0}, ${BASE_TIME}::timestamptz
      )
    `;
  });
  return { id };
}

describe("notices migration 0037", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: Sql;
  let folder: string;
  let migrationReport: MigrationReport;

  const orgA = newId();
  const orgB = newId();
  const scopeA1: Scope = { orgId: orgA, communityId: newId() };
  const scopeA2: Scope = { orgId: orgA, communityId: newId() };
  const scopeB1: Scope = { orgId: orgB, communityId: newId() };

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);

    // Step 1: bring a database to 0036.
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-notices-0037-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 36);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    // Step 2: apply 0037 from the working tree.
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry37 = fullJournal.entries.find((entry) => entry.idx === 37);
    expect(entry37, "migration 0037 entry exists in journal").toBeDefined();
    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 37);
    writeFileSync(journalPath, JSON.stringify(fullJournal, null, 2));
    migrationReport = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
  }, 180_000);

  afterAll(async () => {
    if (sql) {
      await sql.end({ timeout: 1 });
    }
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    if (database) {
      await database.drop();
    }
  }, 120_000);

  it("applies 0037 on top of 0036 and on an empty database", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0037_/);

    const emptyDb = await freshDatabase(runtime.directUrl);
    const emptySql = createPlaintextDirectSql(emptyDb.url);
    try {
      const report = await applyProductMigrations(emptySql);
      expect(report.applied.some((tag) => /^0037_/.test(tag))).toBe(true);
      const rel = await emptySql<{ notices: string | null }[]>`
        select to_regclass('app.notices')::text as notices
      `;
      expect(rel).toEqual([{ notices: "app.notices" }]);
    } finally {
      await emptySql.end({ timeout: 1 });
      await emptyDb.drop();
    }
  }, 120_000);

  // Pin 1
  it("pin 1: row level security and FORCE row level security are on for app.notices", async () => {
    const rows = await sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname = 'notices'
    `;
    expect(rows).toEqual([{ relname: "notices", relrowsecurity: true, relforcerowsecurity: true }]);
  });

  // Pins 2 and 3
  it("pins 2 and 3: each scope sees only its own notice, and writes only its own", async () => {
    const scopes = [scopeA1, scopeA2, scopeB1];
    const seeded = new Map<Scope, string>();
    for (const scope of scopes) {
      const notice = await insertNotice(sql, scope);
      seeded.set(scope, notice.id);
    }

    for (const scope of scopes) {
      const rows = await asApp(
        sql,
        scope,
        (tx) => tx<{ id: string }[]>`select id::text from app.notices`,
      );
      // The same query, the same role: the owning scope sees its own row (positive control) and
      // no other scope's row is visible.
      expect(rows).toEqual([{ id: seeded.get(scope) }]);
    }

    // Under (A, A1) a row carrying A2's or B1's ids is refused by the policy check.
    const forA2 = await failureOf(() =>
      insertNotice(sql, scopeA1, { communityId: scopeA2.communityId }),
    );
    expect(forA2.code).toBe("42501");
    const forB1 = await failureOf(() =>
      insertNotice(sql, scopeA1, { orgId: scopeB1.orgId, communityId: scopeB1.communityId }),
    );
    expect(forB1.code).toBe("42501");
    // The organisation alone is enough to refuse (a community of A with B's organisation id).
    const forOrgB = await failureOf(() => insertNotice(sql, scopeA1, { orgId: scopeB1.orgId }));
    expect(forOrgB.code).toBe("42501");

    // And one carrying A1's own ids succeeds.
    await insertNotice(sql, scopeA1);

    // An update from another scope changes nothing (the row is invisible to it).
    const a1Id = seeded.get(scopeA1) ?? "";
    const changed = await asApp(
      sql,
      scopeA2,
      (tx) =>
        tx<
          { id: string }[]
        >`update app.notices set title = 'Changed' where id = ${a1Id} returning id`,
    );
    expect(changed).toEqual([]);
    const own = await asApp(
      sql,
      scopeA1,
      (tx) =>
        tx<
          { id: string }[]
        >`update app.notices set title = 'Changed' where id = ${a1Id} returning id`,
    );
    expect(own).toEqual([{ id: a1Id }]);
  });

  // Pin 4
  it("pin 4: the primary key and every unique constraint begin with org_id", async () => {
    const rows = await sql<{ conname: string; contype: string; first_column: string }[]>`
      select c.conname, c.contype::text as contype, a.attname as first_column
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.conrelid = 'app.notices'::regclass and c.contype in ('p', 'u')
      order by c.conname
    `;
    // The probe: the primary key is among them, so an empty list cannot pass.
    expect(rows.some((row) => row.contype === "p")).toBe(true);
    for (const row of rows) {
      expect(row.first_column, row.conname).toBe("org_id");
    }
    // Unique indexes made without a constraint are covered too.
    const indexes = await sql<{ indexname: string; first_column: string }[]>`
      select i.relname as indexname, a.attname as first_column
      from pg_index x
      join pg_class i on i.oid = x.indexrelid
      join pg_attribute a on a.attrelid = x.indrelid and a.attnum = x.indkey[0]
      where x.indrelid = 'app.notices'::regclass and x.indisunique
    `;
    expect(indexes.length).toBeGreaterThan(0);
    for (const row of indexes) {
      expect(row.first_column, row.indexname).toBe("org_id");
    }
  });

  // Pin 5
  it("pin 5: app holds select, insert, update and delete, and platform, identity and PUBLIC hold none", async () => {
    // The probe itself returns true for a known grant.
    for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('app', 'app.notices', ${priv}) as granted
      `;
      expect(row?.granted, `app ${priv}`).toBe(true);
    }
    for (const role of ["platform", "identity", "public"] as const) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'app.notices', ${priv}) as granted
        `;
        expect(row?.granted, `${role} ${priv}`).toBe(false);
      }
      const [any] = await sql<{ granted: boolean }[]>`
        select has_any_column_privilege(${role}, 'app.notices', 'SELECT, INSERT, UPDATE') as granted
      `;
      expect(any?.granted, `${role} any column`).toBe(false);
    }
  });

  // Pin 6
  it("pin 6: the title is 1 to 30 characters, counted as characters and not bytes", async () => {
    const emoji30 = "\u{1F600}".repeat(30);
    await insertNotice(sql, scopeA1, { title: emoji30 });
    await insertNotice(sql, scopeA1, { title: "a" });
    await insertNotice(sql, scopeA1, { title: "a".repeat(30) });

    const empty = await failureOf(() => insertNotice(sql, scopeA1, { title: "" }));
    expect(empty.constraint_name).toBe("notices_title_len");
    const long = await failureOf(() => insertNotice(sql, scopeA1, { title: "a".repeat(31) }));
    expect(long.constraint_name).toBe("notices_title_len");
    const long31Emoji = await failureOf(() =>
      insertNotice(sql, scopeA1, { title: "\u{1F600}".repeat(31) }),
    );
    expect(long31Emoji.constraint_name).toBe("notices_title_len");
  });

  // Pin 11
  it("pin 11: the body is not empty and at most 20,000 characters", async () => {
    await insertNotice(sql, scopeA1, { bodyHtml: "x".repeat(20_000) });
    await insertNotice(sql, scopeA1, { bodyHtml: "x" });
    const empty = await failureOf(() => insertNotice(sql, scopeA1, { bodyHtml: "" }));
    expect(empty.constraint_name).toBe("notices_body_html_len");
    const long = await failureOf(() =>
      insertNotice(sql, scopeA1, { bodyHtml: "x".repeat(20_001) }),
    );
    expect(long.constraint_name).toBe("notices_body_html_len");
  });

  // Pin 7
  it("pin 7: the link is null or https and at most 2,048 characters", async () => {
    await insertNotice(sql, scopeA1, { link: null });
    await insertNotice(sql, scopeA1, { link: "https://example.org/a" });
    await insertNotice(sql, scopeA1, { link: `https://${"a".repeat(2_048 - 8)}` });

    const http = await failureOf(() => insertNotice(sql, scopeA1, { link: "http://x" }));
    expect(http.constraint_name).toBe("notices_link_https");
    const ftp = await failureOf(() => insertNotice(sql, scopeA1, { link: "ftp://x" }));
    expect(ftp.constraint_name).toBe("notices_link_https");
    const upper = await failureOf(() => insertNotice(sql, scopeA1, { link: "HTTPS://x" }));
    expect(upper.constraint_name).toBe("notices_link_https");
    const long = await failureOf(() =>
      insertNotice(sql, scopeA1, { link: `https://${"a".repeat(2_049 - 8)}` }),
    );
    expect(long.constraint_name).toBe("notices_link_len");
  });

  // Pin 8
  it("pin 8: category, priority and approval status are closed lists", async () => {
    for (const category of [
      "announcement",
      "ministry",
      "facility",
      "event",
      "general",
      "emergency",
    ]) {
      await insertNotice(sql, scopeA1, { category });
    }
    for (const priority of ["high", "medium", "low"]) {
      await insertNotice(sql, scopeA1, { priority });
    }
    const category = await failureOf(() => insertNotice(sql, scopeA1, { category: "other" }));
    expect(category.constraint_name).toBe("notices_category");
    const priority = await failureOf(() => insertNotice(sql, scopeA1, { priority: "urgent" }));
    expect(priority.constraint_name).toBe("notices_priority");
    const approval = await failureOf(() => insertNotice(sql, scopeA1, { approvalStatus: "draft" }));
    expect(approval.constraint_name).toBe("notices_approval_status");
  });

  // Pin 9
  it("pin 9: the expiry date is on or after the publish date", async () => {
    await insertNotice(sql, scopeA1, { publishDate: "2026-12-12", expiryDate: "2026-12-12" });
    await insertNotice(sql, scopeA1, { publishDate: "2026-12-12", expiryDate: "2026-12-13" });
    await insertNotice(sql, scopeA1, { publishDate: "2026-12-12", expiryDate: null });
    const before = await failureOf(() =>
      insertNotice(sql, scopeA1, { publishDate: "2026-12-12", expiryDate: "2026-12-11" }),
    );
    expect(before.constraint_name).toBe("notices_expiry_after_publish");
  });

  // Pin 10
  it("pin 10: the approval stamp and the reject reason agree with the state", async () => {
    const approver = newId();
    // The accepted shapes first, so the refusals below are not refusals of everything.
    await insertNotice(sql, scopeA1, { approvalStatus: "pending" });
    await insertNotice(sql, scopeA1, {
      approvalStatus: "approved",
      approvedBy: approver,
      approvedAt: BASE_TIME,
    });
    await insertNotice(sql, scopeA1, { approvalStatus: "rejected", rejectReason: "Not suitable" });
    await insertNotice(sql, scopeA1, { approvalStatus: "rejected", rejectReason: null });

    // approved with no approver
    const noApprover = await failureOf(() =>
      insertNotice(sql, scopeA1, { approvalStatus: "approved" }),
    );
    expect(noApprover.constraint_name).toBe("notices_approved_by");
    // pending with an approver (and a time)
    const pendingWithApprover = await failureOf(() =>
      insertNotice(sql, scopeA1, {
        approvalStatus: "pending",
        approvedBy: approver,
        approvedAt: BASE_TIME,
      }),
    );
    expect(pendingWithApprover.constraint_name).toBe("notices_approved_by");
    // rejected with an approver (and a time)
    const rejectedWithApprover = await failureOf(() =>
      insertNotice(sql, scopeA1, {
        approvalStatus: "rejected",
        approvedBy: approver,
        approvedAt: BASE_TIME,
      }),
    );
    expect(rejectedWithApprover.constraint_name).toBe("notices_approved_by");
    // approver set, time missing
    const noTime = await failureOf(() =>
      insertNotice(sql, scopeA1, { approvalStatus: "approved", approvedBy: approver }),
    );
    expect(noTime.constraint_name).toBe("notices_approved_stamp");
    // reason on a notice that is not rejected
    const reasonOnPending = await failureOf(() =>
      insertNotice(sql, scopeA1, { approvalStatus: "pending", rejectReason: "Because" }),
    );
    expect(reasonOnPending.constraint_name).toBe("notices_reject_reason");
    const reasonOnApproved = await failureOf(() =>
      insertNotice(sql, scopeA1, {
        approvalStatus: "approved",
        approvedBy: approver,
        approvedAt: BASE_TIME,
        rejectReason: "Because",
      }),
    );
    expect(reasonOnApproved.constraint_name).toBe("notices_reject_reason");
    // the reason length: 1 to 500
    await insertNotice(sql, scopeA1, { approvalStatus: "rejected", rejectReason: "r".repeat(500) });
    const emptyReason = await failureOf(() =>
      insertNotice(sql, scopeA1, { approvalStatus: "rejected", rejectReason: "" }),
    );
    expect(emptyReason.constraint_name).toBe("notices_reject_reason_len");
    const longReason = await failureOf(() =>
      insertNotice(sql, scopeA1, { approvalStatus: "rejected", rejectReason: "r".repeat(501) }),
    );
    expect(longReason.constraint_name).toBe("notices_reject_reason_len");
  });

  // Pin 93
  it("pin 93: views defaults to 0 and is never negative", async () => {
    const defaulted = await insertNotice(sql, scopeA1, { omitViews: true });
    const [row] = await asApp(
      sql,
      scopeA1,
      (tx) => tx<{ views: number }[]>`select views from app.notices where id = ${defaulted.id}`,
    );
    expect(row?.views).toBe(0);
    await insertNotice(sql, scopeA1, { views: 0 });
    await insertNotice(sql, scopeA1, { views: 12 });
    const negative = await failureOf(() => insertNotice(sql, scopeA1, { views: -1 }));
    expect(negative.constraint_name).toBe("notices_views");
  });

  it("indexes the list by organisation, community and publish date", async () => {
    const indexes = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes
      where schemaname = 'app' and tablename = 'notices' and indexname like '%_idx'
    `;
    expect(indexes.map((row) => row.indexname)).toEqual(["notices_list_idx"]);
    expect(indexes[0]?.indexdef).toContain("(org_id, community_id, publish_date DESC, id)");
  });

  it("has no foreign key on app.notices (authors and approvers are kept as ids)", async () => {
    const rows = await sql<{ conname: string }[]>`
      select conname from pg_constraint where conrelid = 'app.notices'::regclass and contype = 'f'
    `;
    expect(rows).toEqual([]);
  });

  it("widens the custom_role_permissions CHECK to the two notice permissions and nothing else", async () => {
    const scope = scopeA1;
    const roleId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.custom_roles (id, org_id, community_id, key)
        values (${roleId}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, 'notice_desk')
      `;
      for (const permission of ["notices.manage", "notices.approve", "groups.export"]) {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${roleId}::uuid, ${permission})
        `;
      }
    });
    const refused = await failureOf(() =>
      asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${roleId}::uuid, 'notices.delete')
        `;
      }),
    );
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe("custom_role_permissions_permission");
  });

  it("states a recovery note in the migration", () => {
    const files = readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8");
    const entry = (JSON.parse(files) as Journal).entries.find((e) => e.idx === 37);
    const text = readFileSync(path.join(DRIZZLE, `${entry?.tag ?? "missing"}.sql`), "utf8");
    expect(text).toContain("-- Recovery note:");
    expect(text).toContain('ALTER TABLE "app"."notices" FORCE ROW LEVEL SECURITY;');
  });
});
