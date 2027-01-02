import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

async function asApp<T>(sql: Sql, scope: Scope | null, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    }
    return work(tx);
  })) as T;
}

/** The connection that applied the migrations, which the rule for deleted items does not apply to. */
async function asOwner<T>(sql: Sql, scope: Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`select set_config('app.org_id', ${scope.orgId}, true),
      set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx as unknown as Tx);
  }) as Promise<T>;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught, "the statement was expected to be refused").not.toBeNull();
  return caught as { code?: string; constraint_name?: string; message: string };
}

describe("records migration 0071", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`rm-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`rm-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  async function file(
    scope: Scope,
    purpose = "record_document",
    contentType = "application/pdf",
  ): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key,
           created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${purpose}, ${contentType}, 10,
          'ready', 'etag', ${`k/${id}`}, ${newId()}, now(), now())
      `;
    });
    return id;
  }

  type Rec = Partial<{
    title: string;
    notify: number;
    closedAs: string | null;
    // Days from today in UTC.
    due: number;
    reminded: boolean;
    attempts: number;
    // Minutes from now.
    nextAt: number | null;
  }>;

  async function record(scope: Scope, over: Rec = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.records
          (org_id, community_id, id, version, title, due_date, notify_before_days, auto_renewal,
           closed_as, created_by, created_at, updated_at, reminded_at, reminder_next_at,
           reminder_attempts)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${over.title ?? "Insurance"},
          (now() at time zone 'utc')::date + ${over.due ?? 0}::int, ${over.notify ?? 5}, false,
          ${over.closedAs ?? null}, ${newId()}, now(), now(),
          case when ${over.reminded === true} then now() end,
          now() + make_interval(mins => ${over.nextAt ?? null}::int),
          ${over.attempts ?? 0})
      `;
    });
    return id;
  }

  async function document(
    scope: Scope,
    recordId: string,
    fileId: string,
    as: Scope = scope,
    run: typeof asApp = asApp,
  ): Promise<string> {
    const id = newId();
    await run(sql, as, async (tx) => {
      await tx`
        insert into app.record_documents
          (org_id, community_id, id, record_id, file_id, name, created_by, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${recordId}, ${fileId}, ${BLOB},
          ${newId()}, now())
      `;
    });
    return id;
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  describe("tenancy", () => {
    it("has org_id, community_id, RLS and FORCE RLS on both tables", async () => {
      const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ('records', 'record_documents')
        order by c.relname
      `;
      expect(rows).toEqual([
        { relname: "record_documents", rls: true, forced: true },
        { relname: "records", rls: true, forced: true },
      ]);
      const policies = await sql<{ tablename: string; policyname: string; roles: string }[]>`
        select tablename, policyname, roles::text as roles from pg_policies
        where schemaname = 'app' and tablename in ('records', 'record_documents')
        order by tablename, policyname
      `;
      expect(policies).toEqual([
        { tablename: "record_documents", policyname: "community_isolation", roles: "{public}" },
        { tablename: "record_documents", policyname: "hide_deleted", roles: "{app}" },
        { tablename: "records", policyname: "community_isolation", roles: "{public}" },
        { tablename: "records", policyname: "hide_deleted", roles: "{app}" },
        { tablename: "records", policyname: "records_definer_read", roles: "{migrator}" },
      ]);
    });

    it("keeps another community from reading or writing a row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const other = await community();
      const recordId = await record(first);
      await document(first, recordId, await file(first));

      for (const scope of [sibling, other]) {
        await asApp(sql, scope, async (tx) => {
          expect(await tx`select 1 from app.records`).toHaveLength(0);
          expect(await tx`select 1 from app.record_documents`).toHaveLength(0);
          expect(await tx`delete from app.record_documents returning 1`).toHaveLength(0);
          expect(await tx`update app.records set title = 'x' returning 1`).toHaveLength(0);
        });
        expect((await failureOf(() => record(first, {}, scope))).code).toBe("42501");
      }
      await asApp(sql, first, async (tx) => {
        expect(await tx`select 1 from app.records`).toHaveLength(1);
        expect(await tx`select 1 from app.record_documents`).toHaveLength(1);
      });
    });

    it("refuses a document naming another community's record or file", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const mine = await record(first);
      const theirs = await record(sibling);

      const wrongRecord = await failureOf(async () => document(first, theirs, await file(first)));
      // The rule for deleted items cannot see that record either, and answers first (0083).
      expect(wrongRecord.code).toBe("42501");
      const byKey = await failureOf(async () =>
        document(first, theirs, await file(first), first, asOwner),
      );
      expect(byKey.constraint_name).toBe("record_documents_record_fk");
      const wrongFile = await failureOf(async () => document(first, mine, await file(sibling)));
      expect(wrongFile.constraint_name).toBe("record_documents_file_fk");
    });

    it("refuses one file in two records, and deleting a record or a file a document holds", async () => {
      const scope = await community();
      const fileId = await file(scope);
      const recordId = await record(scope);
      await document(scope, recordId, fileId);
      const twice = await failureOf(async () => document(scope, await record(scope), fileId));
      expect(twice.constraint_name).toBe("record_documents_file_id_unique");

      for (const statement of [
        `delete from app.records where id = '${recordId}'`,
        `delete from app.files where id = '${fileId}'`,
      ]) {
        const failure = await failureOf(() => asApp(sql, scope, (tx) => tx.unsafe(statement)));
        expect(failure.code, statement).toBe("23503");
      }
    });
  });

  describe("the checks and grants", () => {
    it.each([
      ["an empty title", { title: "" }, "records_title"],
      ["a title over 255 characters", { title: "x".repeat(256) }, "records_title"],
      ["notify below 0", { notify: -1 }, "records_notify_before_days"],
      ["notify above 365", { notify: 366 }, "records_notify_before_days"],
      ["an unknown closed state", { closedAs: "open" }, "records_closed_as"],
    ])("refuses %s", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => record(scope, over))).constraint_name).toBe(constraint);
    });

    it("works out the reminder day from the due date and the notify days", async () => {
      const scope = await community();
      const id = await record(scope, { due: 10, notify: 3 });
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ days: number }[]>`
          select due_date - remind_on as days from app.records where id = ${id}
        `;
        expect(rows).toEqual([{ days: 3 }]);
      });
    });

    it("grants updates by column and deletes on both tables", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ('records', 'record_documents')
        order by table_name, column_name
      `;
      expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual(
        [
          "auto_renewal",
          "closed_as",
          "deleted_at",
          "deleted_by",
          "due_date",
          "notify_before_days",
          "reminded_at",
          "reminder_attempts",
          "reminder_next_at",
          "title",
          "updated_at",
          "version",
        ].map((column) => `records.${column}`),
      );
      const [privileges] = await sql<Record<string, boolean>[]>`
        select
          has_table_privilege('app', 'app.records', 'DELETE') as records_delete,
          has_table_privilege('app', 'app.record_documents', 'DELETE') as documents_delete,
          has_table_privilege('app', 'app.records', 'TRUNCATE') as records_truncate
      `;
      expect(privileges).toEqual({
        records_delete: true,
        documents_delete: true,
        records_truncate: false,
      });
    });

    it("accepts the record_document purpose and the records.manage permission", async () => {
      const scope = await community();
      await file(scope, "record_document", "text/plain");
      const wrong = await failureOf(() => file(scope, "record_document", "text/csv"));
      expect(wrong.constraint_name).toBe("files_purpose_content_type");
      const roleId = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (org_id, community_id, id, key, name, description)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'keeper', 'Keeper', 'Keeps records')
        `;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'records.manage')
        `;
      });
    });
  });

  describe("app.due_record_communities", () => {
    const call = "select * from app.due_record_communities(10, null)";

    it("refuses a tenant scope and a limit outside 1 to 500", async () => {
      const scope = await community();
      for (const setting of ["app.org_id", "app.community_id"]) {
        const failure = await failureOf(() =>
          asApp(sql, null, async (tx) => {
            await tx`select set_config(${setting}, ${scope.orgId}, true)`;
            await tx.unsafe(call);
          }),
        );
        expect(failure.message).toContain("tenant scope must not be set");
      }
      for (const limit of ["0", "501", "null"]) {
        const failure = await failureOf(() =>
          asApp(sql, null, (tx) =>
            tx.unsafe(`select * from app.due_record_communities(${limit}, null)`),
          ),
        );
        expect(failure.message, limit).toContain("limit must be between");
      }
    });

    it("is owned by migrator, fixes its search path, answers ids only and is granted to app only", async () => {
      const rows = await sql`
        select pg_get_function_result(p.oid) as result, r.rolname as owner, p.prosecdef as definer,
          p.proconfig as config, has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname = 'due_record_communities'
      `;
      expect([...rows]).toEqual([
        {
          result: "TABLE(org_id uuid, community_id uuid)",
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          pub: false,
        },
      ]);
    });

    it("lists only communities with an open, unreminded record whose day has come, by id, in pages", async () => {
      await sql`delete from app.record_documents`;
      await sql`delete from app.records`;
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const due: Scope[] = [];
      // Listed: today, the reminder day tomorrow, yesterday's due date, and a retry that is free.
      const listed: Rec[] = [{}, { due: 6 }, { due: -1 }, { nextAt: -1, attempts: 4 }];
      for (const [index, over] of listed.entries()) {
        const scope = await community(newId(), id(index + 1));
        await record(scope, over);
        await record(scope, over);
        due.push(scope);
      }
      const not: Rec[] = [
        { due: 7 },
        { due: -2 },
        { closedAs: "completed" },
        { closedAs: "renewed" },
        { reminded: true },
        { attempts: 5 },
        { nextAt: 10, attempts: 1 },
      ];
      for (const [index, over] of not.entries()) {
        await record(await community(newId(), id(index + 100)), over);
      }
      const page = (limit: number, after: string | null) =>
        asApp(sql, null, (tx) => tx`select * from app.due_record_communities(${limit}, ${after})`);
      const row = (s: Scope) => ({ org_id: s.orgId, community_id: s.communityId });
      expect([...(await page(500, null))]).toEqual(due.map(row));
      expect([...(await page(3, null))]).toEqual(due.slice(0, 3).map(row));
      expect([...(await page(3, id(3)))]).toEqual(due.slice(3).map(row));
    });
  });
});
