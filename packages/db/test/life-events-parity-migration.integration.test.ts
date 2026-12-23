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
type Family = { id: string; keyId: string };
type Subject = { personId: string | null; householdId: string | null };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// A synthetic sealed value: the version byte, the key id in bytes 1-16, then filler
// (packages/crypto/src/envelope.ts). The trigger reads only that header.
function sealedUnder(keyId: string, mark: number): Buffer {
  return Buffer.concat([
    Buffer.from([0x01]),
    Buffer.from(keyId.replaceAll("-", ""), "hex"),
    Buffer.alloc(12, mark),
    Buffer.alloc(32, mark),
  ]);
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

type PostgresError = { code?: string; constraint_name?: string; message?: string };

async function failureOf(work: () => Promise<unknown>): Promise<PostgresError> {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught, "the statement was expected to be refused").not.toBeNull();
  return caught as PostgresError;
}

describe("life events parity migration 0062", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`lp-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`lp-c-${t}`}, 'au')`;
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

  async function adult(scope: Scope, householdId: string | null = null): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  async function child(scope: Scope, home: Family): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${home.id}, 1, true, 'unknown',
          ${sealedUnder(home.keyId, 1)}, ${sealedUnder(home.keyId, 2)})
      `;
    });
    return id;
  }

  async function event(scope: Scope, subject: Subject, keyId: string = newId()): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, household_id, event_type, event_date)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${subject.personId}, ${subject.householdId},
          ${sealedUnder(keyId, 3)}, ${sealedUnder(keyId, 4)})
      `;
    });
    return id;
  }

  const ofPerson = (personId: string): Subject => ({ personId, householdId: null });
  const ofFamily = (householdId: string): Subject => ({ personId: null, householdId });

  async function exists(eventId: string): Promise<boolean> {
    const rows = await sql`select 1 from app.life_events where id = ${eventId}`;
    return rows.length === 1;
  }

  // Ages a hidden row past the guard trigger, relative to now().
  async function ageHidden(eventId: string, hours: number): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe("alter table app.life_events disable trigger user");
      await tx`
        update app.life_events
        set deleted_at = now() - make_interval(hours => ${hours}), deleted_by = ${newId()}
        where id = ${eventId}
      `;
      await tx.unsafe("alter table app.life_events enable trigger user");
    });
  }

  async function hide(scope: Scope, eventId: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`update app.life_events set deleted_at = now(), deleted_by = ${newId()} where id = ${eventId}`;
    });
  }

  // An adult, a child and a family event in one family.
  async function threeSubjects(scope: Scope) {
    const home = await family(scope);
    const personId = await adult(scope, home.id);
    const childId = await child(scope, home);
    return {
      adult: await event(scope, ofPerson(personId)),
      child: await event(scope, ofPerson(childId), home.keyId),
      family: await event(scope, ofFamily(home.id), home.keyId),
    };
  }

  async function caller(scope: Scope, home: Family) {
    const personId = await adult(scope, home.id);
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
    });
    return { personId, userId };
  }

  async function selfDelete(scope: Scope, userId: string): Promise<unknown> {
    return asApp(sql, scope, async (tx) => {
      return tx`select app.self_delete_member(${userId}::uuid)`;
    });
  }

  async function purge(scope: Scope | null, limit: number): Promise<string[]> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<{ id: string }[]>`select app.purge_deleted_life_events(${limit}) as id`;
      return rows.map((row) => row.id);
    });
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await database?.drop();
  }, 120_000);

  describe("the subject of an event", () => {
    it("accepts an old-shape insert and a family event", async () => {
      const scope = await community();
      const home = await family(scope);
      const personId = await adult(scope, home.id);
      const oldShape = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.life_events (id, org_id, community_id, person_id, version, event_type, event_date)
          values (${oldShape}, ${scope.orgId}, ${scope.communityId}, ${personId}, 1, ${BLOB}, ${BLOB})
        `;
      });
      const familyEvent = await event(scope, ofFamily(home.id));
      expect(await exists(oldShape)).toBe(true);
      expect(await exists(familyEvent)).toBe(true);
    });

    it("refuses an event with both a person and a family, or with neither", async () => {
      const scope = await community();
      const home = await family(scope);
      const personId = await adult(scope, home.id);
      for (const subject of [
        { personId, householdId: home.id },
        { personId: null, householdId: null },
      ]) {
        const failure = await failureOf(() => event(scope, subject));
        expect(failure.code).toBe("23514");
        expect(failure.constraint_name).toBe("life_events_subject_one");
      }
    });

    it("refuses a family of another organisation", async () => {
      const scope = await community();
      const other = await community();
      const theirs = await family(other);
      const failure = await failureOf(() => event(scope, ofFamily(theirs.id)));
      expect(failure.code).toBe("23503");
      expect(failure.constraint_name).toBe("life_events_household_fk");
    });

    it("refuses a change of subject by app, of a family event and of a person event", async () => {
      const scope = await community();
      const home = await family(scope);
      const elsewhere = await family(scope);
      const first = await adult(scope, home.id);
      const second = await adult(scope, home.id);
      const familyEvent = await event(scope, ofFamily(home.id));
      const personEvent = await event(scope, ofPerson(first));

      const moved = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`update app.life_events set household_id = ${elsewhere.id} where id = ${familyEvent}`;
        }),
      );
      expect(moved.code).toBe("42501");
      const handed = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`update app.life_events set person_id = ${second} where id = ${personEvent}`;
        }),
      );
      expect(handed.code).toBe("42501");
    });

    it("refuses DELETE by app", async () => {
      const scope = await community();
      const home = await family(scope);
      const familyEvent = await event(scope, ofFamily(home.id));
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`delete from app.life_events where id = ${familyEvent}`;
        }),
      );
      expect(failure.code).toBe("42501");
      expect(await exists(familyEvent)).toBe(true);
    });
  });

  describe("hiding an event", () => {
    const setDeleted = (scope: Scope, id: string, at: string, by: string | null) =>
      asApp(sql, scope, async (tx) => {
        await tx`
          update app.life_events
          set deleted_at = now() + ${at}::interval, deleted_by = ${by}
          where id = ${id}
        `;
      });

    it("lets app hide with now() and restore, for an adult's, a child's and a family event", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        await hide(scope, id);
        await asApp(sql, scope, async (tx) => {
          await tx`update app.life_events set deleted_at = null, deleted_by = null where id = ${id}`;
        });
        const rows = await sql`select deleted_at, deleted_by from app.life_events where id = ${id}`;
        expect(rows[0]).toEqual({ deleted_at: null, deleted_by: null });
      }
    });

    it("refuses a deleted_at other than now(), for an adult's, a child's and a family event", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        for (const at of ["-1 hour", "1 hour"]) {
          const failure = await failureOf(() => setDeleted(scope, id, at, newId()));
          expect(failure.message).toContain("deleted_at must be set to now");
        }
      }
    });

    it("refuses deleted_at without deleted_by, for all three subjects", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        const failure = await failureOf(() => setDeleted(scope, id, "0 hours", null));
        expect(failure.message).toContain("deleted_by must be set");
      }
    });

    it("refuses any change to a hidden row's deleted_at or deleted_by, for all three subjects", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        await ageHidden(id, 5);
        const moved = await failureOf(() => setDeleted(scope, id, "0 hours", newId()));
        expect(moved.message).toContain("cannot change deleted_at");
        const handed = await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`update app.life_events set deleted_by = ${newId()} where id = ${id}`;
          }),
        );
        expect(handed.message).toContain("cannot change deleted_by");
      }
    });

    it("refuses a restore that leaves deleted_by set, for all three subjects", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        await ageHidden(id, 5);
        const failure = await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`update app.life_events set deleted_at = null where id = ${id}`;
          }),
        );
        expect(failure.message).toContain("deleted_by must be null");
      }
    });

    it("refuses deleted_by alone, for all three subjects", async () => {
      const scope = await community();
      for (const id of Object.values(await threeSubjects(scope))) {
        const failure = await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`update app.life_events set deleted_by = ${newId()} where id = ${id}`;
          }),
        );
        expect(failure.message).toContain("cannot set deleted_by");
      }
    });

    it("refuses an insert that is already hidden", async () => {
      const scope = await community();
      const home = await family(scope);
      for (const [at, by] of [
        [true, newId()],
        [true, null],
        [false, newId()],
      ] as const) {
        const failure = await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`
              insert into app.life_events (id, org_id, community_id, household_id, event_type, event_date, deleted_at, deleted_by)
              values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${home.id}, ${BLOB}, ${BLOB}, case when ${at}::boolean then now() end, ${by})
            `;
          }),
        );
        expect(failure.message).toContain("a life event cannot be inserted hidden");
      }
    });
  });

  describe("the child's title", () => {
    const setTitle = (scope: Scope, id: string, title: Buffer | null) =>
      asApp(sql, scope, async (tx) => {
        await tx`update app.life_events set title = ${title} where id = ${id}`;
      });

    it("refuses a title sealed under another key on a child's event, changing the title alone", async () => {
      const scope = await community();
      const home = await family(scope);
      const childId = await child(scope, home);
      const id = await event(scope, ofPerson(childId), home.keyId);
      const failure = await failureOf(() => setTitle(scope, id, sealedUnder(newId(), 7)));
      expect(failure.message).toContain("minor life event: wrong household key");
    });

    it("accepts a child's title under the family key, and a family event passes with any key", async () => {
      const scope = await community();
      const home = await family(scope);
      const childId = await child(scope, home);
      const childEvent = await event(scope, ofPerson(childId), home.keyId);
      const familyEvent = await event(scope, ofFamily(home.id), home.keyId);
      await expect(
        setTitle(scope, childEvent, sealedUnder(home.keyId, 7)),
      ).resolves.toBeUndefined();
      await expect(setTitle(scope, childEvent, null)).resolves.toBeUndefined();
      await expect(setTitle(scope, familyEvent, sealedUnder(newId(), 7))).resolves.toBeUndefined();
    });
  });

  describe("activity kinds", () => {
    it("accepts life_event_deleted and life_event_restored", async () => {
      const scope = await community();
      const personId = await adult(scope);
      for (const kind of ["life_event_deleted", "life_event_restored"]) {
        await expect(
          asApp(sql, scope, async (tx) => {
            await tx`
              insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
              values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${kind}, now())
            `;
          }),
        ).resolves.toBeUndefined();
      }
    });
  });

  describe("the deletion paths", () => {
    it("removes a person's hidden events when the person is purged", async () => {
      const scope = await community();
      const personId = await adult(scope);
      const hidden = await event(scope, ofPerson(personId));
      await ageHidden(hidden, 800);
      await sql.begin(async (tx) => {
        await tx.unsafe("alter table app.persons disable trigger user");
        await tx`update app.persons set deleted_at = now() - interval '721 hours', deleted_by = ${newId()} where id = ${personId}`;
        await tx.unsafe("alter table app.persons enable trigger user");
      });

      await expect(
        asApp(sql, scope, async (tx) => {
          await tx`select app.purge_deleted_persons(50)`;
        }),
      ).resolves.toBeUndefined();

      expect(await exists(hidden)).toBe(false);
    });

    it("removes a family's own events when the family is purged", async () => {
      const scope = await community();
      const home = await family(scope);
      const kept = await family(scope);
      const visible = await event(scope, ofFamily(home.id), home.keyId);
      const hidden = await event(scope, ofFamily(home.id), home.keyId);
      const other = await event(scope, ofFamily(kept.id), kept.keyId);
      await hide(scope, hidden);
      await sql.begin(async (tx) => {
        await tx.unsafe("alter table app.households disable trigger user");
        await tx`update app.households set deleted_at = now() - interval '721 hours', deleted_by = ${newId()} where id = ${home.id}`;
        await tx.unsafe("alter table app.households enable trigger user");
      });

      await expect(
        asApp(sql, scope, async (tx) => {
          await tx`select app.purge_deleted_households(50)`;
        }),
      ).resolves.toBeUndefined();

      expect(await exists(visible)).toBe(false);
      expect(await exists(hidden)).toBe(false);
      expect(await exists(other)).toBe(true);
      expect(await sql`select 1 from app.households where id = ${home.id}`).toHaveLength(0);
    });

    it("removes family events when self-delete empties the family", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      const familyEvent = await event(scope, ofFamily(home.id), home.keyId);

      await expect(selfDelete(scope, me.userId)).resolves.toBeDefined();

      expect(await exists(familyEvent)).toBe(false);
      expect(await sql`select 1 from app.households where id = ${home.id}`).toHaveLength(0);
    });

    it("keeps family events when another adult stays in the family", async () => {
      const scope = await community();
      const home = await family(scope);
      const me = await caller(scope, home);
      await adult(scope, home.id);
      const familyEvent = await event(scope, ofFamily(home.id), home.keyId);

      await selfDelete(scope, me.userId);

      expect(await sql`select 1 from app.persons where id = ${me.personId}`).toHaveLength(0);
      expect(await exists(familyEvent)).toBe(true);
    });
  });

  describe("app.purge_deleted_life_events", () => {
    it("purges an event hidden 721 hours and keeps one hidden 719 hours and a visible one", async () => {
      const scope = await community();
      const home = await family(scope);
      const personId = await adult(scope, home.id);
      const due = await event(scope, ofPerson(personId));
      const dueFamily = await event(scope, ofFamily(home.id), home.keyId);
      const fresh = await event(scope, ofPerson(personId));
      const visible = await event(scope, ofPerson(personId));
      await ageHidden(due, 721);
      await ageHidden(dueFamily, 721);
      await ageHidden(fresh, 719);

      const purged = await purge(scope, 50);

      expect([...purged].sort()).toEqual([due, dueFamily].sort());
      expect(await exists(due)).toBe(false);
      expect(await exists(dueFamily)).toBe(false);
      expect(await exists(fresh)).toBe(true);
      expect(await exists(visible)).toBe(true);
    });

    it("purges no more than the limit", async () => {
      const scope = await community();
      const personId = await adult(scope);
      for (let i = 0; i < 2; i += 1) {
        await ageHidden(await event(scope, ofPerson(personId)), 721);
      }
      expect(await purge(scope, 1)).toHaveLength(1);
      expect(await purge(scope, 50)).toHaveLength(1);
    });

    it("refuses a limit of 0 or 51", async () => {
      const scope = await community();
      for (const limit of [0, 51]) {
        const failure = await failureOf(() => purge(scope, limit));
        expect(failure.message).toContain("limit must be between 1 and 50");
      }
    });

    it("refuses to run without tenant scope", async () => {
      const failure = await failureOf(() => purge(null, 50));
      expect(failure.message).toContain("tenant scope required");
    });

    it("leaves another organisation's and another community's due events alone", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const stranger = await community();
      const kept: string[] = [];
      for (const other of [sibling, stranger]) {
        const id = await event(other, ofPerson(await adult(other)));
        await ageHidden(id, 721);
        kept.push(id);
      }

      expect(await purge(scope, 50)).toEqual([]);

      for (const id of kept) {
        expect(await exists(id)).toBe(true);
      }
    });

    it("is a definer function owned by migrator that only app may execute", async () => {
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
        where n.nspname = 'app' and p.proname = 'purge_deleted_life_events'
      `;
      expect(rows).toEqual([
        {
          result: "SETOF uuid",
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          pub: false,
        },
      ]);
    });
  });

  describe("tenancy", () => {
    it("keeps row security forced and shows another organisation no row", async () => {
      const scope = await community();
      const other = await community();
      const home = await family(scope);
      await event(scope, ofFamily(home.id), home.keyId);

      const [rel] = await sql<{ rls: boolean; forced: boolean }[]>`
        select c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'life_events'
      `;
      expect(rel).toEqual({ rls: true, forced: true });
      const seen = await asApp(sql, other, async (tx) => tx`select id from app.life_events`);
      expect(seen).toHaveLength(0);
    });
  });
});
