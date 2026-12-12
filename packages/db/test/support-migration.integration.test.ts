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
    await tx.unsafe("set role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

const BASE_TIME = "2026-12-10T00:00:00.000Z";

type RequestOverrides = {
  id?: string;
  reference?: string;
  category?: string;
  status?: string;
  subject?: Uint8Array;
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
        created_at, updated_at, closed_at
      ) values (
        ${overrides.orgId ?? scope.orgId}, ${overrides.communityId ?? scope.communityId}, ${id},
        ${reference}, ${newId()}, ${overrides.category ?? "question"},
        ${overrides.status ?? "open"}, ${overrides.subject ?? cipher()},
        ${BASE_TIME}::timestamptz, ${BASE_TIME}::timestamptz,
        ${overrides.closedAt === undefined ? null : overrides.closedAt}::timestamptz
      )
    `;
  });
  return { id, reference };
}

type MessageOverrides = {
  id?: string;
  requestId: string;
  authorKind?: string;
  body?: Uint8Array;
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
        org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at
      ) values (
        ${overrides.orgId ?? scope.orgId}, ${overrides.communityId ?? scope.communityId}, ${id},
        ${overrides.requestId}, ${overrides.authorKind ?? "staff"}, ${newId()},
        ${overrides.body ?? cipher()}, ${BASE_TIME}::timestamptz
      )
    `;
  });
  return { id };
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

describe("support requests migration 0036", () => {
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

    // Step 1: bring a database to 0035.
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-support-0036-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 35);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    // Step 2: apply 0036 from the working tree.
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry36 = fullJournal.entries.find((entry) => entry.idx === 36);
    expect(entry36, "migration 0036 entry exists in journal").toBeDefined();
    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 36);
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

  it("applies 0036 on top of 0035 and on an empty database", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0036_/);

    const emptyDb = await freshDatabase(runtime.directUrl);
    const emptySql = createPlaintextDirectSql(emptyDb.url);
    try {
      const report = await applyProductMigrations(emptySql);
      expect(report.applied.some((tag) => /^0036_/.test(tag))).toBe(true);
      const rel = await emptySql<{ requests: string | null; messages: string | null }[]>`
        select to_regclass('app.support_requests')::text as requests,
               to_regclass('app.support_request_messages')::text as messages
      `;
      expect(rel).toEqual([
        { requests: "app.support_requests", messages: "app.support_request_messages" },
      ]);
    } finally {
      await emptySql.end({ timeout: 1 });
      await emptyDb.drop();
    }
  }, 120_000);

  // Pin 1
  it("pin 1: row level security and FORCE row level security are on for both tables", async () => {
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

  // Pins 2 and 3
  it("pins 2 and 3: each scope sees only its own request and message, and writes only its own", async () => {
    const scopes = [scopeA1, scopeA2, scopeB1];
    const seeded = new Map<Scope, { requestId: string; messageId: string }>();
    for (const scope of scopes) {
      const request = await insertRequest(sql, scope);
      const message = await insertMessage(sql, scope, { requestId: request.id });
      seeded.set(scope, { requestId: request.id, messageId: message.id });
    }

    for (const scope of scopes) {
      const own = seeded.get(scope);
      const { requests, messages } = await asApp(sql, scope, async (tx) => ({
        requests: await tx<{ id: string }[]>`select id::text from app.support_requests`,
        messages: await tx<{ id: string }[]>`select id::text from app.support_request_messages`,
      }));
      // The same query, the same role: the owning scope sees its own row (positive control) and
      // no other scope's row is visible.
      expect(requests, "requests").toEqual([{ id: own?.requestId }]);
      expect(messages, "messages").toEqual([{ id: own?.messageId }]);
    }

    // Inserts: under (A, A1) a row carrying A2's or B1's ids is refused by the policy check.
    const otherRequestForA2 = await failureOf(() =>
      insertRequest(sql, scopeA1, { communityId: scopeA2.communityId }),
    );
    expect(otherRequestForA2.code).toBe("42501");
    const otherRequestForB1 = await failureOf(() =>
      insertRequest(sql, scopeA1, { orgId: scopeB1.orgId, communityId: scopeB1.communityId }),
    );
    expect(otherRequestForB1.code).toBe("42501");

    const a1 = seeded.get(scopeA1);
    const messageForA2 = await failureOf(() =>
      insertMessage(sql, scopeA1, {
        requestId: a1?.requestId ?? "",
        communityId: scopeA2.communityId,
      }),
    );
    expect(messageForA2.code).toBe("42501");
    const messageForB1 = await failureOf(() =>
      insertMessage(sql, scopeA1, {
        requestId: a1?.requestId ?? "",
        orgId: scopeB1.orgId,
        communityId: scopeB1.communityId,
      }),
    );
    expect(messageForB1.code).toBe("42501");

    // And one carrying A1's own ids succeeds.
    const own = await insertRequest(sql, scopeA1);
    await insertMessage(sql, scopeA1, { requestId: own.id });
  });

  // Pins 4 and 5
  it("pins 4 and 5: privileges are narrow, messages are append-only, and nobody else has any", async () => {
    // The probe itself returns true for a known grant.
    const [probe] = await sql<{ granted: boolean }[]>`
      select has_table_privilege('app', 'app.support_requests', 'SELECT') as granted
    `;
    expect(probe?.granted).toBe(true);

    for (const table of ["app.support_requests", "app.support_request_messages"]) {
      for (const priv of ["SELECT", "INSERT"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege('app', ${table}, ${priv}) as granted
        `;
        expect(row?.granted, `app ${priv} ${table}`).toBe(true);
      }
      for (const priv of ["DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege('app', ${table}, ${priv}) as granted
        `;
        expect(row?.granted, `app ${priv} ${table}`).toBe(false);
      }
    }

    // Updates: only status, updated_at and closed_at of a request; nothing on a message.
    const requestColumns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'app' and table_name = 'support_requests'
      order by ordinal_position
    `;
    const updatable: string[] = [];
    for (const { column_name: column } of requestColumns) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_column_privilege('app', 'app.support_requests', ${column}, 'UPDATE') as granted
      `;
      if (row?.granted) {
        updatable.push(column);
      }
    }
    expect(updatable.sort()).toEqual(["closed_at", "status", "updated_at"]);
    const [tableUpdate] = await sql<{ granted: boolean }[]>`
      select has_table_privilege('app', 'app.support_requests', 'UPDATE') as granted
    `;
    expect(tableUpdate?.granted).toBe(false);

    const messageColumns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'app' and table_name = 'support_request_messages'
    `;
    expect(messageColumns.length).toBeGreaterThan(0);
    for (const { column_name: column } of messageColumns) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_column_privilege('app', 'app.support_request_messages', ${column}, 'UPDATE') as granted
      `;
      expect(row?.granted, `app UPDATE ${column}`).toBe(false);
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

    // The same facts through the role: a message cannot be updated or deleted, and a request can
    // change its three columns and nothing else.
    const request = await insertRequest(sql, scopeA1);
    const message = await insertMessage(sql, scopeA1, { requestId: request.id });
    const updateMessage = await failureOf(() =>
      asApp(sql, scopeA1, async (tx) => {
        await tx`update app.support_request_messages set created_at = ${BASE_TIME}::timestamptz where id = ${message.id}`;
      }),
    );
    expect(updateMessage.code).toBe("42501");
    const deleteMessage = await failureOf(() =>
      asApp(sql, scopeA1, async (tx) => {
        await tx`delete from app.support_request_messages where id = ${message.id}`;
      }),
    );
    expect(deleteMessage.code).toBe("42501");
    const deleteRequest = await failureOf(() =>
      asApp(sql, scopeA1, async (tx) => {
        await tx`delete from app.support_requests where id = ${request.id}`;
      }),
    );
    expect(deleteRequest.code).toBe("42501");
    const changeSubject = await failureOf(() =>
      asApp(sql, scopeA1, async (tx) => {
        await tx`update app.support_requests set subject = ${cipher()} where id = ${request.id}`;
      }),
    );
    expect(changeSubject.code).toBe("42501");
    await asApp(sql, scopeA1, async (tx) => {
      await tx`
        update app.support_requests
        set status = 'closed', updated_at = ${BASE_TIME}::timestamptz, closed_at = ${BASE_TIME}::timestamptz
        where id = ${request.id}
      `;
    });
  });

  // Pins 7 and 8
  it("pins 7 and 8: category, status, author kind, reference, and the closed_at pair are checked", async () => {
    const closedAt = "2026-12-10T01:00:00.000Z";

    // The accepted shapes first, so the refusals below are not refusals of everything.
    for (const category of ["question", "problem", "access", "billing", "other"]) {
      await insertRequest(sql, scopeA1, { category });
    }
    await insertRequest(sql, scopeA1, { status: "closed", closedAt });

    const refused = async (overrides: RequestOverrides) =>
      failureOf(() => insertRequest(sql, scopeA1, overrides));

    expect((await refused({ category: "feedback" })).constraint_name).toBe(
      "support_requests_category",
    );
    // `answered` belongs to a later chunk and is refused here.
    expect((await refused({ status: "answered" })).constraint_name).toBe("support_requests_status");

    const badReferences = [
      "SR-ABCD-EFGH",
      "SR-ABCD-EFGH-JKMN-PQRS",
      "sr-abcd-efgh-jkmn",
      "SR-ABCD-EFGH-JKMn",
      "SR-ABCI-EFGH-JKMN",
      "SR-ABCD-EFGL-JKMN",
      "SR-ABCD-EFGH-JKMO",
      "SR-ABCD-EFGH-JKMU",
      "SR-ABCDEFGHJKMN",
      "XX-ABCD-EFGH-JKMN",
      " SR-ABCD-EFGH-JKMN",
      "SR-ABCD-EFGH-JKMN\n",
      `SR-${"A".repeat(37)}`,
    ];
    for (const reference of badReferences) {
      expect((await refused({ reference })).constraint_name, JSON.stringify(reference)).toBe(
        "support_requests_reference_format",
      );
    }

    // status = 'closed' needs closed_at, and open must not have one.
    expect((await refused({ status: "closed", closedAt: null })).constraint_name).toBe(
      "support_requests_closed_at",
    );
    expect((await refused({ status: "open", closedAt })).constraint_name).toBe(
      "support_requests_closed_at",
    );

    const request = await insertRequest(sql, scopeA1);
    const operator = await failureOf(() =>
      insertMessage(sql, scopeA1, { requestId: request.id, authorKind: "operator" }),
    );
    expect(operator.constraint_name).toBe("support_request_messages_author_kind");
  });

  // Pin 11
  it("pin 11: ciphertext size is bounded for the subject and the message", async () => {
    const small = await insertRequest(sql, scopeA1, { subject: cipher(700) });
    const big = await failureOf(() => insertRequest(sql, scopeA1, { subject: cipher(701) }));
    expect(big.constraint_name).toBe("support_requests_subject_len");

    await insertMessage(sql, scopeA1, { requestId: small.id, body: cipher(20_100) });
    const bigMessage = await failureOf(() =>
      insertMessage(sql, scopeA1, { requestId: small.id, body: cipher(20_101) }),
    );
    expect(bigMessage.constraint_name).toBe("support_request_messages_body_len");
  });

  // Pin 9
  it("pin 9: a reference is unique per organisation, across its communities", async () => {
    const reference = newReference();
    await insertRequest(sql, scopeA1, { reference });

    const sameCommunity = await failureOf(() => insertRequest(sql, scopeA1, { reference }));
    expect(sameCommunity.code).toBe("23505");
    expect(sameCommunity.constraint_name).toBe("support_requests_reference_unique");

    const otherCommunity = await failureOf(() => insertRequest(sql, scopeA2, { reference }));
    expect(otherCommunity.code).toBe("23505");
    expect(otherCommunity.constraint_name).toBe("support_requests_reference_unique");

    // Another organisation may hold the same reference.
    await insertRequest(sql, scopeB1, { reference });
  });

  // Pin 10
  it("pin 10: a message cannot name a request of another community of the same organisation", async () => {
    const requestA1 = await insertRequest(sql, scopeA1);
    const requestA2 = await insertRequest(sql, scopeA2);

    // Written under A1, carrying A1's ids, but naming A2's request.
    const crossCommunity = await failureOf(() =>
      insertMessage(sql, scopeA1, { requestId: requestA2.id }),
    );
    expect(crossCommunity.code).toBe("23503");
    expect(crossCommunity.constraint_name).toBe("support_request_messages_request_fk");

    // A request that does not exist at all.
    const missing = await failureOf(() => insertMessage(sql, scopeA1, { requestId: newId() }));
    expect(missing.code).toBe("23503");

    // Its own community's request is accepted.
    await insertMessage(sql, scopeA1, { requestId: requestA1.id });
    await insertMessage(sql, scopeA2, { requestId: requestA2.id });
  });

  it("has no column default on any timestamp and indexes the list and the rate limit", async () => {
    const defaults = await sql<
      { table_name: string; column_name: string; column_default: string | null }[]
    >`
      select table_name, column_name, column_default
      from information_schema.columns
      where table_schema = 'app'
        and table_name in ('support_requests', 'support_request_messages')
        and column_default is not null
    `;
    expect(defaults).toEqual([]);

    const indexes = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes
      where schemaname = 'app'
        and tablename in ('support_requests', 'support_request_messages')
        and indexname like '%_idx'
      order by indexname
    `;
    expect(indexes.map((row) => row.indexname)).toEqual([
      "support_request_messages_author_idx",
      "support_request_messages_thread_idx",
      "support_requests_sender_idx",
    ]);
    const sender = indexes.find((row) => row.indexname === "support_requests_sender_idx");
    expect(sender?.indexdef).toContain(
      "(org_id, community_id, created_by_user_id, created_at DESC, id DESC)",
    );
  });
});
