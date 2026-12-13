import { randomBytes } from "node:crypto";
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

function cipher(length = 48): Uint8Array {
  return new Uint8Array(randomBytes(length));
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
    await tx.unsafe("set local role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

const BASE_TIME = "2026-12-10T00:00:00.000Z";

type RequestOverrides = {
  id?: string;
  updatedAt?: string;
  subjectRemovedAt?: string | null;
  subjectRemovedByKind?: string | null;
  reference?: string;
  category?: string;
  status?: string;
  subject?: Uint8Array | null;
  closedAt?: string | null;
  orgId?: string;
  communityId?: string;
};

function newReference(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = randomBytes(12);
  let out = "SR-";
  for (let i = 0; i < 12; i += 1) {
    if (i > 0 && i % 4 === 0) {
      out += "-";
    }
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

async function insertRequest(
  sql: Sql,
  scope: Scope,
  overrides: RequestOverrides = {},
): Promise<{ id: string; reference: string }> {
  const id = overrides.id ?? newId();
  const reference = overrides.reference ?? newReference();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.support_requests (
        org_id, community_id, id, reference, created_by_user_id, category, status, subject,
        created_at, updated_at, closed_at, subject_removed_at, subject_removed_by_kind
      ) values (
        ${overrides.orgId ?? scope.orgId}, ${overrides.communityId ?? scope.communityId}, ${id},
        ${reference}, ${newId()}, ${overrides.category ?? "question"},
        ${overrides.status ?? "open"}, ${overrides.subject === undefined ? cipher() : overrides.subject},
        ${BASE_TIME}::timestamptz, ${overrides.updatedAt ?? BASE_TIME}::timestamptz,
        ${overrides.closedAt === undefined ? null : overrides.closedAt}::timestamptz,
        ${overrides.subjectRemovedAt ?? null}::timestamptz, ${overrides.subjectRemovedByKind ?? null}
      )
    `;
  });
  return { id, reference };
}

type MessageOverrides = {
  id?: string;
  requestId: string;
  authorKind?: string;
  body?: Uint8Array | null;
  removedAt?: string | null;
  removedByKind?: string | null;
  orgId?: string;
  communityId?: string;
};

async function insertMessage(
  sql: Sql,
  scope: Scope,
  overrides: MessageOverrides,
): Promise<{ id: string }> {
  const id = overrides.id ?? newId();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.support_request_messages (
        org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at, removed_at, removed_by_kind
      ) values (
        ${overrides.orgId ?? scope.orgId}, ${overrides.communityId ?? scope.communityId}, ${id},
        ${overrides.requestId}, ${overrides.authorKind ?? "staff"}, ${newId()},
        ${overrides.body === undefined ? cipher() : overrides.body}, ${BASE_TIME}::timestamptz,
        ${overrides.removedAt ?? null}::timestamptz, ${overrides.removedByKind ?? null}
      )
    `;
  });
  return { id };
}

async function failureOf(work: () => Promise<unknown>): Promise<{
  code?: string;
  constraint_name?: string;
  message?: string;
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

// The same as asApp, with no tenant scope at all: what an unscoped app transaction looks like.
async function asUnscopedApp<T>(
  sql: Sql,
  work: (tx: Parameters<Parameters<Sql["begin"]>[1]>[0]) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    return work(tx);
  })) as T;
}

type InboxRow = {
  org_id: string;
  community_id: string;
  id: string;
  reference: string;
  category: string;
  status: string;
  created_at: Date;
  updated_at: Date;
  organisation_name: string | null;
  organisation_slug: string;
  community_name: string | null;
  community_slug: string;
};

const INBOX_COLUMNS = [
  "org_id",
  "community_id",
  "id",
  "reference",
  "category",
  "status",
  "created_at",
  "updated_at",
  "organisation_name",
  "organisation_slug",
  "community_name",
  "community_slug",
];

const FUNCTIONS = [
  "app.support_inbox(text, timestamp with time zone, uuid, integer)",
  "app.support_find(text)",
  "app.support_locate(uuid, uuid)",
];

describe("support operator migration 0038", () => {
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
  // Rows written under 0037, before the migration runs.
  const before = { requestId: newId(), messageId: newId(), subject: cipher(), body: cipher() };

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);

    // Step 1: bring a database to 0037 and write one request and one message with the old columns.
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-support-0038-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 37);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    await asApp(sql, scopeA1, async (tx) => {
      await tx`
        insert into app.support_requests (
          org_id, community_id, id, reference, created_by_user_id, category, status, subject,
          created_at, updated_at, closed_at
        ) values (
          ${scopeA1.orgId}, ${scopeA1.communityId}, ${before.requestId}, ${newReference()},
          ${newId()}, 'question', 'open', ${before.subject},
          ${BASE_TIME}::timestamptz, ${BASE_TIME}::timestamptz, null
        )
      `;
      await tx`
        insert into app.support_request_messages (
          org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at
        ) values (
          ${scopeA1.orgId}, ${scopeA1.communityId}, ${before.messageId}, ${before.requestId},
          'staff', ${newId()}, ${before.body}, ${BASE_TIME}::timestamptz
        )
      `;
    });

    // Step 2: apply 0038 from the working tree.
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    expect(
      fullJournal.entries.find((entry) => entry.idx === 38),
      "migration 0038 entry exists in journal",
    ).toBeDefined();
    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 38);
    writeFileSync(journalPath, JSON.stringify(fullJournal, null, 2));
    migrationReport = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    // The organisations and communities the inbox names.
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind, name) values
          (${orgA}, ${`org-a-${orgA}`}, 'au', 'explicit', 'Parish A'),
          (${orgB}, ${`org-b-${orgB}`}, 'au', 'explicit', null)
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region, name) values
          (${scopeA1.communityId}, ${orgA}, ${`comm-a1-${scopeA1.communityId}`}, 'au', 'Community A1'),
          (${scopeA2.communityId}, ${orgA}, ${`comm-a2-${scopeA2.communityId}`}, 'au', null),
          (${scopeB1.communityId}, ${orgB}, ${`comm-b1-${scopeB1.communityId}`}, 'au', 'Community B1')
      `;
    });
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

  it("applies 0038 on top of 0037 (keeping an existing request) and on an empty database", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0038_/);

    // The row written under 0037 is untouched: same ciphertext, no removal markers.
    const rows = await asApp(sql, scopeA1, async (tx) => ({
      request: await tx<
        {
          subject: Uint8Array;
          status: string;
          subject_removed_at: Date | null;
          subject_removed_by_kind: string | null;
        }[]
      >`select subject, status, subject_removed_at, subject_removed_by_kind from app.support_requests where id = ${before.requestId}`,
      message: await tx<
        { body: Uint8Array; removed_at: Date | null; removed_by_kind: string | null }[]
      >`select body, removed_at, removed_by_kind from app.support_request_messages where id = ${before.messageId}`,
    }));
    expect(Buffer.from(rows.request[0]?.subject ?? []).equals(Buffer.from(before.subject))).toBe(
      true,
    );
    expect(rows.request[0]).toMatchObject({
      status: "open",
      subject_removed_at: null,
      subject_removed_by_kind: null,
    });
    expect(Buffer.from(rows.message[0]?.body ?? []).equals(Buffer.from(before.body))).toBe(true);
    expect(rows.message[0]).toMatchObject({ removed_at: null, removed_by_kind: null });

    const emptyDb = await freshDatabase(runtime.directUrl);
    const emptySql = createPlaintextDirectSql(emptyDb.url);
    try {
      const report = await applyProductMigrations(emptySql);
      expect(report.applied.some((tag) => /^0038_/.test(tag))).toBe(true);
      const procs = await emptySql<{ fn: string | null }[]>`
        select to_regprocedure(f)::text as fn
        from unnest(${FUNCTIONS}::text[]) as f
      `;
      expect(procs.every((row) => row.fn !== null)).toBe(true);
    } finally {
      await emptySql.end({ timeout: 1 });
      await emptyDb.drop();
    }
  }, 120_000);

  it("keeps row level security and FORCE row level security on both tables", async () => {
    const rows = await sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app'
        and c.relname in ('support_requests', 'support_request_messages')
      order by c.relname
    `;
    expect(rows).toEqual([
      { relname: "support_request_messages", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "support_requests", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("checks: answered and operator are accepted, and a value and its removal marker must agree", async () => {
    const stamp = "2026-12-10T02:00:00.000Z";
    // Accepted shapes first, so the refusals below are not refusals of everything.
    const answered = await insertRequest(sql, scopeA1, { status: "answered" });
    await insertMessage(sql, scopeA1, { requestId: answered.id, authorKind: "operator" });
    await insertRequest(sql, scopeA1, {
      subject: null,
      subjectRemovedAt: stamp,
      subjectRemovedByKind: "staff",
    });
    await insertRequest(sql, scopeA1, {
      subject: null,
      subjectRemovedAt: stamp,
      subjectRemovedByKind: "operator",
    });
    await insertMessage(sql, scopeA1, {
      requestId: answered.id,
      body: null,
      removedAt: stamp,
      removedByKind: "operator",
    });
    await insertMessage(sql, scopeA1, {
      requestId: answered.id,
      body: null,
      removedAt: stamp,
      removedByKind: "staff",
    });

    const refusedRequest = async (overrides: RequestOverrides) =>
      (await failureOf(() => insertRequest(sql, scopeA1, overrides))).constraint_name;
    const refusedMessage = async (overrides: Omit<MessageOverrides, "requestId">) =>
      (await failureOf(() => insertMessage(sql, scopeA1, { requestId: answered.id, ...overrides })))
        .constraint_name;

    expect(await refusedRequest({ status: "reopened" })).toBe("support_requests_status");
    // A null subject needs its marker, and a marker needs a null subject.
    expect(await refusedRequest({ subject: null })).toBe("support_requests_subject_removed");
    expect(await refusedRequest({ subjectRemovedAt: stamp, subjectRemovedByKind: "staff" })).toBe(
      "support_requests_subject_removed",
    );
    // The kind is null exactly when the time is null, and is staff or operator.
    expect(await refusedRequest({ subject: null, subjectRemovedAt: stamp })).toBe(
      "support_requests_subject_removed_by_kind",
    );
    expect(await refusedRequest({ subjectRemovedByKind: "staff" })).toBe(
      "support_requests_subject_removed_by_kind",
    );
    expect(
      await refusedRequest({
        subject: null,
        subjectRemovedAt: stamp,
        subjectRemovedByKind: "support",
      }),
    ).toBe("support_requests_subject_removed_by_kind");

    expect(await refusedMessage({ authorKind: "system" })).toBe(
      "support_request_messages_author_kind",
    );
    expect(await refusedMessage({ body: null })).toBe("support_request_messages_body_removed");
    expect(await refusedMessage({ removedAt: stamp, removedByKind: "staff" })).toBe(
      "support_request_messages_body_removed",
    );
    expect(await refusedMessage({ body: null, removedAt: stamp })).toBe(
      "support_request_messages_removed_by_kind",
    );
    expect(await refusedMessage({ removedByKind: "operator" })).toBe(
      "support_request_messages_removed_by_kind",
    );
    expect(await refusedMessage({ body: null, removedAt: stamp, removedByKind: "support" })).toBe(
      "support_request_messages_removed_by_kind",
    );
  });

  it("triggers: a removed subject can never be written back or changed, and live text can only be removed", async () => {
    const stamp = "2026-12-10T03:00:00.000Z";
    const request = await insertRequest(sql, scopeA1);
    const update = (set: ReturnType<typeof sql.unsafe> | string, params: unknown[] = []) =>
      asApp(sql, scopeA1, async (tx) => {
        await tx.unsafe(
          `update app.support_requests set ${set as string} where id = '${request.id}'`,
          params as never[],
        );
      });

    // Overwriting live ciphertext with other ciphertext is refused.
    const overwrite = await failureOf(() => update("subject = $1", [cipher()]));
    expect(overwrite.code).toBe("23514");
    expect(overwrite.message).toContain("never written back");

    // Removing it, with its marker, is accepted.
    await update(
      "subject = null, subject_removed_at = $1::timestamptz, subject_removed_by_kind = 'staff'",
      [stamp],
    );

    // Writing ciphertext back with the marker cleared is consistent for the checks, so only the trigger refuses it.
    const restore = await failureOf(() =>
      update("subject = $1, subject_removed_at = null, subject_removed_by_kind = null", [cipher()]),
    );
    expect(restore.code).toBe("23514");
    expect(restore.message).toContain("never written back");

    // Writing ciphertext back and keeping the marker is refused too (the trigger first, the check as well).
    const keepMarker = await failureOf(() => update("subject = $1", [cipher()]));
    expect(keepMarker.code).toBe("23514");

    // Clearing the marker, changing its time, or changing its kind is refused by the trigger.
    for (const set of [
      "subject_removed_at = null, subject_removed_by_kind = null",
      "subject_removed_at = '2026-12-10T04:00:00.000Z'::timestamptz",
      "subject_removed_by_kind = 'operator'",
    ]) {
      const refused = await failureOf(() => update(set));
      expect(refused.code, set).toBe("23514");
      expect(refused.message, set).toContain("cannot be changed");
    }

    // The ordinary status writes still work on a removed request.
    await update("status = 'closed', updated_at = $1::timestamptz, closed_at = $1::timestamptz", [
      stamp,
    ]);
  });

  it("triggers: a removed message body can never be written back or changed, and live text can only be removed", async () => {
    const stamp = "2026-12-10T03:00:00.000Z";
    const request = await insertRequest(sql, scopeA1);
    const message = await insertMessage(sql, scopeA1, { requestId: request.id });
    const update = (set: string, params: unknown[] = []) =>
      asApp(sql, scopeA1, async (tx) => {
        await tx.unsafe(
          `update app.support_request_messages set ${set} where id = '${message.id}'`,
          params as never[],
        );
      });

    const overwrite = await failureOf(() => update("body = $1", [cipher()]));
    expect(overwrite.code).toBe("23514");
    expect(overwrite.message).toContain("never written back");

    await update("body = null, removed_at = $1::timestamptz, removed_by_kind = 'operator'", [
      stamp,
    ]);

    const restore = await failureOf(() =>
      update("body = $1, removed_at = null, removed_by_kind = null", [cipher()]),
    );
    expect(restore.code).toBe("23514");
    expect(restore.message).toContain("never written back");

    const keepMarker = await failureOf(() => update("body = $1", [cipher()]));
    expect(keepMarker.code).toBe("23514");

    for (const set of [
      "removed_at = null, removed_by_kind = null",
      "removed_at = '2026-12-10T04:00:00.000Z'::timestamptz",
      "removed_by_kind = 'staff'",
    ]) {
      const refused = await failureOf(() => update(set));
      expect(refused.code, set).toBe("23514");
      expect(refused.message, set).toContain("cannot be changed");
    }

    // Nothing but the three removal columns can be updated on a message.
    const created = await failureOf(() => update("created_at = $1::timestamptz", [stamp]));
    expect(created.code).toBe("42501");
  });

  it("privileges: app holds exactly the new column updates, and nobody else holds anything", async () => {
    const updatable = async (table: string): Promise<string[]> => {
      const [schema, name] = table.split(".");
      const columns = await sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_schema = ${schema ?? ""} and table_name = ${name ?? ""}
      `;
      const granted: string[] = [];
      for (const { column_name: column } of columns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', ${table}, ${column}, 'UPDATE') as granted
        `;
        if (row?.granted) {
          granted.push(column);
        }
      }
      return granted.sort();
    };
    expect(await updatable("app.support_requests")).toEqual([
      "closed_at",
      "status",
      "subject",
      "subject_removed_at",
      "subject_removed_by_kind",
      "updated_at",
    ]);
    expect(await updatable("app.support_request_messages")).toEqual([
      "body",
      "removed_at",
      "removed_by_kind",
    ]);
    for (const table of ["app.support_requests", "app.support_request_messages"]) {
      for (const priv of ["UPDATE", "DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege('app', ${table}, ${priv}) as granted
        `;
        expect(row?.granted, `app ${priv} ${table}`).toBe(false);
      }
    }

    for (const role of ["platform", "identity", "public"] as const) {
      for (const table of ["app.support_requests", "app.support_request_messages"]) {
        for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
          const [row] = await sql<{ granted: boolean }[]>`
            select has_table_privilege(${role}, ${table}, ${priv}) as granted
          `;
          expect(row?.granted, `${role} ${priv} ${table}`).toBe(false);
        }
        const [any] = await sql<{ granted: boolean }[]>`
          select has_any_column_privilege(${role}, ${table}, 'SELECT, INSERT, UPDATE') as granted
        `;
        expect(any?.granted, `${role} any column ${table}`).toBe(false);
      }
    }

    // The functions: only app can execute them. The probe returns true for the known grant.
    for (const fn of FUNCTIONS) {
      const [appRow] = await sql<{ granted: boolean }[]>`
        select has_function_privilege('app', ${fn}, 'EXECUTE') as granted
      `;
      expect(appRow?.granted, `app execute ${fn}`).toBe(true);
      for (const role of ["platform", "identity", "public"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_function_privilege(${role}, ${fn}, 'EXECUTE') as granted
        `;
        expect(row?.granted, `${role} execute ${fn}`).toBe(false);
      }
      const [def] = await sql<{ prosecdef: boolean; owner: string; config: string[] }[]>`
        select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig as config
        from pg_proc p where p.oid = ${fn}::regprocedure
      `;
      expect(def?.prosecdef, fn).toBe(true);
      expect(def?.owner, fn).toBe("migrator");
      expect(def?.config, fn).toEqual(["search_path=pg_catalog, app"]);
    }
  });

  it("functions: each one raises when a tenant scope is set", async () => {
    const calls = [
      (tx: Sql) => tx`select * from app.support_inbox(null, null, null, 10)`,
      (tx: Sql) => tx`select * from app.support_find('SR-AAAA-BBBB-CCCC')`,
      (tx: Sql) => tx`select * from app.support_locate(${newId()}, ${newId()})`,
    ];
    for (const call of calls) {
      const refused = await failureOf(() =>
        asApp(sql, scopeA1, async (tx) => call(tx as unknown as Sql)),
      );
      expect(refused.message).toContain("tenant scope must not be set");
    }
    // Only the organisation set, or only the community set, is a scope too.
    for (const guc of ["app.org_id", "app.community_id"]) {
      const refused = await failureOf(() =>
        sql.begin(async (tx) => {
          await tx.unsafe("set local role app");
          await tx`select set_config(${guc}, ${newId()}, true)`;
          return tx`select * from app.support_inbox(null, null, null, 10)`;
        }),
      );
      expect(refused.message, guc).toContain("tenant scope must not be set");
    }
  });

  describe("the inbox, find and locate", () => {
    // Updated times in 2031 sort ahead of every other row this file writes.
    const T = (day: number) => `2031-01-0${day}T00:00:00.000Z`;
    const sharedReference = newReference();
    let r1: { id: string; reference: string };
    let r2: { id: string; reference: string };
    let r3: { id: string; reference: string };
    let r4: { id: string; reference: string };
    let r5: { id: string; reference: string };
    let expectedOrder: string[];

    beforeAll(async () => {
      r1 = await insertRequest(sql, scopeA1, {
        reference: sharedReference,
        status: "open",
        updatedAt: T(5),
        category: "billing",
      });
      r2 = await insertRequest(sql, scopeA2, { status: "answered", updatedAt: T(4) });
      r3 = await insertRequest(sql, scopeB1, {
        reference: sharedReference,
        status: "open",
        updatedAt: T(3),
      });
      r4 = await insertRequest(sql, scopeA1, {
        status: "closed",
        closedAt: T(2),
        updatedAt: T(2),
      });
      r5 = await insertRequest(sql, scopeA1, { status: "open", updatedAt: T(4) });
      // r2 and r5 share an updated time, so the id breaks the tie, descending.
      const tied = [r2.id, r5.id].sort().reverse();
      expectedOrder = [r1.id, ...tied, r3.id, r4.id];
    });

    const inbox = (
      status: string | null,
      beforeUpdated: string | null,
      beforeId: string | null,
      limit: number,
    ) =>
      asUnscopedApp(
        sql,
        (tx) =>
          tx`select * from app.support_inbox(${status}, ${beforeUpdated}::timestamptz, ${beforeId}::uuid, ${limit})` as unknown as Promise<
            InboxRow[]
          >,
      );

    it("returns metadata of every organisation and community, newest update first, and never the subject", async () => {
      const rows = await inbox(null, null, null, 26);
      expect(rows.slice(0, 5).map((row) => row.id)).toEqual(expectedOrder);
      expect(new Set(rows.slice(0, 5).map((row) => row.org_id)).size).toBe(2);
      expect(new Set(rows.slice(0, 5).map((row) => row.community_id)).size).toBe(3);
      expect(Object.keys(rows[0] ?? {})).toEqual(INBOX_COLUMNS);

      // The function's declared result is exactly the spec's list: no subject, no body, no sender.
      const [proc] = await sql<{ names: string[]; modes: string[] }[]>`
        select proargnames as names, proargmodes as modes
        from pg_proc where oid = ${FUNCTIONS[0] ?? ""}::regprocedure
      `;
      const outputs = (proc?.names ?? []).filter((_, i) => proc?.modes[i] === "t");
      expect(outputs).toEqual(INBOX_COLUMNS);
      for (const row of rows) {
        expect(Object.keys(row)).not.toContain("subject");
        expect(Object.keys(row)).not.toContain("created_by_user_id");
      }

      // Names and slugs come from platform, and a name is null where none is set.
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(r1.id)).toMatchObject({
        org_id: orgA,
        community_id: scopeA1.communityId,
        reference: sharedReference,
        category: "billing",
        status: "open",
        organisation_name: "Parish A",
        organisation_slug: `org-a-${orgA}`,
        community_name: "Community A1",
        community_slug: `comm-a1-${scopeA1.communityId}`,
      });
      expect(byId.get(r2.id)).toMatchObject({ community_name: null, status: "answered" });
      expect(byId.get(r3.id)).toMatchObject({
        organisation_name: null,
        organisation_slug: `org-b-${orgB}`,
      });
    });

    it("honours the status filter and refuses another status", async () => {
      const answered = await inbox("answered", null, null, 26);
      expect(answered.every((row) => row.status === "answered")).toBe(true);
      expect(answered.map((row) => row.id)).toContain(r2.id);
      expect(answered.map((row) => row.id)).not.toContain(r1.id);
      const closed = await inbox("closed", null, null, 26);
      expect(closed.every((row) => row.status === "closed")).toBe(true);
      expect(closed.map((row) => row.id)).toContain(r4.id);
      const open = await inbox("open", null, null, 26);
      expect(open.slice(0, 3).map((row) => row.id)).toEqual(
        expectedOrder.filter((id) => id !== r2.id && id !== r4.id).slice(0, 3),
      );
      const bad = await failureOf(() => inbox("reopened", null, null, 5));
      expect(bad.message).toContain("p_status");
    });

    it("pages by (updated_at, id) and caps the limit at 26", async () => {
      const first = await inbox(null, null, null, 2);
      expect(first.map((row) => row.id)).toEqual(expectedOrder.slice(0, 2));
      const lastOfFirst = first[1];
      const second = await inbox(
        null,
        lastOfFirst ? new Date(lastOfFirst.updated_at).toISOString() : null,
        lastOfFirst?.id ?? null,
        2,
      );
      expect(second.map((row) => row.id)).toEqual(expectedOrder.slice(2, 4));

      // A cursor needs both halves.
      const half = await failureOf(() => inbox(null, T(4), null, 5));
      expect(half.message).toContain("go together");

      // Write enough rows that more than 26 exist, so a large limit shows the cap.
      for (let i = 0; i < 20; i += 1) {
        await insertRequest(sql, scopeA2, { updatedAt: T(1) });
      }
      expect(await inbox(null, null, null, 100)).toHaveLength(26);
      expect(await inbox(null, null, null, 0)).toHaveLength(1);
      expect(await inbox(null, null, null, 26)).toHaveLength(26);
    });

    it("finds by the exact reference only, across organisations", async () => {
      const find = (reference: string) =>
        asUnscopedApp(
          sql,
          (tx) =>
            tx`select * from app.support_find(${reference})` as unknown as Promise<InboxRow[]>,
        );
      const both = await find(sharedReference);
      expect(both.map((row) => row.id).sort()).toEqual([r1.id, r3.id].sort());
      expect(new Set(both.map((row) => row.org_id))).toEqual(new Set([orgA, orgB]));
      expect(Object.keys(both[0] ?? {})).toEqual(INBOX_COLUMNS);
      expect(await find(r5.reference)).toHaveLength(1);
      expect(await find(sharedReference.toLowerCase())).toEqual([]);
      expect(await find(sharedReference.slice(0, -1))).toEqual([]);
      expect(await find("SR-0000-0000-0000")).toEqual([]);
      expect(r2.reference).not.toBe(sharedReference);
    });

    it("locates a request's community for its own organisation only", async () => {
      const locate = (org: string, request: string) =>
        asUnscopedApp(
          sql,
          (tx) =>
            tx`select * from app.support_locate(${org}, ${request})` as unknown as Promise<
              { community_id: string }[]
            >,
        );
      expect(await locate(orgA, r1.id)).toEqual([{ community_id: scopeA1.communityId }]);
      expect(await locate(orgA, r2.id)).toEqual([{ community_id: scopeA2.communityId }]);
      expect(await locate(orgB, r3.id)).toEqual([{ community_id: scopeB1.communityId }]);
      // Another organisation's id with a real request id, and an unknown request id: no row.
      expect(await locate(orgB, r1.id)).toEqual([]);
      expect(await locate(orgA, r3.id)).toEqual([]);
      expect(await locate(orgA, newId())).toEqual([]);
      expect(await locate(newId(), r1.id)).toEqual([]);
    });
  });

  it("row level security still isolates the new columns by scope", async () => {
    const stamp = "2026-12-10T05:00:00.000Z";
    const seeded = new Map<Scope, string>();
    for (const scope of [scopeA1, scopeA2, scopeB1]) {
      const request = await insertRequest(sql, scope, {
        subject: null,
        subjectRemovedAt: stamp,
        subjectRemovedByKind: "operator",
      });
      await insertMessage(sql, scope, {
        requestId: request.id,
        body: null,
        removedAt: stamp,
        removedByKind: "staff",
      });
      seeded.set(scope, request.id);
    }
    for (const scope of [scopeA1, scopeA2, scopeB1]) {
      const { requests, messages } = await asApp(sql, scope, async (tx) => ({
        requests: await tx<{ id: string }[]>`
          select id::text from app.support_requests where subject_removed_at is not null`,
        messages: await tx<{ request_id: string }[]>`
          select request_id::text from app.support_request_messages where removed_at is not null`,
      }));
      // Earlier tests also wrote removed rows, so the check is membership: the scope sees its own
      // row (positive control) and none that another scope wrote.
      const seenRequests = requests.map((row) => row.id);
      const seenMessages = messages.map((row) => row.request_id);
      for (const other of [scopeA1, scopeA2, scopeB1]) {
        const expected = other === scope;
        expect(seenRequests.includes(seeded.get(other) ?? ""), "requests").toBe(expected);
        expect(seenMessages.includes(seeded.get(other) ?? ""), "messages").toBe(expected);
      }
    }
    // A scope cannot remove text in another scope's request: the row is invisible, so nothing updates.
    const other = await insertRequest(sql, scopeB1);
    const touched = await asApp(sql, scopeA1, async (tx) => {
      return tx`
        update app.support_requests
        set subject = null, subject_removed_at = ${stamp}::timestamptz, subject_removed_by_kind = 'staff'
        where id = ${other.id}
        returning id`;
    });
    expect(touched).toHaveLength(0);
  });
});
