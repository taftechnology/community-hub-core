import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/index.js";
import { applyMigrations, applyProductMigrations, type MigrationReport } from "../src/migrate.js";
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

type Sql = ReturnType<typeof createPlaintextDirectSql>;

type Scope = {
  orgId: string;
  communityId: string;
};

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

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

// Every statement here runs as the app role under one scope, in one transaction, exactly as the
// service does (set_config with is_local = true). The migrator has FORCE RLS and no BYPASSRLS, so
// a migrator control would prove nothing; the positive control is the owning scope itself.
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

const BASE_TIME = "2026-12-13T00:00:00.000Z";

type EventOverrides = {
  id?: string;
  orgId?: string;
  communityId?: string;
  title?: string;
  description?: string | null;
  categories?: string[];
  tags?: string[];
  startDate?: string | null;
  startTime?: string | null;
  endDate?: string | null;
  endTime?: string | null;
  locationType?: string;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  postcode?: string | null;
  onlinePlatform?: string | null;
  meetingLink?: string | null;
  capacity?: number | null;
  requireRsvp?: boolean;
  externalTicketingUrl?: string | null;
  videoUrl?: string | null;
  status?: string;
  publishAt?: string | null;
  views?: number;
  omitViews?: boolean;
};

// Default row is a valid Draft event with title only. Tests set published/fields explicitly.
async function insertEvent(
  sql: Sql,
  scope: Scope,
  overrides: EventOverrides = {},
): Promise<{ id: string }> {
  const id = overrides.id ?? newId();
  await asApp(sql, scope, async (tx) => {
    const orgId = overrides.orgId ?? scope.orgId;
    const communityId = overrides.communityId ?? scope.communityId;
    const title = overrides.title ?? "Synthetic Event";
    const description = overrides.description === undefined ? null : overrides.description;
    const categories = overrides.categories ?? [];
    const tags = overrides.tags ?? [];
    const startDate = overrides.startDate === undefined ? null : overrides.startDate;
    const startTime = overrides.startTime === undefined ? null : overrides.startTime;
    const endDate = overrides.endDate === undefined ? null : overrides.endDate;
    const endTime = overrides.endTime === undefined ? null : overrides.endTime;
    const locationType = overrides.locationType ?? "physical";
    const address = overrides.address === undefined ? null : overrides.address;
    const city = overrides.city === undefined ? null : overrides.city;
    const state = overrides.state === undefined ? null : overrides.state;
    const postcode = overrides.postcode === undefined ? null : overrides.postcode;
    const onlinePlatform = overrides.onlinePlatform === undefined ? null : overrides.onlinePlatform;
    const meetingLink = overrides.meetingLink === undefined ? null : overrides.meetingLink;
    const capacity = overrides.capacity === undefined ? null : overrides.capacity;
    const requireRsvp = overrides.requireRsvp ?? true;
    const externalTicketingUrl =
      overrides.externalTicketingUrl === undefined ? null : overrides.externalTicketingUrl;
    const videoUrl = overrides.videoUrl === undefined ? null : overrides.videoUrl;
    const status = overrides.status ?? "draft";
    const publishAt = overrides.publishAt === undefined ? null : overrides.publishAt;

    if (overrides.omitViews === true) {
      await tx`
        insert into app.events (
          org_id, community_id, id, title, description, categories, tags,
          start_date, start_time, end_date, end_time, location_type,
          address, city, state, postcode, online_platform, meeting_link,
          capacity, require_rsvp, external_ticketing_url, video_url,
          status, publish_at, author_user_id, created_at, updated_at
        ) values (
          ${orgId}, ${communityId}, ${id}, ${title}, ${description}, ${categories}, ${tags},
          ${startDate}::date, ${startTime}::time, ${endDate}::date, ${endTime}::time, ${locationType},
          ${address}, ${city}, ${state}, ${postcode}, ${onlinePlatform}, ${meetingLink},
          ${capacity}, ${requireRsvp}, ${externalTicketingUrl}, ${videoUrl},
          ${status}, ${publishAt}::timestamptz, ${newId()}, ${BASE_TIME}::timestamptz, ${BASE_TIME}::timestamptz
        )
      `;
      return;
    }

    await tx`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, online_platform, meeting_link,
        capacity, require_rsvp, external_ticketing_url, video_url,
        status, publish_at, views, author_user_id, created_at, updated_at
      ) values (
        ${orgId}, ${communityId}, ${id}, ${title}, ${description}, ${categories}, ${tags},
        ${startDate}::date, ${startTime}::time, ${endDate}::date, ${endTime}::time, ${locationType},
        ${address}, ${city}, ${state}, ${postcode}, ${onlinePlatform}, ${meetingLink},
        ${capacity}, ${requireRsvp}, ${externalTicketingUrl}, ${videoUrl},
        ${status}, ${publishAt}::timestamptz, ${overrides.views ?? 0}, ${newId()}, ${BASE_TIME}::timestamptz, ${BASE_TIME}::timestamptz
      )
    `;
  });
  return { id };
}

type RsvpOverrides = {
  id?: string;
  orgId?: string;
  communityId?: string;
  eventId: string;
  personId: string | null;
  status?: string;
};

async function insertRsvp(
  sql: Sql,
  scope: Scope,
  overrides: RsvpOverrides,
): Promise<{ id: string }> {
  const id = overrides.id ?? newId();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.event_rsvps (
        org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
      ) values (
        ${overrides.orgId ?? scope.orgId},
        ${overrides.communityId ?? scope.communityId},
        ${id},
        ${overrides.eventId},
        ${overrides.personId},
        ${overrides.status ?? "attending"},
        ${newId()},
        ${BASE_TIME}::timestamptz
      )
    `;
  });
  return { id };
}

async function seedAdultContact(sql: Sql, scope: Scope): Promise<string> {
  const personId = newId();
  await asApp(sql, scope, async (tx) => {
    await tx`
      insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sam', 'Example')
    `;
  });
  return personId;
}

describe("events migration 0039", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: Sql;
  let folder: string;
  let migrationReport: MigrationReport;

  const orgA = newId();
  const orgB = newId();
  const scopeA1: Scope = { orgId: orgA, communityId: newId() };
  const scopeA2: Scope = { orgId: orgA, communityId: newId() };
  const scopeB1: Scope = { orgId: orgB, communityId: newId() };
  let personA1: string;
  let personA2: string;
  let personB1: string;

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);

    // Step 1: bring a database to 0038.
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-events-0039-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const preJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    preJournal.entries = preJournal.entries.filter((entry) => entry.idx <= 38);
    writeFileSync(journalPath, JSON.stringify(preJournal, null, 2));
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    // Step 2: apply 0039 from the working tree.
    cpSync(DRIZZLE, folder, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    const entry39 = fullJournal.entries.find((entry) => entry.idx === 39);
    expect(entry39, "migration 0039 entry exists in journal").toBeDefined();
    fullJournal.entries = fullJournal.entries.filter((entry) => entry.idx <= 39);
    writeFileSync(journalPath, JSON.stringify(fullJournal, null, 2));
    migrationReport = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    personA1 = await seedAdultContact(sql, scopeA1);
    personA2 = await seedAdultContact(sql, scopeA2);
    personB1 = await seedAdultContact(sql, scopeB1);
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

  it("applies 0039 on top of 0038 and on an empty database", async () => {
    expect(migrationReport.applied).toHaveLength(1);
    expect(migrationReport.applied[0]).toMatch(/^0039_/);

    const emptyDb = await freshDatabase(runtime.directUrl);
    const emptySql = createPlaintextDirectSql(emptyDb.url);
    try {
      const report = await applyProductMigrations(emptySql);
      expect(report.applied.some((tag) => /^0039_/.test(tag))).toBe(true);
      const rel = await emptySql<{ events: string | null; event_rsvps: string | null }[]>`
        select
          to_regclass('app.events')::text as events,
          to_regclass('app.event_rsvps')::text as event_rsvps
      `;
      expect(rel).toEqual([{ events: "app.events", event_rsvps: "app.event_rsvps" }]);
    } finally {
      await emptySql.end({ timeout: 1 });
      await emptyDb.drop();
    }
  }, 120_000);

  // Pin 1
  it("pin 1: row level security and FORCE row level security are on for app.events and app.event_rsvps", async () => {
    const rows = await sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname in ('events', 'event_rsvps')
      order by c.relname
    `;
    expect(rows).toEqual([
      { relname: "event_rsvps", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "events", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  // Pin 2
  it("pin 2: each organisation sees and writes only its own events and rsvps", async () => {
    const localOrgA = newId();
    const localOrgB = newId();
    const localA: Scope = { orgId: localOrgA, communityId: newId() };
    const localB: Scope = { orgId: localOrgB, communityId: newId() };
    const pA = await seedAdultContact(sql, localA);
    const pB = await seedAdultContact(sql, localB);

    const evA = await insertEvent(sql, localA);
    const evB = await insertEvent(sql, localB);
    const rsvpA = await insertRsvp(sql, localA, { eventId: evA.id, personId: pA });
    const rsvpB = await insertRsvp(sql, localB, { eventId: evB.id, personId: pB });

    try {
      for (const [scope, expectedEv, expectedRsvp] of [
        [localA, evA.id, rsvpA.id],
        [localB, evB.id, rsvpB.id],
      ] as const) {
        const events = await asApp(
          sql,
          scope,
          (tx) =>
            tx<
              { id: string }[]
            >`select id::text from app.events where org_id in (${localOrgA}, ${localOrgB})`,
        );
        expect(events).toEqual([{ id: expectedEv }]);

        const rsvps = await asApp(
          sql,
          scope,
          (tx) =>
            tx<
              { id: string }[]
            >`select id::text from app.event_rsvps where org_id in (${localOrgA}, ${localOrgB})`,
        );
        expect(rsvps).toEqual([{ id: expectedRsvp }]);
      }

      // Cross-org reads without filter return only owning scope's rows when isolated.
      const visibleEventsInA = await asApp(
        sql,
        localA,
        (tx) => tx<{ id: string }[]>`select id::text from app.events where id = ${evB.id}`,
      );
      expect(visibleEventsInA).toEqual([]);
      const visibleRsvpsInA = await asApp(
        sql,
        localA,
        (tx) => tx<{ id: string }[]>`select id::text from app.event_rsvps where id = ${rsvpB.id}`,
      );
      expect(visibleRsvpsInA).toEqual([]);

      // Inserts carrying another organisation's org_id are refused (42501).
      const insertForeignEvent = await failureOf(() =>
        insertEvent(sql, localA, { orgId: localOrgB }),
      );
      expect(insertForeignEvent.code).toBe("42501");

      const insertForeignRsvp = await failureOf(() =>
        insertRsvp(sql, localA, {
          orgId: localOrgB,
          communityId: localB.communityId,
          eventId: evB.id,
          personId: pB,
        }),
      );
      expect(insertForeignRsvp.code).toBe("42501");
    } finally {
      await asApp(sql, localA, async (tx) => {
        await tx`delete from app.event_rsvps`;
        await tx`delete from app.events`;
      });
      await asApp(sql, localB, async (tx) => {
        await tx`delete from app.event_rsvps`;
        await tx`delete from app.events`;
      });
    }
  });

  // Pin 3
  it("pin 3: within one organisation, each community sees and writes only its own events and rsvps", async () => {
    const evA1 = await insertEvent(sql, scopeA1);
    const evA2 = await insertEvent(sql, scopeA2);
    const rsvpA1 = await insertRsvp(sql, scopeA1, { eventId: evA1.id, personId: personA1 });
    const rsvpA2 = await insertRsvp(sql, scopeA2, { eventId: evA2.id, personId: personA2 });

    try {
      for (const [scope, expectedEv, expectedRsvp] of [
        [scopeA1, evA1.id, rsvpA1.id],
        [scopeA2, evA2.id, rsvpA2.id],
      ] as const) {
        const events = await asApp(
          sql,
          scope,
          (tx) =>
            tx<
              { id: string }[]
            >`select id::text from app.events where id in (${evA1.id}, ${evA2.id})`,
        );
        expect(events).toEqual([{ id: expectedEv }]);

        const rsvps = await asApp(
          sql,
          scope,
          (tx) =>
            tx<
              { id: string }[]
            >`select id::text from app.event_rsvps where id in (${rsvpA1.id}, ${rsvpA2.id})`,
        );
        expect(rsvps).toEqual([{ id: expectedRsvp }]);
      }

      // Under A1, inserting with A2's community_id is refused.
      const insertOtherCommEvent = await failureOf(() =>
        insertEvent(sql, scopeA1, { communityId: scopeA2.communityId }),
      );
      expect(insertOtherCommEvent.code).toBe("42501");

      const insertOtherCommRsvp = await failureOf(() =>
        insertRsvp(sql, scopeA1, {
          communityId: scopeA2.communityId,
          eventId: evA2.id,
          personId: personA2,
        }),
      );
      expect(insertOtherCommRsvp.code).toBe("42501");

      // Updating A1's rows from A2 changes nothing; updating from A1 succeeds.
      const updatedFromA2 = await asApp(
        sql,
        scopeA2,
        (tx) =>
          tx<
            { id: string }[]
          >`update app.events set title = 'Tampered' where id = ${evA1.id} returning id::text`,
      );
      expect(updatedFromA2).toEqual([]);

      const updatedRsvpFromA2 = await asApp(
        sql,
        scopeA2,
        (tx) =>
          tx<
            { id: string }[]
          >`update app.event_rsvps set status = 'declined' where id = ${rsvpA1.id} returning id::text`,
      );
      expect(updatedRsvpFromA2).toEqual([]);

      const updatedOwn = await asApp(
        sql,
        scopeA1,
        (tx) =>
          tx<
            { id: string }[]
          >`update app.events set title = 'Updated Own' where id = ${evA1.id} returning id::text`,
      );
      expect(updatedOwn).toEqual([{ id: evA1.id }]);
    } finally {
      await asApp(sql, scopeA1, async (tx) => {
        await tx`delete from app.event_rsvps where id = ${rsvpA1.id}`;
        await tx`delete from app.events where id = ${evA1.id}`;
      });
      await asApp(sql, scopeA2, async (tx) => {
        await tx`delete from app.event_rsvps where id = ${rsvpA2.id}`;
        await tx`delete from app.events where id = ${evA2.id}`;
      });
    }
  });

  // Pin 4
  it("pin 4: every primary key and unique constraint or index on events and event_rsvps begins with org_id", async () => {
    for (const table of ["app.events", "app.event_rsvps"] as const) {
      const constraints = await sql<{ conname: string; contype: string; first_column: string }[]>`
        select c.conname, c.contype::text as contype, a.attname as first_column
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.conrelid = ${table}::regclass and c.contype in ('p', 'u')
        order by c.conname
      `;
      expect(
        constraints.some((row) => row.contype === "p"),
        table,
      ).toBe(true);
      if (table === "app.events") {
        expect(constraints.some((row) => row.conname === "events_org_community_id_unique")).toBe(
          true,
        );
      }
      for (const row of constraints) {
        expect(row.first_column, `${table}.${row.conname}`).toBe("org_id");
      }

      const indexes = await sql<{ indexname: string; first_column: string }[]>`
        select i.relname as indexname, a.attname as first_column
        from pg_index x
        join pg_class i on i.oid = x.indexrelid
        join pg_attribute a on a.attrelid = x.indrelid and a.attnum = x.indkey[0]
        where x.indrelid = ${table}::regclass and x.indisunique
      `;
      expect(indexes.length, table).toBeGreaterThan(0);
      if (table === "app.event_rsvps") {
        expect(indexes.some((row) => row.indexname === "event_rsvps_event_person_unique")).toBe(
          true,
        );
      }
      for (const row of indexes) {
        expect(row.first_column, `${table}.${row.indexname}`).toBe("org_id");
      }
    }
  });

  // Pin 5
  it("pin 5: app holds select, insert, update and delete on both tables, and platform, identity and PUBLIC hold none", async () => {
    for (const table of ["app.events", "app.event_rsvps"] as const) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"] as const) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege('app', ${table}, ${priv}) as granted
        `;
        expect(row?.granted, `app ${priv} on ${table}`).toBe(true);
      }
      for (const role of ["platform", "identity", "public"] as const) {
        for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const) {
          const [row] = await sql<{ granted: boolean }[]>`
            select has_table_privilege(${role}, ${table}, ${priv}) as granted
          `;
          expect(row?.granted, `${role} ${priv} on ${table}`).toBe(false);
        }
        const [any] = await sql<{ granted: boolean }[]>`
          select has_any_column_privilege(${role}, ${table}, 'SELECT, INSERT, UPDATE') as granted
        `;
        expect(any?.granted, `${role} any column on ${table}`).toBe(false);
      }
    }
  });

  // Pin 6
  it("pin 6: title 1 to 255 characters, description at most 5,000, and categories/tags at most 20", async () => {
    await insertEvent(sql, scopeA1, { title: "\u{1F600}".repeat(255) });
    await insertEvent(sql, scopeA1, { description: "x".repeat(5_000) });
    const twenty = Array.from({ length: 20 }, (_, i) => `item-${i}`);
    await insertEvent(sql, scopeA1, { categories: twenty, tags: twenty });

    const emptyTitle = await failureOf(() => insertEvent(sql, scopeA1, { title: "" }));
    expect(emptyTitle.constraint_name).toBe("events_title_len");

    const longTitle = await failureOf(() => insertEvent(sql, scopeA1, { title: "a".repeat(256) }));
    expect(longTitle.constraint_name).toBe("events_title_len");

    const longEmojiTitle = await failureOf(() =>
      insertEvent(sql, scopeA1, { title: "\u{1F600}".repeat(256) }),
    );
    expect(longEmojiTitle.constraint_name).toBe("events_title_len");

    const longDescription = await failureOf(() =>
      insertEvent(sql, scopeA1, { description: "x".repeat(5_001) }),
    );
    expect(longDescription.constraint_name).toBe("events_description_len");

    const tooManyCategories = await failureOf(() =>
      insertEvent(sql, scopeA1, {
        categories: Array.from({ length: 21 }, (_, i) => `cat-${i}`),
      }),
    );
    expect(tooManyCategories.constraint_name).toBe("events_categories_len");

    const tooManyTags = await failureOf(() =>
      insertEvent(sql, scopeA1, {
        tags: Array.from({ length: 21 }, (_, i) => `tag-${i}`),
      }),
    );
    expect(tooManyTags.constraint_name).toBe("events_tags_len");

    await insertEvent(sql, scopeA1, {
      address: "a".repeat(255),
      city: "c".repeat(255),
      state: "s".repeat(255),
      postcode: "p".repeat(20),
      onlinePlatform: "o".repeat(255),
    });
    expect(
      (await failureOf(() => insertEvent(sql, scopeA1, { address: "a".repeat(256) })))
        .constraint_name,
    ).toBe("events_address_len");
    expect(
      (await failureOf(() => insertEvent(sql, scopeA1, { city: "c".repeat(256) }))).constraint_name,
    ).toBe("events_city_len");
    expect(
      (await failureOf(() => insertEvent(sql, scopeA1, { state: "s".repeat(256) })))
        .constraint_name,
    ).toBe("events_state_len");
    expect(
      (await failureOf(() => insertEvent(sql, scopeA1, { postcode: "p".repeat(21) })))
        .constraint_name,
    ).toBe("events_postcode_len");
    expect(
      (await failureOf(() => insertEvent(sql, scopeA1, { onlinePlatform: "o".repeat(256) })))
        .constraint_name,
    ).toBe("events_online_platform_len");
  });

  // Pin 7
  it("pin 7: meeting_link, external_ticketing_url and video_url each accept 2,048 https and refuse http://x and 2,049", async () => {
    const ok2048 = `https://${"a".repeat(2_048 - 8)}`;
    const tooLong2049 = `https://${"a".repeat(2_049 - 8)}`;

    for (const [field, httpsConstraint, lenConstraint] of [
      ["meetingLink", "events_meeting_link_https", "events_meeting_link_len"],
      [
        "externalTicketingUrl",
        "events_external_ticketing_url_https",
        "events_external_ticketing_url_len",
      ],
      ["videoUrl", "events_video_url_https", "events_video_url_len"],
    ] as const) {
      await insertEvent(sql, scopeA1, { [field]: null });
      await insertEvent(sql, scopeA1, { [field]: ok2048 });

      const http = await failureOf(() => insertEvent(sql, scopeA1, { [field]: "http://x" }));
      expect(http.constraint_name, field).toBe(httpsConstraint);

      const tooLong = await failureOf(() => insertEvent(sql, scopeA1, { [field]: tooLong2049 }));
      expect(tooLong.constraint_name, field).toBe(lenConstraint);
    }
  });

  // Pin 8
  it("pin 8: published event requires start_date, end_date, description and a category, and publish_at agrees with status; draft with title only accepted", async () => {
    // Draft with only a title accepted
    await insertEvent(sql, scopeA1, { title: "Draft Title Only" });

    // Valid published event accepted
    await insertEvent(sql, scopeA1, {
      status: "published",
      publishAt: BASE_TIME,
      description: "Published description",
      categories: ["Community"],
      startDate: "2026-12-20",
      endDate: "2026-12-20",
    });

    // Published with null publish_at refused
    const pubNoStamp = await failureOf(() =>
      insertEvent(sql, scopeA1, {
        status: "published",
        publishAt: null,
        description: "Desc",
        categories: ["Community"],
        startDate: "2026-12-20",
        endDate: "2026-12-20",
      }),
    );
    expect(pubNoStamp.constraint_name).toBe("events_publish_at");

    // Draft with non-null publish_at refused
    const draftWithStamp = await failureOf(() =>
      insertEvent(sql, scopeA1, {
        status: "draft",
        publishAt: BASE_TIME,
      }),
    );
    expect(draftWithStamp.constraint_name).toBe("events_publish_at");

    // Published missing each required field refused
    for (const missing of [
      { startDate: null },
      { endDate: null },
      { description: null },
      { categories: [] as string[] },
    ]) {
      const res = await failureOf(() =>
        insertEvent(sql, scopeA1, {
          status: "published",
          publishAt: BASE_TIME,
          description: "Desc",
          categories: ["Community"],
          startDate: "2026-12-20",
          endDate: "2026-12-20",
          ...missing,
        }),
      );
      expect(res.constraint_name).toBe("events_published_complete");
    }
  });

  // Pin 9
  it("pin 9: location_type, status, capacity and end_date >= start_date enforce closed lists and ranges", async () => {
    for (const locationType of ["physical", "online", "hybrid"]) {
      await insertEvent(sql, scopeA1, { locationType });
    }
    const badLoc = await failureOf(() => insertEvent(sql, scopeA1, { locationType: "other" }));
    expect(badLoc.constraint_name).toBe("events_location_type");

    const badStatus = await failureOf(() =>
      insertEvent(sql, scopeA1, {
        status: "archived",
        description: "Desc",
        categories: ["Community"],
        startDate: "2026-12-20",
        endDate: "2026-12-20",
        publishAt: null,
      }),
    );
    expect(badStatus.constraint_name).toBe("events_status");

    await insertEvent(sql, scopeA1, { startDate: "2026-12-20", endDate: "2026-12-20" });
    await insertEvent(sql, scopeA1, { startDate: "2026-12-20", endDate: "2026-12-21" });
    const badEnd = await failureOf(() =>
      insertEvent(sql, scopeA1, { startDate: "2026-12-20", endDate: "2026-12-19" }),
    );
    expect(badEnd.constraint_name).toBe("events_end_after_start");

    await insertEvent(sql, scopeA1, { capacity: null });
    await insertEvent(sql, scopeA1, { capacity: 1 });
    await insertEvent(sql, scopeA1, { capacity: 100_000 });
    const capZero = await failureOf(() => insertEvent(sql, scopeA1, { capacity: 0 }));
    expect(capZero.constraint_name).toBe("events_capacity");
    const capHigh = await failureOf(() => insertEvent(sql, scopeA1, { capacity: 100_001 }));
    expect(capHigh.constraint_name).toBe("events_capacity");
  });

  // Pin 10
  it("pin 10: views defaults to 0 and is never negative", async () => {
    const defaulted = await insertEvent(sql, scopeA1, { omitViews: true });
    const [row] = await asApp(
      sql,
      scopeA1,
      (tx) => tx<{ views: number }[]>`select views from app.events where id = ${defaulted.id}`,
    );
    expect(row?.views).toBe(0);

    await insertEvent(sql, scopeA1, { views: 0 });
    await insertEvent(sql, scopeA1, { views: 7 });
    const negative = await failureOf(() => insertEvent(sql, scopeA1, { views: -1 }));
    expect(negative.constraint_name).toBe("events_views");
  });

  // Pin 11
  it("pin 11: event_rsvps requires person_id and enforces closed status list", async () => {
    const ev = await insertEvent(sql, scopeA1);
    for (const status of ["attending", "maybe", "pending", "declined"]) {
      const p = await seedAdultContact(sql, scopeA1);
      await insertRsvp(sql, scopeA1, { eventId: ev.id, personId: p, status });
    }

    const pBad = await seedAdultContact(sql, scopeA1);
    const badStatus = await failureOf(() =>
      insertRsvp(sql, scopeA1, { eventId: ev.id, personId: pBad, status: "going" }),
    );
    expect(badStatus.constraint_name).toBe("event_rsvps_status");

    const nullPerson = await failureOf(() =>
      insertRsvp(sql, scopeA1, { eventId: ev.id, personId: null, status: "attending" }),
    );
    expect(nullPerson.code).toBe("23502");
  });

  // Pin 12
  it("pin 12: duplicate guard allows at most one RSVP per contact per event", async () => {
    const ev1 = await insertEvent(sql, scopeA1);
    const ev2 = await insertEvent(sql, scopeA1);
    const p1 = await seedAdultContact(sql, scopeA1);
    const p2 = await seedAdultContact(sql, scopeA1);

    await insertRsvp(sql, scopeA1, { eventId: ev1.id, personId: p1, status: "attending" });
    const dup = await failureOf(() =>
      insertRsvp(sql, scopeA1, { eventId: ev1.id, personId: p1, status: "maybe" }),
    );
    expect(dup.code).toBe("23505");

    // Same contact on another event accepted; another contact on ev1 accepted.
    await insertRsvp(sql, scopeA1, { eventId: ev2.id, personId: p1, status: "attending" });
    await insertRsvp(sql, scopeA1, { eventId: ev1.id, personId: p2, status: "pending" });
  });

  // Pin 13
  it("pin 13: RSVP event foreign key is community-scoped, event delete is restricted, and person foreign key enforces org scope", async () => {
    const evA1 = await insertEvent(sql, scopeA1);
    const evA2 = await insertEvent(sql, scopeA2);
    const evB1 = await insertEvent(sql, scopeB1);
    const pA1 = await seedAdultContact(sql, scopeA1);

    // RSVP in A1 pointing at an event of A2 (same org, other community) is refused by event_rsvps_event_fk.
    const crossComm = await failureOf(() =>
      insertRsvp(sql, scopeA1, {
        communityId: scopeA1.communityId,
        eventId: evA2.id,
        personId: pA1,
      }),
    );
    expect(crossComm.code).toBe("23503");
    expect(crossComm.constraint_name).toBe("event_rsvps_event_fk");

    // Same RSVP for A1's own event succeeds.
    await insertRsvp(sql, scopeA1, { eventId: evA1.id, personId: pA1 });

    // Deleting an event that has an RSVP is refused (ON DELETE RESTRICT).
    const deleteEvent = await failureOf(() =>
      asApp(sql, scopeA1, (tx) => tx`delete from app.events where id = ${evA1.id}`),
    );
    expect(deleteEvent.code).toBe("23503");
    expect(deleteEvent.constraint_name).toBe("event_rsvps_event_fk");

    // Cross-org person FK is refused; the community check for contacts is the port's read (Task 4),
    // as app.persons has no community key.
    const crossOrgPerson = await failureOf(() =>
      insertRsvp(sql, scopeB1, { eventId: evB1.id, personId: pA1 }),
    );
    expect(crossOrgPerson.code).toBe("23503");
    expect(crossOrgPerson.constraint_name).toBe("event_rsvps_person_fk");
    void personB1;
  });

  it("indexes events list and event_rsvps counts and accepts events.manage in custom_role_permissions", async () => {
    const eventIndexes = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes
      where schemaname = 'app' and tablename = 'events' and indexname like '%_idx'
    `;
    expect(eventIndexes.map((r) => r.indexname)).toEqual(["events_list_idx"]);
    expect(eventIndexes[0]?.indexdef).toContain("(org_id, community_id, start_date DESC, id)");

    const rsvpIndexes = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes
      where schemaname = 'app' and tablename = 'event_rsvps' and indexname like '%_idx'
    `;
    expect(rsvpIndexes.map((r) => r.indexname)).toEqual(["event_rsvps_event_status_idx"]);
    expect(rsvpIndexes[0]?.indexdef).toContain("(org_id, community_id, event_id, status)");

    const roleId = newId();
    await asApp(sql, scopeA1, async (tx) => {
      await tx`
        insert into app.custom_roles (id, org_id, community_id, key)
        values (${roleId}::uuid, ${scopeA1.orgId}::uuid, ${scopeA1.communityId}::uuid, 'event_desk')
      `;
      await tx`
        insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
        values (${scopeA1.orgId}::uuid, ${scopeA1.communityId}::uuid, ${roleId}::uuid, 'events.manage')
      `;
    });

    const refused = await failureOf(() =>
      asApp(sql, scopeA1, async (tx) => {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scopeA1.orgId}::uuid, ${scopeA1.communityId}::uuid, ${roleId}::uuid, 'events.delete')
        `;
      }),
    );
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe("custom_role_permissions_permission");
  });

  it("states a recovery note and FORCE RLS in migration 0039", () => {
    const files = readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8");
    const entry = (JSON.parse(files) as Journal).entries.find((e) => e.idx === 39);
    const text = readFileSync(path.join(DRIZZLE, `${entry?.tag ?? "missing"}.sql`), "utf8");
    expect(text).toContain("-- Recovery note:");
    expect(text).toContain('ALTER TABLE "app"."events" FORCE ROW LEVEL SECURITY;');
    expect(text).toContain('ALTER TABLE "app"."event_rsvps" FORCE ROW LEVEL SECURITY;');
  });
});
