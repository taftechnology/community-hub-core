import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { createHousehold, createPerson } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-11-01T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

const PEOPLE_TABLES = [
  "organisation_keys",
  "community_keys",
  "household_keys",
  "households",
  "persons",
  "guardian_links",
  "person_tags",
  "person_tag_links",
  "person_activity",
  "life_events",
  "life_event_photos",
] as const;

const DELETABLE = new Set(["guardian_links", "person_tag_links", "life_event_photos"]);
const UPDATABLE = new Set<string>();

type Privilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE";

async function privilege(
  sql: ReturnType<typeof createPlaintextDirectSql>,
  role: "app" | "identity" | "platform",
  table: string,
  kind: Privilege,
): Promise<boolean> {
  const rows = await sql<{ granted: boolean }[]>`
    select has_table_privilege(${role}, ${`app.${table}`}, ${kind}) as granted
  `;
  return rows[0]?.granted ?? false;
}

describe("people table privileges", () => {
  it("gives app select and insert on every people table", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const granted: Record<string, boolean> = {};
      for (const table of PEOPLE_TABLES) {
        granted[`${table} select`] = await privilege(sql, "app", table, "SELECT");
        granted[`${table} insert`] = await privilege(sql, "app", table, "INSERT");
      }
      expect(granted).toEqual(
        Object.fromEntries(
          PEOPLE_TABLES.flatMap((table) => [
            [`${table} select`, true],
            [`${table} insert`, true],
          ]),
        ),
      );
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("takes update and truncate from app everywhere, and delete except on the link tables and event photos", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const granted: Record<string, boolean> = {};
      for (const table of PEOPLE_TABLES) {
        for (const kind of ["UPDATE", "DELETE", "TRUNCATE"] as const) {
          granted[`${table} ${kind.toLowerCase()}`] = await privilege(sql, "app", table, kind);
        }
      }
      expect(granted).toEqual(
        Object.fromEntries(
          PEOPLE_TABLES.flatMap((table) => [
            [`${table} update`, UPDATABLE.has(table)],
            [`${table} delete`, DELETABLE.has(table)],
            [`${table} truncate`, false],
          ]),
        ),
      );
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("gives identity and platform no select on any people table", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const granted: Record<string, boolean> = {};
      for (const role of ["identity", "platform"] as const) {
        for (const table of PEOPLE_TABLES) {
          granted[`${role} ${table}`] = await privilege(sql, role, table, "SELECT");
        }
      }
      expect(granted).toEqual(
        Object.fromEntries(
          (["identity", "platform"] as const).flatMap((role) =>
            PEOPLE_TABLES.map((table) => [`${role} ${table}`, false]),
          ),
        ),
      );
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("grants app update on app.persons only by column for allowed columns (Deviation 3)", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const allowedColumns = [
        "given_name",
        "family_name",
        "email",
        "email_bidx",
        "phone",
        "phone_bidx",
        "date_of_birth",
        "birthday_md",
        "age_basis",
        "version",
        "household_id",
        "status",
        "source",
        "deleted_at",
        "deleted_by",
        "gender",
        "address",
        "given_name_restricted",
        "family_name_restricted",
        "birth_year",
        "relationship",
      ] as const;
      const forbiddenColumns = [
        "id",
        "is_minor",
        "org_id",
        "community_id",
        "created_at",
        "added_by_person_id",
      ] as const;

      for (const col of allowedColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.persons', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column ${col} to be updatable by app`).toBe(true);
      }

      for (const col of forbiddenColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.persons', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column ${col} NOT to be updatable by app`).toBe(false);
      }

      const updatableRows = await sql<{ attname: string }[]>`
        select attname
        from pg_attribute
        where attrelid = 'app.persons'::regclass
          and attnum > 0
          and not attisdropped
          and has_column_privilege('app', 'app.persons', attname, 'UPDATE')
        order by attname
      `;
      const updatableColumns = updatableRows.map((r) => r.attname);
      expect(updatableColumns).toEqual([...allowedColumns].sort());
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("grants app update on app.households only by column for the six allowed columns", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const allowedColumns = [
        "deleted_at",
        "deleted_by",
        "emergency_contacts",
        "label",
        "status",
        "version",
      ] as const;
      const forbiddenColumns = ["id", "org_id", "community_id"] as const;

      for (const col of allowedColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.households', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column households.${col} to be updatable by app`).toBe(true);
      }

      for (const col of forbiddenColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.households', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column households.${col} NOT to be updatable by app`).toBe(
          false,
        );
      }

      const updatableRows = await sql<{ attname: string }[]>`
        select attname
        from pg_attribute
        where attrelid = 'app.households'::regclass
          and attnum > 0
          and not attisdropped
          and has_column_privilege('app', 'app.households', attname, 'UPDATE')
        order by attname
      `;
      const updatableColumns = updatableRows.map((r) => r.attname);
      expect(updatableColumns).toEqual([...allowedColumns].sort());
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("app has no update on persons.is_minor", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const [row] = await sql<{ granted: boolean }[]>`
        select has_column_privilege('app', 'app.persons', 'is_minor', 'UPDATE') as granted
      `;
      expect(row?.granted, "expected app NOT to have update on persons.is_minor").toBe(false);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("defines households.version as integer not null default 1 with RLS, FORCE RLS, and no DELETE (Pin 2)", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const [col] = await sql<
        {
          data_type: string;
          is_nullable: string;
          column_default: string | null;
        }[]
      >`
        select data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'app'
          and table_name = 'households'
          and column_name = 'version'
      `;
      expect(col).toBeDefined();
      expect(col?.data_type).toBe("integer");
      expect(col?.is_nullable).toBe("NO");
      expect(col?.column_default).toMatch(/^1\b/);

      for (const table of ["households", "persons"] as const) {
        const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
          select c.relrowsecurity, c.relforcerowsecurity
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'app' and c.relname = ${table}
        `;
        expect(rel, `${table} RLS`).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }

      for (const table of ["households", "persons", "household_keys"] as const) {
        const canDelete = await privilege(sql, "app", table, "DELETE");
        expect(canDelete, `app should not have DELETE on ${table}`).toBe(false);
      }
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("defines life_events table with RLS, FORCE RLS, and no DELETE (Pin 1, Pin 2)", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'life_events'
      `;
      expect(rel, "life_events RLS").toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const canDelete = await privilege(sql, "app", "life_events", "DELETE");
      expect(canDelete, "app should not have DELETE on life_events").toBe(false);

      const [pk] = await sql<{ constraint_name: string }[]>`
        select tc.constraint_name
        from information_schema.table_constraints tc
        where tc.table_schema = 'app'
          and tc.table_name = 'life_events'
          and tc.constraint_type = 'PRIMARY KEY'
      `;
      expect(pk).toBeDefined();

      const pkName = pk?.constraint_name ?? "";
      const pkCols = await sql<{ column_name: string; ordinal_position: number }[]>`
        select kcu.column_name, kcu.ordinal_position
        from information_schema.key_column_usage kcu
        where kcu.table_schema = 'app'
          and kcu.table_name = 'life_events'
          and kcu.constraint_name = ${pkName}
        order by kcu.ordinal_position
      `;
      expect(pkCols.map((c: { column_name: string }) => c.column_name)).toEqual(["org_id", "id"]);

      const [idx] = await sql<{ indexname: string; indexdef: string }[]>`
        select indexname, indexdef
        from pg_indexes
        where schemaname = 'app'
          and tablename = 'life_events'
          and indexname = 'life_events_person_idx'
      `;
      expect(idx).toBeDefined();
      expect(idx?.indexdef).toContain("(org_id, person_id)");
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("grants app update on app.life_events only by column for event_type, event_date, place, notes, version, title, deleted_at, deleted_by (Pin 2)", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const allowedColumns = [
        "deleted_at",
        "deleted_by",
        "event_date",
        "event_type",
        "notes",
        "place",
        "title",
        "version",
      ] as const;
      const forbiddenColumns = [
        "id",
        "org_id",
        "community_id",
        "person_id",
        "household_id",
      ] as const;

      for (const col of allowedColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.life_events', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column life_events.${col} to be updatable by app`).toBe(
          true,
        );
      }

      for (const col of forbiddenColumns) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_column_privilege('app', 'app.life_events', ${col}, 'UPDATE') as granted
        `;
        expect(row?.granted, `expected column life_events.${col} NOT to be updatable by app`).toBe(
          false,
        );
      }

      const updatableRows = await sql<{ attname: string }[]>`
        select attname
        from pg_attribute
        where attrelid = 'app.life_events'::regclass
          and attnum > 0
          and not attisdropped
          and has_column_privilege('app', 'app.life_events', attname, 'UPDATE')
        order by attname
      `;
      const updatableColumns = updatableRows.map((r) => r.attname);
      expect(updatableColumns).toEqual([...allowedColumns].sort());
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("enforces RLS and FORCE ROW LEVEL SECURITY on persons with no DELETE for app", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const canDelete = await privilege(sql, "app", "persons", "DELETE");
      expect(canDelete).toBe(false);

      const [rel] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'persons'
      `;
      expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("enforces trigger on app.persons stopping household_id update on a minor, allowing on an adult (Pin 1)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const orgId = newId();
    const communityId = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`scope-${orgId}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${orgId}, ${`comm-${communityId}`}, 'au')
        `;
      });

      let minorId = "";
      let adultId = "";
      let householdAId = "";
      let householdBId = "";

      await withAppTransaction(app, { orgId, communityId }, async (tx) => {
        await withRequest({ requestId: REQUEST_ID }, async () => {
          const hhA = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Household A",
            actorUserId: null,
          });
          const hhB = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Household B",
            actorUserId: null,
          });
          householdAId = hhA.householdId;
          householdBId = hhB.householdId;

          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: householdAId,
            dateOfBirth: "2015-01-01",
            givenName: "Minor",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });
          minorId = minor.personId;

          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: householdAId,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Person",
            email: "adult@example.com",
            phone: null,
            actorUserId: null,
          });
          adultId = adult.personId;
        });
      });

      // Updating household_id on minor raises from trigger
      await expect(
        withAppTransaction(
          app,
          { orgId, communityId },
          (tx) =>
            tx`update app.persons set household_id = ${householdBId}::uuid where id = ${minorId}::uuid`,
        ),
      ).rejects.toThrow(/cannot change household of a minor/);

      // Updating household_id on adult succeeds
      await withAppTransaction(app, { orgId, communityId }, async (tx) => {
        await expect(
          tx`update app.persons set household_id = ${householdBId}::uuid where id = ${adultId}::uuid`,
        ).resolves.toBeDefined();
      });
    } finally {
      await directSql`delete from app.audit_events where org_id = ${orgId}::uuid`.catch(() => {});
      await directSql`delete from app.person_activity where org_id = ${orgId}::uuid`.catch(
        () => {},
      );
      await directSql`delete from app.life_events where org_id = ${orgId}::uuid`;
      await directSql`delete from app.persons where org_id = ${orgId}::uuid`.catch(() => {});
      await directSql`delete from app.household_keys where org_id = ${orgId}::uuid`.catch(() => {});
      await directSql`delete from app.households where org_id = ${orgId}::uuid`.catch(() => {});
      await directSql`delete from app.community_keys where org_id = ${orgId}::uuid`.catch(() => {});
      await directSql`delete from app.organisation_keys where org_id = ${orgId}::uuid`.catch(
        () => {},
      );
      await directSql`delete from platform.communities where organisation_id = ${orgId}::uuid`.catch(
        () => {},
      );
      await directSql`delete from platform.organisations where id = ${orgId}::uuid`.catch(() => {});
      await app.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });
});

function uuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replaceAll("-", ""), "hex");
}

// A synthetic sealed value: the version byte, the household key id in bytes 1-16, then an IV and a
// ciphertext (packages/crypto/src/envelope.ts). The triggers read only that header, so these tests
// need no encryption. `mark` makes two values under one key differ.
function sealedUnder(keyId: string, mark: number): Buffer {
  return Buffer.concat([
    Buffer.from([0x01]),
    uuidBytes(keyId),
    Buffer.alloc(12, mark),
    Buffer.alloc(32, mark),
  ]);
}

function indexValue(mark: number): Buffer {
  return Buffer.alloc(32, mark);
}

type ChildFixture = {
  orgId: string;
  communityId: string;
  minorId: string;
  householdAId: string;
  householdBId: string;
  keyA: string;
  keyB: string;
};

describe("child triggers on persons and life events", () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let migrator: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();

  beforeAll(() => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    migrator = createPlaintextDirectSql(runtime.productOnlyUrl);
  });

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await migrator.end({ timeout: 1 });
  });

  async function childFixture(): Promise<ChildFixture> {
    const orgId = newId();
    const communityId = newId();
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`child-${orgId}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`child-${communityId}`}, 'au')
      `;
    });
    const scope = { orgId, communityId };
    let householdAId = "";
    let householdBId = "";
    let minorId = "";
    await withAppTransaction(app, scope, async (tx) => {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        householdAId = (
          await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Family A",
            actorUserId: null,
          })
        ).householdId;
        householdBId = (
          await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Family B",
            actorUserId: null,
          })
        ).householdId;
        const minor = await createPerson(tx, kms, KEY_ARN, {
          now: NOW,
          declaredAdult: false,
          householdId: householdAId,
          dateOfBirth: "2015-01-01",
          givenName: "Minor",
          familyName: "Person",
          email: "child@example.com",
          phone: null,
          actorUserId: null,
        });
        minorId = minor.personId;
      });
    });
    const keys = await withAppTransaction(
      migrator,
      scope,
      async (tx) =>
        tx<{ household_id: string; id: string }[]>`
          select household_id::text as household_id, id::text as id
          from app.household_keys
          where household_id in (${householdAId}::uuid, ${householdBId}::uuid)
        `,
    );
    const keyA = keys.find((k) => k.household_id === householdAId)?.id ?? "";
    const keyB = keys.find((k) => k.household_id === householdBId)?.id ?? "";
    expect(keyA).not.toBe("");
    expect(keyB).not.toBe("");
    return { orgId, communityId, minorId, householdAId, householdBId, keyA, keyB };
  }

  async function readChild(
    f: ChildFixture,
  ): Promise<{ email_bidx: Buffer | null; household_id: string }> {
    const [row] = await withAppTransaction(
      migrator,
      { orgId: f.orgId, communityId: f.communityId },
      async (tx) =>
        tx<{ email_bidx: Buffer | null; household_id: string }[]>`
          select email_bidx, household_id::text as household_id
          from app.persons
          where id = ${f.minorId}::uuid
        `,
    );
    if (row === undefined) {
      throw new Error("fixture child is missing");
    }
    return row;
  }

  // Sets the given columns on the child, as the app role (the path the move will use).
  async function updateChild(
    f: ChildFixture,
    values: Record<string, Buffer | string | null>,
  ): Promise<void> {
    const cols = Object.keys(values);
    const text = `update app.persons set ${cols
      .map((c, i) => `${c} = $${i + 1}`)
      .join(", ")} where id = $${cols.length + 1}::uuid`;
    await withAppTransaction(app, { orgId: f.orgId, communityId: f.communityId }, (tx) =>
      tx.unsafe(text, [...cols.map((c) => values[c] ?? null), f.minorId]),
    );
  }

  // Every sealed field and index of the child under the new family's key, as a move writes them.
  function resealedFor(keyId: string, mark: number): Record<string, Buffer | string | null> {
    return {
      given_name_restricted: sealedUnder(keyId, mark),
      family_name_restricted: sealedUnder(keyId, mark + 1),
      date_of_birth: sealedUnder(keyId, mark + 2),
      email: sealedUnder(keyId, mark + 3),
      email_bidx: indexValue(mark + 4),
      gender: sealedUnder(keyId, mark + 5),
      address: sealedUnder(keyId, mark + 6),
    };
  }

  it("pin 2: a move that keeps the email index is refused as not re-sealed", async () => {
    const f = await childFixture();
    const before = await readChild(f);
    expect(before.email_bidx).not.toBeNull();
    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 20),
        household_id: f.householdBId,
        email_bidx: before.email_bidx,
      }),
    ).rejects.toThrow(/minor move: column not re-sealed/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });

  it("pin 2: a move that re-seals every field and index under the new key is accepted", async () => {
    const f = await childFixture();
    await expect(
      updateChild(f, { ...resealedFor(f.keyB, 30), household_id: f.householdBId }),
    ).resolves.toBeUndefined();
    expect((await readChild(f)).household_id).toBe(f.householdBId);
  });

  it("pin 3: a sealed column still under the old household key is refused as a wrong key", async () => {
    const f = await childFixture();
    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 40),
        household_id: f.householdBId,
        given_name_restricted: sealedUnder(f.keyA, 41),
      }),
    ).rejects.toThrow(/minor move: wrong household key/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });

  it("pin 4: address still under the old household key is refused as a wrong key", async () => {
    const f = await childFixture();
    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 50),
        household_id: f.householdBId,
        address: sealedUnder(f.keyA, 51),
      }),
    ).rejects.toThrow(/minor move: wrong household key/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });

  it("pin 5: a life event re-sealed under another family's key is refused", async () => {
    const f = await childFixture();
    const scope = { orgId: f.orgId, communityId: f.communityId };
    const eventId = newId();
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, version, event_type, event_date)
        values (${eventId}, ${f.orgId}, ${f.communityId}, ${f.minorId}, 1,
                ${sealedUnder(f.keyA, 60)}, ${sealedUnder(f.keyA, 61)})
      `;
    });

    await expect(
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx`update app.life_events set event_type = ${sealedUnder(f.keyB, 62)} where id = ${eventId}::uuid`,
      ),
    ).rejects.toThrow(/minor life event: wrong household key/);

    await expect(
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx`update app.life_events set event_type = ${sealedUnder(f.keyA, 63)} where id = ${eventId}::uuid`,
      ),
    ).resolves.toBeDefined();
  });

  it("pin 6: a child's deleted_at must be now() with deleted_by, as for an adult", async () => {
    const f = await childFixture();
    const deletedBy = newId();

    await expect(
      withAppTransaction(
        app,
        { orgId: f.orgId, communityId: f.communityId },
        (tx) =>
          tx`update app.persons set deleted_at = now() - interval '1 hour', deleted_by = ${deletedBy}::uuid where id = ${f.minorId}::uuid`,
      ),
    ).rejects.toThrow(/deleted_at must be set to now\(\)/);

    await expect(
      withAppTransaction(
        app,
        { orgId: f.orgId, communityId: f.communityId },
        (tx) =>
          tx`update app.persons set deleted_at = now(), deleted_by = null where id = ${f.minorId}::uuid`,
      ),
    ).rejects.toThrow(/deleted_by must be set when deleted_at is set/);

    await expect(
      withAppTransaction(
        app,
        { orgId: f.orgId, communityId: f.communityId },
        (tx) =>
          tx`update app.persons set deleted_at = now(), deleted_by = ${deletedBy}::uuid where id = ${f.minorId}::uuid`,
      ),
    ).resolves.toBeDefined();

    await expect(
      withAppTransaction(
        app,
        { orgId: f.orgId, communityId: f.communityId },
        (tx) =>
          tx`update app.persons set deleted_at = null, deleted_by = null where id = ${f.minorId}::uuid`,
      ),
    ).resolves.toBeDefined();
  });

  it("pin C1-L1a: a move that leaves gender under the old household key is refused as a wrong key", async () => {
    const f = await childFixture();
    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 80),
        household_id: f.householdBId,
        gender: sealedUnder(f.keyA, 81),
      }),
    ).rejects.toThrow(/minor move: wrong household key/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });

  it("pin C1-L1b: a move that leaves date_of_birth under the old household key is refused as a wrong key", async () => {
    const f = await childFixture();
    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 90),
        household_id: f.householdBId,
        date_of_birth: sealedUnder(f.keyA, 91),
      }),
    ).rejects.toThrow(/minor move: wrong household key/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });

  it("pin C1-L1c: a life event update that leaves notes under the old household key is refused as a wrong key", async () => {
    const f = await childFixture();
    const scope = { orgId: f.orgId, communityId: f.communityId };
    const eventId = newId();
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, version, event_type, event_date, notes)
        values (${eventId}, ${f.orgId}, ${f.communityId}, ${f.minorId}, 1,
                ${sealedUnder(f.keyA, 100)}, ${sealedUnder(f.keyA, 101)}, ${sealedUnder(f.keyA, 102)})
      `;
    });

    // The child moves to the other family first, with every sealed column under its key. The
    // life event trigger checks against the child's current family, so only then can the event's
    // own columns move to the new key while the notes stay under the old one.
    await updateChild(f, { ...resealedFor(f.keyB, 105), household_id: f.householdBId });
    await expect(
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx`update app.life_events set event_type = ${sealedUnder(f.keyB, 103)}, event_date = ${sealedUnder(f.keyB, 104)} where id = ${eventId}::uuid`,
      ),
    ).rejects.toThrow(/minor life event: wrong household key/);
  });

  it("pin C1-L1d: a move that keeps the old phone index is refused as not re-sealed", async () => {
    const f = await childFixture();
    // Give the child a phone under the old family's key and its index, in the same family.
    await updateChild(f, { phone: sealedUnder(f.keyA, 110), phone_bidx: indexValue(111) });
    const before = await readChild(f);
    expect(before.household_id).toBe(f.householdAId);

    await expect(
      updateChild(f, {
        ...resealedFor(f.keyB, 120),
        household_id: f.householdBId,
        phone: sealedUnder(f.keyB, 121),
        phone_bidx: indexValue(111),
      }),
    ).rejects.toThrow(/minor move: column not re-sealed/);
    expect((await readChild(f)).household_id).toBe(f.householdAId);
  });
});
