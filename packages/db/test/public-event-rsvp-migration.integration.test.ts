import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Journal = { entries: { idx: number; version: string; when: number; tag: string }[] };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const NOW = "2026-12-15T09:00:00.000Z";
const SYSTEM_SLUG = "system-event-rsvp";

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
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

// Runs as the app role under one scope, in one transaction, as the service does.
async function asApp<T>(
  sql: Sql,
  scope: Scope,
  work: (tx: Parameters<Parameters<Sql["begin"]>[1]>[0]) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

async function failureOf(work: () => Promise<unknown>): Promise<{
  code?: string;
  constraint_name?: string;
  message?: string;
}> {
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

// A copy of the drizzle folder with the journal cut at `upTo` (inclusive).
function journalFolder(upTo: number): string {
  const folder = mkdtempSync(path.join(tmpdir(), "hub-db-rsvp-0048-"));
  copyUpTo(folder, upTo);
  return folder;
}

// Copies the working tree's migrations into `folder` and cuts the journal at `upTo`, so a later
// migration (0049 and on) is not applied by a test about 0048.
function copyUpTo(folder: string, upTo: number): void {
  cpSync(DRIZZLE, folder, { recursive: true });
  const journalPath = path.join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  journal.entries = journal.entries.filter((entry) => entry.idx <= upTo);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
}

async function seedScope(sql: Sql, scope: Scope): Promise<void> {
  await sql.unsafe("set role migrator");
  await sql`
    insert into platform.organisations (id, slug, region, kind)
    values (${scope.orgId}, ${`org-${scope.orgId}`}, 'au', 'implicit')
    on conflict (id) do nothing
  `;
  await sql`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${scope.communityId}, ${scope.orgId}, ${`comm-${scope.communityId}`}, 'au')
  `;
  await sql.unsafe("reset role");
}

async function insertForm(
  sql: Sql,
  scope: Scope,
  fields: { slug: string; systemKey?: string | null; createdBy?: string | null; viaColumns?: true },
): Promise<void> {
  await asApp(sql, scope, async (tx) => {
    if (fields.viaColumns) {
      await tx`
        insert into app.forms (
          org_id, community_id, id, slug, title, status, system_key, created_by, created_at, updated_at
        ) values (
          ${scope.orgId}, ${scope.communityId}, ${newId()}, ${fields.slug}, 'Synthetic form', 'inactive',
          ${fields.systemKey ?? null}, ${fields.createdBy ?? null}, ${NOW}::timestamptz, ${NOW}::timestamptz
        )
      `;
      return;
    }
    await tx`
      insert into app.forms (
        org_id, community_id, id, slug, title, status, created_by, created_at, updated_at
      ) values (
        ${scope.orgId}, ${scope.communityId}, ${newId()}, ${fields.slug}, 'Synthetic form', 'draft',
        ${fields.createdBy ?? newId()}, ${NOW}::timestamptz, ${NOW}::timestamptz
      )
    `;
  });
}

async function seedAdult(sql: Sql, scope: Scope): Promise<string> {
  const personId = newId();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sentinel', 'Alpha')
    `;
  });
  return personId;
}

async function seedEvent(sql: Sql, scope: Scope): Promise<string> {
  const id = newId();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.events (
        org_id, community_id, id, title, categories, tags, location_type,
        require_rsvp, status, views, author_user_id, created_at, updated_at
      ) values (
        ${scope.orgId}, ${scope.communityId}, ${id}, 'Synthetic event', ${[]}, ${[]}, 'physical',
        true, 'draft', 0, ${newId()}, ${NOW}::timestamptz, ${NOW}::timestamptz
      )
    `;
  });
  return id;
}

describe("public event RSVP migration 0048", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: Sql;
  let folder: string;
  let applied: string[];

  const scope: Scope = { orgId: newId(), communityId: newId() };
  let personId: string;
  let eventId: string;
  const preexistingUser = newId();
  const preexistingFormSlug = "visit-us";

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);

    // Bring the database to 0047 and seed rows that 0048 must accept unchanged.
    folder = journalFolder(47);
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
    await seedScope(sql, scope);
    personId = await seedAdult(sql, scope);
    eventId = await seedEvent(sql, scope);
    await insertForm(sql, scope, { slug: preexistingFormSlug, createdBy: preexistingUser });
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${personId}, 'attending', ${preexistingUser}, ${NOW}::timestamptz)
      `;
    });

    // Apply 0048 from the working tree. The migrator sets its own role, so leave the app role.
    await sql.unsafe("reset role");
    copyUpTo(folder, 48);
    const report = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
    applied = report.applied;
  }, 180_000);

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 1 });
    if (folder) rmSync(folder, { recursive: true, force: true });
    if (database) await database.drop();
  }, 120_000);

  it("applies 0048 on top of 0047 and keeps the rows that were already there", async () => {
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatch(/^0048_/);

    const rsvps = await asApp(
      sql,
      scope,
      (tx) =>
        tx<
          { source: string; added_by_user_id: string | null }[]
        >`select source, added_by_user_id::text from app.event_rsvps`,
    );
    expect(rsvps).toEqual([{ source: "staff", added_by_user_id: preexistingUser }]);

    const forms = await asApp(
      sql,
      scope,
      (tx) =>
        tx<
          { slug: string; system_key: string | null; created_by: string | null }[]
        >`select slug, system_key, created_by::text from app.forms`,
    );
    expect(forms).toEqual([
      { slug: preexistingFormSlug, system_key: null, created_by: preexistingUser },
    ]);
  });

  // Pin 1
  it("pin 1: event_rsvps source and added_by_user_id are tied by a pair check", async () => {
    const insertRsvp = (
      person: string,
      source: string | null,
      addedBy: string | null,
    ): Promise<unknown> =>
      asApp(
        sql,
        scope,
        (tx) => tx`
          insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${person}, 'attending',
            ${source}, ${addedBy}, ${NOW}::timestamptz)
        `,
      );

    const publicWithUser = await failureOf(() => insertRsvp(personId, "public", newId()));
    expect(publicWithUser.code).toBe("23514");
    expect(publicWithUser.constraint_name).toBe("event_rsvps_source_actor");

    const staffWithoutUser = await failureOf(() => insertRsvp(personId, "staff", null));
    expect(staffWithoutUser.code).toBe("23514");
    expect(staffWithoutUser.constraint_name).toBe("event_rsvps_source_actor");

    const unknownSource = await failureOf(() => insertRsvp(personId, "mobile", newId()));
    expect(unknownSource.constraint_name).toBe("event_rsvps_source");

    // Positive controls: the two consistent shapes are accepted.
    const otherPerson = await seedAdult(sql, scope);
    await insertRsvp(otherPerson, "public", null);
    const thirdPerson = await seedAdult(sql, scope);
    await insertRsvp(thirdPerson, "staff", newId());

    // The default is staff, so an insert that names no source still needs an adding user.
    const fourthPerson = await seedAdult(sql, scope);
    const defaulted = await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${fourthPerson}, 'maybe', ${newId()}, ${NOW}::timestamptz)
      `;
      return tx<{ source: string }[]>`
        select source from app.event_rsvps where person_id = ${fourthPerson}
      `;
    });
    expect(defaulted).toEqual([{ source: "staff" }]);
  });

  // Pin 2
  it("pin 2: forms system_key and created_by are tied by a pair check", async () => {
    const sealedWithoutKey = await failureOf(() =>
      insertForm(sql, scope, {
        slug: "no-owner",
        systemKey: null,
        createdBy: null,
        viaColumns: true,
      }),
    );
    expect(sealedWithoutKey.code).toBe("23514");
    expect(sealedWithoutKey.constraint_name).toBe("forms_system_key_creator");

    const keyedWithUser = await failureOf(() =>
      insertForm(sql, scope, {
        slug: "keyed-with-user",
        systemKey: "event_rsvp",
        createdBy: newId(),
        viaColumns: true,
      }),
    );
    expect(keyedWithUser.code).toBe("23514");
    expect(keyedWithUser.constraint_name).toBe("forms_system_key_creator");

    const unknownKey = await failureOf(() =>
      insertForm(sql, scope, {
        slug: "unknown-key",
        systemKey: "other",
        createdBy: null,
        viaColumns: true,
      }),
    );
    expect(unknownKey.constraint_name).toBe("forms_system_key");

    // Positive control: the system shape is accepted, once per community.
    await insertForm(sql, scope, {
      slug: SYSTEM_SLUG,
      systemKey: "event_rsvp",
      createdBy: null,
      viaColumns: true,
    });
    const second = await failureOf(() =>
      insertForm(sql, scope, {
        slug: "system-event-rsvp-two",
        systemKey: "event_rsvp",
        createdBy: null,
        viaColumns: true,
      }),
    );
    expect(second.code).toBe("23505");
    expect(second.constraint_name).toBe("forms_system_key_unique");

    // NULLs are distinct: staff forms are unaffected by the unique index.
    await insertForm(sql, scope, { slug: "staff-one" });
    await insertForm(sql, scope, { slug: "staff-two" });
  });

  // Pin 2 (the index half)
  it("pin 2: the system_key unique index is per organisation and community", async () => {
    const defs = await sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes
      where schemaname = 'app' and indexname = 'forms_system_key_unique'
    `;
    expect(defs).toHaveLength(1);
    expect(defs[0]?.indexdef).toContain("UNIQUE INDEX");
    expect(defs[0]?.indexdef).toContain("(org_id, community_id, system_key)");

    const sibling: Scope = { orgId: scope.orgId, communityId: newId() };
    const otherOrg: Scope = { orgId: newId(), communityId: newId() };
    await sql.unsafe("reset role");
    await seedScope(sql, sibling);
    await seedScope(sql, otherOrg);
    const system = (slug: string) => ({
      slug,
      systemKey: "event_rsvp",
      createdBy: null,
      viaColumns: true as const,
    });
    await insertForm(sql, sibling, system("system-event-rsvp"));
    await insertForm(sql, otherOrg, system("system-event-rsvp"));
    const twice = await failureOf(() => insertForm(sql, sibling, system("system-event-rsvp-b")));
    expect(twice.constraint_name).toBe("forms_system_key_unique");
  });

  // Pin 2 (the guard half): a second database holds a form with the reserved slug.
  it("pin 2: 0048 refuses to apply while a form holds the slug system-event-rsvp", async () => {
    const guardDb = await freshDatabase(runtime.directUrl);
    const guardSql = createPlaintextDirectSql(guardDb.url);
    const guardFolder = journalFolder(47);
    try {
      await applyMigrations({ sql: guardSql, folder: guardFolder, table: "__drizzle_migrations" });
      // Two organisations with two communities each. The guard's loop has no ORDER BY, so the
      // clash is placed in every community in turn: a guard that looks at one community only
      // misses it in at least three of the four cases.
      const orgOne = newId();
      const orgTwo = newId();
      const guardScopes: Scope[] = [
        { orgId: orgOne, communityId: newId() },
        { orgId: orgOne, communityId: newId() },
        { orgId: orgTwo, communityId: newId() },
        { orgId: orgTwo, communityId: newId() },
      ];
      for (const guardScope of guardScopes) {
        await seedScope(guardSql, guardScope);
      }
      const removeClash = async (guardScope: Scope): Promise<void> => {
        await guardSql.begin(async (tx) => {
          await tx.unsafe("set role migrator");
          await tx`select set_config('app.org_id', ${guardScope.orgId}, true)`;
          await tx`select set_config('app.community_id', ${guardScope.communityId}, true)`;
          await tx`delete from app.forms where slug = ${SYSTEM_SLUG}`;
        });
        await guardSql.unsafe("reset role");
      };

      copyUpTo(guardFolder, 48);
      for (const [position, guardScope] of guardScopes.entries()) {
        await insertForm(guardSql, guardScope, { slug: SYSTEM_SLUG });
        await guardSql.unsafe("reset role");
        let caught: unknown = null;
        try {
          await applyMigrations({
            sql: guardSql,
            folder: guardFolder,
            table: "__drizzle_migrations",
          });
        } catch (error) {
          caught = error;
        }
        expect(
          caught,
          `0048 was expected to refuse with the clash in community ${position}`,
        ).not.toBeNull();
        expect(findPostgresError(caught)?.message).toContain(SYSTEM_SLUG);
        await removeClash(guardScope);
      }

      // Nothing was half applied.
      const columns = await guardSql<{ n: string }[]>`
        select count(*)::text as n from information_schema.columns
        where table_schema = 'app' and table_name = 'forms' and column_name = 'system_key'
      `;
      expect(columns).toEqual([{ n: "0" }]);

      // Positive control: with the clash removed, the same folder applies.
      const report = await applyMigrations({
        sql: guardSql,
        folder: guardFolder,
        table: "__drizzle_migrations",
      });
      expect(report.applied).toHaveLength(1);
      expect(report.applied[0]).toMatch(/^0048_/);
    } finally {
      await guardSql.end({ timeout: 1 });
      rmSync(guardFolder, { recursive: true, force: true });
      await guardDb.drop();
    }
  }, 180_000);

  // Pin 3
  it("pin 3: the activity check accepts event_rsvp and still refuses an unknown kind", async () => {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, detail, occurred_at)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 'event_rsvp',
          ${JSON.stringify({ eventId, action: "added", source: "public" })}::jsonb, ${NOW}::timestamptz)
      `;
    });
    const bogus = await failureOf(() =>
      asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 'bogus_kind', ${NOW}::timestamptz)
        `;
      }),
    );
    expect(bogus.constraint_name).toBe("person_activity_kind");

    // The constraint was validated: it is not left NOT VALID.
    const rows = await sql<{ convalidated: boolean }[]>`
      select convalidated from pg_constraint where conname = 'person_activity_kind'
    `;
    expect(rows).toEqual([{ convalidated: true }]);
  });

  it("keeps row level security and FORCE row level security on the three tables", async () => {
    const rows = await sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname in ('event_rsvps', 'forms', 'person_activity')
      order by c.relname
    `;
    expect(rows).toEqual([
      { relname: "event_rsvps", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "forms", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "person_activity", relrowsecurity: true, relforcerowsecurity: true },
    ]);

    const policies = await sql<{ tablename: string; policyname: string }[]>`
      select tablename, policyname from pg_policies
      where schemaname = 'app' and tablename in ('event_rsvps', 'forms', 'person_activity')
      order by tablename, policyname
    `;
    expect(policies.map((p) => p.tablename)).toEqual(["event_rsvps", "forms", "person_activity"]);

    // Another community sees none of this community's forms or RSVPs.
    const other: Scope = { orgId: newId(), communityId: newId() };
    await seedScope(sql, other);
    const seenForms = await asApp(
      sql,
      other,
      (tx) => tx<{ id: string }[]>`select id::text from app.forms`,
    );
    const seenRsvps = await asApp(
      sql,
      other,
      (tx) => tx<{ id: string }[]>`select id::text from app.event_rsvps`,
    );
    expect(seenForms).toEqual([]);
    expect(seenRsvps).toEqual([]);
  });

  it("ends with a recovery note", () => {
    const file = readFileSync(
      path.join(DRIZZLE, applied[0] === undefined ? "" : `${applied[0].replace(/\.sql$/, "")}.sql`),
      "utf8",
    );
    expect(file).toContain("-- Recovery note:");
  });
});
