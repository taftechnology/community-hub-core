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
// The direct connection takes a timestamp as text.
const NOW = "2026-01-01T00:00:00Z";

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

describe("membership payments, migration 0076", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let numbers = 0;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`mp-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`mp-c-${t}`}, 'au')`;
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

  async function plan(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.membership_plans
          (org_id, community_id, id, version, status, name, type, price_cents, part_year_price,
           created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, 'published',
          ${`Plan ${(numbers += 1)}`}, 'annual', 12000, false, ${newId()}, now(), now())
      `;
    });
    return id;
  }

  // An active membership with one term, its plan and its contact.
  async function joined(scope: Scope, personId?: string) {
    const person = personId ?? (await adult(scope));
    const planId = await plan(scope);
    const membershipId = newId();
    const termId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.memberships
          (org_id, community_id, id, version, number, person_id, status, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${membershipId}, 1, ${(numbers += 1)},
          ${person}, 'active', now(), now())
      `;
      await tx`
        insert into app.membership_terms
          (org_id, community_id, id, membership_id, plan_id, plan_name, plan_type, starts_on,
           ends_on, amount_cents, invoice_number, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${termId}, ${membershipId}, ${planId},
          'Family', 'annual', '2030-01-01', '2030-12-31', 12000, ${(numbers += 1)}, now())
      `;
    });
    return { person, planId, membershipId, termId };
  }

  type Payment = Partial<{ purpose: string; purposeId: string }>;

  async function payment(scope: Scope, over: Payment = {}): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents,
           provider_account_id, status, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${`ref${id.replaceAll("-", "")}`},
          ${over.purpose ?? "membership"}, ${over.purposeId ?? newId()}, 12000, 'acct_synthetic',
          'paid', now())
      `;
    });
    return id;
  }

  type Request = Partial<{
    state: string;
    reason: string | null;
    paymentId: string | null;
    membershipId: string | null;
    termId: string | null;
    subscriptionId: string | null;
    planId: string;
    planType: string;
    starts: string;
    ends: string;
    amount: number;
    invoice: number | null;
    name: Buffer | null;
    email: Buffer | null;
    phone: Buffer | null;
    notes: Buffer | null;
    receipt: string | null;
    receiptSentAt: string | null;
    receiptAttempts: number;
  }>;

  async function request(scope: Scope, over: Request = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    const planId = over.planId ?? (await plan(scope));
    const state = over.state ?? "waiting";
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.membership_payments
          (org_id, community_id, id, state, attention_reason, payment_id, membership_id, term_id,
           subscription_id, plan_id, plan_name, plan_type, starts_on, ends_on, amount_cents,
           gst_included, invoice_number, name, email, phone, notes, receipt_status,
           receipt_attempts, receipt_sent_at, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${state},
          ${over.reason === undefined ? (state === "attention" ? "no_single_contact" : null) : over.reason},
          ${over.paymentId ?? null}, ${over.membershipId ?? null}, ${over.termId ?? null},
          ${over.subscriptionId ?? null}, ${planId}, 'Family', ${over.planType ?? "annual"},
          ${over.starts ?? "2030-01-01"}, ${over.ends ?? "2030-12-31"}, ${over.amount ?? 12000},
          false, ${over.invoice ?? null}, ${over.name === undefined ? BLOB : over.name},
          ${over.email === undefined ? BLOB : over.email},
          ${over.phone === undefined ? BLOB : over.phone},
          ${over.notes === undefined ? BLOB : over.notes},
          ${over.receipt ?? null}, ${over.receiptAttempts ?? 0}, ${over.receiptSentAt ?? null},
          now())
      `;
    });
    return id;
  }

  type Repeat = Partial<{
    membershipId: string | null;
    planId: string;
    account: string;
    subscription: string;
    amount: number;
    status: string;
    requested: string | null;
    cancelled: string | null;
  }>;

  async function repeat(scope: Scope, over: Repeat = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    const planId = over.planId ?? (await plan(scope));
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.membership_subscriptions
          (org_id, community_id, id, membership_id, plan_id, provider_account_id,
           provider_subscription_id, amount_cents, status, cancel_requested_at, cancelled_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.membershipId ?? null},
          ${planId}, ${over.account ?? "acct_synthetic"}, ${over.subscription ?? `sub_${id}`},
          ${over.amount ?? 1000}, ${over.status ?? "active"}, ${over.requested ?? null},
          ${over.cancelled ?? null})
      `;
    });
    return id;
  }

  // Hides and restores as staff do, in the community's scope.
  const hideAsApp = (scope: Scope, personId: string) =>
    asApp(
      sql,
      scope,
      (tx) =>
        tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}, version = version + 1 where id = ${personId} returning id`,
    );

  const restoreAsApp = (scope: Scope, personId: string) =>
    asApp(
      sql,
      scope,
      (tx) =>
        tx`update app.persons set deleted_at = null, deleted_by = null, version = version + 1 where id = ${personId} returning id`,
    );

  const rowOf = async (table: string, id: string) =>
    (await sql`select * from ${sql(`app.${table}`)} where id = ${id}`)[0];

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  const TABLES = ["membership_payments", "membership_subscriptions"];
  // What is left of an erased request: nobody's details.
  const NOBODY = { name: null, email: null, phone: null, notes: null };

  describe("tenancy", () => {
    it("has RLS and FORCE RLS, with definer reads for the timer only", async () => {
      const rows = await sql`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(TABLES)}
        order by c.relname
      `;
      expect([...rows]).toEqual(TABLES.map((relname) => ({ relname, rls: true, forced: true })));
      const policies = await sql`
        select tablename, policyname, cmd, roles::text as roles from pg_policies
        where schemaname = 'app' and tablename in ${sql(TABLES)}
        order by tablename, policyname
      `;
      const isolation = (tablename: string) => ({
        tablename,
        policyname: "community_isolation",
        cmd: "ALL",
        roles: "{public}",
      });
      const definer = (tablename: string) => ({
        tablename,
        policyname: `${tablename}_definer_read`,
        cmd: "SELECT",
        roles: "{migrator}",
      });
      expect([...policies]).toEqual(TABLES.flatMap((table) => [isolation(table), definer(table)]));
    });

    it("gives migrator no read of every contact", async () => {
      // A definer function that runs inside one community must go on seeing that community only.
      const policies = await sql<{ policyname: string; qual: string }[]>`
        select policyname, qual from pg_policies
        where schemaname = 'app' and tablename = 'persons'
        order by policyname
      `;
      expect(policies.map((p) => p.policyname)).toEqual([
        "community_isolation",
        "persons_definer_read",
      ]);
      // The second (0081) applies in the retention scan's nil scope only, never inside a community.
      expect(policies[1]?.qual).toContain("00000000-0000-0000-0000-000000000000");
    });

    it("keeps another community and another organisation from reading or writing a row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const other = await community();
      const planId = await plan(first);
      await request(first, { planId });
      await repeat(first, { planId });

      for (const scope of [sibling, other]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          expect(await tx`delete from app.membership_payments returning 1`).toHaveLength(0);
          expect(
            await tx`update app.membership_payments set state = 'done' returning 1`,
          ).toHaveLength(0);
          expect(
            await tx`update app.membership_subscriptions set status = 'past_due' returning 1`,
          ).toHaveLength(0);
        });
        expect((await failureOf(() => request(first, { planId }, scope))).code).toBe("42501");
        expect((await failureOf(() => repeat(first, { planId }, scope))).code).toBe("42501");
      }
      await asApp(sql, first, async (tx) => {
        for (const table of TABLES) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(1);
        }
      });
    });

    it.each(["community", "organisation"])(
      "refuses a key naming a row of another %s",
      async (other) => {
        const first = await community();
        const second = await community(other === "community" ? first.orgId : newId());
        const mine = await joined(first);
        const theirs = await joined(second);
        const theirPayment = await payment(second);
        const theirRepeat = await repeat(second);

        const cases: [Request, string][] = [
          [{ paymentId: theirPayment }, "membership_payments_payment_fk"],
          [{ membershipId: theirs.membershipId }, "membership_payments_membership_fk"],
          [
            { membershipId: mine.membershipId, termId: theirs.termId },
            "membership_payments_term_fk",
          ],
          [{ subscriptionId: theirRepeat }, "membership_payments_subscription_fk"],
          [{ planId: theirs.planId }, "membership_payments_plan_fk"],
        ];
        for (const [over, constraint] of cases) {
          const failure = await failureOf(() => request(first, over));
          expect(failure.constraint_name, constraint).toBe(constraint);
        }
        expect(
          (await failureOf(() => repeat(first, { membershipId: theirs.membershipId })))
            .constraint_name,
        ).toBe("membership_subscriptions_membership_fk");
        expect(
          (await failureOf(() => repeat(first, { planId: theirs.planId }))).constraint_name,
        ).toBe("membership_subscriptions_plan_fk");
      },
    );

    it("keeps a term with its own membership", async () => {
      const scope = await community();
      const first = await joined(scope);
      const second = await joined(scope);
      expect(
        (
          await failureOf(() =>
            request(scope, { membershipId: first.membershipId, termId: second.termId }),
          )
        ).constraint_name,
      ).toBe("membership_payments_term_fk");
      expect(
        (await failureOf(() => request(scope, { termId: first.termId }))).constraint_name,
      ).toBe("membership_payments_term_membership");
    });

    it("keeps a plan and a payment that a request names", async () => {
      const scope = await community();
      const planId = await plan(scope);
      const paymentId = await payment(scope);
      const subscriptionId = await repeat(scope);
      await request(scope, { planId, paymentId, subscriptionId });
      for (const [statement, constraint] of [
        [`delete from app.membership_plans where id = '${planId}'`, "membership_payments_plan_fk"],
        [`delete from app.payments where id = '${paymentId}'`, "membership_payments_payment_fk"],
        [
          `delete from app.membership_subscriptions where id = '${subscriptionId}'`,
          "membership_payments_subscription_fk",
        ],
      ] as const) {
        const failure = await failureOf(() => sql.unsafe(statement));
        expect(failure.constraint_name, statement).toBe(constraint);
      }
    });
  });

  describe("the checks and unique keys", () => {
    it.each([
      ["an unknown state", { state: "paid" }, "membership_payments_state"],
      [
        "an unknown reason",
        { state: "attention", reason: "deleted_contact" },
        "membership_payments_attention_reason",
      ],
      [
        "attention with no reason",
        { state: "attention", reason: null },
        "membership_payments_reason_given",
      ],
      [
        "a reason on a finished request",
        { state: "done", reason: "amount_differs" },
        "membership_payments_reason_given",
      ],
      ["an unknown plan type", { planType: "weekly" }, "membership_payments_plan_type"],
      ["an end before its start", { ends: "2029-12-31" }, "membership_payments_dates"],
      ["an amount below nothing", { amount: -1 }, "membership_payments_amount"],
      ["an amount over A$100,000", { amount: 10_000_001 }, "membership_payments_amount"],
      ["an invoice number below 1", { invoice: 0 }, "membership_payments_invoice_number"],
      ["an unknown receipt status", { receipt: "opened" }, "membership_payments_receipt_status"],
      ["a sent receipt with no time", { receipt: "sent" }, "membership_payments_receipt_sent_at"],
      [
        "a time on a receipt that waits",
        { receipt: "pending", receiptSentAt: NOW },
        "membership_payments_receipt_sent_at",
      ],
      ["a time with no receipt", { receiptSentAt: NOW }, "membership_payments_receipt_sent_at"],
      ["attempts below 0", { receiptAttempts: -1 }, "membership_payments_receipt_attempts"],
    ])("refuses %s on a request", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => request(scope, over))).constraint_name).toBe(constraint);
    });

    it("holds a name and an email together, and a phone and notes only with them", async () => {
      const scope = await community();
      for (const over of [
        { name: null },
        { email: null },
        { ...NOBODY, phone: BLOB },
        { ...NOBODY, notes: BLOB },
      ]) {
        expect((await failureOf(() => request(scope, over))).constraint_name).toBe(
          "membership_payments_payer",
        );
      }
      await request(scope, NOBODY);
    });

    it("refuses app an update of a payer's name or email", async () => {
      const scope = await community();
      const requestId = await request(scope);
      for (const column of ["name", "email"]) {
        const failure = await failureOf(() =>
          asApp(
            sql,
            scope,
            (tx) =>
              tx`update app.membership_payments set ${tx(column)} = null where id = ${requestId}`,
          ),
        );
        expect(failure.code, column).toBe("42501");
      }
    });

    it("allows each reason, each receipt status and the bounds", async () => {
      const scope = await community();
      for (const reason of [
        "no_single_contact",
        "already_has_plan",
        "amount_differs",
        "second_repeat",
        "membership_gone",
      ]) {
        await request(scope, { state: "attention", reason });
      }
      await request(scope, { state: "done", receipt: "pending", amount: 0 });
      await request(scope, { state: "done", receipt: "failed", amount: 10_000_000 });
      await request(scope, { state: "done", receipt: "sent", receiptSentAt: NOW });
    });

    it("uses a payment and an invoice number once, and allows many requests with neither", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const paymentId = await payment(scope);
      await request(scope, { paymentId, invoice: 1 });
      await request(sibling, { paymentId: await payment(sibling), invoice: 1 });
      await request(scope);
      await request(scope);
      expect((await failureOf(() => request(scope, { paymentId }))).constraint_name).toBe(
        "membership_payments_payment_unique",
      );
      expect((await failureOf(() => request(scope, { invoice: 1 }))).constraint_name).toBe(
        "membership_payments_invoice_unique",
      );
    });

    it.each([
      ["an unknown status", { status: "live" }, "membership_subscriptions_status"],
      ["an amount under A$1", { amount: 99 }, "membership_subscriptions_amount"],
      ["an amount over A$100,000", { amount: 10_000_001 }, "membership_subscriptions_amount"],
      ["cancelled with no time", { status: "cancelled" }, "membership_subscriptions_cancelled_at"],
      [
        "a cancelled time on a live repeat",
        { cancelled: NOW },
        "membership_subscriptions_cancelled_at",
      ],
    ])("refuses %s on a repeat", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => repeat(scope, over))).constraint_name).toBe(constraint);
    });

    it("records a provider subscription once for a community and account", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      await repeat(scope, { subscription: "sub_same" });
      await repeat(scope, { subscription: "sub_same", account: "acct_other" });
      await repeat(sibling, { subscription: "sub_same" });
      expect(
        (await failureOf(() => repeat(scope, { subscription: "sub_same" }))).constraint_name,
      ).toBe("membership_subscriptions_provider_unique");
    });

    it("keeps one live repeat for a membership", async () => {
      const scope = await community();
      const { membershipId } = await joined(scope);
      const first = await repeat(scope, { membershipId, status: "past_due" });
      expect((await failureOf(() => repeat(scope, { membershipId }))).constraint_name).toBe(
        "membership_subscriptions_live_unique",
      );
      // Marked for cancelling, or already cancelled: neither is live.
      await asApp(sql, scope, async (tx) => {
        await tx`update app.membership_subscriptions set cancel_requested_at = now() where id = ${first}`;
      });
      await repeat(scope, { membershipId, status: "cancelled", cancelled: NOW });
      await repeat(scope, { membershipId });
      // Any number with no membership.
      await repeat(scope);
      await repeat(scope);
    });
  });

  describe("a membership that goes", () => {
    // The direct connection answers a timestamp as text.
    const requestedAt = async (id: string) =>
      (await rowOf("membership_subscriptions", id))!.cancel_requested_at as string | null;

    it("marks a repeat for cancelling only when it loses its membership", async () => {
      const scope = await community();
      const { membershipId } = await joined(scope);
      const other = await joined(scope);
      const id = await repeat(scope);
      const set = (value: string | null) =>
        asApp(sql, scope, async (tx) => {
          await tx`update app.membership_subscriptions set membership_id = ${value} where id = ${id}`;
        });
      await set(null);
      await set(membershipId);
      await set(other.membershipId);
      await asApp(sql, scope, async (tx) => {
        await tx`update app.membership_subscriptions set status = 'past_due' where id = ${id}`;
      });
      expect(await requestedAt(id)).toBeNull();
      await set(null);
      expect(await requestedAt(id)).not.toBeNull();
    });

    it("keeps the time a cancel was first asked for", async () => {
      const scope = await community();
      const { membershipId } = await joined(scope);
      const requested = "2026-01-02T03:04:05Z";
      const id = await repeat(scope, { membershipId, requested });
      await asApp(sql, scope, async (tx) => {
        await tx`update app.membership_subscriptions set membership_id = null where id = ${id}`;
      });
      expect(new Date((await requestedAt(id))!)).toEqual(new Date(requested));
    });

    // A paid request, its ledger payment and its repeat, for one membership.
    async function paid(scope: Scope, personId?: string) {
      const member = await joined(scope, personId);
      const paymentId = await payment(scope);
      const subscriptionId = await repeat(scope, {
        membershipId: member.membershipId,
        planId: member.planId,
      });
      const requestId = await request(scope, {
        state: "done",
        paymentId,
        membershipId: member.membershipId,
        termId: member.termId,
        subscriptionId,
        planId: member.planId,
      });
      return { ...member, paymentId, subscriptionId, requestId };
    }

    async function hide(id: string): Promise<void> {
      await sql.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id = ${id}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
    }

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

    it.each([
      [
        "staff delete the contact and the sweep erases them",
        async (scope: Scope, member: { person: string }) => {
          await hide(member.person);
          await asApp(sql, scope, (tx) => tx`select app.purge_deleted_persons(50)`);
        },
      ],
      [
        "the parishioner closes their account",
        (scope: Scope, member: { person: string }) => closeAccount(scope, member.person),
      ],
      [
        "staff delete the membership",
        async (scope: Scope, member: { membershipId: string }) => {
          await asApp(sql, scope, async (tx) => {
            await tx`delete from app.membership_terms where membership_id = ${member.membershipId}`;
            await tx`delete from app.memberships where id = ${member.membershipId}`;
          });
        },
      ],
    ])("keeps the payment, linked to nobody, when %s", async (_name, erase) => {
      const scope = await community();
      const mine = await paid(scope);
      const others = await paid(scope);
      await erase(scope, mine);
      expect(await rowOf("memberships", mine.membershipId)).toBeUndefined();
      expect(await rowOf("membership_payments", mine.requestId)).toMatchObject({
        membership_id: null,
        term_id: null,
        payment_id: mine.paymentId,
        subscription_id: mine.subscriptionId,
        name: BLOB,
        email: BLOB,
      });
      expect(await rowOf("payments", mine.paymentId)).toBeDefined();
      expect(await rowOf("membership_subscriptions", mine.subscriptionId)).toMatchObject({
        membership_id: null,
        cancel_requested_at: expect.anything(),
        cancelled_at: null,
      });
      expect(await rowOf("membership_payments", others.requestId)).toMatchObject({
        membership_id: others.membershipId,
        term_id: others.termId,
      });
      expect(await requestedAt(others.subscriptionId)).toBeNull();
    });
  });

  describe("a contact that is hidden", () => {
    const times = async (id: string) => {
      const row = (await rowOf("membership_subscriptions", id))!;
      return [row.cancel_requested_at, row.cancelled_at] as (string | null)[];
    };

    it("marks its live repeat, and no other member's here or in another community", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const mine = await joined(scope);
      const second = await joined(scope, mine.person);
      const others = [await joined(scope), await joined(sibling)];
      const live = [
        await repeat(scope, { membershipId: mine.membershipId }),
        await repeat(scope, { membershipId: second.membershipId, status: "past_due" }),
      ];
      const untouched = [
        await repeat(scope, { membershipId: others[0]!.membershipId }),
        await repeat(sibling, { membershipId: others[1]!.membershipId }),
        await repeat(scope),
      ];

      expect(await hideAsApp(scope, mine.person)).toHaveLength(1);

      for (const id of live) {
        expect(await times(id)).toEqual([expect.anything(), null]);
      }
      for (const id of untouched) {
        expect(await times(id)).toEqual([null, null]);
      }
    });

    it("keeps the times of a repeat already marked or cancelled", async () => {
      const scope = await community();
      const { person, membershipId } = await joined(scope);
      const marked = await repeat(scope, { membershipId, requested: "2025-02-03T00:00:00Z" });
      const cancelled = await repeat(scope, {
        membershipId,
        status: "cancelled",
        cancelled: "2025-03-04T00:00:00Z",
      });
      const before = [await times(marked), await times(cancelled)];
      await hideAsApp(scope, person);
      expect([await times(marked), await times(cancelled)]).toEqual(before);
    });

    it("leaves the repeat marked when the contact is restored, and the community due", async () => {
      const scope = await community();
      const { person, membershipId } = await joined(scope);
      const id = await repeat(scope, { membershipId });
      await hideAsApp(scope, person);
      const marked = await times(id);
      expect(marked[0]).not.toBeNull();
      expect(await restoreAsApp(scope, person)).toHaveLength(1);
      expect(await times(id)).toEqual(marked);
      // Hidden again: the first time stays.
      await hideAsApp(scope, person);
      expect(await times(id)).toEqual(marked);
      const due = await asApp(
        sql,
        null,
        (tx) => tx`select community_id from app.due_membership_communities(500, null)`,
      );
      expect(due.map((r) => r.community_id)).toContain(scope.communityId);
    });

    it("can still be a contact with no membership", async () => {
      const scope = await community();
      expect(await hideAsApp(scope, await adult(scope))).toHaveLength(1);
    });
  });

  describe("settings, purposes and grants", () => {
    it("starts with prices that do not include GST, and lets app switch it", async () => {
      const scope = await community();
      await asApp(sql, scope, async (tx) => {
        const [row] = await tx`
          insert into app.membership_settings (org_id, community_id)
          values (${scope.orgId}, ${scope.communityId}) returning prices_include_gst
        `;
        expect(row).toEqual({ prices_include_gst: false });
        await tx`update app.membership_settings set prices_include_gst = true`;
      });
    });

    it("takes a donation or a membership payment, and no other purpose", async () => {
      const scope = await community();
      await payment(scope, { purpose: "donation" });
      await payment(scope, { purpose: "membership" });
      expect((await failureOf(() => payment(scope, { purpose: "shop" }))).constraint_name).toBe(
        "payments_purpose",
      );
      const [check] = await sql`
        select convalidated from pg_constraint where conname = 'payments_purpose'
          and conrelid = 'app.payments'::regclass
      `;
      expect(check).toEqual({ convalidated: true });
    });

    it("grants updates by column, and deletes on requests only", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql(TABLES)}
      `;
      const columns = (table: string, names: string) =>
        names.split(" ").map((column) => `${table}.${column}`);
      expect(rows.map((r) => `${r.table_name}.${r.column_name}`).sort()).toEqual(
        [
          ...columns("membership_payments", "attention_reason ends_on invoice_number"),
          ...columns("membership_payments", "membership_id notes phone receipt_attempts"),
          ...columns("membership_payments", "receipt_next_at receipt_sent_at receipt_status"),
          ...columns("membership_payments", "starts_on state subscription_id term_id"),
          ...columns("membership_subscriptions", "cancel_requested_at cancelled_at"),
          ...columns("membership_subscriptions", "membership_id next_payment_at status"),
        ].sort(),
      );
      for (const table of TABLES) {
        const [privileges] = await sql<Record<string, boolean>[]>`
          select has_table_privilege('app', ${`app.${table}`}, 'DELETE') as deletes,
            has_table_privilege('app', ${`app.${table}`}, 'TRUNCATE') as truncates
        `;
        expect(privileges, table).toEqual({
          deletes: table === "membership_payments",
          truncates: false,
        });
      }
    });
  });

  describe("app.due_membership_communities", () => {
    async function empty(): Promise<void> {
      for (const table of [
        "membership_payments",
        "membership_subscriptions",
        "membership_emails",
        "membership_terms",
        "memberships",
      ]) {
        await sql.unsafe(`delete from app.${table}`);
      }
    }

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const listed = async () => [
      ...(await asApp(
        sql,
        null,
        (tx) => tx`select * from app.due_membership_communities(500, null)`,
      )),
    ];

    // A membership with no term, so that only its repeat can make the community due.
    async function bare(scope: Scope, person?: string): Promise<string> {
      const personId = person ?? (await adult(scope));
      const membershipId = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.memberships
            (org_id, community_id, id, version, number, person_id, status, created_at, updated_at)
          values (${scope.orgId}, ${scope.communityId}, ${membershipId}, 1, ${(numbers += 1)},
            ${personId}, 'active', now(), now())
        `;
      });
      return membershipId;
    }

    const age = (requestId: string, interval: string) =>
      sql`update app.membership_payments set created_at = now() - ${interval}::interval where id = ${requestId}`;

    it("lists a repeat to cancel, a receipt that waits and an old unpaid request", async () => {
      await empty();
      const due: Scope[] = [];
      const reasons: ((scope: Scope) => Promise<unknown>)[] = [
        // A cancel asked for and not confirmed, with and without a membership.
        (scope) => repeat(scope, { requested: NOW }),
        async (scope) => repeat(scope, { membershipId: await bare(scope), requested: NOW }),
        // Hiding the contact marks the repeat.
        async (scope) => {
          const person = await adult(scope);
          await repeat(scope, { membershipId: await bare(scope, person) });
          await hideAsApp(scope, person);
        },
        (scope) => request(scope, { state: "done", receipt: "pending" }),
        async (scope) => age(await request(scope), "168 hours 1 minute"),
      ];
      for (const [index, reason] of reasons.entries()) {
        const scope = await community(newId(), id(index + 1));
        await reason(scope);
        due.push(scope);
      }

      const not: ((scope: Scope) => Promise<unknown>)[] = [
        (scope) => repeat(scope, { status: "cancelled", requested: NOW, cancelled: NOW }),
        async (scope) => {
          const person = await adult(scope);
          const membershipId = await bare(scope, person);
          await repeat(scope, { membershipId, status: "cancelled", cancelled: NOW });
          await hideAsApp(scope, person);
        },
        async (scope) => repeat(scope, { membershipId: await bare(scope) }),
        // A payer staff still have to match.
        (scope) => repeat(scope),
        // A hidden contact whose membership has no repeat.
        async (scope) => {
          const person = await adult(scope);
          await bare(scope, person);
          await hideAsApp(scope, person);
        },
        (scope) => request(scope, { state: "done" }),
        (scope) => request(scope, { state: "done", receipt: "failed" }),
        (scope) => request(scope, { state: "done", receipt: "sent", receiptSentAt: NOW }),
        async (scope) => age(await request(scope), "167 hours"),
        // A stub: the person is erased already, and it waits only for a late payment.
        async (scope) => age(await request(scope, NOBODY), "30 days"),
        async (scope) => age(await request(scope, { state: "attention" }), "30 days"),
        async (scope) => age(await request(scope, { state: "done" }), "30 days"),
      ];
      for (const [index, reason] of not.entries()) {
        await reason(await community(newId(), id(index + 100)));
      }

      expect(await listed()).toEqual(
        due.map((s) => ({ org_id: s.orgId, community_id: s.communityId })),
      );
    });

    it.each([
      ["168 hours", 0],
      ["168 hours 1 microsecond", 1],
    ])("counts a waiting request made %s ago %i times", async (interval, times) => {
      await empty();
      const scope = await community();
      const requestId = await request(scope);
      // One transaction, so that now() is the same for the row's age and the function.
      const rows = await sql.begin(async (tx) => {
        await tx`update app.membership_payments set created_at = now() - ${interval}::interval where id = ${requestId}`;
        await tx.unsafe("set local role app");
        return tx`select * from app.due_membership_communities(500, null)`;
      });
      expect(rows).toHaveLength(times);
    });
  });
});
