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

describe("volunteers migration 0072", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`vm-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`vm-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  async function adult(scope: Scope, hidden = false): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic',
          'Adult')
      `;
      if (hidden) {
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${id}`;
      }
    });
    return id;
  }

  async function minor(scope: Scope): Promise<string> {
    const household = newId();
    const keyId = newId();
    const id = newId();
    const sealed = (mark: number) =>
      Buffer.concat([
        Buffer.from([0x01]),
        Buffer.from(keyId.replaceAll("-", ""), "hex"),
        Buffer.alloc(12, mark),
        Buffer.alloc(32, mark),
      ]);
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${household}, ${scope.orgId}, ${scope.communityId})`;
      await tx`
        insert into app.household_keys (id, org_id, community_id, household_id, wrapped, key_version, parent_key_id)
        values (${keyId}, ${scope.orgId}, ${scope.communityId}, ${household}, ${BLOB}, '1', ${newId()})
      `;
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis,
           given_name_restricted, family_name_restricted)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${household}, 1, true, 'unknown',
          ${sealed(1)}, ${sealed(2)})
      `;
    });
    return id;
  }

  async function file(
    scope: Scope,
    purpose = "volunteer_document",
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

  type Vol = Partial<{
    personId: string | null;
    version: number;
    status: string;
    areas: string[];
    works: boolean;
  }>;

  async function volunteer(scope: Scope, over: Vol = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    const personId = over.personId === undefined ? await adult(scope) : over.personId;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.volunteers
          (org_id, community_id, id, version, person_id, birth_date, details, role_title,
           ministry_areas, works_with_children, status, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.version ?? 1}, ${personId},
          ${BLOB}, ${BLOB}, ${BLOB}, ${over.areas ?? ["hospitality"]}::text[],
          ${over.works ?? false}, ${over.status ?? "pending_review"}, ${newId()}, now(), now())
      `;
    });
    return id;
  }

  type Chk = Partial<{
    kind: string;
    state: string | null;
    result: string;
    // Days from today in UTC.
    expires: number | null;
    soon: boolean;
    expired: boolean;
  }>;

  async function check(
    scope: Scope,
    volunteerId: string,
    over: Chk = {},
    as: Scope = scope,
    run: typeof asApp = asApp,
  ): Promise<string> {
    const id = newId();
    const kind = over.kind ?? "working_with_children";
    const expires = over.expires === undefined ? 100 : over.expires;
    await run(sql, as, async (tx) => {
      await tx`
        insert into app.volunteer_checks
          (org_id, community_id, id, volunteer_id, kind, state, number, checked_person, result,
           checked_on, expires_on, recorded_by, created_at, soon_reminded_at, expired_reminded_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${volunteerId}, ${kind},
          ${over.state === undefined ? "NSW" : over.state}, ${BLOB}, ${BLOB},
          ${over.result ?? "cleared"}, (now() at time zone 'utc')::date,
          (now() at time zone 'utc')::date + ${expires}::int, ${newId()}, now(),
          case when ${over.soon === true} then now() end,
          case when ${over.expired === true} then now() end)
      `;
    });
    return id;
  }

  async function document(
    scope: Scope,
    volunteerId: string,
    fileId: string,
    as: Scope = scope,
    run: typeof asApp = asApp,
  ): Promise<string> {
    const id = newId();
    await run(sql, as, async (tx) => {
      await tx`
        insert into app.volunteer_documents
          (org_id, community_id, id, volunteer_id, file_id, name, created_by, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${volunteerId}, ${fileId}, ${BLOB},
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

  const TABLES = ["volunteer_checks", "volunteer_documents", "volunteers"];

  describe("tenancy", () => {
    it("has RLS and FORCE RLS on the three tables, with definer reads for the timer only", async () => {
      const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(TABLES)}
        order by c.relname
      `;
      expect([...rows]).toEqual(TABLES.map((relname) => ({ relname, rls: true, forced: true })));
      const policies = await sql<{ tablename: string; policyname: string; roles: string }[]>`
        select tablename, policyname, roles::text as roles from pg_policies
        where schemaname = 'app' and tablename in ${sql(TABLES)}
        order by tablename, policyname
      `;
      expect([...policies]).toEqual([
        { tablename: "volunteer_checks", policyname: "community_isolation", roles: "{public}" },
        { tablename: "volunteer_checks", policyname: "hide_deleted", roles: "{app}" },
        {
          tablename: "volunteer_checks",
          policyname: "volunteer_checks_definer_read",
          roles: "{migrator}",
        },
        { tablename: "volunteer_documents", policyname: "community_isolation", roles: "{public}" },
        { tablename: "volunteer_documents", policyname: "hide_deleted", roles: "{app}" },
        { tablename: "volunteers", policyname: "community_isolation", roles: "{public}" },
        { tablename: "volunteers", policyname: "hide_deleted", roles: "{app}" },
        { tablename: "volunteers", policyname: "volunteers_definer_read", roles: "{migrator}" },
      ]);
    });

    it("keeps another community from reading or writing a row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const other = await community();
      const volunteerId = await volunteer(first);
      await check(first, volunteerId);
      await document(first, volunteerId, await file(first));

      for (const scope of [sibling, other]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
            expect(await tx.unsafe(`delete from app.${table} returning 1`), table).toHaveLength(0);
          }
          expect(await tx`update app.volunteers set version = 2 returning 1`).toHaveLength(0);
        });
        const refused = await failureOf(() => volunteer(first, {}, scope));
        // The contact cannot be seen from that scope, or the policy refuses the row.
        expect(["23514", "42501"]).toContain(refused.code);
        expect((await failureOf(() => check(first, volunteerId, {}, scope))).code).toBe("42501");
      }
      await asApp(sql, first, async (tx) => {
        for (const table of TABLES) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(1);
        }
      });
    });

    it("refuses a check or a document naming another community's volunteer or file", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const mine = await volunteer(first);
      const theirs = await volunteer(sibling);

      // The rule for deleted items cannot see that volunteer either, and answers first (0083).
      expect((await failureOf(() => check(first, theirs))).code).toBe("42501");
      expect((await failureOf(async () => document(first, theirs, await file(first)))).code).toBe(
        "42501",
      );
      expect(
        (await failureOf(() => check(first, theirs, {}, first, asOwner))).constraint_name,
      ).toBe("volunteer_checks_volunteer_fk");
      const byKey = await failureOf(async () =>
        document(first, theirs, await file(first), first, asOwner),
      );
      expect(byKey.constraint_name).toBe("volunteer_documents_volunteer_fk");
      const wrongFile = await failureOf(async () => document(first, mine, await file(sibling)));
      expect(wrongFile.constraint_name).toBe("volunteer_documents_file_fk");
    });

    it("takes a new volunteer only for a visible adult of the same community", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      for (const personId of [
        await adult(sibling),
        await adult(scope, true),
        await minor(scope),
        null,
      ]) {
        const failure = await failureOf(() => volunteer(scope, { personId }));
        expect(failure.constraint_name, String(personId)).toBe("volunteers_visible_adult");
      }
    });

    it("refuses a second volunteer for one contact, and deleting what a child row holds", async () => {
      const scope = await community();
      const personId = await adult(scope);
      const volunteerId = await volunteer(scope, { personId });
      expect((await failureOf(() => volunteer(scope, { personId }))).constraint_name).toBe(
        "volunteers_person_unique",
      );
      await check(scope, volunteerId);
      const fileId = await file(scope);
      await document(scope, volunteerId, fileId);
      const twice = await failureOf(async () => document(scope, await volunteer(scope), fileId));
      expect(twice.constraint_name).toBe("volunteer_documents_file_id_unique");
      for (const statement of [
        `delete from app.volunteers where id = '${volunteerId}'`,
        `delete from app.files where id = '${fileId}'`,
      ]) {
        const failure = await failureOf(() => asApp(sql, scope, (tx) => tx.unsafe(statement)));
        expect(failure.code, statement).toBe("23503");
      }
      // The app role may not delete a contact; the owner still cannot while a volunteer names it.
      const kept = await failureOf(() => sql`delete from app.persons where id = ${personId}`);
      expect(kept.constraint_name).toBe("volunteers_person_fk");
    });
  });

  describe("the checks and grants", () => {
    it.each([
      ["a version below 1", { version: 0 }, "volunteers_version"],
      ["an unknown status", { status: "active" }, "volunteers_status"],
      ["no ministry area", { areas: [] }, "volunteers_ministry_areas"],
      [
        "an unknown ministry area",
        { areas: ["hospitality", "ushers"] },
        "volunteers_ministry_areas",
      ],
    ])("refuses %s on a volunteer", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => volunteer(scope, over))).constraint_name).toBe(constraint);
    });

    it.each([
      ["an unknown kind", { kind: "wwcc" }, "volunteer_checks_kind"],
      ["an unknown state", { state: "NZ" }, "volunteer_checks_state"],
      ["no state, other than for police", { state: null }, "volunteer_checks_state"],
      ["an unknown result", { result: "passed" }, "volunteer_checks_result"],
      ["a cleared check with no expiry", { expires: null }, "volunteer_checks_expiry"],
      ["a police check with an expiry", { kind: "police" }, "volunteer_checks_expiry"],
      [
        "an uncleared police check with an expiry",
        { kind: "police", result: "in_progress" },
        "volunteer_checks_expiry",
      ],
    ])("refuses %s", async (_name, over, constraint) => {
      const scope = await community();
      const id = await volunteer(scope);
      expect((await failureOf(() => check(scope, id, over))).constraint_name).toBe(constraint);
    });

    it("allows police without state or expiry, Other with or without one, and no expiry when not cleared", async () => {
      const scope = await community();
      const id = await volunteer(scope);
      await check(scope, id, { kind: "police", state: null, expires: null });
      await check(scope, id, { kind: "other", expires: null });
      await check(scope, id, { kind: "other" });
      for (const result of ["in_progress", "not_cleared", "not_found"]) {
        await check(scope, id, { result, expires: null });
      }
    });

    it("grants updates by column and deletes on the three tables", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql(TABLES)}
        order by table_name, column_name
      `;
      expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
        ...["expired_reminded_at", "reminder_attempts", "reminder_next_at", "soon_reminded_at"].map(
          (column) => `volunteer_checks.${column}`,
        ),
        ...[
          "birth_date",
          "deleted_at",
          "deleted_by",
          "details",
          "identity_checked_at",
          "identity_checked_by",
          "ministry_areas",
          "role_title",
          "status",
          "status_changed_at",
          "status_changed_by",
          "updated_at",
          "version",
          "works_with_children",
        ].map((column) => `volunteers.${column}`),
      ]);
      for (const table of TABLES) {
        const [privileges] = await sql<Record<string, boolean>[]>`
          select has_table_privilege('app', ${`app.${table}`}, 'DELETE') as deletes,
            has_table_privilege('app', ${`app.${table}`}, 'TRUNCATE') as truncates
        `;
        expect(privileges, table).toEqual({ deletes: true, truncates: false });
      }
    });

    it("accepts the document purpose, the permission and the four activity kinds", async () => {
      const scope = await community();
      for (const contentType of ["application/pdf", "image/jpeg", "image/png"]) {
        await file(scope, "volunteer_document", contentType);
      }
      const wrong = await failureOf(() => file(scope, "volunteer_document", "text/plain"));
      expect(wrong.constraint_name).toBe("files_purpose_content_type");
      const roleId = newId();
      const personId = await adult(scope);
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (org_id, community_id, id, key, name, description)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'keeper', 'Keeper', 'Volunteers')
        `;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'volunteers.manage')
        `;
        for (const kind of [
          "volunteer_added",
          "volunteer_approved",
          "volunteer_rejected",
          "volunteer_archived",
        ]) {
          await tx`
            insert into app.person_activity
              (id, org_id, community_id, person_id, actor_user_id, kind, occurred_at)
            values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${newId()},
              ${kind}, now())
          `;
        }
      });
    });
  });

  describe("app.due_volunteer_communities", () => {
    const call = "select * from app.due_volunteer_communities(10, null)";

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
            tx.unsafe(`select * from app.due_volunteer_communities(${limit}, null)`),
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
        where n.nspname = 'app' and p.proname = 'due_volunteer_communities'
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

    it("lists only communities with a covering cleared check near or past its end, by id, in pages", async () => {
      for (const table of TABLES.filter((t) => t !== "volunteers").concat("volunteers")) {
        await sql.unsafe(`delete from app.${table}`);
      }
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const approved: Vol = { status: "approved", works: true };
      const due: Scope[] = [];
      // Listed: 30 days left, today, long expired with no email yet, and a soon email already sent
      // whose check has now run out.
      const listed: Chk[] = [
        { expires: 30 },
        { expires: 0 },
        { expires: -400 },
        { expires: -1, soon: true },
      ];
      for (const [index, over] of listed.entries()) {
        const scope = await community(newId(), id(index + 1));
        const volunteerId = await volunteer(scope, approved);
        await check(scope, volunteerId, over);
        await check(scope, volunteerId, over);
        due.push(scope);
      }
      const not: [Vol, Chk][] = [
        [approved, { expires: 33 }],
        [approved, { expires: 10, soon: true }],
        [approved, { expires: -1, expired: true }],
        [approved, { expires: 10, result: "in_progress" }],
        [approved, { expires: 10, kind: "other" }],
        [approved, { expires: null, kind: "police", state: null }],
        [{ status: "pending_review", works: true }, { expires: 10 }],
        [{ status: "approved", works: false }, { expires: 10 }],
      ];
      for (const [index, [who, over]] of not.entries()) {
        const scope = await community(newId(), id(index + 100));
        await check(scope, await volunteer(scope, who), over);
      }
      // A volunteer whose contact is gone.
      const gone = await community(newId(), id(200));
      const goneId = await volunteer(gone, approved);
      await check(gone, goneId, { expires: 10 });
      await sql`update app.volunteers set person_id = null where id = ${goneId}`;

      const page = (limit: number, after: string | null) =>
        asApp(
          sql,
          null,
          (tx) => tx`select * from app.due_volunteer_communities(${limit}, ${after})`,
        );
      const row = (s: Scope) => ({ org_id: s.orgId, community_id: s.communityId });
      expect([...(await page(500, null))]).toEqual(due.map(row));
      expect([...(await page(3, null))]).toEqual(due.slice(0, 3).map(row));
      expect([...(await page(3, id(3)))]).toEqual(due.slice(3).map(row));
    });
  });
});
