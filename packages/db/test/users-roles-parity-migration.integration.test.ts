import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId, withUnscopedAppTransaction } from "../src/index.js";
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

function errorMessage(error: unknown): string {
  const pgErr = findPostgresError(error);
  if (pgErr?.message) {
    return pgErr.message;
  }
  return error instanceof Error ? error.message : String(error);
}

describe("users and roles parity migration 0033", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;
  let migrationReport: MigrationReport;

  const orgA = newId();
  const orgB = newId();
  const commA1 = newId();
  const commA2 = newId();
  const commB1 = newId();

  const slugA1 = "comm-a1";
  const slugA2 = "comm-a2";
  const slugB1 = "comm-b1";

  const preRoleA1 = newId();

  // User M: for app.user_role_communities status tests (pins 4a, 4b)
  const userM = newId();

  // User U1: for pin 6a (community_role_grants cross-org isolation)
  const userU1 = newId();
  // User U2: for pin 6b (user_links cross-org isolation)
  const userU2 = newId();
  // User U3: for pin 7 (multi-community user_links removal in A1 & A2)
  const userU3 = newId();
  // Other user: stays untouched in A1 & A2
  const userOther = newId();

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

    // Step 1: Apply migrations 0..32 first
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-users-roles-0033-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 32);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));

    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    // Step 2: Seed organisations A and B; communities A1, A2, B1; users and pre-0033 rows
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind) values
          (${orgA}, 'org-a', 'au', 'explicit'),
          (${orgB}, 'org-b', 'au', 'explicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region) values
          (${commA1}, ${orgA}, ${slugA1}, 'au'),
          (${commA2}, ${orgA}, ${slugA2}, 'au'),
          (${commB1}, ${orgB}, ${slugB1}, 'au')
      `;
      await tx`
        insert into identity.users (id, region, email, email_bidx) values
          (${userM}, 'au', ${bytes32()}, ${bytes32()}),
          (${userU1}, 'au', ${bytes32()}, ${bytes32()}),
          (${userU2}, 'au', ${bytes32()}, ${bytes32()}),
          (${userU3}, 'au', ${bytes32()}, ${bytes32()}),
          (${userOther}, 'au', ${bytes32()}, ${bytes32()})
      `;
    });

    // Seed Org A / Comm A1
    const personU1A1 = newId();
    const personU2A1 = newId();
    const personU3A1 = newId();
    const personOtherA1 = newId();
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;

      await tx`
        insert into app.custom_roles (id, org_id, community_id, key)
        values (${preRoleA1}, ${orgA}, ${commA1}, 'legacy_role')
      `;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgA}, ${userM}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userU1}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userU2}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userU3}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userOther}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz)
      `;
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key) values
          (${newId()}, ${orgA}, ${userU1}, 'org_admin'),
          (${newId()}, ${orgA}, ${userOther}, 'org_auditor')
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${newId()}, ${orgA}, ${commA1}, ${userM}, 'staff'),
          (${newId()}, ${orgA}, ${commA1}, ${userU1}, 'staff'),
          (${newId()}, ${orgA}, ${commA1}, ${userU2}, 'staff'),
          (${newId()}, ${orgA}, ${commA1}, ${userU3}, 'staff'),
          (${newId()}, ${orgA}, ${commA1}, ${userOther}, 'staff')
      `;
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name) values
          (${personU1A1}, ${orgA}, ${commA1}, 1, false, 'declared_adult', 'U1', 'A1'),
          (${personU2A1}, ${orgA}, ${commA1}, 1, false, 'declared_adult', 'U2', 'A1'),
          (${personU3A1}, ${orgA}, ${commA1}, 1, false, 'declared_adult', 'U3', 'A1'),
          (${personOtherA1}, ${orgA}, ${commA1}, 1, false, 'declared_adult', 'Other', 'A1')
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id) values
          (${newId()}, ${orgA}, ${commA1}, ${userU1}, ${personU1A1}),
          (${newId()}, ${orgA}, ${commA1}, ${userU2}, ${personU2A1}),
          (${newId()}, ${orgA}, ${commA1}, ${userU3}, ${personU3A1}),
          (${newId()}, ${orgA}, ${commA1}, ${userOther}, ${personOtherA1})
      `;
    });

    // Seed Org A / Comm A2
    const personU1A2 = newId();
    const personU2A2 = newId();
    const personU3A2 = newId();
    const personOtherA2 = newId();
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA2}, true)`;

      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${newId()}, ${orgA}, ${commA2}, ${userU1}, 'content_editor'),
          (${newId()}, ${orgA}, ${commA2}, ${userU3}, 'content_editor'),
          (${newId()}, ${orgA}, ${commA2}, ${userOther}, 'content_editor')
      `;
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name) values
          (${personU1A2}, ${orgA}, ${commA2}, 1, false, 'declared_adult', 'U1', 'A2'),
          (${personU2A2}, ${orgA}, ${commA2}, 1, false, 'declared_adult', 'U2', 'A2'),
          (${personU3A2}, ${orgA}, ${commA2}, 1, false, 'declared_adult', 'U3', 'A2'),
          (${personOtherA2}, ${orgA}, ${commA2}, 1, false, 'declared_adult', 'Other', 'A2')
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id) values
          (${newId()}, ${orgA}, ${commA2}, ${userU1}, ${personU1A2}),
          (${newId()}, ${orgA}, ${commA2}, ${userU2}, ${personU2A2}),
          (${newId()}, ${orgA}, ${commA2}, ${userU3}, ${personU3A2}),
          (${newId()}, ${orgA}, ${commA2}, ${userOther}, ${personOtherA2})
      `;
    });

    // Seed Org B / Comm B1
    const personU1B1 = newId();
    const personU2B1 = newId();
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgB}, true)`;
      await tx`select set_config('app.community_id', ${commB1}, true)`;

      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgB}, ${userM}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgB}, ${userU1}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgB}, ${userU2}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz)
      `;
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key) values
          (${newId()}, ${orgB}, ${userM}, 'org_admin'),
          (${newId()}, ${orgB}, ${userU1}, 'org_billing')
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${newId()}, ${orgB}, ${commB1}, ${userU1}, 'staff'),
          (${newId()}, ${orgB}, ${commB1}, ${userU2}, 'staff')
      `;
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name) values
          (${personU1B1}, ${orgB}, ${commB1}, 1, false, 'declared_adult', 'U1', 'B1'),
          (${personU2B1}, ${orgB}, ${commB1}, 1, false, 'declared_adult', 'U2', 'B1')
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id) values
          (${newId()}, ${orgB}, ${commB1}, ${userU1}, ${personU1B1}),
          (${newId()}, ${orgB}, ${commB1}, ${userU2}, ${personU2B1})
      `;
    });

    await sql.unsafe("reset role");

    // Step 3: Apply migration 0033 from the working tree
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry33 = fullJournal.entries.find((entry) => entry.idx === 33);
    expect(entry33, "migration 0033 entry exists in journal").toBeDefined();

    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 33);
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

  it("applies migration 0033 and keeps pre-existing organisation_members active and custom_roles name/description null", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0033_/);

    const rows = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const members = await tx<{ user_id: string; status: string }[]>`
        select user_id::text, status
        from app.organisation_members
        order by user_id
      `;
      const [role] = await tx<{ id: string; name: string | null; description: string | null }[]>`
        select id::text, name, description
        from app.custom_roles
        where id = ${preRoleA1}
      `;
      return { members, role };
    });

    expect(rows.members.length).toBeGreaterThanOrEqual(5);
    expect(rows.members.every((m) => m.status === "active")).toBe(true);
    expect(rows.role).toEqual({ id: preRoleA1, name: null, description: null });
  });

  // Pin 34
  it("b2b pin 34: app may update only organisation_members.status and custom_roles.name and custom_roles.description", async () => {
    const checks = [
      { table: "app.organisation_members", col: "status", expected: true },
      { table: "app.organisation_members", col: "source", expected: false },
      { table: "app.custom_roles", col: "name", expected: true },
      { table: "app.custom_roles", col: "description", expected: true },
      { table: "app.custom_roles", col: "key", expected: false },
    ] as const;

    for (const item of checks) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_column_privilege('app', ${item.table}, ${item.col}, 'UPDATE') as granted
      `;
      expect(row?.granted, `${item.table}.${item.col}`).toBe(item.expected);
    }

    for (const table of ["app.organisation_members", "app.custom_roles"] as const) {
      const [tblRow] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('app', ${table}, 'UPDATE') as granted
      `;
      expect(tblRow?.granted, `table UPDATE on ${table}`).toBe(false);
    }

    const memberUpdatable = await sql<{ attname: string }[]>`
      select attname
      from pg_attribute
      where attrelid = 'app.organisation_members'::regclass
        and attnum > 0
        and not attisdropped
        and has_column_privilege('app', 'app.organisation_members', attname, 'UPDATE')
      order by attname
    `;
    expect(memberUpdatable.map((r) => r.attname)).toEqual(["status"]);

    const roleUpdatable = await sql<{ attname: string }[]>`
      select attname
      from pg_attribute
      where attrelid = 'app.custom_roles'::regclass
        and attnum > 0
        and not attisdropped
        and has_column_privilege('app', 'app.custom_roles', attname, 'UPDATE')
      order by attname
    `;
    expect(roleUpdatable.map((r) => r.attname)).toEqual(["description", "name"]);
  });

  // Pin 1
  it("b2b pin 1: organisation_members.status defaults to active and refuses suspended", async () => {
    const tempUser = newId();
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`
          insert into identity.users (id, region, email, email_bidx)
          values (${tempUser}, 'au', ${bytes32()}, ${bytes32()})
        `;
      });

      const inserted = await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          insert into app.organisation_members (org_id, user_id, source, created_at)
          values (${orgA}, ${tempUser}, 'provision', '2026-12-08T00:00:00.000Z'::timestamptz)
        `;
        const [row] = await tx<{ status: string }[]>`
          select status from app.organisation_members where user_id = ${tempUser}
        `;
        return row;
      });
      expect(inserted).toEqual({ status: "active" });

      let suspendedErr: unknown = null;
      try {
        await appSql.begin(async (tx) => {
          await tx`select set_config('app.org_id', ${orgA}, true)`;
          await tx`select set_config('app.community_id', ${commA1}, true)`;
          await tx`
            update app.organisation_members
            set status = 'suspended'
            where user_id = ${tempUser}
          `;
        });
      } catch (err) {
        suspendedErr = err;
      }
      const pgErr = findPostgresError(suspendedErr);
      expect(pgErr?.code).toBe("23514");
      expect(pgErr?.constraint_name).toBe("organisation_members_status");
    } finally {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`delete from app.organisation_members where org_id = ${orgA} and user_id = ${tempUser}`;
        await tx`delete from identity.users where id = ${tempUser}`;
      });
    }
  });

  // Pin 2
  it("b2b pin 2: custom_roles name and description enforce length CHECKs and allow null", async () => {
    const nullRoleId = newId();
    const validRoleId = newId();
    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key, name, description)
          values (${nullRoleId}, ${orgA}, ${commA1}, 'null_meta_role', null, null)
        `;
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key, name, description)
          values (${validRoleId}, ${orgA}, ${commA1}, 'max_meta_role', ${"a".repeat(100)}, ${"b".repeat(500)})
        `;
      });

      const badCases = [
        { key: "empty_name", name: "", description: "valid", constraint: "custom_roles_name" },
        {
          key: "long_name",
          name: "a".repeat(101),
          description: "valid",
          constraint: "custom_roles_name",
        },
        {
          key: "empty_desc",
          name: "Valid Name",
          description: "",
          constraint: "custom_roles_description",
        },
        {
          key: "long_desc",
          name: "Valid Name 2",
          description: "b".repeat(501),
          constraint: "custom_roles_description",
        },
      ] as const;

      for (const bad of badCases) {
        let err: unknown = null;
        try {
          await appSql.begin(async (tx) => {
            await tx`select set_config('app.org_id', ${orgA}, true)`;
            await tx`select set_config('app.community_id', ${commA1}, true)`;
            await tx`
              insert into app.custom_roles (id, org_id, community_id, key, name, description)
              values (${newId()}, ${orgA}, ${commA1}, ${bad.key}, ${bad.name}, ${bad.description})
            `;
          });
        } catch (caught) {
          err = caught;
        }
        const pgErr = findPostgresError(err);
        expect(pgErr?.code, bad.key).toBe("23514");
        expect(pgErr?.constraint_name, bad.key).toBe(bad.constraint);
      }
    } finally {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`delete from app.custom_roles where id in (${nullRoleId}, ${validRoleId})`;
      });
    }
  });

  // Pin 3
  it("b2b pin 3: custom_roles unique index enforces case-insensitive uniqueness per community and allows same name in another community", async () => {
    const roleA1 = newId();
    const roleA2 = newId();
    const roleNull1 = newId();
    const roleNull2 = newId();
    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key, name, description)
          values (${roleA1}, ${orgA}, ${commA1}, 'leaders_one', 'Leaders', 'Lead role')
        `;
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key, name, description)
          values
            (${roleNull1}, ${orgA}, ${commA1}, 'legacy_one', null, null),
            (${roleNull2}, ${orgA}, ${commA1}, 'legacy_two', null, null)
        `;
      });

      let dupErr: unknown = null;
      try {
        await appSql.begin(async (tx) => {
          await tx`select set_config('app.org_id', ${orgA}, true)`;
          await tx`select set_config('app.community_id', ${commA1}, true)`;
          await tx`
            insert into app.custom_roles (id, org_id, community_id, key, name, description)
            values (${newId()}, ${orgA}, ${commA1}, 'leaders_two', 'leaders', 'Duplicate name')
          `;
        });
      } catch (err) {
        dupErr = err;
      }
      const pgErr = findPostgresError(dupErr);
      expect(pgErr?.code).toBe("23505");
      expect(pgErr?.constraint_name).toBe("custom_roles_community_name_unique");

      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA2}, true)`;
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key, name, description)
          values (${roleA2}, ${orgA}, ${commA2}, 'leaders_a2', 'Leaders', 'Same name in A2')
        `;
      });
    } finally {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`delete from app.custom_roles where id in (${roleA1}, ${roleNull1}, ${roleNull2})`;
      });
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA2}, true)`;
        await tx`delete from app.custom_roles where id = ${roleA2}`;
      });
    }
  });

  // Pin 4a
  it("b2b pin 4a: app.user_role_communities skips deactivated organisation on community-grant branch", async () => {
    const readCommunities = () =>
      withUnscopedAppTransaction(
        appSql,
        (tx) => tx<{ community_id: string; slug: string }[]>`
          select community_id::text, slug
          from app.user_role_communities(${userM})
          order by slug, community_id
        `,
      );

    expect(await readCommunities()).toEqual([
      { community_id: commA1, slug: slugA1 },
      { community_id: commB1, slug: slugB1 },
    ]);

    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          update app.organisation_members
          set status = 'deactivated'
          where org_id = ${orgA} and user_id = ${userM}
        `;
      });

      expect(await readCommunities()).toEqual([{ community_id: commB1, slug: slugB1 }]);
    } finally {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          update app.organisation_members
          set status = 'active'
          where org_id = ${orgA} and user_id = ${userM}
        `;
      });
    }

    expect(await readCommunities()).toEqual([
      { community_id: commA1, slug: slugA1 },
      { community_id: commB1, slug: slugB1 },
    ]);
  });

  // Pin 4b
  it("b2b pin 4b: app.user_role_communities skips deactivated organisation on organisation-grant branch", async () => {
    const readCommunities = () =>
      withUnscopedAppTransaction(
        appSql,
        (tx) => tx<{ community_id: string; slug: string }[]>`
          select community_id::text, slug
          from app.user_role_communities(${userM})
          order by slug, community_id
        `,
      );

    expect(await readCommunities()).toEqual([
      { community_id: commA1, slug: slugA1 },
      { community_id: commB1, slug: slugB1 },
    ]);

    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgB}, true)`;
        await tx`select set_config('app.community_id', ${commB1}, true)`;
        await tx`
          update app.organisation_members
          set status = 'deactivated'
          where org_id = ${orgB} and user_id = ${userM}
        `;
      });

      expect(await readCommunities()).toEqual([{ community_id: commA1, slug: slugA1 }]);
    } finally {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgB}, true)`;
        await tx`select set_config('app.community_id', ${commB1}, true)`;
        await tx`
          update app.organisation_members
          set status = 'active'
          where org_id = ${orgB} and user_id = ${userM}
        `;
      });
    }

    expect(await readCommunities()).toEqual([
      { community_id: commA1, slug: slugA1 },
      { community_id: commB1, slug: slugB1 },
    ]);
  });

  // Pin 9
  it("b2b pin 9: app.remove_organisation_member is SECURITY DEFINER owned by migrator with search_path=pg_catalog, app and EXECUTE to app only", async () => {
    const procs = await sql<
      { proname: string; prosecdef: boolean; owner: string; proconfig: string[] | null }[]
    >`
      select
        p.proname,
        p.prosecdef,
        pg_get_userbyid(p.proowner) as owner,
        p.proconfig
      from pg_proc p
      where p.pronamespace = 'app'::regnamespace
        and p.proname = 'remove_organisation_member'
    `;
    expect(procs).toEqual([
      {
        proname: "remove_organisation_member",
        prosecdef: true,
        owner: "migrator",
        proconfig: ["search_path=pg_catalog, app"],
      },
    ]);

    const sig = "app.remove_organisation_member(uuid)";
    const [appPriv] = await sql<{ can_exec: boolean }[]>`
      select has_function_privilege('app', ${sig}, 'EXECUTE') as can_exec
    `;
    expect(appPriv?.can_exec).toBe(true);

    for (const role of ["public", "identity", "platform"] as const) {
      const [row] = await sql<{ can_exec: boolean }[]>`
        select has_function_privilege(${role}, ${sig}, 'EXECUTE') as can_exec
      `;
      expect(row?.can_exec, `${role} EXECUTE`).toBe(false);
    }

    await expect(
      identitySql`select app.remove_organisation_member(${userOther})`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      platformSql`select app.remove_organisation_member(${userOther})`,
    ).rejects.toMatchObject({ code: "42501" });
  });

  // Pin 5
  it("b2b pin 5: app.remove_organisation_member raises its own scope message when org_id or community_id is missing and rejects null argument", async () => {
    // 1. app.org_id unset (NULL) on a fresh connection
    const freshApp = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      let nullScopeErr: unknown = null;
      try {
        await freshApp.begin((tx) => tx`select app.remove_organisation_member(${userOther})`);
      } catch (err) {
        nullScopeErr = err;
      }
      expect(errorMessage(nullScopeErr)).toContain(
        "remove_organisation_member needs a tenant scope",
      );
    } finally {
      await freshApp.end({ timeout: 1 });
    }

    // 2. withUnscopedAppTransaction ('')
    let emptyScopeErr: unknown = null;
    try {
      await withUnscopedAppTransaction(
        appSql,
        (tx) => tx`select app.remove_organisation_member(${userOther})`,
      );
    } catch (err) {
      emptyScopeErr = err;
    }
    expect(errorMessage(emptyScopeErr)).toContain(
      "remove_organisation_member needs a tenant scope",
    );

    // 3. app.org_id set and app.community_id unset/empty
    let missingCommErr: unknown = null;
    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', '', true)`;
        await tx`select app.remove_organisation_member(${userOther})`;
      });
    } catch (err) {
      missingCommErr = err;
    }
    expect(errorMessage(missingCommErr)).toContain(
      "remove_organisation_member needs a tenant scope",
    );

    // 4. app.community_id set and app.org_id unset (NULL) on a fresh connection
    const freshAppCommOnly = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      let missingOrgNullErr: unknown = null;
      try {
        await freshAppCommOnly.begin(async (tx) => {
          await tx`select set_config('app.community_id', ${commA1}, true)`;
          await tx`select app.remove_organisation_member(${userOther})`;
        });
      } catch (err) {
        missingOrgNullErr = err;
      }
      expect(errorMessage(missingOrgNullErr)).toContain(
        "remove_organisation_member needs a tenant scope",
      );
    } finally {
      await freshAppCommOnly.end({ timeout: 1 });
    }

    // 5. app.community_id set and app.org_id set to ''
    let missingOrgEmptyErr: unknown = null;
    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select app.remove_organisation_member(${userOther})`;
      });
    } catch (err) {
      missingOrgEmptyErr = err;
    }
    expect(errorMessage(missingOrgEmptyErr)).toContain(
      "remove_organisation_member needs a tenant scope",
    );

    // 6. Null argument
    let nullArgErr: unknown = null;
    try {
      await appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`select app.remove_organisation_member(null::uuid)`;
      });
    } catch (err) {
      nullArgErr = err;
    }
    expect(errorMessage(nullArgErr)).toContain("p_user_id is required");
  });

  // Pin 6a
  it("b2b pin 6a: app.remove_organisation_member removes all organisation A rows including grants while leaving organisation B community grants and other users intact", async () => {
    const [first] = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      return tx<{ deleted: number }[]>`
        select app.remove_organisation_member(${userU1}) as deleted
      `;
    });
    expect(first?.deleted).toBe(1);

    // Calling again returns 0
    const [second] = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      return tx<{ deleted: number }[]>`
        select app.remove_organisation_member(${userU1}) as deleted
      `;
    });
    expect(second?.deleted).toBe(0);

    // Verify as migrator across A1, A2, B1
    const check = await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const a1Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgA} and community_id = ${commA1} and user_id = ${userU1}
      `;
      const a1Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA1} and user_id = ${userU1}
      `;
      const aOrgGrants = await tx`
        select id from app.organisation_role_grants
        where org_id = ${orgA} and user_id = ${userU1}
      `;
      const aMember = await tx`
        select user_id from app.organisation_members
        where org_id = ${orgA} and user_id = ${userU1}
      `;
      const otherA1Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgA} and community_id = ${commA1} and user_id = ${userOther}
      `;

      await tx`select set_config('app.community_id', ${commA2}, true)`;
      const a2Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userU1}
      `;
      const a2Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userU1}
      `;
      const otherA2Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userOther}
      `;

      await tx`select set_config('app.org_id', ${orgB}, true)`;
      await tx`select set_config('app.community_id', ${commB1}, true)`;
      const b1Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgB} and community_id = ${commB1} and user_id = ${userU1}
      `;
      const bOrgGrants = await tx`
        select id from app.organisation_role_grants
        where org_id = ${orgB} and user_id = ${userU1}
      `;
      const bMember = await tx`
        select user_id from app.organisation_members
        where org_id = ${orgB} and user_id = ${userU1}
      `;

      return {
        a1Grants,
        a1Links,
        aOrgGrants,
        aMember,
        a2Grants,
        a2Links,
        otherA1Grants,
        otherA2Grants,
        b1Grants,
        bOrgGrants,
        bMember,
      };
    });

    expect(check.a1Grants).toHaveLength(0);
    expect(check.a1Links).toHaveLength(0);
    expect(check.aOrgGrants).toHaveLength(0);
    expect(check.aMember).toHaveLength(0);
    expect(check.a2Grants).toHaveLength(0);
    expect(check.a2Links).toHaveLength(0);
    expect(check.otherA1Grants).toHaveLength(1);
    expect(check.otherA2Grants).toHaveLength(1);
    expect(check.b1Grants).toHaveLength(1);
    expect(check.bOrgGrants).toHaveLength(1);
    expect(check.bMember).toHaveLength(1);
  });

  // Pin 6b
  it("b2b pin 6b: app.remove_organisation_member deletes organisation A user links while leaving organisation B user links intact", async () => {
    const [res] = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      return tx<{ deleted: number }[]>`
        select app.remove_organisation_member(${userU2}) as deleted
      `;
    });
    expect(res?.deleted).toBe(1);

    const check = await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const a1Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA1} and user_id = ${userU2}
      `;
      await tx`select set_config('app.community_id', ${commA2}, true)`;
      const a2Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userU2}
      `;
      const otherA2Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userOther}
      `;

      await tx`select set_config('app.org_id', ${orgB}, true)`;
      await tx`select set_config('app.community_id', ${commB1}, true)`;
      const b1Links = await tx`
        select id from app.user_links
        where org_id = ${orgB} and community_id = ${commB1} and user_id = ${userU2}
      `;
      const b1Grants = await tx`
        select id from app.community_role_grants
        where org_id = ${orgB} and community_id = ${commB1} and user_id = ${userU2}
      `;
      return { a1Links, a2Links, otherA2Links, b1Links, b1Grants };
    });

    expect(check.a1Links).toHaveLength(0);
    expect(check.a2Links).toHaveLength(0);
    expect(check.otherA2Links).toHaveLength(1);
    expect(check.b1Links).toHaveLength(1);
    expect(check.b1Grants).toHaveLength(1);
  });

  // Pin 7
  it("b2b pin 7: app.remove_organisation_member deletes links across every community of the organisation (A1 and A2)", async () => {
    const [res] = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      return tx<{ deleted: number }[]>`
        select app.remove_organisation_member(${userU3}) as deleted
      `;
    });
    expect(res?.deleted).toBe(1);

    const check = await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const a1Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA1} and user_id = ${userU3}
      `;
      await tx`select set_config('app.community_id', ${commA2}, true)`;
      const a2Links = await tx`
        select id from app.user_links
        where org_id = ${orgA} and community_id = ${commA2} and user_id = ${userU3}
      `;
      const aMember = await tx`
        select user_id from app.organisation_members
        where org_id = ${orgA} and user_id = ${userU3}
      `;
      return { a1Links, a2Links, aMember };
    });

    expect(check.a1Links).toHaveLength(0);
    expect(check.a2Links).toHaveLength(0);
    expect(check.aMember).toHaveLength(0);
  });

  // Pin 8
  it("b2b pin 8: removal policies are SELECT and DELETE to migrator limited to app.org_id, tables keep FORCE RLS, and app sees only A1", async () => {
    const policies = await sql<
      { tablename: string; policyname: string; cmd: string; roles: string[]; qual: string }[]
    >`
      select tablename, policyname, cmd, roles, qual
      from pg_policies
      where schemaname = 'app'
        and policyname in (
          'user_links_definer_read',
          'community_role_grants_definer_delete',
          'user_links_definer_delete'
        )
      order by tablename, policyname
    `;
    expect(
      policies.map((p) => ({
        tablename: p.tablename,
        policyname: p.policyname,
        cmd: p.cmd,
        roles: p.roles,
      })),
    ).toEqual([
      {
        tablename: "community_role_grants",
        policyname: "community_role_grants_definer_delete",
        cmd: "DELETE",
        roles: ["migrator"],
      },
      {
        tablename: "user_links",
        policyname: "user_links_definer_delete",
        cmd: "DELETE",
        roles: ["migrator"],
      },
      {
        tablename: "user_links",
        policyname: "user_links_definer_read",
        cmd: "SELECT",
        roles: ["migrator"],
      },
    ]);
    for (const p of policies) {
      expect(p.qual, p.policyname).toContain("app.org_id");
    }

    for (const table of [
      "organisation_role_grants",
      "community_role_grants",
      "user_links",
      "organisation_members",
    ] as const) {
      const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = ${table}
      `;
      expect(rel, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }

    // As migrator scoped to A (commA1), SELECT from app.user_links sees A's links in A1 and A2, and none of B's
    const migratorLinks = await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      return tx<{ org_id: string; community_id: string; user_id: string }[]>`
        select org_id::text, community_id::text, user_id::text
        from app.user_links
      `;
    });
    expect(migratorLinks.length).toBeGreaterThanOrEqual(2);
    expect(migratorLinks.every((r) => r.org_id === orgA)).toBe(true);
    expect(migratorLinks.some((r) => r.community_id === commA1 && r.user_id === userOther)).toBe(
      true,
    );
    expect(migratorLinks.some((r) => r.community_id === commA2 && r.user_id === userOther)).toBe(
      true,
    );
    expect(migratorLinks.some((r) => r.org_id === orgB)).toBe(false);

    // As app scoped to A1, SELECT sees only A1's links and grants
    const appVisible = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const links = await tx<{ org_id: string; community_id: string }[]>`
        select org_id::text, community_id::text from app.user_links
      `;
      const grants = await tx<{ org_id: string; community_id: string }[]>`
        select org_id::text, community_id::text from app.community_role_grants
      `;
      return { links, grants };
    });
    expect(appVisible.links.length).toBeGreaterThanOrEqual(1);
    expect(appVisible.links.every((r) => r.org_id === orgA && r.community_id === commA1)).toBe(
      true,
    );
    expect(appVisible.grants.length).toBeGreaterThanOrEqual(1);
    expect(appVisible.grants.every((r) => r.org_id === orgA && r.community_id === commA1)).toBe(
      true,
    );
  });
});
