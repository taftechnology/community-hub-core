import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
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

const TEN_TONES = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;

const FOURTEEN_PERMISSIONS = [
  "access.users.view",
  "access.users.manage",
  "access.roles.view",
  "access.roles.manage",
  "people.view",
  "people.manage",
  "people.restricted.read",
  "entitlements.view",
  "entitlements.manage",
  "service_times.manage",
  "people.delete",
  "bulletins.manage",
  "groups.manage",
  "groups.export",
] as const;

const FOURTEEN_ACTIVITY_KINDS = [
  "created",
  "tagged",
  "untagged",
  "guardian_linked",
  "guardian_unlinked",
  "updated",
  "group_added",
  "group_removed",
  "group_role_changed",
  "household_joined",
  "household_left",
  "life_event_added",
  "life_event_updated",
  "status_changed",
] as const;

describe("groups fields, contact gender/address, activity detail and groups permissions migration 0028", () => {
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let folder: string;

  const orgId = newId();
  const commId = newId();
  const preAdultId = newId();
  const preGroupId = newId();
  const preActivityId = newId();
  const customRoleId = newId();
  const now = new Date("2026-12-06T00:00:00.000Z");

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-groups-0028-"));

    // Step 1: Apply migrations idx 0..27 (before 0028)
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 27);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));

    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    // Step 2: Seed pre-0028 rows as migrator
    await sql.unsafe("set role migrator");
    await sql`
      insert into platform.organisations (id, slug, region, kind) values
        (${orgId}, ${`org-${orgId}`}, 'au', 'implicit')
    `;
    await sql`
      insert into platform.communities (id, organisation_id, slug, region) values
        (${commId}, ${orgId}, ${`comm-${commId}`}, 'au')
    `;

    await sql.begin(async (tx) => {
      await tx.unsafe("set role migrator");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;

      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${preAdultId}, ${orgId}, ${commId}, 1, false, 'declared_adult', 'Morgan', 'Pre')
      `;

      await tx`
        insert into app.groups (org_id, community_id, id, name, name_key, description, kind, status, created_at, updated_at)
        values (${orgId}, ${commId}, ${preGroupId}, 'Pre Choir', 'pre choir', null, 'ministry', 'active', ${now.toISOString()}, ${now.toISOString()})
      `;

      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
        values (${preActivityId}, ${orgId}, ${commId}, ${preAdultId}, 'created', ${now.toISOString()})
      `;

      await tx`
        insert into app.custom_roles (id, org_id, community_id, key)
        values (${customRoleId}, ${orgId}, ${commId}, 'pre_role')
      `;
      await tx`
        insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
        values (${orgId}, ${commId}, ${customRoleId}, 'people.delete')
      `;
    });

    await sql.unsafe("reset role");

    // Step 3: Copy full drizzle up to idx 28 and apply 0028
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry28 = fullJournal.entries.find((entry) => entry.idx === 28);
    expect(entry28, "migration 0028 entry exists in journal").toBeDefined();

    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 28);
    writeFileSync(journalPath, JSON.stringify(fullJournal, null, 2));

    const report = await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });
    // The folder is capped at idx <= 28 and 0..27 were applied first, so exactly 0028 applies.
    expect(report.applied).toHaveLength(1);
    expect(report.applied[0]).toMatch(/^0028_/);
  }, 180_000);

  afterAll(async () => {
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

  it("keeps pre-0028 rows valid with defaulted colour and null new columns", async () => {
    const result = await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;

      const [groupRow] = await tx<
        {
          category: string | null;
          colour: string;
          location: Uint8Array | null;
          meeting_day: number | null;
          meeting_time: string | null;
        }[]
      >`
        select category, colour, location, meeting_day, meeting_time
        from app.groups
        where id = ${preGroupId}::uuid
      `;

      const [personRow] = await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
        select gender, address
        from app.persons
        where id = ${preAdultId}::uuid
      `;

      const [activityRow] = await tx<{ detail: unknown }[]>`
        select detail
        from app.person_activity
        where id = ${preActivityId}::uuid
      `;

      const permRows = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${customRoleId}::uuid
      `;

      return { groupRow, personRow, activityRow, permRows };
    });

    expect(result.groupRow).toEqual({
      category: null,
      colour: "blue",
      location: null,
      meeting_day: null,
      meeting_time: null,
    });
    expect(result.personRow).toEqual({ gender: null, address: null });
    expect(result.activityRow).toEqual({ detail: null });
    expect(result.permRows).toEqual([{ permission: "people.delete" }]);
  });

  it("pin 1: custom_role_permissions CHECK accepts bulletins.manage, groups.manage and groups.export and refuses an unknown key", async () => {
    const roleId = newId();
    await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      await tx`
        insert into app.custom_roles (id, org_id, community_id, key)
        values (${roleId}::uuid, ${orgId}::uuid, ${commId}::uuid, 'pin1_role')
      `;
      for (const perm of FOURTEEN_PERMISSIONS) {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${orgId}::uuid, ${commId}::uuid, ${roleId}::uuid, ${perm})
        `;
      }
    });

    let unknownErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${orgId}::uuid, ${commId}::uuid, ${roleId}::uuid, 'groups.bogus')
        `;
      });
    } catch (err) {
      unknownErr = err;
    }

    const pgErr = findPostgresError(unknownErr);
    expect(pgErr?.code).toBe("23514");
    expect(pgErr?.constraint_name).toBe("custom_role_permissions_permission");
  });

  it("pin 46: app role can update persons gender and address and cannot update ungranted columns", async () => {
    const fakeGender = Buffer.from("encrypted-gender");
    const fakeAddress = Buffer.from("encrypted-address");

    const updated = await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      return tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
        update app.persons
        set gender = ${fakeGender}, address = ${fakeAddress}
        where id = ${preAdultId}::uuid
        returning gender, address
      `;
    });

    expect(updated).toHaveLength(1);
    expect(Buffer.from(updated[0]!.gender!)).toEqual(fakeGender);
    expect(Buffer.from(updated[0]!.address!)).toEqual(fakeAddress);

    let ungrantedErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          update app.persons
          set org_id = ${orgId}::uuid
          where id = ${preAdultId}::uuid
        `;
      });
    } catch (err) {
      ungrantedErr = err;
    }

    const pgErr = findPostgresError(ungrantedErr);
    expect(pgErr?.code).toBe("42501");
  });

  it("pin 36: groups colour defaults to blue, accepts cyan and the ten tone keys, and refuses purple", async () => {
    const defaultGroupId = newId();
    const insertedDefault = await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      return tx<{ colour: string }[]>`
        insert into app.groups (org_id, community_id, id, name, name_key, kind, status, created_at, updated_at)
        values (${orgId}::uuid, ${commId}::uuid, ${defaultGroupId}::uuid, 'Default Colour', 'default colour', 'group', 'active', ${now.toISOString()}, ${now.toISOString()})
        returning colour
      `;
    });
    expect(insertedDefault[0]?.colour).toBe("blue");

    await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      for (const tone of TEN_TONES) {
        const gid = newId();
        await tx`
          insert into app.groups (org_id, community_id, id, name, name_key, kind, status, colour, created_at, updated_at)
          values (${orgId}::uuid, ${commId}::uuid, ${gid}::uuid, ${`Tone ${tone}`}, ${`tone ${tone}`}, 'group', 'active', ${tone}, ${now.toISOString()}, ${now.toISOString()})
        `;
      }
    });

    let badColourErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.groups (org_id, community_id, id, name, name_key, kind, status, colour, created_at, updated_at)
          values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, 'Bad Colour', 'bad colour', 'group', 'active', 'purple', ${now.toISOString()}, ${now.toISOString()})
        `;
      });
    } catch (err) {
      badColourErr = err;
    }

    const pgErr = findPostgresError(badColourErr);
    expect(pgErr?.code).toBe("23514");
    expect(pgErr?.constraint_name).toBe("groups_colour");
  });

  it("enforces category length, meeting_day range, meeting_time requiring meeting_day, and encrypted location bytea", async () => {
    const fakeLocation = Buffer.from("encrypted-location");
    await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      await tx`
        insert into app.groups (org_id, community_id, id, name, name_key, kind, status, category, location, meeting_day, meeting_time, created_at, updated_at)
        values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, 'Valid Schedule', 'valid schedule', 'ministry', 'active', ${"a".repeat(60)}, ${fakeLocation}, 7, '18:30', ${now.toISOString()}, ${now.toISOString()})
      `;
    });

    // Empty category refused
    let emptyCatErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.groups (org_id, community_id, id, name, name_key, kind, status, category, created_at, updated_at)
          values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, 'Empty Cat', 'empty cat', 'group', 'active', '', ${now.toISOString()}, ${now.toISOString()})
        `;
      });
    } catch (err) {
      emptyCatErr = err;
    }
    expect(findPostgresError(emptyCatErr)?.constraint_name).toBe("groups_category_len");

    // 61-char category refused
    let longCatErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.groups (org_id, community_id, id, name, name_key, kind, status, category, created_at, updated_at)
          values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, 'Long Cat', 'long cat', 'group', 'active', ${"a".repeat(61)}, ${now.toISOString()}, ${now.toISOString()})
        `;
      });
    } catch (err) {
      longCatErr = err;
    }
    expect(findPostgresError(longCatErr)?.constraint_name).toBe("groups_category_len");

    // meeting_day outside 1..7 refused
    for (const badDay of [0, 8]) {
      let dayErr: unknown = null;
      try {
        await sql.begin(async (tx) => {
          await tx.unsafe("set role app");
          await tx`select set_config('app.org_id', ${orgId}, true)`;
          await tx`select set_config('app.community_id', ${commId}, true)`;
          await tx`
            insert into app.groups (org_id, community_id, id, name, name_key, kind, status, meeting_day, created_at, updated_at)
            values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, ${`Bad Day ${badDay}`}, ${`bad day ${badDay}`}, 'group', 'active', ${badDay}, ${now.toISOString()}, ${now.toISOString()})
          `;
        });
      } catch (err) {
        dayErr = err;
      }
      expect(findPostgresError(dayErr)?.constraint_name).toBe("groups_meeting_day");
    }

    // meeting_time without meeting_day refused
    let timeNoDayErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.groups (org_id, community_id, id, name, name_key, kind, status, meeting_day, meeting_time, created_at, updated_at)
          values (${orgId}::uuid, ${commId}::uuid, ${newId()}::uuid, 'Time Without Day', 'time without day', 'group', 'active', null, '09:00', ${now.toISOString()}, ${now.toISOString()})
        `;
      });
    } catch (err) {
      timeNoDayErr = err;
    }
    expect(findPostgresError(timeNoDayErr)?.constraint_name).toBe("groups_meeting_time_day");
  });

  it("widens person_activity kind to 14 keys and enforces detail is a jsonb object", async () => {
    await sql.begin(async (tx) => {
      await tx.unsafe("set role app");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${commId}, true)`;
      for (const kind of FOURTEEN_ACTIVITY_KINDS) {
        await tx`
          insert into app.person_activity (id, org_id, community_id, person_id, kind, detail, occurred_at)
          values (${newId()}::uuid, ${orgId}::uuid, ${commId}::uuid, ${preAdultId}::uuid, ${kind}, ${JSON.stringify({ kind })}::jsonb, ${now.toISOString()})
        `;
      }
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, detail, occurred_at)
        values (${newId()}::uuid, ${orgId}::uuid, ${commId}::uuid, ${preAdultId}::uuid, 'updated', null, ${now.toISOString()})
      `;
    });

    let badKindErr: unknown = null;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("set role app");
        await tx`select set_config('app.org_id', ${orgId}, true)`;
        await tx`select set_config('app.community_id', ${commId}, true)`;
        await tx`
          insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
          values (${newId()}::uuid, ${orgId}::uuid, ${commId}::uuid, ${preAdultId}::uuid, 'bogus_kind', ${now.toISOString()})
        `;
      });
    } catch (err) {
      badKindErr = err;
    }
    expect(findPostgresError(badKindErr)?.constraint_name).toBe("person_activity_kind");

    for (const nonObject of [["a"], "text", 42, true]) {
      let badDetailErr: unknown = null;
      try {
        await sql.begin(async (tx) => {
          await tx.unsafe("set role app");
          await tx`select set_config('app.org_id', ${orgId}, true)`;
          await tx`select set_config('app.community_id', ${commId}, true)`;
          await tx`
            insert into app.person_activity (id, org_id, community_id, person_id, kind, detail, occurred_at)
            values (${newId()}::uuid, ${orgId}::uuid, ${commId}::uuid, ${preAdultId}::uuid, 'updated', ${JSON.stringify(nonObject)}::jsonb, ${now.toISOString()})
          `;
        });
      } catch (err) {
        badDetailErr = err;
      }
      expect(findPostgresError(badDetailErr)?.constraint_name).toBe(
        "person_activity_detail_object",
      );
    }
  });

  it("keeps relrowsecurity and relforcerowsecurity true on groups, persons and person_activity", async () => {
    for (const table of ["groups", "persons", "person_activity"] as const) {
      const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = ${table}
      `;
      expect(rel, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  it("leaves no tenant setting on the session", async () => {
    const [row] = await sql<{ org_id: string | null; community_id: string | null }[]>`
      select
        current_setting('app.org_id', true) as org_id,
        current_setting('app.community_id', true) as community_id
    `;
    expect(row?.org_id ?? "").toBe("");
    expect(row?.community_id ?? "").toBe("");
  });
});
