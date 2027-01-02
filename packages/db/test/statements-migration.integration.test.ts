import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const TABLES = ["giving_statement_gifts", "giving_statement_runs", "giving_statements"];
const YEAR = 2027;

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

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

describe("statements for all donors, migration 0084", () => {
  let database: FreshDatabase;
  let sql: Sql;
  const SEALED = Buffer.from("0123456789abcdef0123456789abcdef");

  const asApp = <T>(scope: Scope | null, work: (tx: Tx) => Promise<T>) =>
    asRole(sql, "app", scope, work);

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`st-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`st-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  async function person(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
          'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  // A gift added by hand, with an address.
  async function gift(scope: Scope, personId: string | null = null): Promise<string> {
    const campaignId = newId();
    const paymentId = newId();
    const id = newId();
    await asApp(scope, async (tx) => {
      await tx`
        insert into app.giving_campaigns
          (org_id, community_id, id, title, description, slug, status, author_user_id,
           created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
          ${`roof-${campaignId}`}, 'active', ${newId()}, now(), now())
      `;
      await tx`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider,
           status, created_at, settled_at)
        values (${scope.orgId}, ${scope.communityId}, ${paymentId},
          ${`ref${paymentId.replaceAll("-", "")}`}, 'donation', ${id}, 5000, 'manual', 'paid',
          now(), now())
      `;
      await tx`
        insert into app.donations
          (org_id, community_id, id, campaign_id, payment_id, frequency, donor_email,
           donor_email_bidx, method, person_id, entered_by, entered_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${campaignId}, ${paymentId}, 'once',
          ${SEALED}, ${SEALED}, 'cash', ${personId}, ${newId()}, now())
      `;
    });
    return id;
  }

  type Run = Partial<{ ended: boolean; reason: string | null; stoppedBy: string | null }>;

  async function run(scope: Scope, over: Run = {}): Promise<string> {
    const id = newId();
    await asApp(scope, async (tx) => {
      await tx`
        insert into app.giving_statement_runs
          (org_id, community_id, id, financial_year, started_by, started_at, ended_at,
           end_reason, stopped_by)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${YEAR}, ${newId()}, now(),
          case when ${over.ended === true} then now() end, ${over.reason ?? null},
          ${over.stoppedBy ?? null})
      `;
    });
    return id;
  }

  const ended = (scope: Scope) => run(scope, { ended: true, reason: "finished" });

  type Statement = Partial<{
    runId: string | null;
    personId: string | null;
    donationId: string | null;
    year: number;
    status: string;
    total: number | null;
  }>;

  async function statement(scope: Scope, over: Statement): Promise<string> {
    const id = newId();
    await asApp(scope, async (tx) => {
      await tx`
        insert into app.giving_statements
          (org_id, community_id, id, run_id, financial_year, person_id, donation_id, status,
           status_at, total_cents)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.runId ?? null},
          ${over.year ?? YEAR}, ${over.personId ?? null}, ${over.donationId ?? null},
          ${over.status ?? "failed"}, now(), ${over.total ?? null})
      `;
    });
    return id;
  }

  async function listed(scope: Scope, statementId: string, donationId: string): Promise<void> {
    await asApp(scope, async (tx) => {
      await tx`
        insert into app.giving_statement_gifts (org_id, community_id, statement_id, donation_id)
        values (${scope.orgId}, ${scope.communityId}, ${statementId}, ${donationId})
      `;
    });
  }

  const statementsOf = async (...ids: string[]) => [
    ...(await sql`select * from app.giving_statements where id in ${sql(ids)} order by id`),
  ];
  const giftRowsOf = async (...statementIds: string[]) => [
    ...(await sql`
      select * from app.giving_statement_gifts
      where statement_id in ${sql(statementIds)}
      order by statement_id, donation_id
    `),
  ];

  const refused = (constraint: string) => ({ constraint_name: constraint });

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  describe("a run", () => {
    it("ends with one of the three reasons, and only then has one", async () => {
      const scope = await community();
      for (const reason of ["finished", "too_old"]) {
        await expect(run(scope, { ended: true, reason })).resolves.toBeTruthy();
      }
      await expect(
        run(scope, { ended: true, reason: "stopped", stoppedBy: newId() }),
      ).resolves.toBeTruthy();
      await expect(run(scope, { ended: true, reason: "paused" })).rejects.toMatchObject(
        refused("giving_statement_runs_end_reason"),
      );
      await expect(run(scope, { ended: true })).rejects.toMatchObject(
        refused("giving_statement_runs_ended"),
      );
      await expect(run(scope, { reason: "finished" })).rejects.toMatchObject(
        refused("giving_statement_runs_ended"),
      );
    });

    it("says who stopped it exactly when it was stopped", async () => {
      const scope = await community();
      const wrong = refused("giving_statement_runs_stopped_by");
      await expect(run(scope, { ended: true, reason: "stopped" })).rejects.toMatchObject(wrong);
      for (const over of [
        { ended: true, reason: "finished", stoppedBy: newId() },
        { ended: true, reason: "too_old", stoppedBy: newId() },
        { stoppedBy: newId() },
      ]) {
        await expect(run(scope, over)).rejects.toMatchObject(wrong);
      }
    });

    it("is the only open one of its community, beside any number of ended ones", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      await ended(scope);
      await ended(scope);
      await expect(run(scope)).resolves.toBeTruthy();
      await expect(run(scope)).rejects.toMatchObject(refused("giving_statement_runs_one_open"));
      await expect(ended(scope)).resolves.toBeTruthy();
      await expect(run(sibling)).resolves.toBeTruthy();
    });
  });

  describe("a statement", () => {
    it("is to a contact or to an address's gift, never both or neither", async () => {
      const scope = await community();
      const personId = await person(scope);
      const donationId = await gift(scope);
      await expect(statement(scope, { personId })).resolves.toBeTruthy();
      await expect(statement(scope, { donationId })).resolves.toBeTruthy();
      for (const over of [{ personId, donationId }, {}]) {
        await expect(statement(scope, over)).rejects.toMatchObject(
          refused("giving_statements_donor"),
        );
      }
    });

    it("has one of five states, waits only in a run, and is not asked for again at first", async () => {
      const scope = await community();
      const runId = await run(scope);
      for (const status of ["waiting", "sending", "sent", "failed", "unsure"]) {
        const id = await statement(scope, {
          personId: await person(scope),
          runId,
          status,
          total: 5000,
        });
        expect((await statementsOf(id))[0]).toMatchObject({ status, again: false });
      }
      const personId = await person(scope);
      await expect(statement(scope, { personId, status: "queued" })).rejects.toMatchObject(
        refused("giving_statements_status"),
      );
      await expect(statement(scope, { personId, status: "waiting" })).rejects.toMatchObject(
        refused("giving_statements_waiting_run"),
      );
      // One sent singly is claimed and settled without a run.
      for (const status of ["sending", "sent", "failed", "unsure"]) {
        await expect(
          statement(scope, { personId: await person(scope), status, total: 0 }),
        ).resolves.toBeTruthy();
      }
    });

    it("has a total that is not negative, and always one once sent", async () => {
      const scope = await community();
      const personId = await person(scope);
      await expect(statement(scope, { personId, status: "sent" })).rejects.toMatchObject(
        refused("giving_statements_sent_total"),
      );
      await expect(statement(scope, { personId, total: -1 })).rejects.toMatchObject(
        refused("giving_statements_total"),
      );
      for (const status of ["sending", "failed", "unsure"]) {
        const other = await person(scope);
        await expect(statement(scope, { personId: other, status })).resolves.toBeTruthy();
        await expect(
          statement(scope, { personId: await person(scope), status, total: 100 }),
        ).resolves.toBeTruthy();
      }
    });

    it("is queued once for a contact and a year", async () => {
      const scope = await community();
      const runId = await run(scope);
      const personId = await person(scope);
      await statement(scope, { personId, runId, status: "waiting" });
      const twice = refused("giving_statements_one_queued");
      for (const status of ["waiting", "sending"]) {
        await expect(statement(scope, { personId, runId, status })).rejects.toMatchObject(twice);
      }
      for (const status of ["sent", "failed", "unsure"]) {
        await expect(statement(scope, { personId, status, total: 1 })).resolves.toBeTruthy();
      }
      await expect(
        statement(scope, { personId, runId, status: "waiting", year: YEAR - 1 }),
      ).resolves.toBeTruthy();
      await expect(
        statement(scope, { personId: await person(scope), runId, status: "waiting" }),
      ).resolves.toBeTruthy();
      // A second row of one kind is refused by an update too.
      const later = await statement(scope, { personId });
      await expect(
        sql`update app.giving_statements set status = 'sending' where id = ${later}`,
      ).rejects.toMatchObject(twice);
    });

    it("does not keep an address single in the database, which its lock does", async () => {
      const scope = await community();
      const runId = await run(scope);
      const donationId = await gift(scope);
      await statement(scope, { donationId, runId, status: "waiting" });
      await expect(
        statement(scope, { donationId, runId, status: "waiting" }),
      ).resolves.toBeTruthy();
    });

    it("takes its run, contact and gift from its own community only", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const other = await community();
      for (const elsewhere of [sibling, other]) {
        const personId = await person(scope);
        await expect(
          statement(scope, {
            personId,
            runId: await run(elsewhere, { ended: true, reason: "finished" }),
          }),
        ).rejects.toMatchObject(refused("giving_statements_run_fk"));
        await expect(statement(scope, { personId: await person(elsewhere) })).rejects.toMatchObject(
          refused("giving_statements_person_fk"),
        );
        await expect(statement(scope, { donationId: await gift(elsewhere) })).rejects.toMatchObject(
          refused("giving_statements_donation_fk"),
        );
        const mine = await statement(scope, { personId });
        await expect(listed(scope, mine, await gift(elsewhere))).rejects.toMatchObject(
          refused("giving_statement_gifts_donation_fk"),
        );
        const theirs = await statement(elsewhere, { personId: await person(elsewhere) });
        await expect(listed(scope, theirs, await gift(scope))).rejects.toMatchObject(
          refused("giving_statement_gifts_statement_fk"),
        );
      }
    });

    it("lists a gift once, and goes with its gift list", async () => {
      const scope = await community();
      const donationId = await gift(scope);
      const second = await gift(scope);
      const id = await statement(scope, { donationId, status: "sent", total: 10000 });
      await listed(scope, id, donationId);
      await listed(scope, id, second);
      await expect(listed(scope, id, donationId)).rejects.toMatchObject(
        refused("giving_statement_gifts_org_id_statement_id_donation_id_pk"),
      );
      await asApp(scope, (tx) => tx`delete from app.giving_statements where id = ${id}`);
      expect(await giftRowsOf(id)).toEqual([]);
    });

    it("holds on to its run and to a gift it names", async () => {
      const scope = await community();
      const runId = await run(scope);
      const first = await gift(scope);
      const second = await gift(scope);
      const id = await statement(scope, { donationId: first, runId });
      await listed(scope, id, second);
      await expect(
        sql`delete from app.giving_statement_runs where id = ${runId}`,
      ).rejects.toMatchObject(refused("giving_statements_run_fk"));
      await expect(sql`delete from app.donations where id = ${first}`).rejects.toMatchObject(
        refused("giving_statements_donation_fk"),
      );
      await expect(sql`delete from app.donations where id = ${second}`).rejects.toMatchObject(
        refused("giving_statement_gifts_donation_fk"),
      );
    });
  });

  describe("tenancy", () => {
    it("has row security forced, with the community rule and one read for the due function", async () => {
      const rows = await sql`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(TABLES)}
        order by c.relname
      `;
      expect([...rows]).toEqual(TABLES.map((relname) => ({ relname, rls: true, forced: true })));
      const policies = await sql`
        select tablename, policyname, roles::text as roles, cmd from pg_policies
        where schemaname = 'app' and tablename in ${sql(TABLES)}
        order by tablename, policyname
      `;
      const isolation = (tablename: string) => ({
        tablename,
        policyname: "community_isolation",
        roles: "{public}",
        cmd: "ALL",
      });
      expect([...policies]).toEqual([
        isolation("giving_statement_gifts"),
        isolation("giving_statement_runs"),
        {
          tablename: "giving_statement_runs",
          policyname: "giving_statement_runs_definer_read",
          roles: "{migrator}",
          cmd: "SELECT",
        },
        isolation("giving_statements"),
      ]);
    });

    async function seeded(scope: Scope): Promise<void> {
      const donationId = await gift(scope);
      const id = await statement(scope, { donationId, runId: await run(scope) });
      await listed(scope, id, donationId);
    }

    it("shows and changes a community's rows to that community only", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const other = await community();
      await seeded(scope);
      for (const elsewhere of [sibling, other]) {
        await asApp(elsewhere, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          expect((await tx`update app.giving_statements set status = 'unsure'`).count).toBe(0);
          expect((await tx`delete from app.giving_statements`).count).toBe(0);
          expect((await tx`delete from app.giving_statement_gifts`).count).toBe(0);
        });
        // The owner is bound too.
        await asRole(sql, "migrator", elsewhere, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
        });
      }
      await asApp(scope, async (tx) => {
        for (const table of TABLES) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(1);
        }
      });
    });

    it("takes no row for another community", async () => {
      const scope = await community();
      const other = await community();
      const foreign = (work: (tx: Tx) => Promise<unknown>) =>
        expect(asApp(other, work)).rejects.toThrow(/row-level security/);
      await foreign(
        (tx) => tx`
          insert into app.giving_statement_runs
            (org_id, community_id, id, financial_year, started_by, started_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${YEAR}, ${newId()}, now())
        `,
      );
      const personId = await person(scope);
      await foreign(
        (tx) => tx`
          insert into app.giving_statements
            (org_id, community_id, id, financial_year, person_id, status, status_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${YEAR}, ${personId},
            'failed', now())
        `,
      );
      const id = await statement(scope, { personId });
      const donationId = await gift(scope);
      await foreign(
        (tx) => tx`
          insert into app.giving_statement_gifts (org_id, community_id, statement_id, donation_id)
          values (${scope.orgId}, ${scope.communityId}, ${id}, ${donationId})
        `,
      );
    });

    it("answers nothing without a scope", async () => {
      await seeded(await community());
      for (const table of TABLES) {
        await expect(asApp(null, (tx) => tx.unsafe(`select 1 from app.${table}`))).rejects.toThrow(
          /app\.org_id|invalid input syntax for type uuid/,
        );
      }
    });

    it("has no grant for the identity or platform role", async () => {
      for (const role of ["identity", "platform"]) {
        for (const table of TABLES) {
          await expect(
            asRole(sql, role, null, (tx) => tx.unsafe(`select 1 from app.${table}`)),
          ).rejects.toThrow(/permission denied/);
        }
      }
    });
  });

  it("lets the app change only how a run ended and how a statement stands", async () => {
    const rows = await sql`
      select t.name,
        has_table_privilege('app', 'app.' || t.name, 'SELECT') as sel,
        has_table_privilege('app', 'app.' || t.name, 'INSERT') as ins,
        has_table_privilege('app', 'app.' || t.name, 'UPDATE') as upd,
        has_table_privilege('app', 'app.' || t.name, 'DELETE') as del,
        has_table_privilege('app', 'app.' || t.name, 'TRUNCATE') as trunc
      from unnest(${sql.array(TABLES)}::text[]) as t(name) order by t.name
    `;
    const shape = { sel: true, ins: true, upd: false, trunc: false };
    expect([...rows]).toEqual([
      { name: "giving_statement_gifts", ...shape, del: true },
      { name: "giving_statement_runs", ...shape, del: false },
      { name: "giving_statements", ...shape, del: true },
    ]);
    const columns = await sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'app' and table_name in ${sql(TABLES)}
        and has_column_privilege('app', 'app.' || table_name, column_name, 'UPDATE')
      order by table_name, column_name
    `;
    expect(columns.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      "giving_statement_runs.end_reason",
      "giving_statement_runs.ended_at",
      "giving_statement_runs.stopped_by",
      "giving_statements.again",
      "giving_statements.run_id",
      "giving_statements.status",
      "giving_statements.status_at",
      "giving_statements.total_cents",
    ]);
  });

  it("has indexes led by organisation and community for what is looked up", async () => {
    const rows = await sql<{ name: string; def: string }[]>`
      select indexname as name, indexdef as def from pg_indexes
      where schemaname = 'app' and tablename in ${sql(TABLES)}
        and indexname like '%\\_idx'
      order by indexname
    `;
    expect(rows.map((r) => `${r.name} ${r.def.slice(r.def.indexOf("USING btree ") + 12)}`)).toEqual(
      [
        "giving_statement_gifts_donation_idx (org_id, community_id, donation_id)",
        "giving_statements_donation_idx (org_id, community_id, donation_id, financial_year) WHERE (donation_id IS NOT NULL)",
        "giving_statements_person_idx (org_id, community_id, person_id, financial_year) WHERE (person_id IS NOT NULL)",
        "giving_statements_queue_idx (org_id, community_id, run_id, status, status_at, id) WHERE (status = ANY (ARRAY['waiting'::text, 'sending'::text]))",
      ],
    );
  });

  describe("app.due_statement_communities", () => {
    beforeEach(async () => {
      await sql`delete from app.giving_statement_gifts`;
      await sql`delete from app.giving_statements`;
      await sql`delete from app.giving_statement_runs`;
    });

    type Found = { org_id: string; community_id: string };
    const due = (limit = 500, after: string | null = null) =>
      asApp(null, async (tx) => [
        ...(await tx<Found[]>`select * from app.due_statement_communities(${limit}, ${after})`),
      ]);

    it("is owned by migrator, fixes its search path, answers ids only and is granted to app only", async () => {
      const rows = await sql`
        select pg_get_function_result(p.oid) as result, r.rolname as owner, p.prosecdef as definer,
          p.proconfig as config, has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('identity', p.oid, 'EXECUTE') as identity,
          has_function_privilege('platform', p.oid, 'EXECUTE') as platform,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname = 'due_statement_communities'
      `;
      expect([...rows]).toEqual([
        {
          result: "TABLE(org_id uuid, community_id uuid)",
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          identity: false,
          platform: false,
          pub: false,
        },
      ]);
    });

    it("refuses a tenant scope and a limit outside 1 to 500", async () => {
      const scope = await community();
      for (const setting of ["app.org_id", "app.community_id"]) {
        await expect(
          asApp(null, async (tx) => {
            await tx`select set_config(${setting}, ${scope.orgId}, true)`;
            await tx`select * from app.due_statement_communities(10, null)`;
          }),
        ).rejects.toThrow(/tenant scope must not be set/);
      }
      for (const limit of ["0", "501", "null"]) {
        await expect(
          asApp(null, (tx) =>
            tx.unsafe(`select * from app.due_statement_communities(${limit}, null)`),
          ),
        ).rejects.toThrow(/limit must be between/);
      }
    });

    it("lists communities with a run that hasn't ended, by community id, in pages", async () => {
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const open: Found[] = [];
      for (const n of [3, 1, 2]) {
        const scope = await community(newId(), id(n));
        await ended(scope);
        await run(scope);
        open.push({ org_id: scope.orgId, community_id: scope.communityId });
      }
      open.sort((a, b) => a.community_id.localeCompare(b.community_id));
      // Left out: only ended runs, of every reason, or none.
      const done = await community(newId(), id(4));
      await ended(done);
      await run(done, { ended: true, reason: "too_old" });
      await run(done, { ended: true, reason: "stopped", stoppedBy: newId() });
      await community(newId(), id(5));

      expect(await due()).toEqual(open);
      expect(await due(2)).toEqual(open.slice(0, 2));
      expect(await due(2, id(2))).toEqual(open.slice(2));
      expect(await due(2, id(3))).toEqual([]);
    });

    it("leaves no scope behind", async () => {
      await run(await community());
      await asApp(null, async (tx) => {
        await tx`select * from app.due_statement_communities(10, null)`;
        const [row] = await tx`
          select current_setting('app.org_id', true) as org,
                 current_setting('app.community_id', true) as community
        `;
        expect(row).toEqual({ org: "", community: "" });
      });
    });
  });

  async function hide(...ids: string[]): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id in ${tx(ids)}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }

  async function closeAccount(scope: Scope, personId: string): Promise<void> {
    const userId = newId();
    await asApp(scope, async (tx) => {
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

  describe.each([
    [
      "staff delete, swept after 720 hours",
      async (scope: Scope, personId: string) => {
        await hide(personId);
        await asApp(scope, (tx) => tx`select app.purge_deleted_persons(50)`);
      },
    ],
    ["the parishioner closing their account", closeAccount],
  ])("%s", (_name, erase) => {
    it("removes the contact's statements and their gift lists, and keeps the gifts", async () => {
      const scope = await community();
      const adult = await person(scope);
      const other = await person(scope);
      const mine = await gift(scope, adult);
      const theirs = await gift(scope, other);
      const runId = await run(scope);
      const waiting = await statement(scope, { personId: adult, runId, status: "waiting" });
      const sent = await statement(scope, { personId: adult, status: "sent", total: 5000 });
      await listed(scope, sent, mine);
      const kept = await statement(scope, { personId: other, status: "sent", total: 5000 });
      await listed(scope, kept, theirs);
      const address = await statement(scope, { donationId: theirs });
      const keptRows = await statementsOf(kept, address);
      const keptGifts = await giftRowsOf(kept);

      await erase(scope, adult);

      expect(await sql`select 1 from app.persons where id = ${adult}`).toHaveLength(0);
      expect(await statementsOf(waiting, sent)).toEqual([]);
      expect(await giftRowsOf(sent)).toEqual([]);
      expect(await statementsOf(kept, address)).toEqual(keptRows);
      expect(await giftRowsOf(kept)).toEqual(keptGifts);
      const [donation] =
        await sql`select person_id, donor_erased from app.donations where id = ${mine}`;
      expect(donation).toEqual({ person_id: null, donor_erased: true });
    });
  });
});
