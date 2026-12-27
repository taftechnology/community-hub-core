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

describe("volunteers and a deleted contact, migration 0073", () => {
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

  async function check(scope: Scope, volunteerId: string): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.volunteer_checks
          (org_id, community_id, id, volunteer_id, kind, state, number, checked_person, result,
           checked_on, expires_on, recorded_by, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${volunteerId}, 'blue_card', 'QLD',
          ${BLOB}, ${BLOB}, 'cleared', '2027-01-10', '2030-01-10', ${newId()}, now())
      `;
    });
    return id;
  }

  async function document(scope: Scope, volunteerId: string): Promise<string> {
    const fileId = await file(scope);
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.volunteer_documents
          (org_id, community_id, id, volunteer_id, file_id, name, created_by, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${volunteerId}, ${fileId},
          ${BLOB}, ${newId()}, now())
      `;
    });
    return fileId;
  }

  /** One volunteer with a check or without, with a document, everything filled in. */
  async function served(scope: Scope, checked: boolean, personId?: string) {
    const person = personId ?? (await adult(scope));
    const id = await volunteer(scope, { personId: person, status: "approved", works: true });
    await asApp(sql, scope, async (tx) => {
      await tx`
        update app.volunteers
        set status_changed_at = '2027-01-11T00:00:00Z', status_changed_by = ${newId()},
            identity_checked_at = now(), identity_checked_by = ${newId()}
        where id = ${id}
      `;
    });
    const checkId = checked ? await check(scope, id) : null;
    return { person, id, checkId, fileId: await document(scope, id) };
  }

  const rowOf = async (id: string) =>
    (await sql`select * from app.volunteers where id = ${id}`)[0] ?? null;
  const fileStatus = async (id: string) =>
    (await sql<{ status: string }[]>`select status from app.files where id = ${id}`)[0]?.status;
  const documentsOf = async (id: string) =>
    (await sql`select 1 from app.volunteer_documents where volunteer_id = ${id}`).length;
  const checksOf = async (id: string) => [
    ...(await sql`select * from app.volunteer_checks where volunteer_id = ${id}`),
  ];

  async function hide(...ids: string[]): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id in ${tx(ids)}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }

  const purge = (scope: Scope) =>
    asApp(sql, scope, (tx) => tx`select app.purge_deleted_persons(50)`);

  async function closeAccount(scope: Scope, personId: string): Promise<void> {
    const userId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${scope.orgId}, ${userId}, 'mobile_app', now())
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${personId})
      `;
      await tx`select app.self_delete_member(${userId}::uuid)`;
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

  /** What is left of a volunteer with a check once the contact is erased. */
  async function expectKept(
    scope: Scope,
    before: { id: string; fileId: string },
    checks: unknown[],
    row: Record<string, unknown>,
  ): Promise<void> {
    const after = await rowOf(before.id);
    expect(after).toMatchObject({
      person_id: null,
      birth_date: null,
      details: null,
      identity_checked_at: null,
      identity_checked_by: null,
      status: "archived",
      status_changed_by: null,
      works_with_children: true,
      version: (row["version"] as number) + 1,
    });
    expect(after?.["role_title"]).toEqual(row["role_title"]);
    expect(after?.["ministry_areas"]).toEqual(row["ministry_areas"]);
    expect(after?.["created_at"]).toEqual(row["created_at"]);
    expect(after?.["status_changed_at"]).not.toEqual(row["status_changed_at"]);
    expect(await checksOf(before.id)).toEqual(checks);
    expect(await documentsOf(before.id)).toBe(0);
    expect(await fileStatus(before.fileId)).toBe("discarded");
    expect((await rowOf(before.id))?.["org_id"]).toBe(scope.orgId);
  }

  async function expectGone(before: { id: string; fileId: string }): Promise<void> {
    expect(await rowOf(before.id)).toBeNull();
    expect(await documentsOf(before.id)).toBe(0);
    expect(await fileStatus(before.fileId)).toBe("discarded");
  }

  const persons = async (ids: string[]) =>
    (await sql`select 1 from app.persons where id in ${sql(ids)}`).length;

  describe.each([
    [
      "staff delete, swept after 720 hours",
      async (scope: Scope, ids: string[]) => {
        await hide(...ids);
        await purge(scope);
      },
    ],
    [
      "the parishioner closing their account",
      async (scope: Scope, ids: string[]) => {
        for (const id of ids) {
          await closeAccount(scope, id);
        }
      },
    ],
  ])("%s", (_name, erase) => {
    it("keeps a checked volunteer's record and nothing else of the contact", async () => {
      const scope = await community();
      const checked = await served(scope, true);
      const row = (await rowOf(checked.id))!;
      const checks = await checksOf(checked.id);
      await erase(scope, [checked.person]);
      expect(await persons([checked.person])).toBe(0);
      await expectKept(scope, checked, checks, row);
    });

    it("deletes a volunteer with no check, and discards their documents", async () => {
      const scope = await community();
      const unchecked = await served(scope, false);
      await erase(scope, [unchecked.person]);
      expect(await persons([unchecked.person])).toBe(0);
      await expectGone(unchecked);
    });

    it("leaves the other volunteers of this and another community untouched", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const mine = await served(scope, false);
      const others = [await served(scope, false), await served(scope, true)];
      const theirs = [await served(sibling, false), await served(sibling, true)];
      const rows = async () =>
        Promise.all(
          [...others, ...theirs].map(async (v) => [
            await rowOf(v.id),
            await checksOf(v.id),
            await documentsOf(v.id),
            await fileStatus(v.fileId),
          ]),
        );
      const before = await rows();
      await erase(scope, [mine.person]);
      expect(await rows()).toEqual(before);
    });
  });

  it("sweeps a batch holding both kinds in one call", async () => {
    const scope = await community();
    const checked = await served(scope, true);
    const unchecked = await served(scope, false);
    const row = (await rowOf(checked.id))!;
    const checks = await checksOf(checked.id);
    await hide(checked.person, unchecked.person);
    await purge(scope);
    expect(await persons([checked.person, unchecked.person])).toBe(0);
    await expectKept(scope, checked, checks, row);
    await expectGone(unchecked);
  });

  it("does not bump an archived volunteer's status date again", async () => {
    const scope = await community();
    const checked = await served(scope, true);
    await asApp(sql, scope, async (tx) => {
      await tx`update app.volunteers set status = 'archived' where id = ${checked.id}`;
    });
    const row = (await rowOf(checked.id))!;
    await hide(checked.person);
    await purge(scope);
    expect(await rowOf(checked.id)).toMatchObject({
      status_changed_at: row["status_changed_at"],
      status_changed_by: row["status_changed_by"],
    });
  });
});
