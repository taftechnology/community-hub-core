import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// Statements as the app role (or another role) under one scope, in one transaction, as the
// service runs them. The migrator has FORCE RLS and no BYPASSRLS, so a migrator control still
// needs the scope.
async function asRole<T>(
  sql: Sql,
  role: string,
  scope: Scope | null,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe(`set local role ${role}`);
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    }
    return work(tx);
  })) as T;
}
const asApp = <T>(sql: Sql, scope: Scope | null, work: (tx: Tx) => Promise<T>) =>
  asRole(sql, "app", scope, work);

function findPostgresError(error: unknown): { code?: string; constraint_name?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

async function failureOf(work: () => Promise<unknown>) {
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

describe("certifications migration 0056", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`ce-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`ce-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function adult(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, null, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  async function file(
    scope: Scope,
    purpose = "certificate_pdf",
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

  type Req = Partial<{
    id: string;
    reference: string;
    status: string;
    delivery: string;
    days: number;
    isChild: boolean;
    documentType: Buffer | null;
    details: Buffer | null;
    childDetails: Buffer | null;
    fileId: string | null;
    contactId: string;
  }>;

  // An adult's request unless the caller says otherwise: both community-key columns, no child column.
  async function insertRequest(scope: Scope, over: Req = {}, as: Scope = scope): Promise<string> {
    const id = over.id ?? newId();
    const isChild = over.isChild ?? false;
    const contactId = over.contactId ?? (await adult(scope));
    const documentType = over.documentType === undefined && !isChild ? BLOB : over.documentType;
    const details = over.details === undefined && !isChild ? BLOB : over.details;
    const childDetails = over.childDetails === undefined && isChild ? BLOB : over.childDetails;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.certificate_requests
          (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type,
           details, child_details, delivery_method, status, estimated_days, file_id, created_at,
           updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id},
          ${over.reference ?? `REQ-${id.replaceAll("-", "").slice(-6).toUpperCase()}`},
          ${contactId}, ${newId()}, ${isChild}, ${documentType ?? null}, ${details ?? null},
          ${childDetails ?? null}, ${over.delivery ?? "EMAIL"}, ${over.status ?? "PENDING"},
          ${over.days ?? 5}, ${over.fileId ?? null}, now(), now())
      `;
    });
    return id;
  }

  async function insertKey(scope: Scope, requestId: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.certificate_request_keys
          (org_id, community_id, id, request_id, wrapped, key_version, parent_key_id)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${requestId}, ${BLOB}, '1', ${newId()})
      `;
    });
  }

  async function count(scope: Scope, table: string): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(`select count(*)::int as n from app.${table}`);
      return (rows[0] as { n: number }).n;
    });
  }

  async function fileStatus(scope: Scope, id: string): Promise<string | undefined> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<{ status: string }[]>`select status from app.files where id = ${id}`;
      return rows[0]?.status;
    });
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
        where n.nspname = 'app'
          and c.relname in ('certificate_requests', 'certificate_request_keys')
        order by c.relname
      `;
      expect(rows).toEqual([
        { relname: "certificate_request_keys", rls: true, forced: true },
        { relname: "certificate_requests", rls: true, forced: true },
      ]);
      const columns = await sql<{ n: number }[]>`
        select count(*)::int as n from information_schema.columns
        where table_schema = 'app'
          and table_name in ('certificate_requests', 'certificate_request_keys')
          and column_name in ('org_id', 'community_id')
      `;
      expect(columns[0]?.n).toBe(4);
    });

    it("has the standard community policy on each table", async () => {
      for (const table of ["certificate_requests", "certificate_request_keys"]) {
        // 0081 adds a read for the retention scan, to migrator only.
        const policies = await sql<{ policyname: string; cmd: string; qual: string }[]>`
          select policyname, cmd, qual from pg_policies
          where schemaname = 'app' and tablename = ${table} and roles::text <> '{migrator}'
        `;
        expect(policies, table).toHaveLength(1);
        expect(policies[0]?.policyname).toBe("community_isolation");
        expect(policies[0]?.cmd).toBe("ALL");
        expect(policies[0]?.qual).toContain("app.org_id");
        expect(policies[0]?.qual).toContain("app.community_id");
      }
    });

    it("keeps another organisation and another community from reading or writing a row", async () => {
      const first = await community();
      const other = await community();
      const sibling = { orgId: first.orgId, communityId: newId() };
      await sql`insert into platform.communities (id, organisation_id, slug, region) values (${sibling.communityId}, ${first.orgId}, ${`ce-x-${sibling.communityId.slice(-12)}`}, 'au')`;
      const requestId = await insertRequest(first, { isChild: true });
      await insertKey(first, requestId);

      for (const scope of [other, sibling]) {
        await asApp(sql, scope, async (tx) => {
          expect(await tx`select 1 from app.certificate_requests`).toHaveLength(0);
          expect(await tx`select 1 from app.certificate_request_keys`).toHaveLength(0);
          expect(
            await tx`delete from app.certificate_requests where id = ${requestId} returning 1`,
          ).toHaveLength(0);
          expect(
            await tx`update app.certificate_requests set status = 'REJECTED' where id = ${requestId} returning 1`,
          ).toHaveLength(0);
        });
        expect((await failureOf(() => insertRequest(first, {}, scope))).code).toBe("42501");
      }
      expect(await count(first, "certificate_requests")).toBe(1);
      expect(await count(first, "certificate_request_keys")).toBe(1);
    });
  });

  describe("the checks", () => {
    it.each([
      ["an unknown status", { status: "DONE" }, "certificate_requests_status"],
      ["an unknown delivery method", { delivery: "POST" }, "certificate_requests_delivery"],
      ["estimated days below 0", { days: -1 }, "certificate_requests_estimated_days"],
      ["estimated days above 365", { days: 366 }, "certificate_requests_estimated_days"],
      [
        "a reference in the wrong shape",
        { reference: "REQ-abc123" },
        "certificate_requests_reference_shape",
      ],
      ["a short reference", { reference: "REQ-ABC12" }, "certificate_requests_reference_shape"],
    ] satisfies [string, Req, string][])("refuses %s", async (_label, over, constraint) => {
      const scope = await community();
      const failure = await failureOf(() => insertRequest(scope, over));
      expect(failure.code).toBe("23514");
      expect(failure.constraint_name).toBe(constraint);
    });

    it("accepts the edges of each rule and every status and delivery method", async () => {
      const scope = await community();
      await insertRequest(scope, { days: 0 });
      await insertRequest(scope, { days: 365 });
      for (const status of ["PENDING", "PROCESSING", "CANCELLED", "REJECTED"]) {
        await insertRequest(scope, { status });
      }
      await insertRequest(scope, { delivery: "PICKUP" });
      await insertRequest(scope, { status: "COMPLETED", fileId: await file(scope) });
    });

    it("refuses COMPLETED with no file", async () => {
      const scope = await community();
      const failure = await failureOf(() => insertRequest(scope, { status: "COMPLETED" }));
      expect(failure.constraint_name).toBe("certificate_requests_completed_file");
    });

    it("keeps a reference unique within a community and lets another community reuse it", async () => {
      const scope = await community();
      await insertRequest(scope, { reference: "REQ-AAAAAA" });
      const clash = await failureOf(() => insertRequest(scope, { reference: "REQ-AAAAAA" }));
      expect(clash.code).toBe("23505");
      expect(clash.constraint_name).toBe("certificate_requests_reference_unique");
      await insertRequest(await community(), { reference: "REQ-AAAAAA" });
    });

    it("pins a child's row to child_details alone and an adult's to the two community-key columns", async () => {
      const scope = await community();
      const shape = "certificate_requests_child_shape";
      // A child's row with the community-key columns set, with or without child_details.
      for (const over of [
        { isChild: true, details: BLOB },
        { isChild: true, documentType: BLOB },
        { isChild: true, details: BLOB, documentType: BLOB },
        { isChild: true, childDetails: null },
      ] satisfies Req[]) {
        expect((await failureOf(() => insertRequest(scope, over))).constraint_name).toBe(shape);
      }
      // An adult's row with child_details set, or with a column missing.
      for (const over of [
        { childDetails: BLOB },
        { details: null },
        { documentType: null },
      ] satisfies Req[]) {
        expect((await failureOf(() => insertRequest(scope, over))).constraint_name).toBe(shape);
      }
      await insertRequest(scope, { isChild: true });
      await insertRequest(scope, {});
    });

    it("refuses a key row that names a request of another community", async () => {
      const scope = await community();
      const other = await community();
      const requestId = await insertRequest(other, { isChild: true });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`
            insert into app.certificate_request_keys
              (org_id, community_id, id, request_id, wrapped, key_version, parent_key_id)
            values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${requestId}, ${BLOB}, '1', ${newId()})
          `;
        }),
      );
      expect(failure.constraint_name).toBe("certificate_request_keys_request_fk");
    });

    it("allows one key per request, and deleting the request deletes its key", async () => {
      const scope = await community();
      const requestId = await insertRequest(scope, { isChild: true });
      await insertKey(scope, requestId);
      expect((await failureOf(() => insertKey(scope, requestId))).constraint_name).toBe(
        "certificate_request_keys_request_unique",
      );
      await asApp(sql, scope, async (tx) => {
        await tx`delete from app.certificate_requests where id = ${requestId}`;
      });
      expect(await count(scope, "certificate_request_keys")).toBe(0);
    });
  });

  describe("the foreign keys", () => {
    it("restricts deleting a person who has a request", async () => {
      const scope = await community();
      const contactId = await adult(scope);
      await insertRequest(scope, { contactId });
      const failure = await failureOf(() =>
        asRole(sql, "migrator", scope, async (tx) => {
          await tx`delete from app.persons where id = ${contactId}`;
        }),
      );
      expect(failure.code).toBe("23503");
      expect(failure.constraint_name).toBe("certificate_requests_contact_fk");
    });

    it("refuses a second request holding the same file", async () => {
      const scope = await community();
      const own = await file(scope);
      await insertRequest(scope, { status: "COMPLETED", fileId: own });
      const failure = await failureOf(() =>
        insertRequest(scope, { status: "COMPLETED", fileId: own }),
      );
      expect(failure.code).toBe("23505");
      expect(failure.constraint_name).toBe("certificate_requests_file_unique");
      // Requests with no file do not clash.
      await insertRequest(scope);
      await insertRequest(scope);
    });

    it("refuses a file of another community, and restricts deleting a file a request uses", async () => {
      const scope = await community();
      // Same organisation, another community: only the community column of the key tells them apart.
      const other = await community(scope.orgId);
      const foreign = await file(other);
      expect(
        (await failureOf(() => insertRequest(scope, { status: "COMPLETED", fileId: foreign })))
          .constraint_name,
      ).toBe("certificate_requests_file_fk");
      // Row level security hides the other community's file from the app role, which would refuse
      // the row on its own. The superuser sees every row, so this one proves the key itself.
      const contactId = await adult(scope);
      const bypassed = await failureOf(
        () => sql`
          insert into app.certificate_requests
            (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type,
             details, delivery_method, status, estimated_days, file_id, created_at, updated_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, 'REQ-XCOMMU', ${contactId},
            ${newId()}, false, ${BLOB}, ${BLOB}, 'EMAIL', 'COMPLETED', 5, ${foreign}, now(), now())
        `,
      );
      expect(bypassed.code).toBe("23503");
      expect(bypassed.constraint_name).toBe("certificate_requests_file_fk");
      const own = await file(scope);
      await insertRequest(scope, { status: "COMPLETED", fileId: own });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`delete from app.files where id = ${own}`;
        }),
      );
      expect(failure.code).toBe("23503");
    });
  });

  describe("what can be updated", () => {
    it("lets the app role change the status, estimated days, file and updated_at", async () => {
      const scope = await community();
      const fileId = await file(scope);
      const id = await insertRequest(scope);
      await asApp(sql, scope, async (tx) => {
        await tx`
          update app.certificate_requests
          set status = 'COMPLETED', estimated_days = 2, file_id = ${fileId}, updated_at = now()
          where id = ${id}
        `;
      });
    });

    it.each([
      ["is_child", "is_child = true"],
      ["contact_id", "contact_id = gen_random_uuid()"],
      ["user_id", "user_id = gen_random_uuid()"],
      ["document_type", "document_type = '\\x00'::bytea"],
      ["details", "details = '\\x00'::bytea"],
      ["child_details", "child_details = '\\x00'::bytea"],
      ["reference_no", "reference_no = 'REQ-ZZZZZZ'"],
      ["delivery_method", "delivery_method = 'PICKUP'"],
      ["created_at", "created_at = now()"],
    ])("refuses the app role updating %s (column grants)", async (_column, assignment) => {
      const scope = await community();
      const id = await insertRequest(scope);
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx.unsafe(`update app.certificate_requests set ${assignment} where id = $1`, [id]);
        }),
      );
      expect(failure.code).toBe("42501");
    });

    it("refuses the app role any update of a key", async () => {
      const scope = await community();
      const id = await insertRequest(scope, { isChild: true });
      await insertKey(scope, id);
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`update app.certificate_request_keys set key_version = '1' where request_id = ${id}`;
        }),
      );
      expect(failure.code).toBe("42501");
    });

    // A BEFORE UPDATE trigger runs before CHECK constraints are evaluated, so each sealed column
    // changed alone is refused by the trigger's own message, even where the child_shape CHECK
    // would also refuse the row (is_child, and child_details on a child). The message and the
    // absence of a constraint name tell the trigger from the CHECK.
    it.each([
      ["is_child", false, "is_child = true"],
      ["is_child", true, "is_child = false"],
      ["contact_id", false, "contact_id = '__OTHER__'"],
      ["user_id", false, "user_id = gen_random_uuid()"],
      ["document_type", false, "document_type = '\\x03'::bytea"],
      ["details", false, "details = '\\x04'::bytea"],
      ["child_details", true, "child_details = '\\x02'::bytea"],
    ])(
      "refuses the owner role changing %s alone (child: %s)",
      async (_column, onChild, assignment) => {
        const scope = await community();
        const id = await insertRequest(scope, { isChild: onChild });
        const other = await adult(scope);
        const failure = await failureOf(() =>
          asRole(sql, "migrator", scope, async (tx) => {
            await tx.unsafe(
              `update app.certificate_requests set ${assignment.replace("__OTHER__", other)} where id = $1`,
              [id],
            );
          }),
        );
        expect(failure.code).toBe("23514");
        expect(failure.message).toContain("keeps its requester, its flag and its sealed fields");
        expect(failure.constraint_name).toBeUndefined();
      },
    );

    it("lets the owner role change the columns staff may change", async () => {
      const scope = await community();
      const adultId = await insertRequest(scope);
      await asRole(sql, "migrator", scope, async (tx) => {
        await tx`update app.certificate_requests set status = 'PROCESSING' where id = ${adultId}`;
      });
    });
  });

  describe("the permission and the file purpose", () => {
    it("accepts certifications.manage in a custom role and refuses an unknown key", async () => {
      const scope = await community();
      const roleId = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key)
          values (${roleId}, ${scope.orgId}, ${scope.communityId}, ${`r_${roleId.slice(-8)}`})
        `;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'certifications.manage')
        `;
      });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`
            insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
            values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'certifications.view')
          `;
        }),
      );
      expect(failure.constraint_name).toBe("custom_role_permissions_permission");
    });

    it("pairs certificate_pdf with application/pdf and no image type", async () => {
      const scope = await community();
      await file(scope, "certificate_pdf", "application/pdf");
      const png = await failureOf(() => file(scope, "certificate_pdf", "image/png"));
      expect(png.constraint_name).toBe("files_purpose_content_type");
      // The other purposes are unchanged.
      await file(scope, "bulletin_pdf", "application/pdf");
      await file(scope, "community_logo", "image/png");
      await file(scope, "mobile_home_picture", "image/webp");
      expect(
        (await failureOf(() => file(scope, "mobile_home_picture", "application/pdf")))
          .constraint_name,
      ).toBe("files_purpose_content_type");
      expect(
        (await failureOf(() => file(scope, "certificate_scan", "application/pdf"))).constraint_name,
      ).toBe("files_purpose");
    });
  });

  describe("deleting a contact", () => {
    async function member(scope: Scope, userId: string, personId: string): Promise<void> {
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.organisation_members (org_id, user_id, source, created_at)
          values (${scope.orgId}, ${userId}, 'mobile_app', now())
          on conflict do nothing
        `;
        await tx`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${personId})
        `;
      });
    }

    async function seedRequests(scope: Scope, contactId: string) {
      const adultFile = await file(scope);
      const adultRequest = await insertRequest(scope, {
        contactId,
        status: "COMPLETED",
        fileId: adultFile,
      });
      const childRequest = await insertRequest(scope, { contactId, isChild: true });
      await insertKey(scope, childRequest);
      const noFile = await insertRequest(scope, { contactId });
      return { adultFile, adultRequest, childRequest, noFile };
    }

    it("self_delete_member removes the contact's requests and keys and leaves each PDF discarded", async () => {
      const scope = await community();
      const contactId = await adult(scope);
      const userId = newId();
      await member(scope, userId, contactId);
      const bystander = await adult(scope);
      const kept = await insertRequest(scope, { contactId: bystander, isChild: true });
      await insertKey(scope, kept);
      const keptFile = await file(scope);
      const seeded = await seedRequests(scope, contactId);

      await asApp(sql, scope, async (tx) => {
        await tx`select app.self_delete_member(${userId}::uuid)`;
      });

      expect(await count(scope, "certificate_requests")).toBe(1);
      expect(await count(scope, "certificate_request_keys")).toBe(1);
      expect(await fileStatus(scope, seeded.adultFile)).toBe("discarded");
      // Another person's request, and a file nothing was deleted for, are untouched.
      expect(await fileStatus(scope, keptFile)).toBe("ready");
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ id: string }[]>`select id from app.certificate_requests`;
        expect(rows.map((r) => r.id)).toEqual([kept]);
      });
    });

    it("purge_deleted_persons removes the contact's requests and keys and leaves each PDF discarded", async () => {
      const scope = await community();
      const contactId = await adult(scope);
      const bystander = await adult(scope);
      const kept = await insertRequest(scope, { contactId: bystander });
      const seeded = await seedRequests(scope, contactId);
      // The back-dated time is set as the migration tests do: the user triggers are off for the one update.
      await sql.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id = ${contactId}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });

      const purged = await asApp(sql, scope, async (tx) => {
        return tx<{ purge_deleted_persons: string }[]>`select * from app.purge_deleted_persons(50)`;
      });
      expect(purged.map((r) => r.purge_deleted_persons)).toEqual([contactId]);

      expect(await count(scope, "certificate_requests")).toBe(1);
      expect(await count(scope, "certificate_request_keys")).toBe(0);
      expect(await fileStatus(scope, seeded.adultFile)).toBe("discarded");
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ id: string }[]>`select id from app.certificate_requests`;
        expect(rows.map((r) => r.id)).toEqual([kept]);
      });
    });

    it("leaves purge_deleted_households alone", async () => {
      const text = readFileSync(path.join(DRIZZLE, "0056_certifications.sql"), "utf8");
      expect(text).not.toContain("purge_deleted_households");
    });

    it("keeps the functions' owner, search path and grants", async () => {
      const rows = await sql<
        {
          proname: string;
          owner: string;
          definer: boolean;
          config: string[] | null;
          app: boolean;
          pub: boolean;
        }[]
      >`
        select p.proname, r.rolname as owner, p.prosecdef as definer, p.proconfig as config,
          has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname in ('self_delete_member', 'purge_deleted_persons')
        order by p.proname
      `;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.owner, row.proname).toBe("migrator");
        expect(row.definer, row.proname).toBe(true);
        expect(row.config, row.proname).toEqual(["search_path=pg_catalog, app"]);
        expect(row.app, row.proname).toBe(true);
        expect(row.pub, row.proname).toBe(false);
      }
    });
  });

  it("is expand only and ends with a recovery note", () => {
    const text = readFileSync(path.join(DRIZZLE, "0056_certifications.sql"), "utf8");
    expect(text).not.toMatch(/DROP TABLE|DROP COLUMN/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
