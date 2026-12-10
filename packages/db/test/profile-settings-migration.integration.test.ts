import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/index.js";
import { applyMigrations, applyProductMigrations, type MigrationReport } from "../src/migrate.js";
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

function findPostgresError(
  error: unknown,
): { code?: string; constraint_name?: string; message?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string; message?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

describe("profile settings migration 0035", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;
  let migrationReport: MigrationReport;

  const userA = newId();
  const userB = newId();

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

    // Step 1: Apply migrations 0..34 first
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-profile-settings-0035-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 34);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));

    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    // Step 2: Seed pre-0035 users
    await identitySql`
      insert into identity.users (id, region, email, email_bidx) values
        (${userA}, 'au', ${bytes32()}, ${bytes32()}),
        (${userB}, 'au', ${bytes32()}, ${bytes32()})
    `;

    // Step 3: Apply migration 0035 from the working tree
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry35 = fullJournal.entries.find((entry) => entry.idx === 35);
    expect(entry35, "migration 0035 entry exists in journal").toBeDefined();

    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 35);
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

  it("applies migration 0035 on top of 0034 and leaves existing users.name null", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0035_/);

    const userNameCol = await sql<
      { column_name: string; data_type: string; is_nullable: string }[]
    >`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'users'
        and column_name = 'name'
    `;
    expect(userNameCol).toEqual([{ column_name: "name", data_type: "bytea", is_nullable: "YES" }]);

    const existingUsers = await identitySql<{ id: string; name: Uint8Array | null }[]>`
      select id::text, name
      from identity.users
      where id in (${userA}, ${userB})
      order by id
    `;
    expect(existingUsers).toHaveLength(2);
    expect(existingUsers.every((u) => u.name === null)).toBe(true);

    const emailChangesCols = await sql<
      { column_name: string; data_type: string; is_nullable: string }[]
    >`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'email_changes'
      order by ordinal_position
    `;
    expect(emailChangesCols).toEqual([
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "new_email", data_type: "bytea", is_nullable: "YES" },
      { column_name: "new_email_bidx", data_type: "bytea", is_nullable: "YES" },
      { column_name: "code_hash", data_type: "bytea", is_nullable: "NO" },
      { column_name: "attempts", data_type: "integer", is_nullable: "NO" },
      { column_name: "expires_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "consumed_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
    ]);

    const rlsRows = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'identity'
        and c.relname = 'email_changes'
    `;
    expect(rlsRows).toEqual([{ relrowsecurity: false, relforcerowsecurity: false }]);

    const fkRows = await sql<{ ref_table: string }[]>`
      select c.confrelid::regclass::text as ref_table
      from pg_constraint c
      where c.conrelid = 'identity.email_changes'::regclass
        and c.contype = 'f'
    `;
    expect(fkRows).toEqual([{ ref_table: "identity.users" }]);

    const createdAtIndex = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef
      from pg_indexes
      where schemaname = 'identity'
        and tablename = 'email_changes'
        and indexname = 'email_changes_user_id_created_at_idx'
    `;
    expect(createdAtIndex).toHaveLength(1);
    expect(createdAtIndex[0]?.indexdef).toContain("(user_id, created_at)");
  });

  it("applies migration 0035 on an empty database", async () => {
    const emptyDb = await freshDatabase(runtime.directUrl);
    const emptySql = createPlaintextDirectSql(emptyDb.url);
    try {
      const report = await applyProductMigrations(emptySql);
      expect(report.applied.some((tag) => /^0035_/.test(tag))).toBe(true);

      const rel = await emptySql<{ rel: string | null }[]>`
        select to_regclass('identity.email_changes')::text as rel
      `;
      expect(rel[0]?.rel).toBe("identity.email_changes");
    } finally {
      await emptySql.end({ timeout: 1 });
      await emptyDb.drop();
    }
  }, 60_000);

  // Pins 1 and 1b
  it("pins 1 & 1b: identity has SELECT/INSERT/UPDATE and not DELETE/TRUNCATE on email_changes; app, platform and PUBLIC have none", async () => {
    // Prove the has_table_privilege probe itself returns true for a known granted privilege.
    const [probe] = await sql<{ granted: boolean }[]>`
      select has_table_privilege('identity', 'identity.otp_challenges', 'SELECT') as granted
    `;
    expect(probe?.granted).toBe(true);

    for (const priv of ["SELECT", "INSERT", "UPDATE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.email_changes', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv} identity.email_changes`).toBe(true);
    }

    for (const priv of ["DELETE", "TRUNCATE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.email_changes', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv} identity.email_changes`).toBe(false);
    }

    for (const role of ["app", "platform", "public"] as const) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'identity.email_changes', ${priv}) as granted
        `;
        expect(row?.granted, `${role} ${priv} identity.email_changes`).toBe(false);
      }
    }

    await expect(appSql`select 1 from identity.email_changes`).rejects.toMatchObject({
      code: "42501",
    });
    await expect(platformSql`select 1 from identity.email_changes`).rejects.toMatchObject({
      code: "42501",
    });

    const rowId = newId();
    const createdAt = "2026-12-09T00:00:00.000Z";
    const expiresAt = "2026-12-09T00:10:00.000Z";
    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
      ) values (
        ${rowId}, ${userB}, ${bytes32()}, ${bytes32()}, ${bytes32()}, 0,
        ${expiresAt}::timestamptz, null, ${createdAt}::timestamptz
      )
    `;

    const selected = await identitySql<{ id: string }[]>`
      select id::text from identity.email_changes where id = ${rowId}
    `;
    expect(selected).toEqual([{ id: rowId }]);

    await identitySql`
      update identity.email_changes
      set consumed_at = ${createdAt}::timestamptz, new_email = null, new_email_bidx = null
      where id = ${rowId}
    `;

    let deleteErr: unknown = null;
    try {
      await identitySql`delete from identity.email_changes where id = ${rowId}`;
    } catch (error) {
      deleteErr = error;
    }
    expect(findPostgresError(deleteErr)?.code).toBe("42501");

    let truncateErr: unknown = null;
    try {
      await identitySql`truncate table identity.email_changes`;
    } catch (error) {
      truncateErr = error;
    }
    expect(findPostgresError(truncateErr)?.code).toBe("42501");
  });

  // Pin 3
  it("pin 3: email_changes_live_user refuses a second live row for one user and accepts a live row after a spent one", async () => {
    const firstId = newId();
    const secondId = newId();
    const userBLiveId = newId();
    const thirdId = newId();
    const fourthSpentId = newId();
    const createdAt = "2026-12-09T01:00:00.000Z";
    const expiresAt = "2026-12-09T01:10:00.000Z";
    const consumedAt = "2026-12-09T01:05:00.000Z";

    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
      ) values (
        ${firstId}, ${userA}, ${bytes32()}, ${bytes32()}, ${bytes32()}, 0,
        ${expiresAt}::timestamptz, null, ${createdAt}::timestamptz
      )
    `;

    // Another user may hold a live row at the same time.
    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, expires_at, consumed_at, created_at
      ) values (
        ${userBLiveId}, ${userB}, ${bytes32()}, ${bytes32()}, ${bytes32()},
        ${expiresAt}::timestamptz, null, ${createdAt}::timestamptz
      )
    `;

    let dupErr: unknown = null;
    try {
      await identitySql`
        insert into identity.email_changes (
          id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
        ) values (
          ${secondId}, ${userA}, ${bytes32()}, ${bytes32()}, ${bytes32()}, 0,
          ${expiresAt}::timestamptz, null, ${createdAt}::timestamptz
        )
      `;
    } catch (error) {
      dupErr = error;
    }
    const pgErr = findPostgresError(dupErr);
    expect(pgErr?.code).toBe("23505");
    expect(pgErr?.constraint_name).toBe("email_changes_live_user");

    // Spend the first row, insert a second spent row (e.g. for hourly count),
    // then insert a new live row for the same user.
    await identitySql`
      update identity.email_changes
      set consumed_at = ${consumedAt}::timestamptz, new_email = null, new_email_bidx = null
      where id = ${firstId}
    `;

    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
      ) values (
        ${fourthSpentId}, ${userA}, null, null, ${bytes32()}, 5,
        ${expiresAt}::timestamptz, ${consumedAt}::timestamptz, ${consumedAt}::timestamptz
      )
    `;

    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
      ) values (
        ${thirdId}, ${userA}, ${bytes32()}, ${bytes32()}, ${bytes32()}, 0,
        ${expiresAt}::timestamptz, null, ${consumedAt}::timestamptz
      )
    `;

    const liveRows = await identitySql<{ id: string }[]>`
      select id::text
      from identity.email_changes
      where user_id = ${userA}
        and consumed_at is null
    `;
    expect(liveRows).toEqual([{ id: thirdId }]);
  });

  it("enforces email_changes.attempts between 0 and 5 with default 0", async () => {
    const defaultRowId = newId();
    const createdAt = "2026-12-09T02:00:00.000Z";
    const expiresAt = "2026-12-09T02:10:00.000Z";

    await identitySql`
      insert into identity.email_changes (
        id, user_id, new_email, new_email_bidx, code_hash, expires_at, consumed_at, created_at
      ) values (
        ${defaultRowId}, ${userB}, null, null, ${bytes32()},
        ${expiresAt}::timestamptz, ${createdAt}::timestamptz, ${createdAt}::timestamptz
      )
    `;
    const [row] = await identitySql<{ attempts: number }[]>`
      select attempts from identity.email_changes where id = ${defaultRowId}
    `;
    expect(row?.attempts).toBe(0);

    for (const badAttempts of [-1, 6]) {
      let err: unknown = null;
      try {
        await identitySql`
          insert into identity.email_changes (
            id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, consumed_at, created_at
          ) values (
            ${newId()}, ${userB}, null, null, ${bytes32()}, ${badAttempts},
            ${expiresAt}::timestamptz, ${createdAt}::timestamptz, ${createdAt}::timestamptz
          )
        `;
      } catch (caught) {
        err = caught;
      }
      const pgErr = findPostgresError(err);
      expect(pgErr?.code).toBe("23514");
      expect(pgErr?.constraint_name).toBe("email_changes_attempts");
    }
  });
});
