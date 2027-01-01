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

describe("gifts by hand, migration 0082", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let numbers = 0;
  const SEALED = Buffer.from("0123456789abcdef0123456789abcdef");

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`gh-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`gh-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  type Person = Partial<{ household: string; addedBy: string; minor: boolean }>;

  async function person(scope: Scope, over: Person = {}): Promise<string> {
    const id = newId();
    // A child has a household and sealed names; an adult has clear ones.
    const family = over.minor === true ? await household(scope) : (over.household ?? null);
    await asApp(sql, scope, async (tx) => {
      if (over.minor === true) {
        await tx`
          insert into app.persons
            (id, org_id, community_id, version, is_minor, age_basis, given_name_restricted,
             family_name_restricted, household_id)
          values (${id}, ${scope.orgId}, ${scope.communityId}, 1, true, 'unknown', ${SEALED},
            ${SEALED}, ${family})
        `;
        return;
      }
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name,
           household_id, added_by_person_id)
        values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
          'Synthetic', 'Adult', ${family}, ${over.addedBy ?? null})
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

  async function campaign(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.giving_campaigns
          (org_id, community_id, id, title, description, slug, status, author_user_id,
           created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 'Roof fund', 'Mend the roof',
          ${`roof-${id}`}, 'active', ${newId()}, now(), now())
      `;
    });
    return id;
  }

  type Payment = Partial<{
    provider: string;
    account: string | null;
    session: string | null;
    intent: string | null;
    status: string;
    refunded: number;
    purpose: string;
  }>;

  // A payment as a gift added by hand makes it, unless told otherwise.
  async function payment(scope: Scope, over: Payment = {}): Promise<string> {
    const id = newId();
    const provider = over.provider ?? "manual";
    const account = over.account === undefined ? null : over.account;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider,
           provider_account_id, checkout_session_id, payment_intent_id, status, created_at,
           settled_at, refunded_cents, review_reason)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${`ref${id.replaceAll("-", "")}`},
          ${over.purpose ?? "donation"}, ${newId()}, 5000, ${provider}, ${account},
          ${over.session ?? null}, ${over.intent ?? null}, ${over.status ?? "paid"}, now(), now(),
          ${over.refunded ?? 0}, ${over.status === "review" ? "amount_mismatch" : null})
      `;
    });
    return id;
  }

  type Gift = Partial<{ personId: string | null; note: boolean; deleted: boolean }>;

  // A gift added by hand, with its sealed details.
  async function gift(scope: Scope, over: Gift = {}): Promise<string> {
    const campaignId = await campaign(scope);
    const paymentId = await payment(scope);
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.donations
          (org_id, community_id, id, campaign_id, payment_id, frequency, donor_name, donor_email,
           donor_email_bidx, method, person_id, note, entered_by, entered_at, deleted_at,
           deleted_by)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${campaignId}, ${paymentId}, 'once',
          ${SEALED}, ${SEALED}, ${SEALED}, 'cash', ${over.personId ?? null},
          ${over.note === false ? null : SEALED}, ${newId()}, now(),
          case when ${over.deleted === true} then now() end,
          ${over.deleted === true ? newId() : null})
      `;
    });
    return id;
  }

  // A repeating gift, and its payments among the gifts given to it.
  async function repeating(scope: Scope, ...donationIds: string[]): Promise<void> {
    const id = newId();
    const campaignId = await campaign(scope);
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.giving_recurring
          (org_id, community_id, id, campaign_id, provider_subscription_id, interval, amount_cents,
           status)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${campaignId},
          ${`sub_${id.replaceAll("-", "")}`}, 'month', 5000, 'active')
      `;
    });
    await sql`update app.donations set recurring_id = ${id}, frequency = 'month' where id in ${sql(donationIds)}`;
  }

  const rowsOf = async (...ids: string[]) => [
    ...(await sql`select * from app.donations where id in ${sql(ids)} order by id`),
  ];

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

  const link = (scope: Scope, donationId: string, personId: string | null) =>
    asApp(
      sql,
      scope,
      (tx) => tx`update app.donations set person_id = ${personId} where id = ${donationId}`,
    );

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  describe("a payment added by hand", () => {
    it("has no provider account, session or payment intent", async () => {
      const scope = await community();
      await expect(payment(scope)).resolves.toBeTruthy();
      for (const over of [
        { account: "acct_synthetic" },
        { session: "cs_synthetic" },
        { intent: "pi_synthetic" },
      ]) {
        await expect(payment(scope, over)).rejects.toMatchObject({
          constraint_name: "payments_manual",
        });
      }
    });

    it("is a paid gift with nothing refunded", async () => {
      const scope = await community();
      for (const over of [
        ...["pending", "failed", "expired", "review", "disputed", "dispute_lost"].map((status) => ({
          status,
        })),
        { refunded: 1 },
        { purpose: "membership" },
        { purpose: "order" },
      ]) {
        await expect(payment(scope, over)).rejects.toMatchObject({
          constraint_name: "payments_manual",
        });
      }
      const id = await payment(scope);
      await expect(
        asApp(
          sql,
          scope,
          (tx) => tx`update app.payments set refunded_cents = 100 where id = ${id}`,
        ),
      ).rejects.toMatchObject({ constraint_name: "payments_manual" });
      await expect(
        asApp(sql, scope, (tx) => tx`update app.payments set status = 'disputed' where id = ${id}`),
      ).rejects.toMatchObject({ constraint_name: "payments_manual" });
    });

    it("is the only kind of payment without a provider account", async () => {
      const scope = await community();
      await expect(payment(scope, { provider: "givingjar" })).rejects.toMatchObject({
        constraint_name: "payments_provider_account",
      });
      // A card payment as the deployed service writes it, in any of its states.
      await expect(
        payment(scope, {
          provider: "givingjar",
          account: "acct_synthetic",
          session: `cs_${newId()}`,
          intent: `pi_${newId()}`,
          status: "disputed",
          refunded: 10,
          purpose: "order",
        }),
      ).resolves.toBeTruthy();
      await expect(payment(scope, { provider: "cash" })).rejects.toMatchObject({
        constraint_name: "payments_provider",
      });
    });
  });

  describe("the new columns", () => {
    it("reads a gift the deployed service writes as a card gift with no link", async () => {
      const scope = await community();
      const campaignId = await campaign(scope);
      const paymentId = await payment(scope, { provider: "givingjar", account: "acct_synthetic" });
      const id = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.donations
            (org_id, community_id, id, campaign_id, payment_id, frequency)
          values (${scope.orgId}, ${scope.communityId}, ${id}, ${campaignId}, ${paymentId}, 'once')
        `;
      });
      expect((await rowsOf(id))[0]).toMatchObject({
        method: "card",
        person_id: null,
        note: null,
        entered_by: null,
        entered_at: null,
        donor_erased: false,
      });
    });

    it("holds the four methods, and who added a gift with when", async () => {
      const scope = await community();
      const id = await gift(scope);
      for (const method of ["card", "cash", "cheque", "bank"]) {
        await sql`update app.donations set method = ${method} where id = ${id}`;
      }
      await expect(
        sql`update app.donations set method = 'barter' where id = ${id}`,
      ).rejects.toMatchObject({ constraint_name: "donations_method" });
      await expect(
        sql`update app.donations set entered_at = null where id = ${id}`,
      ).rejects.toMatchObject({ constraint_name: "donations_entered" });
      await expect(
        sql`update app.donations set entered_by = null where id = ${id}`,
      ).rejects.toMatchObject({ constraint_name: "donations_entered" });
    });

    it("holds a receipt that wasn't emailed, with no time sent", async () => {
      const scope = await community();
      const paymentId = await payment(scope);
      const id = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.giving_receipts (org_id, community_id, id, payment_id, number, status)
          values (${scope.orgId}, ${scope.communityId}, ${id}, ${paymentId},
            ${`R${(numbers += 1)}`}, 'held')
        `;
      });
      await expect(
        sql`update app.giving_receipts set sent_at = now() where id = ${id}`,
      ).rejects.toMatchObject({ constraint_name: "giving_receipts_sent_at" });
      await expect(
        sql`update app.giving_receipts set status = 'kept' where id = ${id}`,
      ).rejects.toMatchObject({ constraint_name: "giving_receipts_status" });
    });
  });

  describe("the link to a contact", () => {
    it("takes an adult of the same community, when the gift is made or later", async () => {
      const scope = await community();
      const adult = await person(scope);
      const made = await gift(scope, { personId: adult });
      const later = await gift(scope);
      await link(scope, later, adult);
      for (const row of await rowsOf(made, later)) {
        expect(row.person_id).toBe(adult);
      }
      await link(scope, later, null);
      expect((await rowsOf(later))[0]!.person_id).toBeNull();
    });

    it("refuses a child, a hidden contact and a contact of another community", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const other = await community();
      const child = await person(scope, { minor: true });
      const hidden = await person(scope);
      await hide(hidden);
      const id = await gift(scope);
      for (const personId of [child, hidden, await person(sibling), await person(other), newId()]) {
        const refused = { constraint_name: "donations_linked_adult" };
        await expect(link(scope, id, personId)).rejects.toMatchObject(refused);
        await expect(gift(scope, { personId })).rejects.toMatchObject(refused);
        // The trigger holds past row level security too.
        await expect(
          sql`update app.donations set person_id = ${personId} where id = ${id}`,
        ).rejects.toMatchObject(refused);
      }
      expect((await rowsOf(id))[0]!.person_id).toBeNull();
    });

    it("has a foreign key on organisation, community and contact, with an index", async () => {
      const [key] = await sql<{ def: string }[]>`
        select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'donations_person_fk'
      `;
      expect(key?.def).toBe(
        "FOREIGN KEY (org_id, community_id, person_id) REFERENCES app.persons(org_id, community_id, id) ON DELETE RESTRICT",
      );
      const [index] = await sql<{ def: string }[]>`
        select indexdef as def from pg_indexes where indexname = 'donations_person_idx'
      `;
      expect(index?.def).toContain("(org_id, community_id, person_id)");
    });

    it("stays on a contact who is hidden later, and the gift can still change", async () => {
      const scope = await community();
      const adult = await person(scope);
      const id = await gift(scope, { personId: adult });
      await hide(adult);
      await asApp(sql, scope, async (tx) => {
        await tx`update app.donations set deleted_at = now(), deleted_by = ${newId()} where id = ${id}`;
        await tx`update app.donations set person_id = ${adult} where id = ${id}`;
      });
      expect((await rowsOf(id))[0]!.person_id).toBe(adult);
    });
  });

  it("lets the app change only what it changes on a gift", async () => {
    const [table] = await sql<{ update: boolean; del: boolean; truncate: boolean }[]>`
      select has_table_privilege('app', 'app.donations', 'UPDATE') as update,
             has_table_privilege('app', 'app.donations', 'DELETE') as del,
             has_table_privilege('app', 'app.donations', 'TRUNCATE') as truncate
    `;
    expect(table).toEqual({ update: false, del: false, truncate: false });
    const columns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'app' and table_name = 'donations'
        and has_column_privilege('app', 'app.donations', column_name, 'UPDATE')
      order by column_name
    `;
    expect(columns.map((c) => c.column_name)).toEqual([
      "deleted_at",
      "deleted_by",
      "donor_email",
      "donor_email_bidx",
      "donor_name",
      "person_id",
      "recurring_id",
    ]);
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
    it("unlinks the contact's gifts and erases their notes, and keeps the name and email", async () => {
      const scope = await community();
      const adult = await person(scope);
      const mine = await gift(scope, { personId: adult });
      const gone = await gift(scope, { personId: adult, deleted: true });
      await erase(scope, adult);
      expect(await persons([adult])).toBe(0);
      const rows = await rowsOf(mine, gone);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          person_id: null,
          note: null,
          method: "cash",
          donor_erased: true,
        });
        expect(row.donor_name).not.toBeNull();
        expect(row.donor_email).not.toBeNull();
        expect(row.donor_email_bidx).not.toBeNull();
        expect(row.entered_by).not.toBeNull();
      }
    });

    it("marks the unlinked payments of their repeating gifts, and no other gift", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const adult = await person(scope);
      const mine = await gift(scope, { personId: adult });
      // Arrived while the contact was deleted but not erased, so it has no link. One is binned.
      const meanwhile = await gift(scope);
      const binned = await gift(scope, { deleted: true });
      // Linked by staff to somebody else.
      const theirs = await gift(scope, { personId: await person(scope) });
      await repeating(scope, mine, meanwhile, binned, theirs);
      const apart = await gift(scope);
      await repeating(scope, apart);
      const elsewhere = await gift(sibling);
      await repeating(sibling, elsewhere);
      const noted = await rowsOf(meanwhile, binned);
      const others = [theirs, apart, await gift(scope), elsewhere];
      const before = await rowsOf(...others);
      await erase(scope, adult);
      expect(await rowsOf(meanwhile, binned)).toEqual(
        noted.map((row) => ({ ...row, donor_erased: true })),
      );
      expect(await rowsOf(...others)).toEqual(before);
    });

    it("leaves the other gifts of this and another community untouched", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const adult = await person(scope);
      await gift(scope, { personId: adult });
      const others = [
        await gift(scope, { personId: await person(scope) }),
        await gift(scope),
        await gift(sibling, { personId: await person(sibling) }),
      ];
      const before = await rowsOf(...others);
      expect(before.map((row) => row.donor_erased)).toEqual([false, false, false]);
      await erase(scope, adult);
      expect(await rowsOf(...others)).toEqual(before);
    });
  });

  it("handles the gifts of the adults who go with a parishioner closing their account", async () => {
    const scope = await community();
    const family = await household(scope);
    const caller = await person(scope, { household: family });
    const added = await person(scope, { household: family, addedBy: caller });
    const partner = await person(scope, { household: family });
    const theirs = await gift(scope, { personId: added });
    const stays = await gift(scope, { personId: partner });
    const before = await rowsOf(stays);
    await closeAccount(scope, caller);
    expect(await persons([caller, added, partner])).toBe(1);
    expect((await rowsOf(theirs))[0]).toMatchObject({ person_id: null, note: null });
    expect(await rowsOf(stays)).toEqual(before);
  });
});
