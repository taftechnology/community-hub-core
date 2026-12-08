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

describe("community memberships and tenant session audit migration 0030", () => {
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
  const commB1 = newId();
  const commB2 = newId();

  const slugA1 = "comm-a1";
  const slugB1 = "comm-b1";
  const slugB2 = "comm-b2";

  const userU = newId();
  const userV = newId();
  const userW = newId();
  const personW = newId();

  const uGrantId = newId();
  const vCommGrantId = newId();
  const vOrgGrantId = newId();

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

    // Step 1: Apply migrations 0..29 first
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-memberships-0030-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 29);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));

    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    // Step 2: Seed organisations A and B; communities A1, B1, B2; users U, V, W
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
          (${commB1}, ${orgB}, ${slugB1}, 'au'),
          (${commB2}, ${orgB}, ${slugB2}, 'au')
      `;
      await tx`
        insert into identity.users (id, region, email, email_bidx) values
          (${userU}, 'au', ${bytes32()}, ${bytes32()}),
          (${userV}, 'au', ${bytes32()}, ${bytes32()}),
          (${userW}, 'au', ${bytes32()}, ${bytes32()})
      `;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgA}, ${userU}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userV}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz),
          (${orgA}, ${userW}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz)
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${uGrantId}, ${orgA}, ${commA1}, ${userU}, 'staff'),
          (${vCommGrantId}, ${orgA}, ${commA1}, ${userV}, 'content_editor')
      `;
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${personW}, ${orgA}, ${commA1}, 1, false, 'declared_adult', 'Alex', 'Linked')
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${orgA}, ${commA1}, ${userW}, ${personW})
      `;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgB}, true)`;
      await tx`select set_config('app.community_id', ${commB1}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgB}, ${userV}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz)
      `;
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key) values
          (${vOrgGrantId}, ${orgB}, ${userV}, 'org_admin')
      `;
    });

    await sql.unsafe("reset role");

    // Step 3: Apply migration 0030 from the working tree
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry30 = fullJournal.entries.find((entry) => entry.idx === 30);
    expect(entry30, "migration 0030 entry exists in journal").toBeDefined();

    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 30);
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

  it("applies migration 0030 and creates session_events with six columns, no org_id or request_id, and index", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0030_/);

    const cols = await sql<{ column_name: string; data_type: string; is_nullable: string }[]>`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'identity'
        and table_name = 'session_events'
      order by ordinal_position
    `;
    expect(cols).toEqual([
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "action", data_type: "text", is_nullable: "NO" },
      { column_name: "method", data_type: "text", is_nullable: "YES" },
      { column_name: "refresh_family", data_type: "uuid", is_nullable: "NO" },
      { column_name: "occurred_at", data_type: "timestamp with time zone", is_nullable: "NO" },
    ]);

    const indexes = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef
      from pg_indexes
      where schemaname = 'identity'
        and tablename = 'session_events'
        and indexname = 'session_events_user_id_occurred_at_idx'
    `;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.indexdef).toContain("(user_id, occurred_at)");
  });

  // Pin 1
  it("b2 pin 1: identity can insert and select session_events but cannot update, delete, or truncate", async () => {
    const eventId = newId();
    const familyId = newId();
    const occurredAt = "2026-12-07T00:00:00.000Z";

    await identitySql`
      insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
      values (${eventId}, ${userU}, 'signed_in', 'passkey', ${familyId}, ${occurredAt}::timestamptz)
    `;

    const rows = await identitySql<{ id: string; action: string; method: string | null }[]>`
      select id::text, action, method
      from identity.session_events
      where id = ${eventId}
    `;
    expect(rows).toEqual([{ id: eventId, action: "signed_in", method: "passkey" }]);

    for (const priv of ["SELECT", "INSERT"] as const) {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.session_events', ${priv}) as granted
      `;
      expect(row?.granted, `identity ${priv}`).toBe(true);
    }

    for (const priv of ["UPDATE", "DELETE", "TRUNCATE"] as const) {
      const [idRow] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('identity', 'identity.session_events', ${priv}) as granted
      `;
      expect(idRow?.granted, `identity ${priv}`).toBe(false);

      const [pubRow] = await sql<{ granted: boolean }[]>`
        select has_table_privilege('public', 'identity.session_events', ${priv}) as granted
      `;
      expect(pubRow?.granted, `public ${priv}`).toBe(false);
    }

    let updateErr: unknown = null;
    try {
      await identitySql`
        update identity.session_events set action = 'signed_out' where id = ${eventId}
      `;
    } catch (err) {
      updateErr = err;
    }
    expect(findPostgresError(updateErr)?.code).toBe("42501");

    let deleteErr: unknown = null;
    try {
      await identitySql`
        delete from identity.session_events where id = ${eventId}
      `;
    } catch (err) {
      deleteErr = err;
    }
    expect(findPostgresError(deleteErr)?.code).toBe("42501");

    let truncateErr: unknown = null;
    try {
      await identitySql`truncate table identity.session_events`;
    } catch (err) {
      truncateErr = err;
    }
    expect(findPostgresError(truncateErr)?.code).toBe("42501");
  });

  // Pin 1b (Amendment A1)
  it("b2 pin 1b: identity.session_events has no foreign key to identity.users and deleting a user leaves session events", async () => {
    const fkRows = await sql<{ conname: string }[]>`
      select c.conname
      from pg_constraint c
      join pg_class rel on rel.oid = c.conrelid
      join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'identity'
        and rel.relname = 'session_events'
        and c.contype = 'f'
    `;
    expect(fkRows).toEqual([]);

    const tempUserId = newId();
    const eventId = newId();
    const familyId = newId();
    const occurredAt = "2026-12-07T00:05:00.000Z";

    await identitySql`
      insert into identity.users (id, region, email, email_bidx)
      values (${tempUserId}, 'au', ${bytes32()}, ${bytes32()})
    `;
    await identitySql`
      insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
      values (${eventId}, ${tempUserId}, 'signed_in', 'totp', ${familyId}, ${occurredAt}::timestamptz)
    `;

    await identitySql`delete from identity.users where id = ${tempUserId}`;

    const remaining = await identitySql<{ id: string; user_id: string }[]>`
      select id::text, user_id::text
      from identity.session_events
      where id = ${eventId}
    `;
    expect(remaining).toEqual([{ id: eventId, user_id: tempUserId }]);
  });

  // Pin 14
  it("b2 pin 14: PUBLIC, app and platform have no table privileges on identity.session_events", async () => {
    const privs = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;
    for (const role of ["public", "app", "platform"] as const) {
      for (const priv of privs) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'identity.session_events', ${priv}) as granted
        `;
        expect(row?.granted, `${role} ${priv} identity.session_events`).toBe(false);
      }
    }

    let appErr: unknown = null;
    try {
      await appSql`select 1 from identity.session_events`;
    } catch (err) {
      appErr = err;
    }
    expect(findPostgresError(appErr)?.code).toBe("42501");

    let platformErr: unknown = null;
    try {
      await platformSql`select 1 from identity.session_events`;
    } catch (err) {
      platformErr = err;
    }
    expect(findPostgresError(platformErr)?.code).toBe("42501");
  });

  // Pin 2
  it("b2 pin 2: session_events refuses unknown action refreshed", async () => {
    let err: unknown = null;
    try {
      await identitySql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userU}, 'refreshed', null, ${newId()}, '2026-12-07T00:00:00.000Z'::timestamptz)
      `;
    } catch (caught) {
      err = caught;
    }
    const pgErr = findPostgresError(err);
    expect(pgErr?.code).toBe("23514");
    expect(pgErr?.constraint_name).toBe("session_events_action");
  });

  // Pin 3
  it("b2 pin 3: session_events enforces method present if and only if action is signed_in", async () => {
    const occurredAt = "2026-12-07T00:00:00.000Z";

    // signed_in without method -> refused
    let signedInNullErr: unknown = null;
    try {
      await identitySql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userU}, 'signed_in', null, ${newId()}, ${occurredAt}::timestamptz)
      `;
    } catch (err) {
      signedInNullErr = err;
    }
    expect(findPostgresError(signedInNullErr)?.code).toBe("23514");

    // signed_out with method -> refused
    let signedOutMethodErr: unknown = null;
    try {
      await identitySql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userU}, 'signed_out', 'passkey', ${newId()}, ${occurredAt}::timestamptz)
      `;
    } catch (err) {
      signedOutMethodErr = err;
    }
    expect(findPostgresError(signedOutMethodErr)?.code).toBe("23514");

    // family_revoked with method -> refused
    let revokedMethodErr: unknown = null;
    try {
      await identitySql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userU}, 'family_revoked', 'totp', ${newId()}, ${occurredAt}::timestamptz)
      `;
    } catch (err) {
      revokedMethodErr = err;
    }
    expect(findPostgresError(revokedMethodErr)?.code).toBe("23514");

    // unknown method -> refused
    let unknownMethodErr: unknown = null;
    try {
      await identitySql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userU}, 'signed_in', 'magic_link', ${newId()}, ${occurredAt}::timestamptz)
      `;
    } catch (err) {
      unknownMethodErr = err;
    }
    expect(findPostgresError(unknownMethodErr)?.code).toBe("23514");

    // valid combinations succeed
    for (const method of ["passkey", "totp", "backup_code", "factor_setup"] as const) {
      await expect(
        identitySql`
          insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
          values (${newId()}, ${userU}, 'signed_in', ${method}, ${newId()}, ${occurredAt}::timestamptz)
        `,
        method,
      ).resolves.toBeDefined();
    }
    for (const action of ["signed_out", "family_revoked"] as const) {
      await expect(
        identitySql`
          insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
          values (${newId()}, ${userU}, ${action}, null, ${newId()}, ${occurredAt}::timestamptz)
        `,
        action,
      ).resolves.toBeDefined();
    }
  });

  // Pin 4
  it("b2 pin 4: app.user_role_communities execute privilege is granted to app only", async () => {
    const sig = "app.user_role_communities(uuid)";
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
      identitySql`select * from app.user_role_communities(${userU})`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      platformSql`select * from app.user_role_communities(${userU})`,
    ).rejects.toMatchObject({ code: "42501" });
  });

  // Pin 11a
  it("b2 pin 11a: app.user_role_communities is SECURITY DEFINER owned by migrator", async () => {
    const procs = await sql<{ proname: string; prosecdef: boolean; owner: string }[]>`
      select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner
      from pg_proc p
      where p.pronamespace = 'app'::regnamespace
        and p.proname = 'user_role_communities'
    `;
    expect(procs).toEqual([
      { proname: "user_role_communities", prosecdef: true, owner: "migrator" },
    ]);
  });

  // Pin 11b
  it("b2 pin 11b: app.user_role_communities fixes search_path to pg_catalog, app", async () => {
    const procs = await sql<{ proname: string; proconfig: string[] | null }[]>`
      select p.proname, p.proconfig
      from pg_proc p
      where p.pronamespace = 'app'::regnamespace
        and p.proname = 'user_role_communities'
    `;
    expect(procs).toEqual([
      { proname: "user_role_communities", proconfig: ["search_path=pg_catalog, app"] },
    ]);
  });

  // Pin 5
  it("b2 pin 5: app.user_role_communities refuses non-empty app.org_id", async () => {
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select set_config('app.community_id', '', true)`;
        await tx`select * from app.user_role_communities(${userU})`;
      }),
    ).rejects.toThrow();
  });

  // Pin 28b
  it("b2 pin 28b: app.user_role_communities refuses non-empty app.community_id when app.org_id is empty", async () => {
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`select * from app.user_role_communities(${userU})`;
      }),
    ).rejects.toThrow();
  });

  // Pin 6
  it("b2 pin 6: app.user_role_communities runs inside withUnscopedAppTransaction and returns U exact set", async () => {
    const rows = await withUnscopedAppTransaction(
      appSql,
      (tx) => tx<{ community_id: string; slug: string }[]>`
        select community_id::text, slug
        from app.user_role_communities(${userU})
        order by slug, community_id
      `,
    );
    expect(rows).toEqual([{ community_id: commA1, slug: slugA1 }]);
  });

  it("runs on a plain app connection with unset (NULL) scope settings", async () => {
    const freshApp = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      const rows = await freshApp.begin(
        (tx) => tx<{ community_id: string; slug: string }[]>`
          select community_id::text, slug
          from app.user_role_communities(${userU})
          order by slug, community_id
        `,
      );
      expect(rows).toEqual([{ community_id: commA1, slug: slugA1 }]);
    } finally {
      await freshApp.end({ timeout: 1 });
    }
  });

  // Pin 8
  it("b2 pin 8: app.user_role_communities returns only the requested user communities (U and V exact sets)", async () => {
    const uRows = await withUnscopedAppTransaction(
      appSql,
      (tx) => tx<{ community_id: string; slug: string }[]>`
        select community_id::text, slug
        from app.user_role_communities(${userU})
        order by slug, community_id
      `,
    );
    expect(uRows).toEqual([{ community_id: commA1, slug: slugA1 }]);

    const vRows = await withUnscopedAppTransaction(
      appSql,
      (tx) => tx<{ community_id: string; slug: string }[]>`
        select community_id::text, slug
        from app.user_role_communities(${userV})
        order by slug, community_id
      `,
    );
    expect(vRows).toEqual([
      { community_id: commA1, slug: slugA1 },
      { community_id: commB1, slug: slugB1 },
      { community_id: commB2, slug: slugB2 },
    ]);
  });

  // Pin 9
  it("b2 pin 9: user W with only user_links and no role grant receives empty set", async () => {
    const wRows = await withUnscopedAppTransaction(
      appSql,
      (tx) => tx<{ community_id: string; slug: string }[]>`
        select community_id::text, slug
        from app.user_role_communities(${userW})
        order by slug, community_id
      `,
    );
    expect(wRows).toEqual([]);
  });

  // Pin 10
  it("b2 pin 10: user V organisation role grant expands to all communities B1 and B2", async () => {
    const vRows = await withUnscopedAppTransaction(
      appSql,
      (tx) => tx<{ community_id: string; slug: string }[]>`
        select community_id::text, slug
        from app.user_role_communities(${userV})
        order by slug, community_id
      `,
    );
    expect(vRows).toContainEqual({ community_id: commB1, slug: slugB1 });
    expect(vRows).toContainEqual({ community_id: commB2, slug: slugB2 });
    expect(vRows).toHaveLength(3);
  });

  it("expands organisation role grants dynamically when community B3 is added to organisation B", async () => {
    const commB3 = newId();
    const slugB3 = "comm-b3";
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${commB3}, ${orgB}, ${slugB3}, 'au')
        `;
      });

      const vRows = await withUnscopedAppTransaction(
        appSql,
        (tx) => tx<{ community_id: string; slug: string }[]>`
          select community_id::text, slug
          from app.user_role_communities(${userV})
          order by slug, community_id
        `,
      );
      expect(vRows).toEqual([
        { community_id: commA1, slug: slugA1 },
        { community_id: commB1, slug: slugB1 },
        { community_id: commB2, slug: slugB2 },
        { community_id: commB3, slug: slugB3 },
      ]);
    } finally {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`delete from platform.communities where id = ${commB3}`;
      });
    }
  });

  // Pin 37 (Amendment A4). community_role_grants has no foreign key from (community_id, org_id) to
  // platform.communities, so the only thing that keeps a grant row from naming a community of
  // another organisation is the same-organisation join in the function.
  it("b2 pin 37: a community grant whose org_id is not its community's organisation returns no community", async () => {
    const userX = newId();
    const grantId = newId();
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`
          insert into identity.users (id, region, email, email_bidx)
          values (${userX}, 'au', ${bytes32()}, ${bytes32()})
        `;
        await tx`select set_config('app.org_id', ${orgB}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`
          insert into app.organisation_members (org_id, user_id, source, created_at)
          values (${orgB}, ${userX}, 'provision', '2026-12-06T00:00:00.000Z'::timestamptz)
        `;
        // The grant says organisation B, and names community A1, which belongs to organisation A.
        await tx`
          insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
          values (${grantId}, ${orgB}, ${commA1}, ${userX}, 'staff')
        `;
      });

      // The row is there: the same read, with the organisation check taken out, would find it.
      const [stored] = await sql<{ org_id: string; community_org: string }[]>`
        select crg.org_id::text, c.organisation_id::text as community_org
        from app.community_role_grants crg
        join platform.communities c on c.id = crg.community_id
        where crg.id = ${grantId}
      `;
      expect(stored).toEqual({ org_id: orgB, community_org: orgA });

      const rows = await withUnscopedAppTransaction(
        appSql,
        (tx) => tx<{ community_id: string; slug: string }[]>`
          select community_id::text, slug
          from app.user_role_communities(${userX})
          order by slug, community_id
        `,
      );
      expect(rows).toEqual([]);
    } finally {
      await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${orgB}, true)`;
        await tx`select set_config('app.community_id', ${commA1}, true)`;
        await tx`delete from app.community_role_grants where id = ${grantId}`;
        await tx`delete from app.organisation_members where org_id = ${orgB} and user_id = ${userX}`;
        await tx`delete from identity.users where id = ${userX}`;
      });
    }
  });

  // Pin 12
  it("b2 pin 12: app.user_role_communities refuses null p_user_id", async () => {
    await expect(
      withUnscopedAppTransaction(
        appSql,
        (tx) => tx`select * from app.user_role_communities(null::uuid)`,
      ),
    ).rejects.toThrow();
  });

  // Pin 7
  it("b2 pin 7: definer policies on grant tables are FOR SELECT TO migrator only", async () => {
    const rows = await sql<
      { tablename: string; policyname: string; cmd: string; roles: string[] }[]
    >`
      select tablename, policyname, cmd, roles
      from pg_policies
      where schemaname = 'app'
        and (
          (tablename = 'community_role_grants' and policyname = 'community_role_grants_definer_read')
          or (tablename = 'organisation_role_grants' and policyname = 'organisation_role_grants_definer_read')
        )
      order by tablename
    `;
    expect(rows).toEqual([
      {
        tablename: "community_role_grants",
        policyname: "community_role_grants_definer_read",
        cmd: "SELECT",
        roles: ["migrator"],
      },
      {
        tablename: "organisation_role_grants",
        policyname: "organisation_role_grants_definer_read",
        cmd: "SELECT",
        roles: ["migrator"],
      },
    ]);
  });

  // Pin 13
  it("b2 pin 13: community_role_grants and organisation_role_grants keep FORCE ROW LEVEL SECURITY", async () => {
    for (const table of ["community_role_grants", "organisation_role_grants"] as const) {
      const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = ${table}
      `;
      expect(rel, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  it("app scoped to organisation A still sees only organisation A grants", async () => {
    const result = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      const commGrants = await tx<{ id: string; org_id: string }[]>`
        select id::text, org_id::text from app.community_role_grants order by id
      `;
      const orgGrants = await tx<{ id: string; org_id: string }[]>`
        select id::text, org_id::text from app.organisation_role_grants order by id
      `;
      return { commGrants, orgGrants };
    });

    expect(result.commGrants.every((row) => row.org_id === orgA)).toBe(true);
    expect(result.commGrants.map((row) => row.id).sort()).toEqual([uGrantId, vCommGrantId].sort());
    expect(result.orgGrants).toEqual([]);
  });
});
