import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations, type MigrationReport } from "../src/migrate.js";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
  passwords: { identity: string };
};

type Journal = { entries: { idx: number; tag: string }[] };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleDatabaseUrl(directDbUrl: string, role: "identity", password: string): string {
  const url = new URL(directDbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

describe("ops operators migration (actor column, wider ticket check, audit index)", () => {
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let folder: string;
  let report: MigrationReport;

  const operatorId = newId();
  const actorId = newId();
  const oldRowId = newId();

  async function insertEvent(input: {
    action: string;
    userId: string;
    roleKey?: string | null;
    actor?: string | null;
    ticket?: string | null;
    target?: string | null;
    organisationId?: string | null;
    communityId?: string | null;
  }): Promise<void> {
    await identitySql`
      insert into identity.operator_events (
        id, user_id, action, role_key, request_id, occurred_at,
        target_user_id, ticket_reference, actor_user_id,
        target_organisation_id, target_community_id
      ) values (
        ${newId()}, ${input.userId}, ${input.action}, ${input.roleKey ?? null}, ${newId()},
        now(), ${input.target ?? null}, ${input.ticket ?? null}, ${input.actor ?? null},
        ${input.organisationId ?? null}, ${input.communityId ?? null}
      )
    `;
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    identitySql = createPlaintextIdentitySql(
      roleDatabaseUrl(database.url, "identity", runtime.passwords.identity),
    );

    folder = mkdtempSync(path.join(tmpdir(), "hub-db-ops-operators-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const full = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    const target = full.entries.find((e) => e.tag.startsWith("0032_"));
    expect(target, "migration 0032 exists in the journal").toBeDefined();

    // Everything before the migration under test first.
    writeFileSync(
      journalPath,
      JSON.stringify({ ...full, entries: full.entries.filter((e) => e.idx < target!.idx) }),
    );
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    await identitySql`
      insert into identity.users (id, region, email, email_bidx) values
        (${operatorId}, 'au', ${bytes32()}, ${bytes32()}),
        (${actorId}, 'au', ${bytes32()}, ${bytes32()})
    `;
    // An old-shape row, written before the column exists.
    await identitySql`
      insert into identity.operator_events (id, user_id, action, role_key, request_id, occurred_at)
      values (${oldRowId}, ${operatorId}, 'granted', 'platform_security', ${newId()}, now())
    `;

    // Capped at its own migration, so later migrations do not change what this applies.
    writeFileSync(
      journalPath,
      JSON.stringify({ ...full, entries: full.entries.filter((e) => e.idx <= target!.idx) }),
    );
    report = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
  }, 180_000);

  afterAll(async () => {
    await identitySql?.end({ timeout: 1 });
    await sql?.end({ timeout: 1 });
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    await database?.drop();
  }, 120_000);

  it("applies exactly migration 0032 on top of the earlier ones", () => {
    expect(report.applied).toHaveLength(1);
    expect(report.applied[0]).toMatch(/^0032_/);
  });

  it("adds a nullable actor_user_id uuid with a foreign key to identity.users, and no org_id", async () => {
    const cols = await sql<{ data_type: string; is_nullable: string }[]>`
      select data_type, is_nullable from information_schema.columns
      where table_schema = 'identity' and table_name = 'operator_events'
        and column_name = 'actor_user_id'
    `;
    expect(cols).toEqual([{ data_type: "uuid", is_nullable: "YES" }]);

    const fks = await sql<{ ref_table: string }[]>`
      select c.confrelid::regclass::text as ref_table
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.conrelid = 'identity.operator_events'::regclass
        and c.contype = 'f' and a.attname = 'actor_user_id'
    `;
    expect(fks).toEqual([{ ref_table: "identity.users" }]);

    const orgId = await sql`
      select 1 from information_schema.columns
      where table_schema = 'identity' and table_name = 'operator_events'
        and column_name = 'org_id'
    `;
    expect(orgId).toHaveLength(0);
  });

  it("keeps the row written before the migration, with no actor", async () => {
    const rows = await identitySql<{ actor_user_id: string | null }[]>`
      select actor_user_id::text from identity.operator_events where id = ${oldRowId}
    `;
    expect(rows).toEqual([{ actor_user_id: null }]);
  });

  it("accepts an old-shape granted row with no actor and no ticket", async () => {
    await insertEvent({ action: "granted", userId: newId(), roleKey: "platform_admin" });
  });

  it("accepts a granted, revoked and recovery_regrant row with an actor and a ticket", async () => {
    const user = newId();
    await insertEvent({
      action: "granted",
      userId: user,
      roleKey: "platform_admin",
      actor: actorId,
      ticket: "OPS-1001",
    });
    await insertEvent({
      action: "revoked",
      userId: user,
      roleKey: "platform_admin",
      actor: actorId,
      ticket: "OPS-1001",
    });
    await insertEvent({
      action: "recovery_regrant",
      userId: user,
      actor: actorId,
      ticket: "OPS-1001",
    });
  });

  it("refuses a granted row with an actor and no ticket (operator_events_ticket)", async () => {
    await expect(
      insertEvent({
        action: "granted",
        userId: newId(),
        roleKey: "platform_admin",
        actor: actorId,
      }),
    ).rejects.toThrow(/operator_events_ticket/);
  });

  it("refuses a granted row with a ticket and no actor (operator_events_ticket)", async () => {
    await expect(
      insertEvent({
        action: "granted",
        userId: newId(),
        roleKey: "platform_admin",
        ticket: "OPS-1002",
      }),
    ).rejects.toThrow(/operator_events_ticket/);
  });

  it("refuses an actor on a signed_in row (operator_events_actor)", async () => {
    await expect(
      insertEvent({ action: "signed_in", userId: newId(), actor: actorId }),
    ).rejects.toThrow(/operator_events_actor/);
  });

  it("refuses an actor equal to the row's user_id (operator_events_actor)", async () => {
    await expect(
      insertEvent({
        action: "granted",
        userId: actorId,
        roleKey: "platform_admin",
        actor: actorId,
        ticket: "OPS-1003",
      }),
    ).rejects.toThrow(/operator_events_actor/);
  });

  it("still needs a ticket for second_factor_reset, setup_code_issue and community_create", async () => {
    await expect(
      insertEvent({ action: "second_factor_reset", userId: operatorId, target: actorId }),
    ).rejects.toThrow(/operator_events_ticket/);
    await expect(
      insertEvent({ action: "setup_code_issue", userId: operatorId, target: actorId }),
    ).rejects.toThrow(/operator_events_ticket/);
    await expect(
      insertEvent({
        action: "community_create",
        userId: operatorId,
        organisationId: newId(),
        communityId: newId(),
      }),
    ).rejects.toThrow(/operator_events_ticket/);
    // And they still pass with one.
    await insertEvent({
      action: "second_factor_reset",
      userId: operatorId,
      target: actorId,
      ticket: "OPS-2001",
    });
    await insertEvent({
      action: "community_create",
      userId: operatorId,
      organisationId: newId(),
      communityId: newId(),
      ticket: "OPS-2002",
    });
  });

  it("creates operator_events_occurred_at_id_idx on (occurred_at desc, id desc)", async () => {
    const rows = await sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes
      where schemaname = 'identity' and tablename = 'operator_events'
        and indexname = 'operator_events_occurred_at_id_idx'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/\(occurred_at DESC, id DESC\)/);
  });
});
