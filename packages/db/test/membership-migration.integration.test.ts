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

describe("membership migration 0074", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`mm-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`mm-c-${t}`}, 'au')`;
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

  type Plan = Partial<{
    status: string;
    name: string;
    type: string;
    price: number;
    startMonth: number | null;
    partYear: boolean;
    version: number;
    deleted: boolean;
  }>;

  async function plan(scope: Scope, over: Plan = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.membership_plans
          (org_id, community_id, id, version, status, name, type, price_cents, term_start_month,
           part_year_price, created_by, created_at, updated_at, deleted_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.version ?? 1},
          ${over.status ?? "published"}, ${over.name ?? `Plan ${(numbers += 1)}`}, ${over.type ?? "annual"},
          ${over.price ?? 12000}, ${over.startMonth ?? null}, ${over.partYear ?? false}, ${newId()},
          now(), now(), case when ${over.deleted === true} then now() end)
      `;
    });
    return id;
  }

  type Member = Partial<{
    personId: string | null;
    number: number;
    status: string;
    version: number;
  }>;
  let numbers = 0;

  async function member(scope: Scope, over: Member = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    const personId = over.personId === undefined ? await adult(scope) : over.personId;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.memberships
          (org_id, community_id, id, version, number, person_id, status, notes, created_by,
           created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.version ?? 1},
          ${over.number ?? (numbers += 1)}, ${personId}, ${over.status ?? "active"}, ${BLOB},
          ${newId()}, now(), now())
      `;
    });
    return id;
  }

  type Term = Partial<{
    planType: string;
    // Days from today in UTC.
    starts: number;
    ends: number;
    amount: number;
    invoice: number;
  }>;

  async function term(
    scope: Scope,
    membershipId: string,
    planId: string,
    over: Term = {},
    as: Scope = scope,
  ): Promise<string> {
    const id = newId();
    const starts = over.starts ?? -10;
    const ends = over.ends ?? 100;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.membership_terms
          (org_id, community_id, id, membership_id, plan_id, plan_name, plan_type, starts_on,
           ends_on, amount_cents, invoice_number, created_by, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${membershipId}, ${planId}, 'Family',
          ${over.planType ?? "annual"}, (now() at time zone 'utc')::date + ${starts}::int,
          (now() at time zone 'utc')::date + ${ends}::int, ${over.amount ?? 12000},
          ${over.invoice ?? (numbers += 1)}, ${newId()}, now())
      `;
    });
    return id;
  }

  type Email = Partial<{
    kind: string;
    status: string;
    reason: string | null;
    attempts: number;
  }>;

  async function email(
    scope: Scope,
    membershipId: string,
    termId: string,
    over: Email = {},
    as: Scope = scope,
  ): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.membership_emails
          (org_id, community_id, id, membership_id, term_id, kind, status, reason, attempts,
           next_attempt_at, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${membershipId}, ${termId},
          ${over.kind ?? "welcome"}, ${over.status ?? "waiting"}, ${over.reason ?? null},
          ${over.attempts ?? 0}, now(), now())
      `;
    });
    return id;
  }

  // A membership with one term, and the plan they use.
  async function joined(scope: Scope, over: Member = {}, termOver: Term = {}) {
    const planId = await plan(scope);
    const membershipId = await member(scope, over);
    const termId = await term(scope, membershipId, planId, termOver);
    return { planId, membershipId, termId };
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

  const TABLES = [
    "membership_emails",
    "membership_plans",
    "membership_settings",
    "membership_terms",
    "memberships",
  ];

  describe("tenancy", () => {
    it("has RLS and FORCE RLS on the five tables, with definer reads for the timer only", async () => {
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
      const isolation = (tablename: string) => ({
        tablename,
        policyname: "community_isolation",
        roles: "{public}",
      });
      const definer = (tablename: string) => ({
        tablename,
        policyname: `${tablename}_definer_read`,
        roles: "{migrator}",
      });
      expect([...policies]).toEqual([
        isolation("membership_emails"),
        definer("membership_emails"),
        isolation("membership_plans"),
        isolation("membership_settings"),
        isolation("membership_terms"),
        definer("membership_terms"),
        isolation("memberships"),
        definer("memberships"),
      ]);
    });

    it("keeps another community from reading or writing a row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const other = await community();
      const { planId, membershipId, termId } = await joined(first);
      await email(first, membershipId, termId);
      await asApp(sql, first, async (tx) => {
        await tx`insert into app.membership_settings (org_id, community_id) values (${first.orgId}, ${first.communityId})`;
      });

      for (const scope of [sibling, other]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          for (const table of ["membership_emails", "membership_terms", "memberships"]) {
            expect(await tx.unsafe(`delete from app.${table} returning 1`), table).toHaveLength(0);
          }
          expect(await tx`update app.memberships set version = 2 returning 1`).toHaveLength(0);
          expect(await tx`update app.membership_plans set version = 2 returning 1`).toHaveLength(0);
          expect(
            await tx`update app.membership_settings set next_number = 2 returning 1`,
          ).toHaveLength(0);
        });
        expect((await failureOf(() => plan(first, {}, scope))).code).toBe("42501");
        expect((await failureOf(() => term(first, membershipId, planId, {}, scope))).code).toBe(
          "42501",
        );
        expect((await failureOf(() => email(first, membershipId, termId, {}, scope))).code).toBe(
          "42501",
        );
      }
      await asApp(sql, first, async (tx) => {
        for (const table of TABLES) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(1);
        }
      });
    });

    it("refuses a term or an email naming another community's row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const mine = await joined(first);
      const theirs = await joined(sibling);

      expect(
        (await failureOf(() => term(first, theirs.membershipId, mine.planId, { starts: 1 })))
          .constraint_name,
      ).toBe("membership_terms_membership_fk");
      expect(
        (await failureOf(() => term(first, mine.membershipId, theirs.planId, { starts: 1 })))
          .constraint_name,
      ).toBe("membership_terms_plan_fk");
      expect(
        (await failureOf(() => email(first, theirs.membershipId, mine.termId))).constraint_name,
      ).toMatch(/^membership_emails_(membership|term)_fk$/);
      expect(
        (await failureOf(() => email(first, mine.membershipId, theirs.termId))).constraint_name,
      ).toBe("membership_emails_term_fk");
      // Another membership of the same community: its term is not this one's.
      const second = await joined(first);
      expect(
        (await failureOf(() => email(first, mine.membershipId, second.termId))).constraint_name,
      ).toBe("membership_emails_term_fk");
    });

    it("takes a new member only for a visible adult of the same community", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      for (const personId of [
        await adult(sibling),
        await adult(scope, true),
        await minor(scope),
        null,
      ]) {
        const failure = await failureOf(() => member(scope, { personId }));
        expect(failure.constraint_name, String(personId)).toBe("memberships_visible_adult");
      }
    });

    it("refuses deleting what another row holds", async () => {
      const scope = await community();
      const personId = await adult(scope);
      const { planId, membershipId, termId } = await joined(scope, { personId });
      await email(scope, membershipId, termId);
      for (const statement of [
        `delete from app.memberships where id = '${membershipId}'`,
        `delete from app.membership_terms where id = '${termId}'`,
      ]) {
        const failure = await failureOf(() => asApp(sql, scope, (tx) => tx.unsafe(statement)));
        expect(failure.code, statement).toBe("23503");
      }
      const plans = await failureOf(
        () => sql`delete from app.membership_plans where id = ${planId}`,
      );
      expect(plans.constraint_name).toBe("membership_terms_plan_fk");
      // The app role may not delete a contact; the owner still cannot while a membership names it.
      const kept = await failureOf(() => sql`delete from app.persons where id = ${personId}`);
      expect(kept.constraint_name).toBe("memberships_person_fk");
    });
  });

  describe("the unique keys", () => {
    it("keeps membership and invoice numbers unique in a community only", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const first = await joined(scope, { number: 1 }, { invoice: 1 });
      await joined(sibling, { number: 1 }, { invoice: 1 });
      expect((await failureOf(() => member(scope, { number: 1 }))).constraint_name).toBe(
        "memberships_number_unique",
      );
      const second = await member(scope);
      expect(
        (await failureOf(() => term(scope, second, first.planId, { invoice: 1 }))).constraint_name,
      ).toBe("membership_terms_invoice_unique");
    });

    it("keeps a plan's name unique, whatever the capitals, among plans not deleted", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      await plan(scope, { name: "Family" });
      await plan(sibling, { name: "Family" });
      for (const name of ["Family", "FAMILY"]) {
        expect((await failureOf(() => plan(scope, { name }))).constraint_name).toBe(
          "membership_plans_name_unique",
        );
      }
      await plan(scope, { name: "Single", deleted: true });
      await plan(scope, { name: "Single", deleted: true });
      await plan(scope, { name: "Single" });
    });

    it("keeps one term for a start date, and one email for a term and kind", async () => {
      const scope = await community();
      const { planId, membershipId, termId } = await joined(scope);
      expect((await failureOf(() => term(scope, membershipId, planId))).constraint_name).toBe(
        "membership_terms_start_unique",
      );
      for (const kind of ["welcome", "renewal", "expired"]) {
        await email(scope, membershipId, termId, { kind });
        expect(
          (await failureOf(() => email(scope, membershipId, termId, { kind }))).constraint_name,
          kind,
        ).toBe("membership_emails_term_kind_unique");
      }
    });
  });

  describe("the checks and grants", () => {
    it.each([
      ["a version below 1", { version: 0 }, "membership_plans_version"],
      ["an unknown status", { status: "live" }, "membership_plans_status"],
      ["an unknown type", { type: "weekly" }, "membership_plans_type"],
      ["a price below nothing", { price: -1 }, "membership_plans_price"],
      ["a price over A$100,000", { price: 10_000_001 }, "membership_plans_price"],
      [
        "a month that is not one",
        { startMonth: 13, partYear: true },
        "membership_plans_start_month",
      ],
      [
        "a part-year price on a Monthly plan",
        { type: "monthly", startMonth: 7, partYear: true },
        "membership_plans_part_year",
      ],
      [
        "a year start on a Monthly plan",
        { type: "monthly", startMonth: 7 },
        "membership_plans_part_year",
      ],
      ["a year start with no part-year price", { startMonth: 7 }, "membership_plans_part_year"],
      ["a part-year price with no year start", { partYear: true }, "membership_plans_part_year"],
    ])("refuses %s on a plan", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => plan(scope, over))).constraint_name).toBe(constraint);
    });

    it.each([
      ["an empty name", "", "membership_plans_name_len"],
      ["a name over 120 characters", "x".repeat(121), "membership_plans_name_len"],
      ["a name with an email address", "Ask a@b.test", "membership_plans_name_no_personal_data"],
      ["a name with a web address", "See https://x", "membership_plans_name_no_personal_data"],
      ["a name with seven digits", "Call 0000000", "membership_plans_name_no_personal_data"],
    ])("refuses %s, since the name is sent to Stripe", async (_name, name, constraint) => {
      const scope = await community();
      expect((await failureOf(() => plan(scope, { name }))).constraint_name).toBe(constraint);
    });

    it("allows a name of 120 characters, and six digits", async () => {
      const scope = await community();
      await plan(scope, { name: "x".repeat(120) });
      await plan(scope, { name: "Class of 202627" });
    });

    it("lets a membership and a term have no staff author, and no plan", async () => {
      const scope = await community();
      const { membershipId, termId } = await joined(scope);
      await sql`update app.memberships set created_by = null where id = ${membershipId}`;
      await sql`update app.membership_terms set created_by = null where id = ${termId}`;
      const planId = await plan(scope);
      const refused = await failureOf(
        () => sql`update app.membership_plans set created_by = null where id = ${planId}`,
      );
      expect(refused.code).toBe("23502");
    });

    it("allows a free plan, the highest price and a part-year price", async () => {
      const scope = await community();
      await plan(scope, { price: 0, type: "monthly", status: "draft" });
      await plan(scope, { price: 10_000_000 });
      await plan(scope, { startMonth: 7, partYear: true });
    });

    it.each([
      ["a version below 1", { version: 0 }, "memberships_version"],
      ["a number below 1", { number: 0 }, "memberships_number"],
      ["an expired status, which follows the date", { status: "expired" }, "memberships_status"],
    ])("refuses %s on a membership", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => member(scope, over))).constraint_name).toBe(constraint);
    });

    it.each([
      ["an unknown plan type", { planType: "weekly" }, "membership_terms_plan_type"],
      ["an end before its start", { starts: 5, ends: 4 }, "membership_terms_dates"],
      ["an amount below nothing", { amount: -1 }, "membership_terms_amount"],
      ["an invoice number below 1", { invoice: 0 }, "membership_terms_invoice_number"],
    ])("refuses %s on a term", async (_name, over, constraint) => {
      const scope = await community();
      const planId = await plan(scope);
      const membershipId = await member(scope);
      expect((await failureOf(() => term(scope, membershipId, planId, over))).constraint_name).toBe(
        constraint,
      );
    });

    it.each([
      ["an unknown kind", { kind: "reminder" }, "membership_emails_kind"],
      ["an unknown status", { status: "opened" }, "membership_emails_status"],
      ["an unknown reason", { status: "not_sent", reason: "bounced" }, "membership_emails_reason"],
      ["not sent with no reason", { status: "not_sent" }, "membership_emails_reason_given"],
      [
        "a reason on a sent email",
        { status: "sent", reason: "too_late" },
        "membership_emails_reason_given",
      ],
      ["attempts below 0", { attempts: -1 }, "membership_emails_attempts"],
    ])("refuses %s on an email", async (_name, over, constraint) => {
      const scope = await community();
      const { membershipId, termId } = await joined(scope);
      expect(
        (await failureOf(() => email(scope, membershipId, termId, over))).constraint_name,
      ).toBe(constraint);
    });

    it("allows a term of one day and each reason an email was not sent", async () => {
      const scope = await community();
      const { planId, membershipId } = await joined(scope);
      await term(scope, membershipId, planId, { starts: 200, ends: 200, amount: 0 });
      for (const reason of ["no_address", "contact_unavailable", "switched_off", "too_late"]) {
        const next = await joined(scope);
        await email(scope, next.membershipId, next.termId, { status: "not_sent", reason });
      }
    });

    it("starts each community's counters at 1, with the three emails on", async () => {
      const scope = await community();
      const rows = await asApp(sql, scope, async (tx) => {
        return tx`
          insert into app.membership_settings (org_id, community_id)
          values (${scope.orgId}, ${scope.communityId}) returning *
        `;
      });
      expect(rows[0]).toMatchObject({
        next_number: 1,
        next_invoice_number: 1,
        welcome_enabled: true,
        renewal_enabled: true,
        expired_enabled: true,
        welcome_subject: null,
        expired_body: null,
      });
      for (const [column, constraint] of [
        ["next_number", "membership_settings_next_number"],
        ["next_invoice_number", "membership_settings_next_invoice_number"],
      ] as const) {
        const failure = await failureOf(() =>
          asApp(sql, scope, (tx) => tx.unsafe(`update app.membership_settings set ${column} = 0`)),
        );
        expect(failure.constraint_name).toBe(constraint);
      }
    });

    it("grants updates by column, and deletes on memberships, terms and emails only", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql(TABLES)}
        order by table_name, column_name
      `;
      const columns = (table: string, names: string) =>
        names.split(" ").map((column) => `${table}.${column}`);
      expect(rows.map((r) => `${r.table_name}.${r.column_name}`).sort()).toEqual(
        [
          ...columns("membership_emails", "attempted_at attempts hidden_at next_attempt_at"),
          ...columns("membership_emails", "reason status"),
          ...columns("membership_plans", "deleted_at description features name part_year_price"),
          ...columns("membership_plans", "price_cents status term_start_month type updated_at"),
          ...columns("membership_plans", "version"),
          ...columns("membership_settings", "expired_body expired_enabled expired_subject"),
          ...columns("membership_settings", "next_invoice_number next_number prices_include_gst"),
          ...columns("membership_settings", "renewal_body"),
          ...columns("membership_settings", "renewal_enabled renewal_subject welcome_body"),
          ...columns("membership_settings", "welcome_enabled welcome_subject"),
          ...columns("membership_terms", "amount_cents ends_on expired_noted_at plan_id"),
          ...columns("membership_terms", "plan_name plan_type starts_on"),
          ...columns("memberships", "emails_enabled notes status updated_at version"),
        ].sort(),
      );
      const deletable = new Set(["membership_emails", "membership_terms", "memberships"]);
      for (const table of TABLES) {
        const [privileges] = await sql<Record<string, boolean>[]>`
          select has_table_privilege('app', ${`app.${table}`}, 'DELETE') as deletes,
            has_table_privilege('app', ${`app.${table}`}, 'TRUNCATE') as truncates
        `;
        expect(privileges, table).toEqual({ deletes: deletable.has(table), truncates: false });
      }
    });
  });

  describe("the widened checks", () => {
    it("accepts the permission and the four activity kinds, and no unknown kind", async () => {
      const scope = await community();
      const roleId = newId();
      const personId = await adult(scope);
      const activity = (kind: string) =>
        asApp(sql, scope, async (tx) => {
          await tx`
            insert into app.person_activity
              (id, org_id, community_id, person_id, actor_user_id, kind, occurred_at)
            values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${newId()},
              ${kind}, now())
          `;
        });
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (org_id, community_id, id, key, name, description)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'registrar', 'Registrar', 'Members')
        `;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'membership.manage')
        `;
      });
      for (const kind of [
        "membership_added",
        "membership_renewed",
        "membership_expired",
        "membership_status_changed",
      ]) {
        await activity(kind);
      }
      expect((await failureOf(() => activity("membership_cancelled"))).constraint_name).toBe(
        "person_activity_kind",
      );
      const [check] = await sql`
        select convalidated from pg_constraint where conname = 'person_activity_kind'
          and conrelid = 'app.person_activity'::regclass
      `;
      expect(check).toEqual({ convalidated: true });
    });

    it("accepts a message to members with no ids, and no announcement to them", async () => {
      const scope = await community();
      const broadcast = (kind: "message" | "announcement", ids: string[]) =>
        asApp(sql, scope, async (tx) => {
          const announcement = kind === "announcement";
          await tx`
            insert into app.broadcasts
              (org_id, community_id, id, client_key, created_by, status, subject, body,
               scheduled_at, next_attempt_at, kind, item_type, item_id, audience, audience_ids)
            values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${newId()}, ${newId()},
              'scheduled', ${announcement ? null : BLOB}, ${announcement ? null : BLOB}, now(), now(),
              ${kind}, ${announcement ? "notice" : null}, ${announcement ? newId() : null},
              'members', ${ids}::uuid[])
          `;
        });
      await broadcast("message", []);
      expect((await failureOf(() => broadcast("message", [newId()]))).constraint_name).toBe(
        "broadcasts_audience_ids",
      );
      expect((await failureOf(() => broadcast("announcement", []))).constraint_name).toBe(
        "broadcasts_audience",
      );
      for (const channel of ["email", "push"]) {
        const failure = await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`
              insert into app.announcements
                (org_id, community_id, item_type, item_id, channel, enabled, audience, set_by,
                 updated_at)
              values (${scope.orgId}, ${scope.communityId}, 'notice', ${newId()}, ${channel}, true,
                'members', ${newId()}, now())
            `;
          }),
        );
        expect(failure.constraint_name, channel).toBe("announcements_audience");
      }
    });
  });

  describe("app.due_membership_communities", () => {
    const call = "select * from app.due_membership_communities(10, null)";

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
            tx.unsafe(`select * from app.due_membership_communities(${limit}, null)`),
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
        where n.nspname = 'app' and p.proname = 'due_membership_communities'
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

    it("lists communities with an active last term near its end, or an email that waits, by id, in pages", async () => {
      for (const table of ["membership_emails", "membership_terms", "memberships"]) {
        await sql.unsafe(`delete from app.${table}`);
      }
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const due: Scope[] = [];
      // Listed: the two ends of the window and today, twice each.
      for (const [index, ends] of [32, 0, -9].entries()) {
        const scope = await community(newId(), id(index + 1));
        await joined(scope, {}, { starts: -400, ends });
        await joined(scope, {}, { starts: -400, ends });
        due.push(scope);
      }
      // Listed: an email that waits, whatever the membership's status and dates.
      for (const [index, status] of ["pending", "inactive"].entries()) {
        const scope = await community(newId(), id(index + 10));
        const { membershipId, termId } = await joined(scope, { status }, { ends: 300 });
        await email(scope, membershipId, termId);
        due.push(scope);
      }
      const not: [string, number, string | null][] = [
        ["active", 33, null],
        ["active", -10, null],
        ["pending", 0, null],
        ["inactive", 0, null],
        ["active", 300, "sent"],
        ["active", 300, "failed"],
      ];
      for (const [index, [status, ends, sent]] of not.entries()) {
        const scope = await community(newId(), id(index + 100));
        const { membershipId, termId } = await joined(scope, { status }, { starts: -400, ends });
        if (sent !== null) {
          await email(scope, membershipId, termId, { status: sent });
        }
      }
      // Renewed: the old term is near its end, and the last one is not.
      const renewed = await community(newId(), id(200));
      const { planId, membershipId } = await joined(renewed, {}, { starts: -300, ends: 5 });
      await term(renewed, membershipId, planId, { starts: 6, ends: 370 });

      const page = (limit: number, after: string | null) =>
        asApp(
          sql,
          null,
          (tx) => tx`select * from app.due_membership_communities(${limit}, ${after})`,
        );
      const row = (s: Scope) => ({ org_id: s.orgId, community_id: s.communityId });
      expect([...(await page(500, null))]).toEqual(due.map(row));
      expect([...(await page(3, null))]).toEqual(due.slice(0, 3).map(row));
      expect([...(await page(3, id(3)))]).toEqual(due.slice(3).map(row));
    });
  });
});
