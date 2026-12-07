import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations, type MigrationReport } from "../src/migrate.js";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
  passwords: {
    app: string;
    identity: string;
    platform: string;
  };
};

type Journal = {
  entries: {
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }[];
};

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleDatabaseUrl(
  directDbUrl: string,
  role: "app" | "identity" | "platform",
  password: string,
): string {
  const url = new URL(directDbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

const EXISTING_OPERATOR_ACTIONS = [
  "granted",
  "revoked",
  "recovery_regrant",
  "enrolment_started",
  "passkey_registered",
  "activated",
  "signed_in",
  "sign_in_refused",
  "signed_out",
  "second_factor_reset",
] as const;

const EXISTING_SECOND_FACTOR_EVENTS = [
  "totp_enrolled",
  "totp_removed",
  "passkey_enrolled",
  "passkey_removed",
  "backup_codes_generated",
  "backup_code_used",
  "verify_failed",
  "reset_by_admin",
  "reset_by_support",
] as const;

describe("staff 2FA set-up code migration 0026", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;
  let migrationReport: MigrationReport;

  const operatorUserId = newId();
  const actorUserId = newId();
  const targetUserId = newId();
  const secondTargetUserId = newId();
  const preUserId = newId();

  const preTenantSessionId = newId();
  const preSecondFactorSessionId = newId();

  const preOperatorEventIds = new Map<string, string>();
  const preSecondFactorEventIds = new Map<string, string>();

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    appSql = createPlaintextAppSql(roleDatabaseUrl(database.url, "app", runtime.passwords.app));
    identitySql = createPlaintextIdentitySql(
      roleDatabaseUrl(database.url, "identity", runtime.passwords.identity),
    );
    platformSql = createPlaintextPlatformSql(
      roleDatabaseUrl(database.url, "platform", runtime.passwords.platform),
    );

    folder = mkdtempSync(path.join(tmpdir(), "hub-db-setup-code-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.filter((entry) => entry.idx <= 25);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));

    // Apply migrations 0000..0025 via the real migrator path first.
    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    const preOccurredAt = "2026-12-01T00:00:00.000Z";
    const accessExpiresAt = "2026-12-01T00:15:00.000Z";
    const refreshExpiresAt = "2026-12-31T00:00:00.000Z";

    await identitySql`
      insert into identity.users (id, region, email, email_bidx) values
        (${operatorUserId}, 'au', ${bytes32()}, ${bytes32()}),
        (${actorUserId}, 'au', ${bytes32()}, ${bytes32()}),
        (${targetUserId}, 'au', ${bytes32()}, ${bytes32()}),
        (${secondTargetUserId}, 'au', ${bytes32()}, ${bytes32()}),
        (${preUserId}, 'au', ${bytes32()}, ${bytes32()})
    `;

    await identitySql`
      insert into identity.sessions (
        id, user_id, refresh_family, access_hash, refresh_hash,
        access_expires_at, refresh_expires_at, kind, absolute_expires_at
      ) values
        (
          ${preTenantSessionId}, ${preUserId}, ${newId()}, ${bytes32()}, ${bytes32()},
          ${accessExpiresAt}::timestamptz, ${refreshExpiresAt}::timestamptz, 'tenant', null
        ),
        (
          ${preSecondFactorSessionId}, ${preUserId}, ${newId()}, ${bytes32()}, ${bytes32()},
          ${accessExpiresAt}::timestamptz, ${accessExpiresAt}::timestamptz, 'second_factor', null
        )
    `;

    // Seed one row of every existing operator_events action BEFORE applying 0026.
    for (const action of EXISTING_OPERATOR_ACTIONS) {
      const eventId = newId();
      preOperatorEventIds.set(action, eventId);
      const roleKey =
        action === "granted" || action === "revoked" || action === "activated"
          ? "platform_security"
          : null;
      const target = action === "second_factor_reset" ? targetUserId : null;
      const ticket = action === "second_factor_reset" ? "INC-0025" : null;
      await identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${eventId}, ${operatorUserId}, ${action}, ${roleKey}, ${newId()},
          ${preOccurredAt}::timestamptz, ${target}, ${ticket}
        )
      `;
    }

    const preResetOpEventId = preOperatorEventIds.get("second_factor_reset")!;

    // Seed one row of every existing second_factor_events event BEFORE applying 0026.
    for (const event of EXISTING_SECOND_FACTOR_EVENTS) {
      const eventId = newId();
      preSecondFactorEventIds.set(event, eventId);
      const actor =
        event === "reset_by_admin"
          ? actorUserId
          : event === "reset_by_support"
            ? operatorUserId
            : null;
      const opEventId = event === "reset_by_support" ? preResetOpEventId : null;
      await identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${eventId}, ${targetUserId}, ${event}, ${preOccurredAt}::timestamptz, ${actor}, ${opEventId}
        )
      `;
    }

    // Apply 0026 from a copy of the folder capped at idx <= 26 through the real migrator path.
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    expect(
      fullJournal.entries.find((entry) => entry.idx === 26),
      "migration 0026 entry exists in journal",
    ).toBeDefined();
    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 26);
    writeFileSync(journalPath, JSON.stringify(fullJournal, null, 2));

    migrationReport = await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });
  }, 180_000);

  afterAll(async () => {
    if (appSql) {
      await appSql.end({ timeout: 1 });
    }
    if (identitySql) {
      await identitySql.end({ timeout: 1 });
    }
    if (platformSql) {
      await platformSql.end({ timeout: 1 });
    }
    if (sql) {
      await sql.end({ timeout: 1 });
    }
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    if (database) {
      await database.drop();
    }
  }, 120_000);

  async function seedUser(userId = newId()): Promise<string> {
    await identitySql`
      insert into identity.users (id, region, email, email_bidx)
      values (${userId}, 'au', ${bytes32()}, ${bytes32()})
    `;
    return userId;
  }

  it("applies migration 0026 via applyProductMigrations and expands existing rows cleanly", async () => {
    // The folder is capped at idx <= 26, so exactly 0026 is applied in this run.
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0026_/);

    const [userRow] = await identitySql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${preUserId}
    `;
    expect(userRow).toEqual({ setup_code_required_at: null });

    const sessionRows = await identitySql<
      { id: string; kind: string; setup_code_accepted_at: Date | null }[]
    >`
      select id::text, kind, setup_code_accepted_at
      from identity.sessions
      where id in (${preTenantSessionId}, ${preSecondFactorSessionId})
      order by kind
    `;
    expect(sessionRows).toEqual([
      { id: preSecondFactorSessionId, kind: "second_factor", setup_code_accepted_at: null },
      { id: preTenantSessionId, kind: "tenant", setup_code_accepted_at: null },
    ]);

    const opRows = await identitySql<{ id: string; action: string }[]>`
      select id::text, action
      from identity.operator_events
      where id = any(${[...preOperatorEventIds.values()]})
    `;
    expect(opRows.map((r) => r.action).sort()).toEqual([...EXISTING_OPERATOR_ACTIONS].sort());

    const sfRows = await identitySql<{ id: string; event: string }[]>`
      select id::text, event
      from identity.second_factor_events
      where id = any(${[...preSecondFactorEventIds.values()]})
    `;
    expect(sfRows.map((r) => r.event).sort()).toEqual([...EXISTING_SECOND_FACTOR_EVENTS].sort());
  });

  it("adds users.setup_code_required_at, sessions.setup_code_accepted_at and identity.setup_codes with spec types, nullability, PK and FK", async () => {
    const tables = await sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'identity'
        and c.relkind = 'r'
        and c.relname = 'setup_codes'
    `;
    expect(tables).toEqual([
      { relname: "setup_codes", relrowsecurity: false, relforcerowsecurity: false },
    ]);

    const orgIdCols = await sql<{ table_name: string }[]>`
      select table_name
      from information_schema.columns
      where table_schema = 'identity'
        and column_name = 'org_id'
    `;
    expect(orgIdCols).toEqual([]);

    const userCols = await sql<{ column_name: string; data_type: string; is_nullable: string }[]>`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'users'
        and column_name = 'setup_code_required_at'
    `;
    expect(userCols).toEqual([
      {
        column_name: "setup_code_required_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
    ]);

    const sessionCols = await sql<
      { column_name: string; data_type: string; is_nullable: string }[]
    >`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'sessions'
        and column_name = 'setup_code_accepted_at'
    `;
    expect(sessionCols).toEqual([
      {
        column_name: "setup_code_accepted_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
    ]);

    const setupCodeCols = await sql<
      {
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }[]
    >`
      select column_name, data_type, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'setup_codes'
      order by ordinal_position
    `;
    expect(setupCodeCols).toEqual([
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "code_hash", data_type: "bytea", is_nullable: "NO", column_default: null },
      { column_name: "issued_by", data_type: "uuid", is_nullable: "NO", column_default: null },
      {
        column_name: "expires_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: null,
      },
      {
        column_name: "failed_attempts",
        data_type: "smallint",
        is_nullable: "NO",
        column_default: "0",
      },
      {
        column_name: "created_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: null,
      },
    ]);

    const pkAndFk = await sql<
      {
        contype: string;
        columns: string[];
        ref_table: string | null;
        ref_columns: string[] | null;
      }[]
    >`
      select
        c.contype::text,
        array(
          select a.attname::text
          from unnest(c.conkey) with ordinality as k(attnum, ord)
          join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
          order by k.ord
        ) as columns,
        case when c.confrelid <> 0 then c.confrelid::regclass::text else null end as ref_table,
        case when c.confrelid <> 0 then array(
          select a.attname::text
          from unnest(c.confkey) with ordinality as k(attnum, ord)
          join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum
          order by k.ord
        ) else null end as ref_columns
      from pg_constraint c
      where c.conrelid = 'identity.setup_codes'::regclass
        and c.contype in ('p', 'f')
      order by c.contype
    `;
    expect(pkAndFk).toEqual([
      {
        contype: "f",
        columns: ["user_id"],
        ref_table: "identity.users",
        ref_columns: ["id"],
      },
      {
        contype: "p",
        columns: ["user_id"],
        ref_table: null,
        ref_columns: null,
      },
    ]);

    const now = "2026-12-02T00:00:00.000Z";
    const expiresAt = "2026-12-09T00:00:00.000Z";

    // Foreign key to identity.users enforced
    await expect(
      identitySql`
        insert into identity.setup_codes (user_id, code_hash, issued_by, expires_at, created_at)
        values (${newId()}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz, ${now}::timestamptz)
      `,
    ).rejects.toMatchObject({ code: "23503" });

    // Primary key enforces at most one live code per user
    const codeUserId = await seedUser();
    await expect(
      identitySql`
        insert into identity.setup_codes (user_id, code_hash, issued_by, expires_at, created_at)
        values (${codeUserId}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz, ${now}::timestamptz)
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.setup_codes (user_id, code_hash, issued_by, expires_at, created_at)
        values (${codeUserId}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz, ${now}::timestamptz)
      `,
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("replaced second_factor_events CHECKs accept all existing values and the new setup-code values under the spec rules", async () => {
    const occurredAt = "2026-12-02T01:00:00.000Z";
    const supportOpEventId = newId();
    await identitySql`
      insert into identity.operator_events (
        id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
      ) values (
        ${supportOpEventId}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
        ${occurredAt}::timestamptz, ${secondTargetUserId}, 'INC-2026-1'
      )
    `;

    // All existing values remain accepted
    const preResetOpEventId = preOperatorEventIds.get("second_factor_reset")!;
    for (const event of EXISTING_SECOND_FACTOR_EVENTS) {
      const actor =
        event === "reset_by_admin"
          ? actorUserId
          : event === "reset_by_support"
            ? operatorUserId
            : null;
      const opEventId = event === "reset_by_support" ? preResetOpEventId : null;
      await expect(
        identitySql`
          insert into identity.second_factor_events (
            id, user_id, event, occurred_at, actor_user_id, operator_event_id
          ) values (
            ${newId()}, ${secondTargetUserId}, ${event}, ${occurredAt}::timestamptz, ${actor}, ${opEventId}
          )
        `,
        event,
      ).resolves.toBeDefined();
    }

    // New values accepted under their spec rules
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued', ${occurredAt}::timestamptz, ${actorUserId}, null
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_accepted', ${occurredAt}::timestamptz, null, null
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued_by_support', ${occurredAt}::timestamptz,
          ${operatorUserId}, ${supportOpEventId}
        )
      `,
    ).resolves.toBeDefined();

    // Unknown event refused
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'unknown_event', ${occurredAt}::timestamptz, null, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "second_factor_events_event" });

    // Refusal cases for setup_code_issued
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued', ${occurredAt}::timestamptz, null, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued', ${occurredAt}::timestamptz,
          ${actorUserId}, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });

    // Refusal cases for setup_code_accepted
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_accepted', ${occurredAt}::timestamptz, ${actorUserId}, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_accepted', ${occurredAt}::timestamptz,
          null, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });

    // Refusal cases for setup_code_issued_by_support
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued_by_support', ${occurredAt}::timestamptz,
          null, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued_by_support', ${occurredAt}::timestamptz,
          ${operatorUserId}, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'setup_code_issued_by_support', ${occurredAt}::timestamptz,
          ${operatorUserId}, ${newId()}
        )
      `,
    ).rejects.toMatchObject({ code: "23503" });

    // Refusal cases for existing rules (reset_by_admin, reset_by_support, totp_enrolled)
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'reset_by_admin', ${occurredAt}::timestamptz, null, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'reset_by_admin', ${occurredAt}::timestamptz,
          ${actorUserId}, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'reset_by_support', ${occurredAt}::timestamptz,
          null, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'reset_by_support', ${occurredAt}::timestamptz,
          ${operatorUserId}, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'totp_enrolled', ${occurredAt}::timestamptz, ${actorUserId}, null
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_actor_user_id",
    });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${secondTargetUserId}, 'totp_enrolled', ${occurredAt}::timestamptz,
          null, ${supportOpEventId}
        )
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "second_factor_events_operator_event_id",
    });
  });

  it("replaced operator_events CHECKs accept all existing actions and enforce setup_code_issue rules", async () => {
    const occurredAt = "2026-12-02T01:00:00.000Z";

    // All existing actions remain accepted
    for (const action of EXISTING_OPERATOR_ACTIONS) {
      const roleKey =
        action === "granted" || action === "revoked" || action === "activated"
          ? "platform_security"
          : null;
      const target = action === "second_factor_reset" ? secondTargetUserId : null;
      const ticket = action === "second_factor_reset" ? "INC-900" : null;
      await expect(
        identitySql`
          insert into identity.operator_events (
            id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
          ) values (
            ${newId()}, ${operatorUserId}, ${action}, ${roleKey}, ${newId()},
            ${occurredAt}::timestamptz, ${target}, ${ticket}
          )
        `,
        action,
      ).resolves.toBeDefined();
    }

    // Valid setup_code_issue rows (min 3 and max 32 ticket chars)
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
          ${occurredAt}::timestamptz, ${secondTargetUserId}, 'AB1'
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
          ${occurredAt}::timestamptz, ${secondTargetUserId}, ${"A".repeat(32)}
        )
      `,
    ).resolves.toBeDefined();

    // Unknown action refused
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'unknown_action', null, ${newId()},
          ${occurredAt}::timestamptz, null, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_action" });

    // setup_code_issue without target_user_id
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
          ${occurredAt}::timestamptz, null, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_target" });

    // setup_code_issue without ticket_reference
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
          ${occurredAt}::timestamptz, ${secondTargetUserId}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });

    // setup_code_issue with bad ticket_reference values
    for (const badTicket of ["AB", "A".repeat(33), "INC 123", "user@example.test", "INC_123"]) {
      await expect(
        identitySql`
          insert into identity.operator_events (
            id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
          ) values (
            ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
            ${occurredAt}::timestamptz, ${secondTargetUserId}, ${badTicket}
          )
        `,
        badTicket,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });
    }

    // setup_code_issue with non-null role_key
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', 'platform_security', ${newId()},
          ${occurredAt}::timestamptz, ${secondTargetUserId}, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_role_key" });

    // setup_code_issue with missing target_user_id FK
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'setup_code_issue', null, ${newId()},
          ${occurredAt}::timestamptz, ${newId()}, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23503" });

    // Non-target / non-ticket actions still refuse target_user_id and ticket_reference
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'signed_in', null, ${newId()},
          ${occurredAt}::timestamptz, ${secondTargetUserId}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_target" });

    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'signed_in', null, ${newId()},
          ${occurredAt}::timestamptz, null, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });
  });

  it("enforces setup_codes.failed_attempts between 0 and 5 and defaults to 0", async () => {
    const now = "2026-12-02T00:00:00.000Z";
    const expiresAt = "2026-12-09T00:00:00.000Z";

    const defaultUser = await seedUser();
    await identitySql`
      insert into identity.setup_codes (user_id, code_hash, issued_by, expires_at, created_at)
      values (${defaultUser}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz, ${now}::timestamptz)
    `;
    const [defaultRow] = await identitySql<{ failed_attempts: number }[]>`
      select failed_attempts from identity.setup_codes where user_id = ${defaultUser}
    `;
    expect(defaultRow).toEqual({ failed_attempts: 0 });

    for (const validAttempts of [0, 5]) {
      const userId = await seedUser();
      await expect(
        identitySql`
          insert into identity.setup_codes (
            user_id, code_hash, issued_by, expires_at, failed_attempts, created_at
          ) values (
            ${userId}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz,
            ${validAttempts}, ${now}::timestamptz
          )
        `,
      ).resolves.toBeDefined();
    }

    await expect(
      identitySql`
        update identity.setup_codes set failed_attempts = 5 where user_id = ${defaultUser}
      `,
    ).resolves.toBeDefined();

    for (const invalidAttempts of [-1, 6]) {
      const userId = await seedUser();
      await expect(
        identitySql`
          insert into identity.setup_codes (
            user_id, code_hash, issued_by, expires_at, failed_attempts, created_at
          ) values (
            ${userId}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz,
            ${invalidAttempts}, ${now}::timestamptz
          )
        `,
        `insert failed_attempts=${invalidAttempts}`,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "setup_codes_failed_attempts" });

      await expect(
        identitySql`
          update identity.setup_codes
          set failed_attempts = ${invalidAttempts}
          where user_id = ${defaultUser}
        `,
        `update failed_attempts=${invalidAttempts}`,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "setup_codes_failed_attempts" });
    }
  });

  it("refuses sessions.setup_code_accepted_at on non-second_factor sessions and accepts it on second_factor sessions", async () => {
    const accessExpiresAt = "2026-12-02T00:15:00.000Z";
    const refreshExpiresAt = "2027-01-01T00:00:00.000Z";
    const absExpiresAt = "2026-12-02T08:00:00.000Z";
    const acceptedAt = "2026-12-02T00:05:00.000Z";
    const userId = await seedUser();

    // second_factor session accepts both null and a timestamp (insert + update)
    const sfSessionId = newId();
    await expect(
      identitySql`
        insert into identity.sessions (
          id, user_id, refresh_family, access_hash, refresh_hash,
          access_expires_at, refresh_expires_at, kind, absolute_expires_at, setup_code_accepted_at
        ) values (
          ${sfSessionId}, ${userId}, ${newId()}, ${bytes32()}, ${bytes32()},
          ${accessExpiresAt}::timestamptz, ${accessExpiresAt}::timestamptz, 'second_factor', null,
          ${acceptedAt}::timestamptz
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        update identity.sessions
        set setup_code_accepted_at = null
        where id = ${sfSessionId}
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        update identity.sessions
        set setup_code_accepted_at = ${acceptedAt}::timestamptz
        where id = ${preSecondFactorSessionId}
      `,
    ).resolves.toBeDefined();

    // Non-second_factor session kinds accept null and refuse non-null setup_code_accepted_at
    const nonSecondFactorKinds = [
      { kind: "tenant", abs: null, refresh: refreshExpiresAt },
      { kind: "operator", abs: absExpiresAt, refresh: refreshExpiresAt },
      { kind: "enrolment", abs: null, refresh: accessExpiresAt },
    ] as const;

    for (const entry of nonSecondFactorKinds) {
      const okSessionId = newId();
      await expect(
        identitySql`
          insert into identity.sessions (
            id, user_id, refresh_family, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, kind, absolute_expires_at, setup_code_accepted_at
          ) values (
            ${okSessionId}, ${userId}, ${newId()}, ${bytes32()}, ${bytes32()},
            ${accessExpiresAt}::timestamptz, ${entry.refresh}::timestamptz, ${entry.kind},
            ${entry.abs}::timestamptz, null
          )
        `,
        `insert null on ${entry.kind}`,
      ).resolves.toBeDefined();

      await expect(
        identitySql`
          update identity.sessions
          set setup_code_accepted_at = ${acceptedAt}::timestamptz
          where id = ${okSessionId}
        `,
        `update non-null on ${entry.kind}`,
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "sessions_setup_code_accepted_at",
      });

      const rejectedId = newId();
      await expect(
        identitySql`
          insert into identity.sessions (
            id, user_id, refresh_family, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, kind, absolute_expires_at, setup_code_accepted_at
          ) values (
            ${rejectedId}, ${userId}, ${newId()}, ${bytes32()}, ${bytes32()},
            ${accessExpiresAt}::timestamptz, ${entry.refresh}::timestamptz, ${entry.kind},
            ${entry.abs}::timestamptz, ${acceptedAt}::timestamptz
          )
        `,
        `insert non-null on ${entry.kind}`,
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "sessions_setup_code_accepted_at",
      });
    }
  });

  it("allows identity SELECT/INSERT/UPDATE/DELETE on setup_codes, denies PUBLIC/app/platform, and keeps second_factor_events append-only", async () => {
    for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.setup_codes', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv} identity.setup_codes`).toBe(true);
    }

    const [truncatePriv] = await sql<{ granted: boolean }[]>`
      select has_table_privilege('identity', 'identity.setup_codes', 'TRUNCATE') as granted
    `;
    expect(truncatePriv?.granted).toBe(false);

    for (const role of ["public", "app", "platform"] as const) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'identity.setup_codes', ${priv}) as granted
        `;
        expect(row?.granted, `${role} ${priv} identity.setup_codes`).toBe(false);
      }
    }

    await expect(appSql`select 1 from identity.setup_codes`).rejects.toMatchObject({
      code: "42501",
    });
    await expect(platformSql`select 1 from identity.setup_codes`).rejects.toMatchObject({
      code: "42501",
    });

    // identity role exercises INSERT, SELECT, UPDATE, DELETE on identity.setup_codes
    const userId = await seedUser();
    const now = "2026-12-02T00:00:00.000Z";
    const expiresAt = "2026-12-09T00:00:00.000Z";

    await identitySql`
      insert into identity.setup_codes (user_id, code_hash, issued_by, expires_at, created_at)
      values (${userId}, ${bytes32()}, ${actorUserId}, ${expiresAt}::timestamptz, ${now}::timestamptz)
    `;
    await identitySql`
      update identity.setup_codes set failed_attempts = 1 where user_id = ${userId}
    `;
    const [updated] = await identitySql<{ failed_attempts: number }[]>`
      select failed_attempts from identity.setup_codes where user_id = ${userId}
    `;
    expect(updated).toEqual({ failed_attempts: 1 });

    await identitySql`
      delete from identity.setup_codes where user_id = ${userId}
    `;
    const remaining = await identitySql<{ user_id: string }[]>`
      select user_id::text from identity.setup_codes where user_id = ${userId}
    `;
    expect(remaining).toEqual([]);

    // identity role can also update users.setup_code_required_at
    await identitySql`
      update identity.users set setup_code_required_at = ${now}::timestamptz where id = ${userId}
    `;
    const [markedUser] = await identitySql<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${userId}
    `;
    expect(markedUser?.setup_code_required_at).toEqual(new Date(now));

    // second_factor_events remains append-only for identity
    const sfEventId = newId();
    await expect(
      identitySql`
        insert into identity.second_factor_events (id, user_id, event, occurred_at)
        values (${sfEventId}, ${userId}, 'setup_code_accepted', ${now}::timestamptz)
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        update identity.second_factor_events set event = 'totp_removed' where id = ${sfEventId}
      `,
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      identitySql`
        delete from identity.second_factor_events where id = ${sfEventId}
      `,
    ).rejects.toMatchObject({ code: "42501" });

    const [sfTruncate] = await sql<{ can_truncate: boolean }[]>`
      select has_table_privilege('identity', 'identity.second_factor_events', 'TRUNCATE') as can_truncate
    `;
    expect(sfTruncate?.can_truncate).toBe(false);
  });
});
