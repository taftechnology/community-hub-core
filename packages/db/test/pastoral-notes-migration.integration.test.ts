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
type Owner = { household?: string | null; person?: string | null };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const SEALED = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

async function asApp<T>(sql: Sql, scope: Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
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

describe("pastoral notes migration 0080", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`pn-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`pn-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  async function household(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
    });
    return id;
  }

  async function adult(
    scope: Scope,
    family: { household?: string; addedBy?: string } = {},
  ): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name,
           household_id, added_by_person_id)
        values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic',
          'Adult', ${family.household ?? null}, ${family.addedBy ?? null})
      `;
    });
    return id;
  }

  async function note(scope: Scope, owner: Owner): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.pastoral_notes
          (id, org_id, community_id, household_id, person_id, version, author_user_id, body,
           created_at, updated_at)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${owner.household ?? null},
          ${owner.person ?? null}, 1, ${newId()}, ${SEALED}, now(), now())
      `;
    });
    return id;
  }

  const held = async (...ids: string[]) =>
    (
      await sql<
        { id: string }[]
      >`select id::text as id from app.pastoral_notes where id in ${sql(ids)}`
    )
      .map((row) => row.id)
      .sort();

  async function hide(table: "persons" | "households", id: string, hours = 800): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
      await tx`
        update ${tx(`app.${table}`)}
        set deleted_at = now() - (${hours} * interval '1 hour'), deleted_by = ${newId()}
        where id = ${id}
      `;
      await tx.unsafe(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
    });
  }

  const purgePersons = (scope: Scope) =>
    asApp(sql, scope, (tx) => tx`select app.purge_deleted_persons(50)`);
  const purgeHouseholds = (scope: Scope) =>
    asApp(sql, scope, (tx) => tx`select app.purge_deleted_households(50)`);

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

  it("has RLS and FORCE RLS", async () => {
    const [row] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity from pg_class
      where oid = 'app.pastoral_notes'::regclass
    `;
    expect(row).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("shows a community only its own notes", async () => {
    const scope = await community();
    const sibling = await community(scope.orgId);
    await note(scope, { household: await household(scope) });
    const rows = await asApp(sql, sibling, (tx) => tx`select id from app.pastoral_notes`);
    expect(rows).toHaveLength(0);
  });

  it("refuses a note with no owner or with two", async () => {
    const scope = await community();
    const family = await household(scope);
    const person = await adult(scope);
    for (const owner of [{}, { household: family, person }]) {
      const failure = await failureOf(() => note(scope, owner));
      expect(failure).toMatchObject({ code: "23514", constraint_name: "pastoral_notes_owner_one" });
    }
  });

  it("refuses a family or a contact of another community", async () => {
    const scope = await community();
    const sibling = await community(scope.orgId);
    const family = await household(sibling);
    const person = await adult(sibling);
    expect(await failureOf(() => note(scope, { household: family }))).toMatchObject({
      code: "23503",
      constraint_name: "pastoral_notes_household_fk",
    });
    expect(await failureOf(() => note(scope, { person }))).toMatchObject({
      code: "23503",
      constraint_name: "pastoral_notes_person_fk",
    });
  });

  it("lets app change only the text, the version and the time of the change, and delete", async () => {
    const scope = await community();
    const id = await note(scope, { person: await adult(scope) });
    await asApp(sql, scope, async (tx) => {
      await tx`update app.pastoral_notes set body = ${SEALED}, version = 2, updated_at = now() where id = ${id}`;
    });
    for (const column of [
      "org_id",
      "community_id",
      "id",
      "household_id",
      "person_id",
      "author_user_id",
      "created_at",
    ]) {
      const failure = await failureOf(() =>
        asApp(sql, scope, (tx) =>
          tx.unsafe(`update app.pastoral_notes set ${column} = ${column} where id = '${id}'`),
        ),
      );
      expect(failure.code, column).toBe("42501");
    }
    await asApp(sql, scope, async (tx) => {
      await tx`delete from app.pastoral_notes where id = ${id}`;
    });
    expect(await held(id)).toEqual([]);
  });

  it("lets a custom role hold people.pastoral_notes", async () => {
    const [row] = await sql<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint
      where conname = 'custom_role_permissions_permission'
    `;
    expect(row?.def).toContain("people.pastoral_notes");
    expect(row?.def).toContain("commerce.manage");
  });

  it("purge_deleted_persons removes the contact's notes and no family's or other contact's", async () => {
    const scope = await community();
    const family = await household(scope);
    const gone = await adult(scope, { household: family });
    const theirs = await note(scope, { person: gone });
    const others = [
      await note(scope, { household: family }),
      await note(scope, { person: await adult(scope) }),
    ];
    await hide("persons", gone);
    await purgePersons(scope);
    expect(await held(theirs, ...others)).toEqual([...others].sort());
  });

  it("purge_deleted_households removes the family's notes, and leaves its members' and other families'", async () => {
    const scope = await community();
    const gone = await household(scope);
    const member = await adult(scope, { household: gone });
    const theirs = await note(scope, { household: gone });
    const others = [
      await note(scope, { person: member }),
      await note(scope, { household: await household(scope) }),
    ];
    await hide("households", gone);
    await purgeHouseholds(scope);
    expect(await held(theirs, ...others)).toEqual([...others].sort());
  });

  it("keeps the notes of a family or contact hidden less than 720 hours, so restoring brings them back", async () => {
    const scope = await community();
    const family = await household(scope);
    const person = await adult(scope);
    const notes = [await note(scope, { household: family }), await note(scope, { person })];
    await hide("households", family, 700);
    await hide("persons", person, 700);
    await purgeHouseholds(scope);
    await purgePersons(scope);
    expect(await held(...notes)).toEqual([...notes].sort());
  });

  it("lets the last member of a family with notes close their account, and erases every note", async () => {
    const scope = await community();
    const family = await household(scope);
    const caller = await adult(scope, { household: family });
    const notes = [await note(scope, { household: family }), await note(scope, { person: caller })];
    const other = await note(scope, { household: await household(scope) });
    await closeAccount(scope, caller);
    expect(await held(...notes, other)).toEqual([other]);
    const families = await sql`select 1 from app.households where id = ${family}`;
    expect(families).toHaveLength(0);
  });

  it("closing an account removes the notes of those who go, and keeps the family's while a member stays", async () => {
    const scope = await community();
    const family = await household(scope);
    const caller = await adult(scope, { household: family });
    const added = await adult(scope, { household: family, addedBy: caller });
    const partner = await adult(scope, { household: family });
    const gone = [await note(scope, { person: caller }), await note(scope, { person: added })];
    const stays = [
      await note(scope, { household: family }),
      await note(scope, { person: partner }),
    ];
    await closeAccount(scope, caller);
    expect(await held(...gone, ...stays)).toEqual([...stays].sort());
  });
});
