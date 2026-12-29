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

describe("memberships and a deleted contact, migration 0075", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let numbers = 0;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`me-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`me-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  type Family = Partial<{ household: string; addedBy: string }>;

  async function adult(scope: Scope, family: Family = {}): Promise<string> {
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

  async function household(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
    });
    return id;
  }

  // Two memberships of one contact, each with two terms, and an email for every kind, one of them
  // removed from the log.
  async function member(scope: Scope, personId?: string) {
    const person = personId ?? (await adult(scope));
    const memberships: string[] = [];
    await asApp(sql, scope, async (tx) => {
      for (let round = 0; round < 2; round += 1) {
        const planId = newId();
        await tx`
          insert into app.membership_plans
            (org_id, community_id, id, version, status, name, type, price_cents, part_year_price,
             created_by, created_at, updated_at)
          values (${scope.orgId}, ${scope.communityId}, ${planId}, 1, 'published',
            ${`Plan ${(numbers += 1)}`}, 'annual', 12000, false, ${newId()}, now(), now())
        `;
        const membershipId = newId();
        memberships.push(membershipId);
        await tx`
          insert into app.memberships
            (org_id, community_id, id, version, number, person_id, status, created_at, updated_at)
          values (${scope.orgId}, ${scope.communityId}, ${membershipId}, 1, ${(numbers += 1)},
            ${person}, 'active', now(), now())
        `;
        for (const [starts, ends] of [
          ["2026-01-01", "2026-12-31"],
          ["2027-01-01", "2027-12-31"],
        ] as const) {
          const termId = newId();
          await tx`
            insert into app.membership_terms
              (org_id, community_id, id, membership_id, plan_id, plan_name, plan_type, starts_on,
               ends_on, amount_cents, invoice_number, created_at)
            values (${scope.orgId}, ${scope.communityId}, ${termId}, ${membershipId}, ${planId},
              'Family', 'annual', ${starts}, ${ends}, 12000, ${(numbers += 1)}, now())
          `;
          for (const kind of ["welcome", "renewal", "expired"]) {
            await tx`
              insert into app.membership_emails
                (org_id, community_id, id, membership_id, term_id, kind, status, next_attempt_at,
                 created_at, hidden_at)
              values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${membershipId}, ${termId},
                ${kind}, 'sent', now(), now(), case when ${kind === "expired"} then now() end)
            `;
          }
        }
      }
    });
    return { person, memberships };
  }

  // Everything held for these memberships, and the plans they used, which stay.
  async function held(...memberships: string[]) {
    const rows: Record<string, unknown[]> = {};
    for (const [table, column] of [
      ["memberships", "id"],
      ["membership_terms", "membership_id"],
      ["membership_emails", "membership_id"],
    ] as const) {
      rows[table] = [
        ...(await sql`
          select * from ${sql(`app.${table}`)} where ${sql(column)} in ${sql(memberships)}
          order by id
        `),
      ];
    }
    return rows;
  }

  const counts = async (...memberships: string[]) =>
    Object.values(await held(...memberships)).map((rows) => rows.length);

  const persons = async (ids: string[]) =>
    (await sql`select 1 from app.persons where id in ${sql(ids)}`).length;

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

  describe.each([
    [
      "staff delete, swept after 720 hours",
      async (scope: Scope, personId: string) => {
        await hide(personId);
        await purge(scope);
      },
    ],
    ["the parishioner closing their account", closeAccount],
  ])("%s", (_name, erase) => {
    it("erases the contact's memberships, terms and log lines, and keeps the plans", async () => {
      const scope = await community();
      const mine = await member(scope);
      expect(await counts(...mine.memberships)).toEqual([2, 4, 12]);
      await erase(scope, mine.person);
      expect(await persons([mine.person])).toBe(0);
      expect(await counts(...mine.memberships)).toEqual([0, 0, 0]);
      const plans =
        await sql`select 1 from app.membership_plans where community_id = ${scope.communityId}`;
      expect(plans).toHaveLength(2);
    });

    it("leaves the other members of this and another community untouched", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const mine = await member(scope);
      const others = [...(await member(scope)).memberships, ...(await member(sibling)).memberships];
      const before = await held(...others);
      await erase(scope, mine.person);
      expect(await counts(...mine.memberships)).toEqual([0, 0, 0]);
      expect(await held(...others)).toEqual(before);
    });
  });

  it("sweeps a batch holding a member and a non-member in one call", async () => {
    const scope = await community();
    const mine = await member(scope);
    const other = await adult(scope);
    await hide(mine.person, other);
    await purge(scope);
    expect(await persons([mine.person, other])).toBe(0);
    expect(await counts(...mine.memberships)).toEqual([0, 0, 0]);
  });

  it("erases the memberships of the adults who go with a parishioner closing their account", async () => {
    const scope = await community();
    const family = await household(scope);
    const caller = await adult(scope, { household: family });
    const added = await adult(scope, { household: family, addedBy: caller });
    const partner = await adult(scope, { household: family });
    const theirs = await member(scope, added);
    const stays = await member(scope, partner);
    await closeAccount(scope, caller);
    expect(await persons([caller, added, partner])).toBe(1);
    expect(await counts(...theirs.memberships)).toEqual([0, 0, 0]);
    expect(await counts(...stays.memberships)).toEqual([2, 4, 12]);
  });
});
