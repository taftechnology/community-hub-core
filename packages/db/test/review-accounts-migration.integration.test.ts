import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleUrl(direct: string, role: "app" | "identity" | "platform", password: string): string {
  const url = new URL(direct);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function findPostgresError(error: unknown): { code?: string; constraint_name?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  const found = findPostgresError(caught);
  expect(found, "the statement was expected to be refused").not.toBeNull();
  return found ?? {};
}

describe("review accounts migration 0053", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    appSql = createPlaintextAppSql(roleUrl(database.url, "app", runtime.passwords.app));
    identitySql = createPlaintextIdentitySql(
      roleUrl(database.url, "identity", runtime.passwords.identity),
    );
    platformSql = createPlaintextPlatformSql(
      roleUrl(database.url, "platform", runtime.passwords.platform),
    );
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 120_000);

  afterAll(async () => {
    await appSql?.end({ timeout: 1 });
    await identitySql?.end({ timeout: 1 });
    await platformSql?.end({ timeout: 1 });
    await sql?.end({ timeout: 1 });
    await database?.drop();
  }, 60_000);

  it("lets the identity role select, insert and update, and never delete or truncate", async () => {
    for (const priv of ["SELECT", "INSERT", "UPDATE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.review_accounts', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv}`).toBe(true);
    }
    for (const priv of ["DELETE", "TRUNCATE"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.review_accounts', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv}`).toBe(false);
    }

    const communityId = newId();
    await identitySql`
      insert into identity.review_accounts (app_key, community_id, email_bidx, code_hash, enabled, updated_at)
      values ('parish-hub-au', ${communityId}, ${bytes32()}, ${bytes32()}, true, now())
    `;
    await identitySql`update identity.review_accounts set enabled = false where app_key = 'parish-hub-au'`;
    const [row] = await identitySql<{ enabled: boolean }[]>`
      select enabled from identity.review_accounts where app_key = 'parish-hub-au'
    `;
    expect(row?.enabled).toBe(false);

    const refused = await failureOf(
      () => identitySql`delete from identity.review_accounts where app_key = 'parish-hub-au'`,
    );
    expect(refused.code).toBe("42501");
  });

  it("gives the app, platform and public roles nothing on the table", async () => {
    for (const role of ["app", "platform", "public"] as const) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'identity.review_accounts', ${priv}) as granted
        `;
        expect(row?.granted, `${role} ${priv}`).toBe(false);
      }
    }
    expect((await failureOf(() => appSql`select 1 from identity.review_accounts`)).code).toBe(
      "42501",
    );
    expect((await failureOf(() => platformSql`select 1 from identity.review_accounts`)).code).toBe(
      "42501",
    );
  });

  it("refuses a malformed row", async () => {
    const insert = (appKey: string, bidx: Uint8Array, hash: Uint8Array) =>
      identitySql`
        insert into identity.review_accounts (app_key, community_id, email_bidx, code_hash, enabled, updated_at)
        values (${appKey}, ${newId()}, ${bidx}, ${hash}, true, now())
      `;

    expect(
      (await failureOf(() => insert("parish-hub-au2", new Uint8Array(31), bytes32())))
        .constraint_name,
    ).toBe("review_accounts_email_bidx_len");
    expect(
      (await failureOf(() => insert("parish-hub-au3", bytes32(), new Uint8Array(33))))
        .constraint_name,
    ).toBe("review_accounts_code_hash_len");
    expect((await failureOf(() => insert("Not A Key", bytes32(), bytes32()))).constraint_name).toBe(
      "review_accounts_app_key",
    );
    expect((await failureOf(() => insert("ab", bytes32(), bytes32()))).constraint_name).toBe(
      "review_accounts_app_key",
    );
  });

  it("holds no clear address or code column", async () => {
    const columns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'identity' and table_name = 'review_accounts'
      order by column_name
    `;
    expect(columns.map((c) => c.column_name)).toEqual([
      "app_key",
      "code_hash",
      "community_id",
      "email_bidx",
      "enabled",
      "updated_at",
    ]);
  });
});
