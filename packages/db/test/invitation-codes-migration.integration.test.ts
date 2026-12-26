import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

type Journal = { entries: { idx: number; tag: string }[] };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleDatabaseUrl(directDbUrl: string, role: string, password: string): string {
  const url = new URL(directDbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes(length: number): Uint8Array {
  return new Uint8Array(randomBytes(length));
}

async function refusal(work: PromiseLike<unknown>) {
  try {
    await work;
  } catch (error) {
    return error as { code?: string; constraint_name?: string };
  }
  throw new Error("the statement was expected to be refused");
}

describe("invitation codes migration 0066", () => {
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;

  const oldRowId = newId();

  // The insert the code deployed before this migration writes.
  async function insertOldShape(invitationId: string): Promise<void> {
    await identitySql`
      insert into identity.invitation_emails (
        invitation_id, region, email, email_bidx, dedupe_key, expires_at, created_at
      ) values (
        ${invitationId}, 'au', ${bytes(48)}, ${bytes(32)}, ${bytes(32)},
        now() + interval '1 day', now()
      )
    `;
  }

  async function codeColumns(invitationId: string) {
    return identitySql<{ code_hash: Uint8Array | null; code_failed_attempts: number }[]>`
      select code_hash, code_failed_attempts
      from identity.invitation_emails
      where invitation_id = ${invitationId}
    `;
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    appSql = createPlaintextAppSql(roleDatabaseUrl(database.url, "app", runtime.passwords.app));
    identitySql = createPlaintextIdentitySql(
      roleDatabaseUrl(database.url, "identity", runtime.passwords.identity),
    );
    platformSql = createPlaintextPlatformSql(
      roleDatabaseUrl(database.url, "platform", runtime.passwords.platform),
    );

    folder = mkdtempSync(path.join(tmpdir(), "hub-db-invitation-codes-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.filter((entry) => entry.idx <= 64);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));

    // Migrations up to 0065, then a row that exists before this one.
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
    await insertOldShape(oldRowId);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await appSql.end({ timeout: 1 });
    await identitySql.end({ timeout: 1 });
    await platformSql.end({ timeout: 1 });
    await sql.end({ timeout: 1 });
    await database.drop();
    rmSync(folder, { recursive: true, force: true });
  });

  it("gives an earlier row and an old-shape insert no code and no wrong tries", async () => {
    expect(await codeColumns(oldRowId)).toEqual([{ code_hash: null, code_failed_attempts: 0 }]);

    const id = newId();
    await insertOldShape(id);
    expect(await codeColumns(id)).toEqual([{ code_hash: null, code_failed_attempts: 0 }]);
  });

  it("lets the identity role write a code and count wrong tries", async () => {
    const id = newId();
    await insertOldShape(id);
    await identitySql`
      update identity.invitation_emails
      set code_hash = ${bytes(32)}, code_failed_attempts = 4
      where invitation_id = ${id}
    `;
    // With the code erased, the fifth try can be recorded.
    await identitySql`
      update identity.invitation_emails
      set code_hash = null, code_failed_attempts = 5
      where invitation_id = ${id}
    `;
    expect(await codeColumns(id)).toEqual([{ code_hash: null, code_failed_attempts: 5 }]);
  });

  it.each([
    ["invitation_emails_code_hash_len", 31, 0],
    ["invitation_emails_code_hash_len", 33, 0],
    ["invitation_emails_code_failed_attempts", null, -1],
    ["invitation_emails_code_failed_attempts", null, 6],
    ["invitation_emails_code_live", 32, 5],
  ] as const)("%s refuses a %s byte code with %i tries", async (constraint, length, attempts) => {
    const id = newId();
    await insertOldShape(id);
    const failure = await refusal(identitySql`
      update identity.invitation_emails
      set code_hash = ${length === null ? null : bytes(length)},
          code_failed_attempts = ${attempts}
      where invitation_id = ${id}
    `);
    expect(failure.constraint_name).toBe(constraint);
  });

  it("gives the app and platform roles no right on any column", async () => {
    const granted = await sql<{ role: string; column: string; privilege: string }[]>`
      select r.role, a.attname as column, p.privilege
      from unnest(array['app', 'platform']) as r(role)
      cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as p(privilege)
      cross join pg_attribute a
      where a.attrelid = 'identity.invitation_emails'::regclass
        and a.attnum > 0
        and not a.attisdropped
        and has_column_privilege(r.role, a.attrelid, a.attnum, p.privilege)
    `;
    expect(granted).toEqual([]);
  });

  it("keeps the app and platform roles from reading the table", async () => {
    for (const role of [appSql, platformSql]) {
      const failure = await refusal(role`
        select code_hash, code_failed_attempts from identity.invitation_emails
      `);
      expect(failure.code).toBe("42501");
    }
  });
});
