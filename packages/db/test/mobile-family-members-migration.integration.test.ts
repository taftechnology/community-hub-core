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
const MIGRATION = "0058_mobile_family_members.sql";
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// A synthetic sealed value: the version byte, the household key id in bytes 1-16, then filler
// (packages/crypto/src/envelope.ts). The trigger reads only that header, so these tests need no
// encryption. `mark` makes two values under one key differ.
function sealedUnder(keyId: string, mark: number): Buffer {
  return Buffer.concat([
    Buffer.from([0x01]),
    Buffer.from(keyId.replaceAll("-", ""), "hex"),
    Buffer.alloc(12, mark),
    Buffer.alloc(32, mark),
  ]);
}

// Statements as the app role under one scope, in one transaction, as the service runs them. The
// definer function is called this way too, so its owner's rights are the only ones it has.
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

async function messageOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("the call was expected to be refused");
}

type Family = { id: string; keyId: string };

type PersonOver = Partial<{
  householdId: string | null;
  addedBy: string | null;
  source: string;
  userId: string;
}>;

describe("mobile family members migration 0058", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`mf-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`mf-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function family(scope: Scope): Promise<Family> {
    const id = newId();
    const keyId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
      await tx`
        insert into app.household_keys (id, org_id, community_id, household_id, wrapped, key_version, parent_key_id)
        values (${keyId}, ${scope.orgId}, ${scope.communityId}, ${id}, ${BLOB}, '1', ${newId()})
      `;
    });
    return { id, keyId };
  }

  async function adult(scope: Scope, over: PersonOver = {}): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name, source, added_by_person_id)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${over.householdId ?? null}, 1, false,
          'declared_adult', 'Synthetic', 'Adult', ${over.source ?? "manual"}, ${over.addedBy ?? null})
      `;
    });
    return id;
  }

  // A child known by year of birth, with every column sealed under the family's key.
  async function child(
    scope: Scope,
    home: Family,
    over: PersonOver & { relationship?: boolean } = {},
  ): Promise<string> {
    const id = newId();
    const k = home.keyId;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted,
           family_name_restricted, birth_year, relationship, source, added_by_person_id)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${home.id}, 1, true, 'birth_year',
          ${sealedUnder(k, 1)}, ${sealedUnder(k, 2)}, ${sealedUnder(k, 3)}, ${over.relationship === false ? null : sealedUnder(k, 4)},
          ${over.source ?? "mobile_app_family"}, ${over.addedBy ?? null})
      `;
    });
    return id;
  }

  async function guardianLink(
    scope: Scope,
    home: Family,
    guardian: string,
    childId: string,
  ): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${home.id}, ${guardian}, ${childId}, true, false, true, true)
      `;
    });
  }

  async function signIn(scope: Scope, userId: string, personId: string): Promise<void> {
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

  async function hide(scope: Scope, personId: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${personId}`;
    });
  }

  async function exists(scope: Scope, personId: string): Promise<boolean> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<
        { n: number }[]
      >`select count(*)::int as n from app.persons where id = ${personId}`;
      return rows[0]?.n === 1;
    });
  }

  async function count(scope: Scope, table: string, where: string, value: string) {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(
        `select count(*)::int as n from app.${table} where ${where} = $1`,
        [value],
      );
      return (rows[0] as { n: number }).n;
    });
  }

  async function selfDelete(scope: Scope, userId: string): Promise<boolean> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<{ r: boolean }[]>`select app.self_delete_member(${userId}::uuid) as r`;
      return rows[0]?.r === true;
    });
  }

  // The caller: an adult of the family with a sign-in.
  async function caller(scope: Scope, home: Family | null) {
    const personId = await adult(scope, { householdId: home?.id ?? null });
    const userId = newId();
    await signIn(scope, userId, personId);
    return { personId, userId };
  }

  async function seedDependents(scope: Scope, personId: string, userId: string) {
    await asApp(sql, scope, async (tx) => {
      const groupId = newId();
      await tx`
        insert into app.groups (org_id, community_id, id, name, name_key, kind, status, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${groupId}, 'Synthetic group', ${`g-${groupId}`}, 'group', 'active', now(), now())
      `;
      await tx`
        insert into app.group_members (org_id, community_id, group_id, person_id, role, added_at)
        values (${scope.orgId}, ${scope.communityId}, ${groupId}, ${personId}, 'member', now())
      `;
      const tagId = newId();
      await tx`insert into app.person_tags (id, org_id, community_id, label) values (${tagId}, ${scope.orgId}, ${scope.communityId}, ${`t-${tagId.slice(-12)}`})`;
      await tx`insert into app.person_tag_links (org_id, community_id, person_id, tag_id) values (${scope.orgId}, ${scope.communityId}, ${personId}, ${tagId})`;
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 'created', now())
      `;
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, version, event_type, event_date)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 1, ${Buffer.from("x")}, ${Buffer.from("y")})
      `;
      const eventId = newId();
      await tx`
        insert into app.events (org_id, community_id, id, title, status, author_user_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${eventId}, 'Synthetic event', 'draft', ${userId}, now(), now())
      `;
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at, source)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${personId}, 'attending', ${userId}, now(), 'staff')
      `;
      const formId = newId();
      const versionId = newId();
      await tx`
        insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${formId}, ${`f-${formId.slice(-12)}`}, 'Synthetic form', 'active', ${userId}, now(), now())
      `;
      await tx`
        insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${versionId}, ${formId}, 1, 'published', '{}'::jsonb, '{}'::jsonb, now())
      `;
      await tx`
        insert into app.form_submissions (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at, person_id, answers)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${formId}, ${versionId}, ${`R${formId.slice(-12)}`}, ${newId()}, false, now(), ${personId}, ${Buffer.from("a")})
      `;
      // A certificate request with its PDF, for the same person.
      const fileId = newId();
      await tx`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'certificate_pdf', 'application/pdf', 10, 'ready', 'etag', ${`k/${fileId}`}, ${newId()}, now(), now())
      `;
      await tx`
        insert into app.certificate_requests
          (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type, details, child_details,
           delivery_method, status, estimated_days, file_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()},
          ${`REQ-${personId.replaceAll("-", "").slice(-6).toUpperCase()}`}, ${personId}, ${newId()}, false, ${BLOB}, ${BLOB}, null,
          'EMAIL', 'COMPLETED', 5, ${fileId}, now(), now())
      `;
    });
  }

  async function dependents(scope: Scope, personId: string): Promise<number> {
    const tables: [string, string][] = [
      ["group_members", "person_id"],
      ["person_tag_links", "person_id"],
      ["person_activity", "person_id"],
      ["life_events", "person_id"],
      ["event_rsvps", "person_id"],
      ["form_submissions", "person_id"],
      ["certificate_requests", "contact_id"],
    ];
    let total = 0;
    for (const [table, column] of tables) {
      total += await count(scope, table, column, personId);
    }
    return total;
  }

  async function discardedFiles(scope: Scope): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<
        { n: number }[]
      >`select count(*)::int as n from app.files where status = 'discarded'`;
      return rows[0]?.n ?? 0;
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

  describe("the checks", () => {
    async function insertChild(
      scope: Scope,
      home: Family,
      over: {
        isMinor?: boolean;
        basis: string;
        birthYear: Buffer | null;
        dob?: Buffer | null;
        birthdayMd?: number | null;
      },
    ) {
      const isMinor = over.isMinor ?? true;
      const k = home.keyId;
      await asApp(sql, scope, async (tx) => {
        if (isMinor) {
          await tx`
            insert into app.persons
              (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted,
               family_name_restricted, birth_year, date_of_birth, birthday_md)
            values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${home.id}, 1, true, ${over.basis},
              ${sealedUnder(k, 1)}, ${sealedUnder(k, 2)}, ${over.birthYear}, ${over.dob ?? null}, ${over.birthdayMd ?? null})
          `;
        } else {
          await tx`
            insert into app.persons
              (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name, birth_year)
            values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${home.id}, 1, false, ${over.basis},
              'Synthetic', 'Adult', ${over.birthYear})
          `;
        }
      });
    }

    it("accepts a child known by year, with the basis birth_year and no date", async () => {
      const scope = await community();
      const home = await family(scope);
      await expect(
        insertChild(scope, home, { basis: "birth_year", birthYear: sealedUnder(home.keyId, 9) }),
      ).resolves.toBeUndefined();
    });

    it("refuses birth_year on a row whose is_minor is false", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, {
          isMinor: false,
          basis: "birth_year",
          birthYear: sealedUnder(home.keyId, 9),
        }),
      );
      expect(failure.code).toBe("23514");
      expect(failure.constraint_name).toBe("persons_age_basis_birth_year");
    });

    it("refuses the basis birth_year without the column", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, { basis: "birth_year", birthYear: null }),
      );
      expect(failure.code).toBe("23514");
      expect(failure.constraint_name).toBe("persons_age_basis_birth_year");
    });

    it("refuses the column without the basis", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, { basis: "unknown", birthYear: sealedUnder(home.keyId, 9) }),
      );
      expect(failure.code).toBe("23514");
      expect(failure.constraint_name).toBe("persons_age_basis_birth_year");
    });

    it("refuses birth_year together with a date of birth", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, {
          basis: "date_of_birth",
          birthYear: sealedUnder(home.keyId, 9),
          dob: sealedUnder(home.keyId, 8),
          birthdayMd: 505,
        }),
      );
      expect(failure.code).toBe("23514");
      expect(failure.constraint_name).toBe("persons_age_basis_birth_year");
      // The other way round: the basis says year, a date is there too.
      const second = await failureOf(() =>
        insertChild(scope, home, {
          basis: "birth_year",
          birthYear: sealedUnder(home.keyId, 9),
          dob: sealedUnder(home.keyId, 8),
          birthdayMd: 505,
        }),
      );
      expect(second.code).toBe("23514");
    });

    it("keeps the date and birthday checks: a year has no birthday", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, {
          basis: "birth_year",
          birthYear: sealedUnder(home.keyId, 9),
          birthdayMd: 505,
        }),
      );
      expect(failure.constraint_name).toBe("persons_birthday_pair");
    });

    it("still refuses an unknown basis", async () => {
      const scope = await community();
      const home = await family(scope);
      const failure = await failureOf(() =>
        insertChild(scope, home, { basis: "guess", birthYear: null }),
      );
      expect(failure.constraint_name).toBe("persons_age_basis");
    });
  });

  describe("what the app role may write", () => {
    it("cannot update added_by_person_id, and can update birth_year and relationship", async () => {
      const scope = await community();
      const home = await family(scope);
      const who = await adult(scope, { householdId: home.id });
      const kid = await child(scope, home, { addedBy: who });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`update app.persons set added_by_person_id = null where id = ${kid}`;
        }),
      );
      expect(failure.code).toBe("42501");
      await asApp(sql, scope, async (tx) => {
        await tx`update app.persons set birth_year = ${sealedUnder(home.keyId, 20)}, relationship = ${sealedUnder(home.keyId, 21)} where id = ${kid}`;
      });
    });

    it("keeps the new columns inside the tenant policy", async () => {
      const scope = await community();
      const other = await community();
      const home = await family(scope);
      const kid = await child(scope, home);
      expect(await exists(other, kid)).toBe(false);
    });
  });

  describe("the child's move: persons_before_update", () => {
    async function twoFamilies() {
      const scope = await community();
      const a = await family(scope);
      const b = await family(scope);
      const kid = await child(scope, a);
      return { scope, a, b, kid };
    }

    // Every sealed column the child holds, under the target family's key, as a move writes them.
    function resealed(key: string, mark: number): Record<string, Buffer> {
      return {
        given_name_restricted: sealedUnder(key, mark),
        family_name_restricted: sealedUnder(key, mark + 1),
        birth_year: sealedUnder(key, mark + 2),
        relationship: sealedUnder(key, mark + 3),
      };
    }

    async function move(
      scope: Scope,
      kid: string,
      target: string,
      values: Record<string, Buffer | null>,
    ) {
      const columns = Object.keys(values);
      const text = `update app.persons set household_id = $1::uuid, ${columns
        .map((column, i) => `${column} = $${i + 2}`)
        .join(", ")} where id = $${columns.length + 2}::uuid`;
      await asApp(sql, scope, (tx) =>
        tx.unsafe(text, [target, ...columns.map((c) => values[c] ?? null), kid]),
      );
    }

    async function householdOf(scope: Scope, kid: string): Promise<string> {
      return asApp(sql, scope, async (tx) => {
        const rows = await tx<
          { h: string }[]
        >`select household_id::text as h from app.persons where id = ${kid}`;
        return rows[0]?.h ?? "";
      });
    }

    it("accepts a move that re-seals both new columns under the new key", async () => {
      const { scope, b, kid } = await twoFamilies();
      await move(scope, kid, b.id, resealed(b.keyId, 30));
      expect(await householdOf(scope, kid)).toBe(b.id);
    });

    it("refuses a move that leaves birth_year with its old bytes", async () => {
      const { scope, a, b, kid } = await twoFamilies();
      await expect(
        move(scope, kid, b.id, { ...resealed(b.keyId, 40), birth_year: sealedUnder(a.keyId, 3) }),
      ).rejects.toThrow(/minor move: column not re-sealed/);
      expect(await householdOf(scope, kid)).toBe(a.id);
    });

    it("refuses a move that leaves relationship with its old bytes", async () => {
      const { scope, a, b, kid } = await twoFamilies();
      await expect(
        move(scope, kid, b.id, { ...resealed(b.keyId, 50), relationship: sealedUnder(a.keyId, 4) }),
      ).rejects.toThrow(/minor move: column not re-sealed/);
      expect(await householdOf(scope, kid)).toBe(a.id);
    });

    it("refuses a move that re-seals birth_year under the old family's key", async () => {
      const { scope, a, b, kid } = await twoFamilies();
      await expect(
        move(scope, kid, b.id, { ...resealed(b.keyId, 60), birth_year: sealedUnder(a.keyId, 61) }),
      ).rejects.toThrow(/minor move: wrong household key/);
      expect(await householdOf(scope, kid)).toBe(a.id);
    });

    it("refuses a move that re-seals relationship under the old family's key", async () => {
      const { scope, a, b, kid } = await twoFamilies();
      await expect(
        move(scope, kid, b.id, {
          ...resealed(b.keyId, 70),
          relationship: sealedUnder(a.keyId, 71),
        }),
      ).rejects.toThrow(/minor move: wrong household key/);
      expect(await householdOf(scope, kid)).toBe(a.id);
    });

    it("moves a child that holds no relationship with only the year re-sealed", async () => {
      const scope = await community();
      const a = await family(scope);
      const b = await family(scope);
      const kid = await child(scope, a, { relationship: false });
      const { relationship: _unused, ...values } = resealed(b.keyId, 80);
      void _unused;
      await move(scope, kid, b.id, values);
      expect(await householdOf(scope, kid)).toBe(b.id);
    });

    it("keeps the other rules of the trigger: a plain household change is still refused", async () => {
      const { scope, b, kid } = await twoFamilies();
      await expect(
        asApp(sql, scope, async (tx) => {
          await tx`update app.persons set household_id = ${b.id} where id = ${kid}`;
        }),
      ).rejects.toThrow(/cannot change household of a minor/);
    });

    it("keeps the function's owner, search path and grants", async () => {
      const rows = await sql<
        { owner: string; definer: boolean; config: string[] | null; app: boolean; pub: boolean }[]
      >`
        select r.rolname as owner, p.prosecdef as definer, p.proconfig as config,
          has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname = 'persons_before_update'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.owner).toBe("migrator");
      expect(rows[0]?.definer).toBe(false);
      expect(rows[0]?.config).toEqual(["search_path=pg_catalog, app"]);
      expect(rows[0]?.app).toBe(true);
      expect(rows[0]?.pub).toBe(false);
    });
  });

  describe("app.self_delete_member and the family members the parishioner added", () => {
    it("deletes an app-added child with no other guardian, with everything attached", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      await seedDependents(scope, kid, me.userId);
      expect(await dependents(scope, kid)).toBeGreaterThan(0);

      expect(await selfDelete(scope, me.userId)).toBe(false);

      expect(await exists(scope, me.personId)).toBe(false);
      expect(await exists(scope, kid)).toBe(false);
      expect(await dependents(scope, kid)).toBe(0);
      expect(await count(scope, "guardian_links", "child_person_id", kid)).toBe(0);
      // The family is empty now, so it goes with its key.
      expect(await count(scope, "households", "id", home.id)).toBe(0);
      expect(await count(scope, "household_keys", "household_id", home.id)).toBe(0);
    });

    it("deletes the same child when staff have hidden it", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      await hide(scope, kid);

      await selfDelete(scope, me.userId);

      expect(await exists(scope, kid)).toBe(false);
      expect(await exists(scope, me.personId)).toBe(false);
    });

    it("deletes an app-added adult with no sign-in, and everything attached", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const spouse = await adult(scope, {
        householdId: home.id,
        addedBy: me.personId,
        source: "mobile_app_family",
      });
      await seedDependents(scope, spouse, me.userId);

      await selfDelete(scope, me.userId);

      expect(await exists(scope, spouse)).toBe(false);
      expect(await dependents(scope, spouse)).toBe(0);
    });

    it("keeps an app-added child that another visible guardian also guards, and removes only the caller's link", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const other = await adult(scope, { householdId: home.id });
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      await guardianLink(scope, home, other, kid);

      await selfDelete(scope, me.userId);

      expect(await exists(scope, kid)).toBe(true);
      expect(await exists(scope, other)).toBe(true);
      expect(await count(scope, "guardian_links", "child_person_id", kid)).toBe(1);
      expect(await count(scope, "guardian_links", "guardian_person_id", me.personId)).toBe(0);
    });

    it("keeps an adult the parishioner added who has a sign-in of their own", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const spouse = await adult(scope, { householdId: home.id, addedBy: me.personId });
      await signIn(scope, newId(), spouse);

      await selfDelete(scope, me.userId);

      expect(await exists(scope, spouse)).toBe(true);
    });

    it("keeps an adult the parishioner added who is a guardian", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const parent = await adult(scope, { householdId: home.id, addedBy: me.personId });
      const staffChild = await child(scope, home, { source: "manual" });
      await guardianLink(scope, home, parent, staffChild);

      await selfDelete(scope, me.userId);

      expect(await exists(scope, parent)).toBe(true);
      expect(await exists(scope, staffChild)).toBe(true);
    });

    it("keeps an adult the parishioner added who now lives in another family", async () => {
      const scope = await community();
      const home = await family(scope);
      const elsewhere = await family(scope);
      const me = await caller(scope, home);
      const moved = await adult(scope, { householdId: elsewhere.id, addedBy: me.personId });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, moved)).toBe(true);
    });

    it("keeps an adult the parishioner added who has been taken out of every family", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const removed = await adult(scope, { householdId: null, addedBy: me.personId });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, removed)).toBe(true);
    });

    it("keeps a person added by someone else, even with the same source", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const sibling = await adult(scope, { householdId: home.id });
      const theirs = await adult(scope, {
        householdId: home.id,
        addedBy: sibling,
        source: "mobile_app_family",
      });
      const theirKid = await child(scope, home, { addedBy: sibling });
      await guardianLink(scope, home, me.personId, theirKid);
      await guardianLink(scope, home, sibling, theirKid);
      const staffAdded = await adult(scope, {
        householdId: home.id,
        addedBy: null,
        source: "mobile_app_family",
      });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, theirs)).toBe(true);
      expect(await exists(scope, theirKid)).toBe(true);
      expect(await exists(scope, staffAdded)).toBe(true);
    });

    it("refuses with sole_guardian for a child staff added, and deletes nothing", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const staffChild = await child(scope, home, { source: "manual", addedBy: null });
      await guardianLink(scope, home, me.personId, staffChild);
      // An app-added child and adult of the same parishioner: all or nothing.
      const mine = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, mine);
      const spouse = await adult(scope, { householdId: home.id, addedBy: me.personId });

      expect(await messageOf(() => selfDelete(scope, me.userId))).toContain("sole_guardian");

      expect(await exists(scope, me.personId)).toBe(true);
      expect(await exists(scope, staffChild)).toBe(true);
      expect(await exists(scope, mine)).toBe(true);
      expect(await exists(scope, spouse)).toBe(true);
    });

    it("refuses with sole_guardian for a child someone else added, when the caller is its only guardian", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const other = await adult(scope, { householdId: home.id });
      const theirKid = await child(scope, home, { addedBy: other });
      await guardianLink(scope, home, me.personId, theirKid);

      expect(await messageOf(() => selfDelete(scope, me.userId))).toContain("sole_guardian");
      expect(await exists(scope, theirKid)).toBe(true);
    });

    it("removes the tags, activity, life events, groups, RSVPs, form submissions, requests and PDF of the people it deletes", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      const spouse = await adult(scope, { householdId: home.id, addedBy: me.personId });
      await seedDependents(scope, kid, me.userId);
      await seedDependents(scope, spouse, me.userId);
      await seedDependents(scope, me.personId, me.userId);
      expect(await discardedFiles(scope)).toBe(0);

      await selfDelete(scope, me.userId);

      expect(await dependents(scope, kid)).toBe(0);
      expect(await dependents(scope, spouse)).toBe(0);
      expect(await dependents(scope, me.personId)).toBe(0);
      expect(await discardedFiles(scope)).toBe(3);
      expect(await count(scope, "certificate_requests", "community_id", scope.communityId)).toBe(0);
    });

    it("leaves a person with the same added_by_person_id in another organisation alone", async () => {
      const scope = await community();
      const other = await community();
      const home = await family(scope);
      const otherHome = await family(other);
      const me = await caller(scope, home);
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      const stranger = await adult(other, { householdId: otherHome.id, addedBy: me.personId });
      const strangerKid = await child(other, otherHome, { addedBy: me.personId });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, kid)).toBe(false);
      expect(await exists(other, stranger)).toBe(true);
      expect(await exists(other, strangerKid)).toBe(true);
    });

    it("deletes a parishioner with no family as before", async () => {
      const scope = await community();
      const me = await caller(scope, null);
      const noFamily = await adult(scope, { householdId: null, addedBy: me.personId });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, me.personId)).toBe(false);
      expect(await exists(scope, noFamily)).toBe(true);
    });

    it("deletes a parishioner whose family staff have deleted", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const kid = await child(scope, home, { addedBy: me.personId });
      await guardianLink(scope, home, me.personId, kid);
      await sql.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.households DISABLE TRIGGER USER");
        await tx`update app.households set deleted_at = now() - interval '1 hour', deleted_by = ${newId()} where id = ${home.id}`;
        await tx.unsafe("ALTER TABLE app.households ENABLE TRIGGER USER");
      });

      await selfDelete(scope, me.userId);

      expect(await exists(scope, me.personId)).toBe(false);
      expect(await exists(scope, kid)).toBe(false);
    });

    it("locks the family before the caller: with the family held FOR SHARE, it waits and holds no lock on the caller", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const spouse = await adult(scope, { householdId: home.id, addedBy: me.personId });

      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });

      // Another transaction, on its own connection (the shared client has one), holds the family
      // FOR SHARE, as an add in the app does.
      const second = createPlaintextDirectSql(database.url);
      const other = asApp(second, scope, async (tx) => {
        await tx`select 1 from app.households where id = ${home.id} for share`;
        holding();
        await released;
        // Locks the caller's row while the function waits, and commits.
        await tx`select 1 from app.persons where id = ${me.personId} for update nowait`;
      });
      await held;

      let finished = false;
      const deletion = selfDelete(scope, me.userId).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(finished, "the function must wait for the family").toBe(false);

      // The function is waiting for the family and holds nothing on the caller: NOWAIT would fail
      // with 55P03 if it did.
      release();
      await other;
      await second.end({ timeout: 1 });

      await deletion;
      expect(await exists(scope, me.personId)).toBe(false);
      expect(await exists(scope, spouse)).toBe(false);
    }, 30_000);

    it("keeps the function's return type, owner, search path and grants", async () => {
      const rows = await sql<
        {
          result: string;
          owner: string;
          definer: boolean;
          config: string[] | null;
          app: boolean;
          pub: boolean;
        }[]
      >`
        select pg_get_function_result(p.oid) as result, r.rolname as owner, p.prosecdef as definer,
          p.proconfig as config,
          has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname = 'self_delete_member'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.result).toBe("boolean");
      expect(rows[0]?.owner).toBe("migrator");
      expect(rows[0]?.definer).toBe(true);
      expect(rows[0]?.config).toEqual(["search_path=pg_catalog, app"]);
      expect(rows[0]?.app).toBe(true);
      expect(rows[0]?.pub).toBe(false);
    });
  });

  describe("the migration file", () => {
    const text = () => readFileSync(path.join(DRIZZLE, MIGRATION), "utf8");

    it("is expand only and carries its recovery note at the top", () => {
      expect(text()).not.toMatch(/DROP TABLE|DROP COLUMN/);
      const head = text().split("\n").slice(0, 25).join("\n");
      expect(head).toMatch(/-- Recovery note:/);
    });

    it("leaves purge_deleted_persons alone", () => {
      expect(text()).not.toMatch(/FUNCTION app\.purge_deleted_persons/);
    });
  });
});
