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

describe("shop orders and a deleted contact, migration 0078", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let numbers = 0;
  const SEALED = Buffer.from("0123456789abcdef0123456789abcdef");

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`se-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`se-c-${t}`}, 'au')`;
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

  type Placed = Partial<{ state: "waiting" | "attention" | "placed"; deleted: boolean }>;

  // An order of the contact with a line and a change, with every detail of the buyer.
  async function order(scope: Scope, personId: string | null, over: Placed = {}): Promise<string> {
    const id = newId();
    const state = over.state ?? "placed";
    const waiting = state === "waiting";
    const deleted = over.deleted === true;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.shop_orders
          (org_id, community_id, id, version, state, number, total_cents, gst_cents, gst_included,
           item_count, person_id, name, email, email_bidx, phone, note, created_at, paid_at,
           updated_at, deleted_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${state},
          ${waiting ? null : (numbers += 1)}, 1500, 0, false, 1, ${personId}, ${SEALED}, ${SEALED},
          ${SEALED}, ${deleted ? null : SEALED}, ${deleted ? null : SEALED}, now(),
          case when ${waiting} then null else now() end, now(),
          case when ${deleted} then now() end)
      `;
      await tx`
        insert into app.shop_order_items
          (org_id, community_id, id, order_id, position, name, price_cents, quantity, gst_free)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, 0, 'Candle', 1500, 1, false)
      `;
      await tx`
        insert into app.shop_order_changes
          (org_id, community_id, id, order_id, status, changed_at, email_requested)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, 'new', now(), false)
      `;
    });
    return id;
  }

  // Everything held for these orders.
  async function held(...orders: string[]) {
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const [table, column] of [
      ["shop_orders", "id"],
      ["shop_order_items", "order_id"],
      ["shop_order_changes", "order_id"],
    ] as const) {
      rows[table] = [
        ...(await sql`
          select * from ${sql(`app.${table}`)} where ${sql(column)} in ${sql(orders)}
          order by id
        `),
      ];
    }
    return rows;
  }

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
    it.each(["placed", "attention"] as const)(
      "unlinks a paid order (%s), erases its phone and note, and keeps the name and email",
      async (state) => {
        const scope = await community();
        const person = await adult(scope);
        const paid = await order(scope, person, { state });
        const gone = await order(scope, person, { state, deleted: true });
        await erase(scope, person);
        expect(await persons([person])).toBe(0);
        const rows = await held(paid, gone);
        expect(rows.shop_orders).toHaveLength(2);
        for (const row of rows.shop_orders!) {
          expect(row).toMatchObject({
            org_id: scope.orgId,
            community_id: scope.communityId,
            person_id: null,
            phone: null,
            note: null,
            state,
          });
          expect(row.name).not.toBeNull();
          expect(row.email).not.toBeNull();
          expect(row.email_bidx).not.toBeNull();
        }
        expect(rows.shop_order_items).toHaveLength(2);
        expect(rows.shop_order_changes).toHaveLength(2);
      },
    );

    it("leaves the other orders of this and another community untouched", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const person = await adult(scope);
      const mine = await order(scope, person);
      const others = [
        await order(scope, await adult(scope)),
        // An unpaid order names nobody by id, and stays for the timer.
        await order(scope, null, { state: "waiting" }),
        await order(sibling, await adult(sibling)),
      ];
      const before = await held(...others);
      await erase(scope, person);
      expect((await held(mine)).shop_orders![0]).toMatchObject({ person_id: null });
      expect(await held(...others)).toEqual(before);
    });
  });

  it("sweeps a batch holding a buyer and a non-buyer in one call", async () => {
    const scope = await community();
    const person = await adult(scope);
    const paid = await order(scope, person);
    const other = await adult(scope);
    await hide(person, other);
    await purge(scope);
    expect(await persons([person, other])).toBe(0);
    expect((await held(paid)).shop_orders![0]).toMatchObject({ person_id: null, phone: null });
  });

  it("handles the orders of the adults who go with a parishioner closing their account", async () => {
    const scope = await community();
    const family = await household(scope);
    const caller = await adult(scope, { household: family });
    const added = await adult(scope, { household: family, addedBy: caller });
    const partner = await adult(scope, { household: family });
    const theirs = await order(scope, added);
    const stays = await order(scope, partner);
    const before = await held(stays);
    await closeAccount(scope, caller);
    expect(await persons([caller, added, partner])).toBe(1);
    expect((await held(theirs)).shop_orders![0]).toMatchObject({ person_id: null, note: null });
    expect(await held(stays)).toEqual(before);
  });
});
