import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations, type MigrationReport } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Journal = { entries: { idx: number; tag: string }[] };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function reference(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = randomBytes(12);
  let out = "SR-";
  for (let i = 0; i < 12; i += 1) {
    if (i > 0 && i % 4 === 0) {
      out += "-";
    }
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

// Every statement runs as the app role under one scope, as the service does.
async function asApp<T>(
  sql: Sql,
  scope: Scope,
  work: (tx: Parameters<Parameters<Sql["begin"]>[1]>[0]) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

describe("ops data gaps migration 0047", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let folder: string;
  let report: MigrationReport;

  const operatorId = newId();
  const actorId = newId();
  const oldOrg = newId();
  const oldCommunity = newId();
  const oldOrgWithEvent = newId();
  const oldEventCommunity = newId();
  const newOrg = newId();
  const orgA = newId();
  const orgB = newId();

  async function insertEvent(input: {
    action: string;
    userId: string;
    actor?: string | null;
    ticket?: string | null;
    organisationId?: string | null;
    communityId?: string | null;
  }): Promise<void> {
    await sql`
      insert into identity.operator_events (
        id, user_id, action, request_id, occurred_at, ticket_reference, actor_user_id,
        target_organisation_id, target_community_id
      ) values (
        ${newId()}, ${input.userId}, ${input.action}, ${newId()}, now(),
        ${input.ticket ?? null}, ${input.actor ?? null},
        ${input.organisationId ?? null}, ${input.communityId ?? null}
      )
    `;
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);

    folder = mkdtempSync(path.join(tmpdir(), "hub-db-ops-data-gaps-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const full = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    const target = full.entries.find((e) => e.tag.startsWith("0047_"));
    expect(target, "migration 0047 exists in the journal").toBeDefined();

    writeFileSync(
      journalPath,
      JSON.stringify({ ...full, entries: full.entries.filter((e) => e.idx < target!.idx) }),
    );
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    await sql`
      insert into identity.users (id, region, email, email_bidx) values
        (${operatorId}, 'au', ${bytes32()}, ${bytes32()}),
        (${actorId}, 'au', ${bytes32()}, ${bytes32()})
    `;
    // Organisations that exist before the migration, one of them with a community_create event.
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind, name) values
          (${oldOrg}, ${`old-${oldOrg}`}, 'au', 'implicit', null),
          (${oldOrgWithEvent}, ${`oldev-${oldOrgWithEvent}`}, 'au', 'explicit', 'Parish')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region, name) values
          (${oldCommunity}, ${oldOrg}, ${`c-${oldCommunity}`}, 'au', null),
          (${oldEventCommunity}, ${oldOrgWithEvent}, ${`ce-${oldEventCommunity}`}, 'au', null)
      `;
    });
    await insertEvent({
      action: "community_create",
      userId: operatorId,
      ticket: "OPS-2001",
      organisationId: oldOrgWithEvent,
      communityId: oldEventCommunity,
    });

    writeFileSync(
      journalPath,
      JSON.stringify({ ...full, entries: full.entries.filter((e) => e.idx <= target!.idx) }),
    );
    report = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind, name) values
          (${newOrg}, ${`new-${newOrg}`}, 'au', 'explicit', 'New'),
          (${orgA}, ${`a-${orgA}`}, 'au', 'explicit', 'A'),
          (${orgB}, ${`b-${orgB}`}, 'au', 'explicit', 'B')
      `;
    });
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    await database?.drop();
  }, 120_000);

  it("applies exactly migration 0047 on top of the earlier ones", () => {
    expect(report.applied).toHaveLength(1);
    expect(report.applied[0]).toMatch(/^0047_/);
  });

  it("leaves created_at null for every organisation that existed before, and sets it for a new one", async () => {
    const old = await sql<{ id: string; created_at: Date | null }[]>`
      select id::text, created_at from platform.organisations where id in (${oldOrg}, ${oldOrgWithEvent})
    `;
    expect(old).toHaveLength(2);
    expect(old.map((row) => row.created_at)).toEqual([null, null]);

    const [fresh] = await sql<{ age_seconds: number }[]>`
      select extract(epoch from (now() - created_at))::float8 as age_seconds
      from platform.organisations where id = ${newOrg}
    `;
    expect(fresh).toBeDefined();
    expect(fresh!.age_seconds).toBeGreaterThanOrEqual(0);
    expect(fresh!.age_seconds).toBeLessThan(120);

    const [col] = await sql<{ is_nullable: string }[]>`
      select is_nullable from information_schema.columns
      where table_schema = 'platform' and table_name = 'organisations' and column_name = 'created_at'
    `;
    expect(col?.is_nullable).toBe("YES");
  });

  it("accepts enrolment_link_sent with an actor and a ticket", async () => {
    await insertEvent({
      action: "enrolment_link_sent",
      userId: operatorId,
      actor: actorId,
      ticket: "OPS-3001",
    });
  });

  it("refuses enrolment_link_sent without a ticket (operator_events_ticket)", async () => {
    await expect(
      insertEvent({ action: "enrolment_link_sent", userId: operatorId, actor: actorId }),
    ).rejects.toThrow(/operator_events_ticket/);
  });

  it("refuses enrolment_link_sent without an actor (operator_events_actor)", async () => {
    await expect(
      insertEvent({ action: "enrolment_link_sent", userId: operatorId, ticket: "OPS-3002" }),
    ).rejects.toThrow(/operator_events_actor/);
  });

  it("refuses enrolment_link_sent with the actor equal to the subject (operator_events_actor)", async () => {
    await expect(
      insertEvent({
        action: "enrolment_link_sent",
        userId: operatorId,
        actor: operatorId,
        ticket: "OPS-3003",
      }),
    ).rejects.toThrow(/operator_events_actor/);
  });

  it("refuses an enrolment_link_sent row that names an organisation", async () => {
    await expect(
      insertEvent({
        action: "enrolment_link_sent",
        userId: operatorId,
        actor: actorId,
        ticket: "OPS-3004",
        organisationId: newOrg,
      }),
    ).rejects.toThrow(/operator_events_target_organisation/);
  });

  it("still refuses an actor on a sign-in row", async () => {
    await expect(
      insertEvent({ action: "signed_in", userId: operatorId, actor: actorId }),
    ).rejects.toThrow(/operator_events_actor/);
  });

  it("has the partial index on the target organisation, and an organisation filter uses it", async () => {
    const [index] = await sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes
      where schemaname = 'identity' and tablename = 'operator_events'
        and indexname = 'operator_events_target_organisation_idx'
    `;
    expect(index?.indexdef).toMatch(/target_organisation_id/);
    expect(index?.indexdef).toMatch(/WHERE \(?target_organisation_id IS NOT NULL\)?/i);

    const plan = await sql.begin(async (tx) => {
      await tx.unsafe("set local enable_seqscan = off");
      return tx<{ "QUERY PLAN": string }[]>`
        explain
        select id from identity.operator_events
        where target_organisation_id = ${oldOrgWithEvent}
        order by occurred_at desc, id desc
        limit 10
      `;
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "operator_events_target_organisation_idx",
    );
  });

  describe("app.support_inbox_counts()", () => {
    const scopeA: Scope = { orgId: orgA, communityId: newId() };
    const scopeB: Scope = { orgId: orgB, communityId: newId() };

    async function addRequest(scope: Scope, status: string): Promise<void> {
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.support_requests (
            org_id, community_id, id, reference, created_by_user_id, category, status, subject,
            created_at, updated_at, closed_at
          ) values (
            ${scope.orgId}, ${scope.communityId}, ${newId()}, ${reference()}, ${newId()},
            'question', ${status}, ${new Uint8Array(randomBytes(48))},
            now(), now(), ${status === "closed" ? new Date().toISOString() : null}::timestamptz
          )
        `;
      });
    }

    it("returns only status and count, summed across two organisations", async () => {
      await addRequest(scopeA, "open");
      await addRequest(scopeA, "open");
      await addRequest(scopeB, "open");
      await addRequest(scopeB, "answered");
      await addRequest(scopeA, "closed");

      const rows = await sql.begin(async (tx) => {
        await tx.unsafe("set local role app");
        return tx<Record<string, unknown>[]>`select * from app.support_inbox_counts()`;
      });
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(["count", "status"]);
      }
      const byStatus = Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
      expect(byStatus).toEqual({ open: 3, answered: 1, closed: 1 });
    });

    it("is a definer function owned by migrator with a pinned search_path", async () => {
      const [def] = await sql<{ prosecdef: boolean; owner: string; config: string[] }[]>`
        select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig as config
        from pg_proc p where p.oid = 'app.support_inbox_counts()'::regprocedure
      `;
      expect(def?.prosecdef).toBe(true);
      expect(def?.owner).toBe("migrator");
      expect(def?.config).toEqual(["search_path=pg_catalog, app"]);
    });

    it("only app can execute it", async () => {
      const [appRow] = await sql<{ granted: boolean }[]>`
        select has_function_privilege('app', 'app.support_inbox_counts()', 'EXECUTE') as granted
      `;
      expect(appRow?.granted).toBe(true);
      for (const role of ["platform", "identity", "public"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_function_privilege(${role}, 'app.support_inbox_counts()', 'EXECUTE') as granted
        `;
        expect(row?.granted, `${role} execute`).toBe(false);
      }
      await expect(
        sql.begin(async (tx) => {
          await tx.unsafe("set local role platform");
          await tx`select * from app.support_inbox_counts()`;
        }),
      ).rejects.toThrow(/permission denied/);
    });

    it("raises when a tenant scope is set", async () => {
      await expect(
        asApp(sql, scopeA, async (tx) => tx`select * from app.support_inbox_counts()`),
      ).rejects.toThrow(/tenant scope must not be set/);
    });
  });
});
