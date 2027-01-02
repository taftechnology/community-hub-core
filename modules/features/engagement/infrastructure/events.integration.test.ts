import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  EVENT_CAPACITY_MAX,
  EVENT_EXPORT_MAX,
  EVENT_LIFECYCLES,
  EVENT_PAGE_SIZE,
  EVENT_STATUSES,
  EVENT_TITLE_MAX,
  RSVP_LIMIT,
  RSVP_PAGE_SIZE,
  RSVP_STATUSES,
  eventLifecycle,
  eventStatus,
  todayInZone,
  type EventAction,
  type EventLifecycle,
  type EventLocationType,
  type EventStatus,
  type EventStoredStatus,
  type RsvpStatus,
} from "../domain/events.js";
import { EventsError } from "../domain/events-error.js";
import { createFakePeoplePort, type FakePeoplePort } from "../test/fixtures/fake-people.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  addPublicRsvpIn,
  createEventsRepository,
  readEventTitlesIn,
  readOpenEventIn,
  type CreateEventInput,
  type EventDeleteHooks,
  type EventDetail,
  type EventsLogEvent,
  type EventsRepository,
  type EventWriteHooks,
  type RsvpDeleteHooks,
  type RsvpWriteHooks,
} from "./events.js";
import { recordEventUsage } from "./events-usage.js";
import * as engagementPublic from "../public/index.js";

// One fixed instant, injected everywhere.
// 2026-06-10T16:00:00.000Z is 2026-06-11 02:00 AEST in Sydney and 2026-06-10 09:00 PDT in Los Angeles.
const T0 = new Date("2026-06-10T16:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";
const TODAY = todayInZone(T0, SYDNEY);
const LOS_ANGELES_TODAY = todayInZone(T0, LOS_ANGELES);

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shift(TODAY, -1);
const TOMORROW = shift(TODAY, 1);
const ONE_MS_BEFORE = new Date(T0.getTime() - 1);
const ONE_MS_AFTER = new Date(T0.getTime() + 1);
const EARLIER = new Date(T0.getTime() - 3_600_000);
const LATER = new Date(T0.getTime() + 3_600_000);

const ACTOR_A = randomUUID();
const ACTOR_B = randomUUID();
const actorA = { actorUserId: ACTOR_A };
const actorB = { actorUserId: ACTOR_B };

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let probe: ReturnType<typeof createPlaintextDirectSql>;
let a1: Scope;
let a2: Scope;
let b1: Scope;
let clock: Date;
let logs: EventsLogEvent[];
let fakePeople: FakePeoplePort;
let repo: EventsRepository;

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

function build(sql: Sql, peoplePort: FakePeoplePort = fakePeople): EventsRepository {
  return createEventsRepository({
    sql,
    people: peoplePort,
    now: () => clock,
    logger: { log: (event) => logs.push(event) },
  });
}

beforeEach(async () => {
  const runtime = loadRuntime();
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  probe = createPlaintextDirectSql(runtime.productOnlyUrl);
  a1 = await createScope(platform);
  b1 = await createScope(platform);
  const secondId = newId();
  await platform`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${secondId}, ${a1.orgId}, ${`scope-${secondId}`}, 'au')
  `;
  a2 = { orgId: a1.orgId, communityId: secondId };
  clock = new Date(T0);
  logs = [];
  fakePeople = createFakePeoplePort();
  repo = build(app, fakePeople);
});

afterEach(async () => {
  try {
    await direct`delete from app.event_rsvps where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await direct`delete from app.events where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await direct`delete from app.life_events where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await direct`delete from app.persons where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await direct`delete from app.households where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await cleanScope(direct, a1);
    await cleanScope(direct, b1);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
    await probe.end({ timeout: 1 });
  }
});

function tick(ms = 60_000): Date {
  clock = new Date(clock.getTime() + ms);
  return clock;
}

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return withRequest({ requestId: newId() }, fn);
}

function fields(over: Partial<CreateEventInput> = {}): CreateEventInput {
  return {
    title: "Parish Picnic",
    description: "Bring a plate to share.",
    categories: ["Community", "Social"],
    tags: ["family", "outdoor"],
    startDate: TOMORROW,
    startTime: "11:30",
    endDate: TOMORROW,
    endTime: "14:30",
    locationType: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    onlinePlatform: null,
    meetingLink: null,
    capacity: 50,
    requireRsvp: true,
    externalTicketingUrl: null,
    videoUrl: null,
    action: "publish",
    publishAt: null,
    timeZone: SYDNEY,
    ...over,
  };
}

interface SeedEvent {
  id?: string;
  title?: string;
  description?: string | null;
  categories?: string[];
  tags?: string[];
  startDate?: string | null;
  startTime?: string | null;
  endDate?: string | null;
  endTime?: string | null;
  locationType?: EventLocationType;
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
  status?: EventStoredStatus;
  publishAt?: Date | null;
  views?: number;
  authorUserId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

async function seedEvent(scope: Scope, o: SeedEvent = {}): Promise<string> {
  const id = o.id ?? newId();
  const status: EventStoredStatus = o.status ?? "published";
  const publishAt = status === "published" ? (o.publishAt ?? clock) : null;
  const createdAt = o.createdAt ?? clock;
  const updatedAt = o.updatedAt ?? createdAt;
  const startDate =
    o.startDate === undefined ? (status === "draft" ? null : TOMORROW) : o.startDate;
  const startTime = o.startTime === undefined ? (status === "draft" ? null : "11:30") : o.startTime;
  const endDate = o.endDate === undefined ? (status === "draft" ? null : TOMORROW) : o.endDate;
  const endTime = o.endTime === undefined ? (status === "draft" ? null : "14:30") : o.endTime;
  const description =
    o.description === undefined ? (status === "draft" ? null : "Seeded event.") : o.description;
  const categories = o.categories ?? (status === "draft" ? [] : ["Community"]);
  const tags = o.tags ?? [];
  const locationType = o.locationType ?? "physical";

  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, online_platform, meeting_link,
        capacity, require_rsvp, external_ticketing_url, video_url,
        status, publish_at, views, author_user_id, created_at, updated_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
        ${o.title ?? "Seeded Event"}, ${description}, ${categories}::text[], ${tags}::text[],
        ${startDate}::date, ${startTime}::time, ${endDate}::date, ${endTime}::time,
        ${locationType},
        ${o.address === undefined ? (locationType === "online" ? null : "10 Main Rd") : o.address},
        ${o.city === undefined ? (locationType === "online" ? null : "Sydney") : o.city},
        ${o.state === undefined ? (locationType === "online" ? null : "NSW") : o.state},
        ${o.postcode === undefined ? (locationType === "online" ? null : "2000") : o.postcode},
        ${o.onlinePlatform === undefined ? (locationType === "physical" ? null : "Zoom") : o.onlinePlatform},
        ${o.meetingLink === undefined ? (locationType === "physical" ? null : "https://example.org/meet") : o.meetingLink},
        ${o.capacity === undefined ? null : o.capacity},
        ${o.requireRsvp ?? true},
        ${o.externalTicketingUrl ?? null},
        ${o.videoUrl ?? null},
        ${status}, ${publishAt}, ${o.views ?? 0},
        ${o.authorUserId ?? ACTOR_A}::uuid, ${createdAt}, ${updatedAt}
      )
    `;
  });
  return id;
}

async function seedPerson(
  scope: Scope,
  opts: {
    id?: string;
    name?: string;
    email?: string | null;
    phone?: string | null;
    kind?: "adult" | "minor" | "hidden" | "foreign";
    registerInFake?: boolean;
  } = {},
): Promise<string> {
  const personId = opts.id ?? newId();
  const isMinor = opts.kind === "minor";
  const givenName = isMinor ? null : "Sam";
  const familyName = isMinor ? null : "Example";

  if (isMinor) {
    const householdId = newId();
    const fakeEnc = Buffer.from("0123456789abcdef0123456789abcdef");
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.households (id, org_id, community_id)
        values (${householdId}, ${scope.orgId}, ${scope.communityId})
      `;
      await tx`
        insert into app.persons (
          id, org_id, community_id, household_id, version, is_minor, age_basis,
          given_name_restricted, family_name_restricted
        ) values (
          ${personId}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true, 'unknown',
          ${fakeEnc}, ${fakeEnc}
        )
      `;
    });
  } else {
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.persons (
          id, org_id, community_id, version, is_minor, age_basis, given_name, family_name
        ) values (
          ${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
          ${givenName}, ${familyName}
        )
      `;
    });
  }

  if (opts.registerInFake !== false) {
    fakePeople.set({
      id: personId,
      name: opts.name ?? "Sam Example",
      email: opts.email === undefined ? `${personId.slice(-8)}@example.test` : opts.email,
      phone: opts.phone === undefined ? "0491 570 001" : opts.phone,
      kind: opts.kind ?? "adult",
    });
  }
  return personId;
}

async function seedRsvp(
  scope: Scope,
  opts: {
    id?: string;
    eventId: string;
    personId: string;
    status?: RsvpStatus;
    createdAt?: Date;
  },
): Promise<string> {
  const id = opts.id ?? newId();
  const createdAt = opts.createdAt ?? clock;
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.event_rsvps (
        org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
        ${opts.eventId}::uuid, ${opts.personId}::uuid, ${opts.status ?? "attending"},
        ${ACTOR_A}::uuid, ${createdAt}
      )
    `;
  });
  return id;
}

async function seedManyEvents(scope: Scope, count: number): Promise<void> {
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, status, publish_at, views,
        author_user_id, created_at, updated_at
      )
      select
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(),
        'Event ' || n, 'Bulk description', array['Community']::text[], array[]::text[],
        ${TODAY}::date + ((n % 10) * interval '1 day'), '10:00'::time,
        ${TODAY}::date + ((n % 10) * interval '1 day'), '12:00'::time,
        'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
        'published', ${clock}, 0, ${ACTOR_A}::uuid,
        ${clock}::timestamptz + (n || ' seconds')::interval, ${clock}
      from generate_series(1, ${count}::int) as n
    `;
  });
}

async function seedManyRsvps(scope: Scope, eventId: string, count: number): Promise<string[]> {
  const personRows = await withAppTransaction(direct, scope, async (tx) => {
    const insertedPersons = await tx<{ id: string }[]>`
      insert into app.persons (
        id, org_id, community_id, version, is_minor, age_basis, given_name, family_name
      )
      select
        gen_random_uuid(), ${scope.orgId}::uuid, ${scope.communityId}::uuid, 1,
        false, 'declared_adult', 'Contact', 'No ' || n
      from generate_series(1, ${count}::int) as n
      returning id::text as id
    `;
    const personIds = insertedPersons.map((p) => p.id);
    await tx`
      insert into app.event_rsvps (
        org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
      )
      select
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(),
        ${eventId}::uuid, p.id, 'attending', ${ACTOR_A}::uuid,
        ${clock}::timestamptz + (p.ord || ' milliseconds')::interval
      from unnest(${personIds}::uuid[]) with ordinality as p(id, ord)
    `;
    return personIds;
  });

  for (let i = 0; i < personRows.length; i += 1) {
    const pid = personRows[i]!;
    const suffix = String((i % 900) + 100);
    fakePeople.set({
      id: pid,
      name: `Contact ${i + 1}`,
      email: `contact-${i + 1}@example.test`,
      phone: `0491 570 ${suffix}`,
      kind: "adult",
    });
  }
  return personRows;
}

interface RawEventRow {
  id: string;
  org_id: string;
  community_id: string;
  title: string;
  description: string | null;
  categories: string[];
  tags: string[];
  start_date: string | null;
  start_time: string | null;
  end_date: string | null;
  end_time: string | null;
  location_type: EventLocationType;
  address: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  online_platform: string | null;
  meeting_link: string | null;
  capacity: number | null;
  require_rsvp: boolean;
  external_ticketing_url: string | null;
  video_url: string | null;
  status: EventStoredStatus;
  publish_at: Date | null;
  views: number;
  author_user_id: string;
  created_at: Date;
  updated_at: Date;
}

async function rawEvent(id: string): Promise<RawEventRow | undefined> {
  const rows = await direct<RawEventRow[]>`
    select id, org_id, community_id, title, description, categories, tags,
           start_date::text as start_date, to_char(start_time, 'HH24:MI') as start_time,
           end_date::text as end_date, to_char(end_time, 'HH24:MI') as end_time,
           location_type, address, city, state, postcode, online_platform, meeting_link,
           capacity, require_rsvp, external_ticketing_url, video_url,
           status, publish_at, views, author_user_id, created_at, updated_at
    from app.events
    where id = ${id}::uuid
  `;
  return rows[0];
}

interface RawRsvpRow {
  id: string;
  org_id: string;
  community_id: string;
  event_id: string;
  person_id: string;
  status: RsvpStatus;
  added_by_user_id: string;
  created_at: Date;
}

async function rawRsvp(id: string): Promise<RawRsvpRow | undefined> {
  const rows = await direct<RawRsvpRow[]>`
    select id, org_id, community_id, event_id, person_id, status, added_by_user_id, created_at
    from app.event_rsvps
    where id = ${id}::uuid
  `;
  return rows[0];
}

async function snapshot(): Promise<string> {
  const events = await direct<{ j: unknown }[]>`
    select to_jsonb(e) as j from app.events e
    where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])
    order by id
  `;
  const rsvps = await direct<{ j: unknown }[]>`
    select to_jsonb(r) as j from app.event_rsvps r
    where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])
    order by id
  `;
  return JSON.stringify({
    events: events.map((r) => r.j),
    rsvps: rsvps.map((r) => r.j),
  });
}

async function usageCount(scope: Scope): Promise<number> {
  const rows = await direct<{ n: string }[]>`
    select coalesce(sum(success_count), 0)::text as n
    from app.usage_facts_daily
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and feature_key = 'engagement.events'
  `;
  return Number(rows[0]?.n);
}

function updateOf(item: EventDetail, over: Partial<CreateEventInput> = {}) {
  const action: EventAction = item.status === "draft" ? "draft" : "publish";
  return {
    ...fields({
      title: item.title,
      description: item.description,
      categories: [...item.categories],
      tags: [...item.tags],
      startDate: item.startDate,
      startTime: item.startTime,
      endDate: item.endDate,
      endTime: item.endTime,
      locationType: item.locationType,
      address: item.address,
      city: item.city,
      state: item.state,
      postcode: item.postcode,
      onlinePlatform: item.onlinePlatform,
      meetingLink: item.meetingLink,
      capacity: item.capacity,
      requireRsvp: item.requireRsvp,
      externalTicketingUrl: item.externalTicketingUrl,
      videoUrl: item.videoUrl,
      action,
      publishAt: item.publishAt,
      timeZone: SYDNEY,
    }),
    id: item.id,
    expectedUpdatedAt: item.updatedAt,
    ...over,
  };
}

function failingEventHook(): EventWriteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

function failingDeleteHook(): EventDeleteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

function failingRsvpHook(): RsvpWriteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

function failingRsvpDeleteHook(): RsvpDeleteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

const SENTINEL_TITLE = "TITLE-" + "SENTINEL";
const SENTINEL_DESC = "DESC-" + "SENTINEL";
const SENTINEL_LINK = "https://example.org/link-" + "sentinel";
const SENTINEL_NAME = "NAME-" + "SENTINEL";
const SENTINEL_EMAIL = "sentinel@example.test";
const SENTINEL_PHONE = "0491 570 999";

// ---------------------------------------------------------------------------------------------

describe("round trip, location clearing, and validation", () => {
  it("round-trips every field through create and get, canonicalising links and clearing inapplicable location fields", async () => {
    const hybrid = await repo.create(
      a1,
      fields({
        title: "  Hybrid Gathering  ",
        description: "  Come in person or online.  ",
        categories: [" Worship ", "worship", "Community"],
        tags: ["Youth", "youth", "  Easter  "],
        startDate: TOMORROW,
        startTime: "09:15",
        endDate: shift(TOMORROW, 1),
        endTime: "16:45",
        locationType: "hybrid",
        address: "10 Main St",
        city: "Sydney",
        state: "NSW",
        postcode: "2000",
        onlinePlatform: "Zoom",
        meetingLink: "https://example.org",
        capacity: 120,
        requireRsvp: false,
        externalTicketingUrl: "https://example.org/tickets?a=1",
        videoUrl: "https://example.org/watch",
        action: "publish",
        publishAt: LATER,
      }),
      actorA,
    );

    expect(hybrid).toEqual({
      id: hybrid.id,
      title: "Hybrid Gathering",
      description: "Come in person or online.",
      categories: ["Worship", "Community"],
      tags: ["Youth", "Easter"],
      status: "scheduled",
      lifecycle: "upcoming",
      startDate: TOMORROW,
      startTime: "09:15",
      endDate: shift(TOMORROW, 1),
      endTime: "16:45",
      locationType: "hybrid",
      address: "10 Main St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/",
      capacity: 120,
      requireRsvp: false,
      externalTicketingUrl: "https://example.org/tickets?a=1",
      videoUrl: "https://example.org/watch",
      publishAt: LATER,
      seatsTaken: 0,
      rsvpTotal: 0,
      views: 0,
      banner: null,
      gallery: [],
      authorUserId: ACTOR_A,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(await repo.get(a1, { id: hybrid.id, timeZone: SYDNEY })).toEqual(hybrid);

    // Online event clears physical address fields on create and update
    const online = await repo.create(
      a1,
      fields({
        title: "Online Prayer",
        locationType: "online",
        address: "Should be cleared",
        city: "Sydney",
        state: "NSW",
        postcode: "2000",
        onlinePlatform: "Zoom",
        meetingLink: "https://example.org/zoom",
      }),
      actorA,
    );
    expect(online).toMatchObject({
      locationType: "online",
      address: null,
      city: null,
      state: null,
      postcode: null,
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/zoom",
    });

    tick();
    const switchedToPhysical = await repo.update(
      a1,
      updateOf(online, {
        locationType: "physical",
        address: "55 King St",
        city: "Parramatta",
        state: "NSW",
        postcode: "2150",
        onlinePlatform: "Zoom",
        meetingLink: "https://example.org/leftover",
      }),
    );
    expect(switchedToPhysical).toMatchObject({
      locationType: "physical",
      address: "55 King St",
      city: "Parramatta",
      state: "NSW",
      postcode: "2150",
      onlinePlatform: null,
      meetingLink: null,
    });
  });

  it("refuses invalid input before any database write and never accepts views from input", async () => {
    const badInputs: Partial<CreateEventInput>[] = [
      { title: "   " },
      { title: "a".repeat(EVENT_TITLE_MAX + 1) },
      { meetingLink: "http://example.org/insecure" },
      { externalTicketingUrl: "http://example.org/tickets" },
      { videoUrl: "javascript:alert(1)" },
      { startDate: TOMORROW, endDate: TODAY },
      { startDate: TODAY, startTime: "14:00", endDate: TODAY, endTime: "13:00" },
      { capacity: 0 },
      { capacity: EVENT_CAPACITY_MAX + 1 },
      { description: null, action: "publish" },
      { categories: [], action: "publish" },
      { timeZone: "Mars/Olympus" },
      { action: "archived" as never },
    ];
    for (const over of badInputs) {
      await expect(repo.create(a1, fields(over), actorA)).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(
      repo.create({ orgId: "not-a-uuid", communityId: a1.communityId }, fields(), actorA),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(repo.create(a1, fields(), { actorUserId: "not-a-uuid" })).rejects.toMatchObject({
      code: "invalid_input",
    });

    const created = await repo.create(a1, { ...fields(), views: 99 } as never, actorA);
    expect(created.views).toBe(0);
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------

describe("isolation and mismatched scope", () => {
  async function assertCrossScopeBlocked(
    ownScope: Scope,
    foreignScope: Scope,
    label: string,
  ): Promise<void> {
    const personOwn = await seedPerson(ownScope, { name: "Own Adult" });
    const personOwn2 = await seedPerson(ownScope, { name: "Own Adult 2" });
    const personForeign = await seedPerson(foreignScope, { name: `${label} Adult` });

    const ownEvent = await repo.create(
      ownScope,
      fields({ title: "Own Event", categories: ["OwnCat"] }),
      actorA,
    );
    const foreignEvent = await repo.create(
      foreignScope,
      fields({ title: `${label} Event`, categories: [`${label}Cat`] }),
      actorB,
    );
    const foreignDraft = await repo.create(
      foreignScope,
      fields({ title: `${label} Draft`, action: "draft" }),
      actorB,
    );

    const ownRsvp = await repo.addRsvp(
      ownScope,
      { eventId: ownEvent.id, personId: personOwn, status: "attending" },
      actorA,
    );
    const foreignRsvp = await repo.addRsvp(
      foreignScope,
      { eventId: foreignEvent.id, personId: personForeign, status: "attending" },
      actorB,
    );

    // Positive controls on ownScope
    expect((await repo.get(ownScope, { id: ownEvent.id, timeZone: SYDNEY })).id).toBe(ownEvent.id);
    expect((await repo.view(ownScope, { id: ownEvent.id, timeZone: SYDNEY })).views).toBe(1);
    expect((await repo.list(ownScope, { timeZone: SYDNEY })).events.map((e) => e.id)).toEqual([
      ownEvent.id,
    ]);
    expect((await repo.list(ownScope, { timeZone: SYDNEY })).categories).toEqual(["OwnCat"]);
    expect((await repo.listForExport(ownScope, { timeZone: SYDNEY })).map((e) => e.title)).toEqual([
      "Own Event",
    ]);
    expect(
      (
        await repo.listRsvps(ownScope, {
          eventId: ownEvent.id,
          timeZone: SYDNEY,
          actorUserId: ACTOR_A,
        })
      ).rsvps.map((r) => r.id),
    ).toEqual([ownRsvp.id]);
    expect(
      await repo.listRsvpsForExport(ownScope, {
        eventId: ownEvent.id,
        timeZone: SYDNEY,
        actorUserId: ACTOR_A,
      }),
    ).toHaveLength(1);
    tick();
    const updatedOwn = await repo.update(
      ownScope,
      updateOf(await repo.get(ownScope, { id: ownEvent.id, timeZone: SYDNEY }), {
        title: "Own Updated",
      }),
    );
    const copyOwn = await repo.duplicate(ownScope, { id: ownEvent.id, timeZone: SYDNEY }, actorA);
    expect(copyOwn.status).toBe("draft");
    tick();
    const unpublishedOwn = await repo.unpublish(ownScope, {
      id: updatedOwn.id,
      expectedUpdatedAt: updatedOwn.updatedAt,
      timeZone: SYDNEY,
    });
    expect(unpublishedOwn.status).toBe("draft");
    const extraRsvp = await repo
      .addRsvp(ownScope, { eventId: copyOwn.id, personId: personOwn2, status: "pending" }, actorA)
      .catch((e) => e);
    expect(extraRsvp).toMatchObject({ code: "not_open" });
    await repo.deleteRsvp(ownScope, {
      eventId: ownEvent.id,
      rsvpId: ownRsvp.id,
      actorUserId: ACTOR_A,
    });
    await repo.delete(ownScope, { id: copyOwn.id, actorUserId: ACTOR_A });

    // Cross-scope attempts from ownScope targeting foreignScope's rows
    const foreignRawBefore = await rawEvent(foreignEvent.id);
    const foreignRsvpBefore = await rawRsvp(foreignRsvp.id);

    await expect(
      repo.get(ownScope, { id: foreignEvent.id, timeZone: SYDNEY }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.view(ownScope, { id: foreignEvent.id, timeZone: SYDNEY }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.update(ownScope, updateOf(foreignEvent, { title: "Tampered" })),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.unpublish(ownScope, {
        id: foreignEvent.id,
        expectedUpdatedAt: foreignEvent.updatedAt,
        timeZone: SYDNEY,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.duplicate(ownScope, { id: foreignEvent.id, timeZone: SYDNEY }, actorA),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.delete(ownScope, { id: foreignEvent.id, actorUserId: ACTOR_A }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      repo.listRsvps(ownScope, {
        eventId: foreignEvent.id,
        timeZone: SYDNEY,
        actorUserId: ACTOR_A,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.listRsvpsForExport(ownScope, {
        eventId: foreignEvent.id,
        timeZone: SYDNEY,
        actorUserId: ACTOR_A,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.addRsvp(
        ownScope,
        { eventId: foreignEvent.id, personId: personOwn, status: "attending" },
        actorA,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.deleteRsvp(ownScope, {
        eventId: foreignEvent.id,
        rsvpId: foreignRsvp.id,
        actorUserId: ACTOR_A,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.deleteRsvp(ownScope, {
        eventId: ownEvent.id,
        rsvpId: foreignRsvp.id,
        actorUserId: ACTOR_A,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // List and export never include foreign rows
    const listedIds = (await repo.list(ownScope, { timeZone: SYDNEY })).events.map((e) => e.id);
    expect(listedIds).not.toContain(foreignEvent.id);
    expect(listedIds).not.toContain(foreignDraft.id);
    expect((await repo.list(ownScope, { timeZone: SYDNEY })).categories).not.toContain(
      `${label}Cat`,
    );
    expect(
      (await repo.listForExport(ownScope, { timeZone: SYDNEY })).map((e) => e.title),
    ).not.toContain(`${label} Event`);

    expect(await rawEvent(foreignEvent.id)).toEqual(foreignRawBefore);
    expect(await rawRsvp(foreignRsvp.id)).toEqual(foreignRsvpBefore);
  }

  it("pin 37: every event and RSVP repository function isolates organisations (positive control first)", () =>
    assertCrossScopeBlocked(a1, b1, "OtherOrg"));

  it("pin 38: every event and RSVP repository function isolates communities within an organisation (positive control first)", () =>
    assertCrossScopeBlocked(a1, a2, "OtherComm"));

  it("pin 39: a mismatched organisation and community pair on the RLS-bypassing connection changes nothing and answers not_found", async () => {
    const unsafe = build(direct);
    const pA1 = await seedPerson(a1);
    const pA2 = await seedPerson(a2);
    const pB1 = await seedPerson(b1);

    const own = await seedEvent(a1, { title: "Own" });
    const sameOrgOtherComm = await seedEvent(a2, { title: "OtherComm", status: "published" });
    const otherOrg = await seedEvent(b1, { title: "OtherOrg", status: "published" });

    const rsvpOwn = await seedRsvp(a1, { eventId: own, personId: pA1 });
    const rsvpA2 = await seedRsvp(a2, { eventId: sameOrgOtherComm, personId: pA2 });
    const rsvpB1 = await seedRsvp(b1, { eventId: otherOrg, personId: pB1 });

    // Positive control on bypassing connection
    expect((await unsafe.get(a1, { id: own, timeZone: SYDNEY })).id).toBe(own);
    expect(
      (
        await unsafe.listRsvps(a1, { eventId: own, timeZone: SYDNEY, actorUserId: ACTOR_A })
      ).rsvps.map((r) => r.id),
    ).toEqual([rsvpOwn]);

    const mismatches: {
      scope: Scope;
      eventId: string;
      rsvpId: string;
      version: Date;
    }[] = [
      {
        scope: { orgId: a1.orgId, communityId: b1.communityId },
        eventId: otherOrg,
        rsvpId: rsvpB1,
        version: (await rawEvent(otherOrg))!.updated_at,
      },
      {
        scope: a1,
        eventId: sameOrgOtherComm,
        rsvpId: rsvpA2,
        version: (await rawEvent(sameOrgOtherComm))!.updated_at,
      },
      {
        scope: { orgId: b1.orgId, communityId: a2.communityId },
        eventId: sameOrgOtherComm,
        rsvpId: rsvpA2,
        version: (await rawEvent(sameOrgOtherComm))!.updated_at,
      },
    ];

    const before = await snapshot();
    tick();
    for (const { scope, eventId, rsvpId, version } of mismatches) {
      await expect(unsafe.get(scope, { id: eventId, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(unsafe.view(scope, { id: eventId, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        unsafe.update(scope, {
          ...fields({ title: "Tampered" }),
          id: eventId,
          expectedUpdatedAt: version,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.unpublish(scope, { id: eventId, expectedUpdatedAt: version, timeZone: SYDNEY }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.duplicate(scope, { id: eventId, timeZone: SYDNEY }, actorA),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.delete(scope, { id: eventId, actorUserId: ACTOR_A }),
      ).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        unsafe.listRsvps(scope, { eventId, timeZone: SYDNEY, actorUserId: ACTOR_A }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.listRsvpsForExport(scope, { eventId, timeZone: SYDNEY, actorUserId: ACTOR_A }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.addRsvp(scope, { eventId, personId: pA1, status: "attending" }, actorA),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.deleteRsvp(scope, { eventId, rsvpId, actorUserId: ACTOR_A }),
      ).rejects.toMatchObject({
        code: "not_found",
      });
    }
    expect(await snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------

describe("paging, filters, stats, and order", () => {
  it("pin 40: server paging returns 25 events and 50 RSVPs per page with exact totals", async () => {
    await seedManyEvents(a1, 61);
    const p1 = await repo.list(a1, { timeZone: SYDNEY });
    expect(p1.page).toBe(1);
    expect(p1.pageSize).toBe(25);
    expect(p1.pageSize).toBe(EVENT_PAGE_SIZE);
    expect(p1.total).toBe(61);
    expect(p1.events).toHaveLength(25);

    const p2 = await repo.list(a1, { timeZone: SYDNEY, page: 2 });
    expect(p2.events).toHaveLength(25);
    const p3 = await repo.list(a1, { timeZone: SYDNEY, page: 3 });
    expect(p3.events).toHaveLength(11);
    const p4 = await repo.list(a1, { timeZone: SYDNEY, page: 4 });
    expect(p4.events).toEqual([]);
    expect(p4.total).toBe(61);
    const pFar = await repo.list(a1, { timeZone: SYDNEY, page: 99_999 });
    expect(pFar.events).toEqual([]);
    expect(new Set([...p1.events, ...p2.events, ...p3.events].map((e) => e.id)).size).toBe(61);

    await expect(repo.list(a1, { timeZone: SYDNEY, page: 0 })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(repo.list(a1, { timeZone: SYDNEY, page: 1.5 })).rejects.toMatchObject({
      code: "invalid_input",
    });

    // Report paging: 120 RSVPs -> 50, 50, 20
    const ev = await seedEvent(a1, { title: "Paged RSVPs" });
    await seedManyRsvps(a1, ev, 120);
    const r1 = await repo.listRsvps(a1, { eventId: ev, timeZone: SYDNEY, actorUserId: ACTOR_A });
    expect(r1.page).toBe(1);
    expect(r1.pageSize).toBe(50);
    expect(r1.pageSize).toBe(RSVP_PAGE_SIZE);
    expect(r1.total).toBe(120);
    expect(r1.rsvps).toHaveLength(50);

    const r2 = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 2,
    });
    expect(r2.rsvps).toHaveLength(50);
    const r3 = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 3,
    });
    expect(r3.rsvps).toHaveLength(20);
    const r4 = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 4,
    });
    expect(r4.rsvps).toEqual([]);
    expect(r4.total).toBe(120);
    expect(new Set([...r1.rsvps, ...r2.rsvps, ...r3.rsvps].map((r) => r.id)).size).toBe(120);

    await expect(
      repo.listRsvps(a1, { eventId: ev, timeZone: SYDNEY, actorUserId: ACTOR_A, page: 0 }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pin 41: search escapes wildcards, category matches element, and status and lifecycle filters agree with domain over 14 rows", async () => {
    // 1. Search wildcards
    const pct = await seedEvent(a1, { title: "Discount 50% off", categories: ["Music & Arts"] });
    const underscore = await seedEvent(a1, { title: "Room a_b", categories: ["Music"] });
    const slash = await seedEvent(a1, { title: "Path c\\d", categories: ["Arts"] });
    await seedEvent(a1, { title: "Discount 5000 off", categories: ["Other"] });
    await seedEvent(a1, { title: "Room axb" });
    await seedEvent(a1, { title: "Path cd" });

    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "50%" })).events.map((e) => e.id),
    ).toEqual([pct]);
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "a_b" })).events.map((e) => e.id),
    ).toEqual([underscore]);
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "c\\d" })).events.map((e) => e.id),
    ).toEqual([slash]);
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "DISCOUNT 50%" })).events.map((e) => e.id),
    ).toEqual([pct]);
    expect((await repo.list(a1, { timeZone: SYDNEY, search: "   " })).total).toBe(6);

    // 2. Category exact element match
    const catHit = await repo.list(a1, { timeZone: SYDNEY, category: "Music & Arts" });
    expect(catHit.events.map((e) => e.id)).toEqual([pct]);
    expect(catHit.categories).toEqual(["Arts", "Community", "Music", "Music & Arts", "Other"]);
    expect((await repo.list(a1, { timeZone: SYDNEY, category: "Art" })).total).toBe(0);

    // Clear fixtures before the 14-row SQL vs domain agreement test
    await direct`delete from app.events where org_id = ${a1.orgId}::uuid`;

    interface SpecRow {
      name: string;
      status: EventStoredStatus;
      publishAt: Date | null;
      startDate: string | null;
      endDate: string | null;
    }

    const fixture: SpecRow[] = [
      { name: "draft-null", status: "draft", publishAt: null, startDate: null, endDate: null },
      {
        name: "draft-future",
        status: "draft",
        publishAt: null,
        startDate: TOMORROW,
        endDate: TOMORROW,
      },
      {
        name: "draft-past",
        status: "draft",
        publishAt: null,
        startDate: YESTERDAY,
        endDate: YESTERDAY,
      },
      {
        name: "sched-upcoming",
        status: "published",
        publishAt: ONE_MS_AFTER,
        startDate: TOMORROW,
        endDate: shift(TODAY, 2),
      },
      {
        name: "sched-ongoing-start-today",
        status: "published",
        publishAt: LATER,
        startDate: TODAY,
        endDate: TOMORROW,
      },
      {
        name: "sched-ongoing-end-today",
        status: "published",
        publishAt: LATER,
        startDate: YESTERDAY,
        endDate: TODAY,
      },
      {
        name: "sched-completed",
        status: "published",
        publishAt: LATER,
        startDate: shift(TODAY, -3),
        endDate: YESTERDAY,
      },
      {
        name: "pub-exact-t0-upcoming",
        status: "published",
        publishAt: T0,
        startDate: TOMORROW,
        endDate: TOMORROW,
      },
      {
        name: "pub-1ms-before-upcoming",
        status: "published",
        publishAt: ONE_MS_BEFORE,
        startDate: shift(TODAY, 5),
        endDate: shift(TODAY, 6),
      },
      {
        name: "pub-ongoing-single-today",
        status: "published",
        publishAt: EARLIER,
        startDate: TODAY,
        endDate: TODAY,
      },
      {
        name: "pub-ongoing-end-today",
        status: "published",
        publishAt: EARLIER,
        startDate: shift(TODAY, -2),
        endDate: TODAY,
      },
      {
        name: "pub-ongoing-start-today",
        status: "published",
        publishAt: EARLIER,
        startDate: TODAY,
        endDate: TOMORROW,
      },
      {
        name: "pub-completed-span",
        status: "published",
        publishAt: EARLIER,
        startDate: shift(TODAY, -2),
        endDate: YESTERDAY,
      },
      {
        name: "pub-completed-single",
        status: "published",
        publishAt: EARLIER,
        startDate: YESTERDAY,
        endDate: YESTERDAY,
      },
    ];
    expect(fixture).toHaveLength(14);

    const byId = new Map<string, SpecRow>();
    for (const row of fixture) {
      const id = await seedEvent(a1, { title: row.name, ...row });
      byId.set(id, row);
    }

    const domainStatus = (r: SpecRow): EventStatus =>
      eventStatus({ status: r.status, publishAt: r.publishAt }, T0);
    const domainLifecycle = (r: SpecRow): EventLifecycle | null =>
      eventLifecycle({ startDate: r.startDate, endDate: r.endDate }, domainStatus(r), TODAY);

    // Every status filter agrees with eventStatus
    for (const status of EVENT_STATUSES) {
      const expected = [...byId.entries()]
        .filter(([, row]) => domainStatus(row) === status)
        .map(([id]) => id)
        .sort();
      expect(expected.length).toBeGreaterThan(0);
      const listed = await repo.list(a1, { timeZone: SYDNEY, status });
      expect(listed.events.map((e) => e.id).sort()).toEqual(expected);
      expect(listed.total).toBe(expected.length);
      const exported = await repo.listForExport(a1, { timeZone: SYDNEY, status });
      expect(exported).toHaveLength(expected.length);
    }

    // Every lifecycle filter agrees with eventLifecycle (drafts excluded)
    for (const lifecycle of EVENT_LIFECYCLES) {
      const expected = [...byId.entries()]
        .filter(([, row]) => domainLifecycle(row) === lifecycle)
        .map(([id]) => id)
        .sort();
      expect(expected.length).toBeGreaterThan(0);
      const listed = await repo.list(a1, { timeZone: SYDNEY, lifecycle });
      expect(listed.events.map((e) => e.id).sort()).toEqual(expected);
      expect(listed.total).toBe(expected.length);
      for (const ev of listed.events) {
        expect(ev.status).not.toBe("draft");
      }
      const exported = await repo.listForExport(a1, { timeZone: SYDNEY, lifecycle });
      expect(exported).toHaveLength(expected.length);
    }

    // Combined status + lifecycle filters
    for (const status of EVENT_STATUSES) {
      for (const lifecycle of EVENT_LIFECYCLES) {
        const expected = [...byId.entries()]
          .filter(([, row]) => domainStatus(row) === status && domainLifecycle(row) === lifecycle)
          .map(([id]) => id)
          .sort();
        const listed = await repo.list(a1, { timeZone: SYDNEY, status, lifecycle });
        expect(listed.events.map((e) => e.id).sort()).toEqual(expected);
        expect(listed.total).toBe(expected.length);
      }
    }

    // Every row in unfiltered list matches domain status and lifecycle
    const all = await repo.list(a1, { timeZone: SYDNEY });
    expect(all.total).toBe(14);
    for (const ev of all.events) {
      const specRow = byId.get(ev.id)!;
      expect(ev.status).toBe(domainStatus(specRow));
      expect(ev.lifecycle).toBe(domainLifecycle(specRow));
    }

    await expect(
      repo.list(a1, { timeZone: SYDNEY, status: "archived" as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.list(a1, { timeZone: SYDNEY, lifecycle: "past" as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pin 42: stats count the whole community with a filter set and Upcoming is not capped at 5", async () => {
    for (let i = 0; i < 12; i += 1) {
      await seedEvent(a1, {
        title: `Upcoming ${i}`,
        categories: i === 0 ? ["Target"] : ["Other"],
        startDate: TOMORROW,
        endDate: TOMORROW,
        status: "published",
        publishAt: i % 4 === 0 ? LATER : EARLIER,
      });
    }
    await seedEvent(a1, { title: "Draft 1", status: "draft", categories: [] });
    await seedEvent(a1, { title: "Draft 2", status: "draft", categories: [] });
    await seedEvent(a1, {
      title: "Ongoing 1",
      startDate: TODAY,
      endDate: TODAY,
      categories: ["Other"],
    });
    await seedEvent(a1, {
      title: "Completed 1",
      startDate: YESTERDAY,
      endDate: YESTERDAY,
      categories: ["Other"],
    });
    // Foreign scopes must not affect a1 stats
    await seedEvent(a2, { title: "A2 Upcoming", startDate: TOMORROW, endDate: TOMORROW });
    await seedEvent(b1, { title: "B1 Upcoming", startDate: TOMORROW, endDate: TOMORROW });

    const filtered = await repo.list(a1, {
      timeZone: SYDNEY,
      category: "Target",
      status: "scheduled",
      lifecycle: "upcoming",
      search: "Upcoming 0",
    });
    expect(filtered.total).toBe(1);
    expect(filtered.stats).toEqual({
      total: 16,
      upcoming: 12,
      draft: 2,
      completed: 1,
    });
    expect((await repo.list(a1, { timeZone: SYDNEY })).stats).toEqual(filtered.stats);
  });

  it("pin 43: order sorts drafts with no date first, then start date, start time, and creation", async () => {
    const draftNoDateOlder = await seedEvent(a1, {
      title: "Draft no date older",
      status: "draft",
      startDate: null,
      endDate: null,
      createdAt: EARLIER,
    });
    const draftNoDateNewer = await seedEvent(a1, {
      title: "Draft no date newer",
      status: "draft",
      startDate: null,
      endDate: null,
      createdAt: T0,
    });
    const futureLateTime = await seedEvent(a1, {
      title: "Future 18:00",
      startDate: shift(TODAY, 3),
      startTime: "18:00",
      endDate: shift(TODAY, 3),
      endTime: "19:00",
      createdAt: EARLIER,
    });
    const futureEarlyTime = await seedEvent(a1, {
      title: "Future 09:00",
      startDate: shift(TODAY, 3),
      startTime: "09:00",
      endDate: shift(TODAY, 3),
      endTime: "10:00",
      createdAt: T0,
    });
    const futureNullTime = await seedEvent(a1, {
      title: "Future null time",
      startDate: shift(TODAY, 3),
      startTime: null,
      endDate: shift(TODAY, 3),
      endTime: null,
      createdAt: T0,
    });
    const tomorrowCreatedLater = await seedEvent(a1, {
      title: "Tomorrow created later",
      startDate: TOMORROW,
      startTime: "10:00",
      endDate: TOMORROW,
      endTime: "11:00",
      createdAt: T0,
    });
    const tomorrowCreatedEarlier = await seedEvent(a1, {
      title: "Tomorrow created earlier",
      startDate: TOMORROW,
      startTime: "10:00",
      endDate: TOMORROW,
      endTime: "11:00",
      createdAt: EARLIER,
    });

    const expectedOrder = [
      draftNoDateNewer,
      draftNoDateOlder,
      futureLateTime,
      futureEarlyTime,
      futureNullTime,
      tomorrowCreatedLater,
      tomorrowCreatedEarlier,
    ];
    const listed = await repo.list(a1, { timeZone: SYDNEY });
    expect(listed.events.map((e) => e.id)).toEqual(expectedOrder);
    const exported = await repo.listForExport(a1, { timeZone: SYDNEY });
    expect(exported.map((e) => e.title)).toEqual([
      "Draft no date newer",
      "Draft no date older",
      "Future 18:00",
      "Future 09:00",
      "Future null time",
      "Tomorrow created later",
      "Tomorrow created earlier",
    ]);
  });

  it("listForExport returns all matching rows without paging and refuses more than 5,000 rows", async () => {
    await seedManyEvents(a1, 60);
    const exported = await repo.listForExport(a1, { timeZone: SYDNEY });
    expect(exported).toHaveLength(60);

    expect(EVENT_EXPORT_MAX).toBe(5_000);
    await seedManyEvents(a1, EVENT_EXPORT_MAX - 60 + 1);
    await expect(repo.listForExport(a1, { timeZone: SYDNEY })).rejects.toMatchObject({
      code: "too_many_rows",
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe("views, update, unpublish, duplicate, and locking", () => {
  it("pin 44: views increments only on view in its scope without touching updated_at, while get, list and export count nothing", async () => {
    const created = await repo.create(a1, fields({ title: "Viewed" }), actorA);
    const otherComm = await seedEvent(a2, { title: "A2", views: 4 });
    const otherOrg = await seedEvent(b1, { title: "B1", views: 5 });

    await repo.get(a1, { id: created.id, timeZone: SYDNEY });
    await repo.list(a1, { timeZone: SYDNEY });
    await repo.listForExport(a1, { timeZone: SYDNEY });
    expect((await rawEvent(created.id))?.views).toBe(0);

    tick();
    expect((await repo.view(a1, { id: created.id, timeZone: SYDNEY })).views).toBe(1);
    expect((await repo.view(a1, { id: created.id, timeZone: SYDNEY })).views).toBe(2);
    const stored = await rawEvent(created.id);
    expect(stored?.views).toBe(2);
    expect(stored?.updated_at).toEqual(T0);

    await expect(repo.view(a1, { id: otherComm, timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(repo.view(a1, { id: otherOrg, timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });

    const unsafe = build(direct);
    await expect(
      unsafe.view(
        { orgId: a1.orgId, communityId: b1.communityId },
        { id: otherOrg, timeZone: SYDNEY },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(unsafe.view(a1, { id: otherComm, timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });

    expect((await rawEvent(otherComm))?.views).toBe(4);
    expect((await rawEvent(otherOrg))?.views).toBe(5);
  });

  it("pin 45: update refuses a stale version and a no-op writes nothing", async () => {
    const created = await repo.create(a1, fields({ title: "Initial" }), actorA);
    const staleVersion = created.updatedAt;
    const beforeNoOp = await rawEvent(created.id);

    tick();
    let calls = 0;
    const unchanged = await repo.update(a1, updateOf(created), {
      onCommitting: () => {
        calls += 1;
        return Promise.resolve();
      },
    });
    expect(unchanged.updatedAt).toEqual(T0);
    expect(calls).toBe(0);
    expect(await rawEvent(created.id)).toEqual(beforeNoOp);

    tick();
    const saved = await repo.update(a1, updateOf(created, { title: "Updated" }));
    expect(saved.title).toBe("Updated");
    expect(saved.updatedAt).toEqual(clock);

    const afterSave = await rawEvent(created.id);
    await expect(
      repo.update(a1, {
        ...updateOf(saved, { title: "Stale write" }),
        expectedUpdatedAt: staleVersion,
      }),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await rawEvent(created.id)).toEqual(afterSave);
  });

  async function competingEventUpdate(id: string): Promise<string> {
    try {
      await probe.begin(async (t) => {
        await t`set local lock_timeout = '200ms'`;
        await t`update app.events set title = 'Competing' where id = ${id}::uuid`;
      });
      return "updated";
    } catch (error) {
      return (error as { code?: string }).code ?? "unknown";
    }
  }

  it("pin 46: update holds a row lock for the whole read, check and write", async () => {
    const created = await repo.create(a1, fields({ title: "Locked" }), actorA);
    tick();
    let outcome = "never ran";
    const updated = await repo.update(a1, updateOf(created, { title: "Mine" }), {
      afterRead: async () => {
        outcome = await competingEventUpdate(created.id);
      },
    });
    expect(outcome).toBe("55P03");
    expect(updated.title).toBe("Mine");
    expect((await rawEvent(created.id))?.title).toBe("Mine");
  });

  it("pin 47: unpublish holds a row lock for the whole read, check and write", async () => {
    const created = await repo.create(a1, fields({ title: "Locked" }), actorA);
    tick();
    let outcome = "never ran";
    const unpublished = await repo.unpublish(
      a1,
      { id: created.id, expectedUpdatedAt: created.updatedAt, timeZone: SYDNEY },
      {
        afterRead: async () => {
          outcome = await competingEventUpdate(created.id);
        },
      },
    );
    expect(outcome).toBe("55P03");
    expect(unpublished.status).toBe("draft");
    expect((await rawEvent(created.id))?.title).toBe("Locked");
  });

  it("pin 53: update refuses setting capacity below the seats already taken", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const p3 = await seedPerson(a1);
    const ev = await repo.create(a1, fields({ capacity: 5 }), actorA);
    await repo.addRsvp(a1, { eventId: ev.id, personId: p1, status: "attending" }, actorA);
    await repo.addRsvp(a1, { eventId: ev.id, personId: p2, status: "maybe" }, actorA);
    // Declined does not count as a seat taken
    await repo.addRsvp(a1, { eventId: ev.id, personId: p3, status: "declined" }, actorA);

    tick();
    const raised = await repo.update(a1, updateOf(ev, { capacity: 10 }));
    expect(raised.capacity).toBe(10);
    expect(raised.seatsTaken).toBe(2);
    expect(raised.rsvpTotal).toBe(3);

    const beforeFail = await rawEvent(ev.id);
    await expect(repo.update(a1, updateOf(raised, { capacity: 1 }))).rejects.toMatchObject({
      code: "capacity_below_seats",
    });
    expect(await rawEvent(ev.id)).toEqual(beforeFail);

    tick();
    const exact = await repo.update(a1, updateOf(raised, { capacity: 2 }));
    expect(exact.capacity).toBe(2);
  });

  it("pin 65: unpublish returns a published or scheduled event to draft, keeps RSVPs, and checks expectedUpdatedAt", async () => {
    const p1 = await seedPerson(a1);
    const pub = await repo.create(a1, fields({ title: "Live", action: "publish" }), actorA);
    const rsvp = await repo.addRsvp(
      a1,
      { eventId: pub.id, personId: p1, status: "attending" },
      actorA,
    );
    const staleVersion = pub.updatedAt;

    tick();
    const renamed = await repo.update(a1, updateOf(pub, { title: "Live 2" }));
    await expect(
      repo.unpublish(a1, { id: pub.id, expectedUpdatedAt: staleVersion, timeZone: SYDNEY }),
    ).rejects.toMatchObject({ code: "stale" });
    expect((await rawEvent(pub.id))?.status).toBe("published");

    tick();
    const draft = await repo.unpublish(a1, {
      id: pub.id,
      expectedUpdatedAt: renamed.updatedAt,
      timeZone: SYDNEY,
    });
    expect(draft.status).toBe("draft");
    expect(draft.publishAt).toBeNull();
    expect(draft.lifecycle).toBeNull();
    expect(draft.seatsTaken).toBe(1);
    expect(draft.rsvpTotal).toBe(1);
    expect(await rawRsvp(rsvp.id)).toBeDefined();

    // Also works on a scheduled event
    const sched = await repo.create(
      a1,
      fields({ title: "Sched", action: "publish", publishAt: LATER }),
      actorA,
    );
    tick();
    const schedDraft = await repo.unpublish(a1, {
      id: sched.id,
      expectedUpdatedAt: sched.updatedAt,
      timeZone: SYDNEY,
    });
    expect(schedDraft.status).toBe("draft");
    expect(schedDraft.publishAt).toBeNull();
  });

  it("duplicate produces a draft with truncated title, views 0, actor as author, and no RSVPs", async () => {
    const p1 = await seedPerson(a1);
    const source = await repo.create(
      a1,
      fields({
        title: "A".repeat(EVENT_TITLE_MAX),
        action: "publish",
        publishAt: LATER,
      }),
      actorA,
    );
    await repo.view(a1, { id: source.id, timeZone: SYDNEY });
    await repo.addRsvp(a1, { eventId: source.id, personId: p1, status: "attending" }, actorA);

    tick();
    const copy = await repo.duplicate(a1, { id: source.id, timeZone: SYDNEY }, actorB);
    expect(copy.id).not.toBe(source.id);
    expect(copy.title).toBe(`${"A".repeat(248)} (Copy)`);
    expect(copy.status).toBe("draft");
    expect(copy.lifecycle).toBeNull();
    expect(copy.publishAt).toBeNull();
    expect(copy.views).toBe(0);
    expect(copy.seatsTaken).toBe(0);
    expect(copy.rsvpTotal).toBe(0);
    expect(copy.authorUserId).toBe(ACTOR_B);
    expect(copy.createdAt).toEqual(clock);
    expect(copy.updatedAt).toEqual(clock);

    expect((await rawEvent(source.id))?.views).toBe(1);
    expect(
      (await repo.listRsvps(a1, { eventId: copy.id, timeZone: SYDNEY, actorUserId: ACTOR_B }))
        .total,
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe("RSVPs: capacity, locking, duplicates, limit, contacts, report, and delete", () => {
  it("pin 48: a full event refuses seat-taking RSVPs, accepts Declined, and unlimited capacity never fills", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const p3 = await seedPerson(a1);
    const p4 = await seedPerson(a1);

    const capped = await repo.create(a1, fields({ capacity: 2 }), actorA);
    const r1 = await repo.addRsvp(
      a1,
      { eventId: capped.id, personId: p1, status: "attending" },
      actorA,
    );
    await repo.addRsvp(a1, { eventId: capped.id, personId: p2, status: "attending" }, actorA);

    for (const status of ["attending", "maybe", "pending"] as const) {
      await expect(
        repo.addRsvp(a1, { eventId: capped.id, personId: p3, status }, actorA),
      ).rejects.toMatchObject({ code: "full" });
    }

    // Declined does not take a seat
    const declined = await repo.addRsvp(
      a1,
      { eventId: capped.id, personId: p3, status: "declined" },
      actorA,
    );
    expect(declined.status).toBe("declined");

    // Deleting a seat-taking RSVP frees a seat
    await repo.deleteRsvp(a1, { eventId: capped.id, rsvpId: r1.id, actorUserId: ACTOR_A });
    const added = await repo.addRsvp(
      a1,
      { eventId: capped.id, personId: p4, status: "attending" },
      actorA,
    );
    expect(added.status).toBe("attending");

    // Null capacity never fills
    const unlimited = await repo.create(a1, fields({ capacity: null }), actorA);
    await repo.addRsvp(a1, { eventId: unlimited.id, personId: p1, status: "attending" }, actorA);
    await repo.addRsvp(a1, { eventId: unlimited.id, personId: p2, status: "maybe" }, actorA);
    await repo.addRsvp(a1, { eventId: unlimited.id, personId: p3, status: "pending" }, actorA);
    expect((await repo.get(a1, { id: unlimited.id, timeZone: SYDNEY })).seatsTaken).toBe(3);
  });

  it("pin 49: addRsvp holds a row lock on the event for the whole count-and-insert", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const ev = await repo.create(a1, fields({ capacity: 1 }), actorA);

    let competingOutcome = "never ran";
    const added = await repo.addRsvp(
      a1,
      { eventId: ev.id, personId: p1, status: "attending" },
      actorA,
      {
        afterRead: async () => {
          try {
            await probe.begin(async (t) => {
              await t`set local lock_timeout = '200ms'`;
              await t`
                insert into app.event_rsvps (
                  org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
                ) values (
                  ${a1.orgId}::uuid, ${a1.communityId}::uuid, ${newId()}::uuid,
                  ${ev.id}::uuid, ${p2}::uuid, 'attending', ${ACTOR_A}::uuid, ${clock}
                )
              `;
            });
            competingOutcome = "inserted";
          } catch (error) {
            competingOutcome = (error as { code?: string }).code ?? "unknown";
          }
        },
      },
    );

    expect(competingOutcome).toBe("55P03");
    expect(added.status).toBe("attending");
    expect((await repo.get(a1, { id: ev.id, timeZone: SYDNEY })).rsvpTotal).toBe(1);
  });

  it("pin 50: one RSVP per contact per event answers duplicate via on conflict do nothing", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const ev1 = await repo.create(a1, fields({ title: "Event 1" }), actorA);
    const ev2 = await repo.create(a1, fields({ title: "Event 2" }), actorA);

    // Sequential duplicate reaches on conflict do nothing
    await repo.addRsvp(a1, { eventId: ev1.id, personId: p1, status: "attending" }, actorA);
    await expect(
      repo.addRsvp(a1, { eventId: ev1.id, personId: p1, status: "maybe" }, actorA),
    ).rejects.toMatchObject({ code: "duplicate" });

    // Same contact on another event and another contact on same event succeed
    await repo.addRsvp(a1, { eventId: ev2.id, personId: p1, status: "attending" }, actorA);
    await repo.addRsvp(a1, { eventId: ev1.id, personId: p2, status: "attending" }, actorA);

    // Interleaved duplicate insert via probe blocks on lock (55P03) while add holds lock, then following add answers duplicate
    const p3 = await seedPerson(a1);
    let hookOutcome = "never ran";
    await repo.addRsvp(a1, { eventId: ev1.id, personId: p3, status: "attending" }, actorA, {
      afterRead: async () => {
        try {
          await probe.begin(async (t) => {
            await t`set local lock_timeout = '200ms'`;
            await t`
                insert into app.event_rsvps (
                  org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
                ) values (
                  ${a1.orgId}::uuid, ${a1.communityId}::uuid, ${newId()}::uuid,
                  ${ev1.id}::uuid, ${p3}::uuid, 'attending', ${ACTOR_A}::uuid, ${clock}
                )
              `;
          });
          hookOutcome = "inserted";
        } catch (error) {
          hookOutcome = (error as { code?: string }).code ?? "unknown";
        }
      },
    });
    expect(hookOutcome).toBe("55P03");
    await expect(
      repo.addRsvp(a1, { eventId: ev1.id, personId: p3, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "duplicate" });

    // A row that appears after the early duplicate check (written here on the add's own
    // transaction) reaches the insert, whose conflict answers duplicate
    const p4 = await seedPerson(a1);
    await expect(
      repo.addRsvp(a1, { eventId: ev1.id, personId: p4, status: "attending" }, actorA, {
        afterRead: async (tx) => {
          await tx`
            insert into app.event_rsvps (
              org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
            ) values (
              ${a1.orgId}::uuid, ${a1.communityId}::uuid, ${newId()}::uuid,
              ${ev1.id}::uuid, ${p4}::uuid, 'attending', ${ACTOR_A}::uuid, ${clock}
            )
          `;
        },
      }),
    ).rejects.toMatchObject({ code: "duplicate" });
  });

  it("pin mfix-1: re-adding a contact answers duplicate on a full event and at the RSVP limit", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const codeOf = (attempt: Promise<unknown>): Promise<string> =>
      attempt.then(
        () => "added",
        (error: unknown) => (error as { code?: string }).code ?? "unknown",
      );

    // Full event: the contact already holds the only seat
    const full = await repo.create(a1, fields({ capacity: 1 }), actorA);
    const onFull = { eventId: full.id, personId: p1, status: "attending" } as const;
    await repo.addRsvp(a1, onFull, actorA);

    // At the RSVP limit, with a small limit through the repository dependency
    const limited = createEventsRepository({
      sql: app,
      people: fakePeople,
      now: () => clock,
      logger: { log: (event) => logs.push(event) },
      rsvpLimit: 1,
    });
    const open = await limited.create(a1, fields({ capacity: null }), actorA);
    const onOpen = { eventId: open.id, personId: p1, status: "attending" } as const;
    await limited.addRsvp(a1, onOpen, actorA);

    expect([
      await codeOf(repo.addRsvp(a1, onFull, actorA)),
      await codeOf(limited.addRsvp(a1, onOpen, actorA)),
    ]).toEqual(["duplicate", "duplicate"]);

    // A contact with no RSVP is still told why they cannot be added
    expect([
      await codeOf(repo.addRsvp(a1, { ...onFull, personId: p2 }, actorA)),
      await codeOf(limited.addRsvp(a1, { ...onOpen, personId: p2 }, actorA)),
    ]).toEqual(["full", "limit"]);
  });

  it("pin 51: addRsvp enforces the 5,000 RSVP limit per event and accepts after a delete", async () => {
    expect(RSVP_LIMIT).toBe(5_000);
    const ev = await seedEvent(a1, { title: "Huge Event", capacity: null });
    await seedManyRsvps(a1, ev, RSVP_LIMIT);
    const extra = await seedPerson(a1, { name: "Extra Contact" });

    await expect(
      repo.addRsvp(a1, { eventId: ev, personId: extra, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "limit" });

    const page = await repo.listRsvps(a1, { eventId: ev, timeZone: SYDNEY, actorUserId: ACTOR_A });
    const victimId = page.rsvps[0]!.id;
    await repo.deleteRsvp(a1, { eventId: ev, rsvpId: victimId, actorUserId: ACTOR_A });

    const added = await repo.addRsvp(
      a1,
      { eventId: ev, personId: extra, status: "attending" },
      actorA,
    );
    expect(added.name).toBe("Extra Contact");
  }, 60_000);

  it("pin 52: addRsvp refuses a draft event with not_open and accepts a scheduled event", async () => {
    const p1 = await seedPerson(a1);
    const draft = await repo.create(a1, fields({ title: "Draft", action: "draft" }), actorA);
    await expect(
      repo.addRsvp(a1, { eventId: draft.id, personId: p1, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "not_open" });

    const scheduled = await repo.create(
      a1,
      fields({ title: "Scheduled", action: "publish", publishAt: LATER }),
      actorA,
    );
    expect(scheduled.status).toBe("scheduled");
    const added = await repo.addRsvp(
      a1,
      { eventId: scheduled.id, personId: p1, status: "attending" },
      actorA,
    );
    expect(added.status).toBe("attending");
  });

  it("pin 54: delete hides the event and keeps its RSVPs; Delete now removes both and leaves other events untouched", async () => {
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const ev1 = await repo.create(a1, fields({ title: "To Delete" }), actorA);
    const ev2 = await repo.create(a1, fields({ title: "Keep" }), actorA);

    const r1 = await repo.addRsvp(
      a1,
      { eventId: ev1.id, personId: p1, status: "attending" },
      actorA,
    );
    const r2 = await repo.addRsvp(a1, { eventId: ev1.id, personId: p2, status: "maybe" }, actorA);
    const rKeep = await repo.addRsvp(
      a1,
      { eventId: ev2.id, personId: p1, status: "attending" },
      actorA,
    );

    expect(await repo.delete(a1, { id: ev1.id, actorUserId: ACTOR_A })).toEqual({ deleted: 1 });
    const deletedBy = async (id: string) =>
      (await direct`select deleted_by::text as by from app.events where id = ${id}::uuid`)[0]?.by;
    expect(await deletedBy(ev1.id)).toBe(ACTOR_A);
    expect(await rawRsvp(r1.id)).toBeDefined();
    await repo.deleteNow(a1, ev1.id);
    expect(await rawEvent(ev1.id)).toBeUndefined();
    expect(await rawRsvp(r1.id)).toBeUndefined();
    expect(await rawRsvp(r2.id)).toBeUndefined();

    expect(await rawEvent(ev2.id)).toBeDefined();
    expect(await deletedBy(ev2.id)).toBeNull();
    expect(await rawRsvp(rKeep.id)).toBeDefined();

    await expect(repo.delete(a1, { id: randomUUID(), actorUserId: ACTOR_A })).rejects.toMatchObject(
      {
        code: "not_found",
      },
    );
  });

  it("pin 55: deleteRsvp is scoped to the event, community and organisation", async () => {
    const p1 = await seedPerson(a1);
    const pA2 = await seedPerson(a2);
    const pB1 = await seedPerson(b1);

    const ev1 = await repo.create(a1, fields({ title: "Event 1" }), actorA);
    const ev2 = await repo.create(a1, fields({ title: "Event 2" }), actorA);
    const evA2 = await repo.create(a2, fields({ title: "A2 Event" }), actorA);
    const evB1 = await repo.create(b1, fields({ title: "B1 Event" }), actorB);

    const r1 = await repo.addRsvp(
      a1,
      { eventId: ev1.id, personId: p1, status: "attending" },
      actorA,
    );
    const r2 = await repo.addRsvp(
      a1,
      { eventId: ev2.id, personId: p1, status: "attending" },
      actorA,
    );
    const rA2 = await repo.addRsvp(
      a2,
      { eventId: evA2.id, personId: pA2, status: "attending" },
      actorA,
    );
    const rB1 = await repo.addRsvp(
      b1,
      { eventId: evB1.id, personId: pB1, status: "attending" },
      actorB,
    );

    // Wrong event in the same community
    await expect(
      repo.deleteRsvp(a1, { eventId: ev1.id, rsvpId: r2.id, actorUserId: ACTOR_A }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await rawRsvp(r2.id)).toBeDefined();

    // Other community and other org
    await expect(
      repo.deleteRsvp(a1, { eventId: evA2.id, rsvpId: rA2.id, actorUserId: ACTOR_A }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      repo.deleteRsvp(a1, { eventId: evB1.id, rsvpId: rB1.id, actorUserId: ACTOR_A }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    // Mismatched pair on RLS-bypassing connection
    const unsafe = build(direct);
    await expect(
      unsafe.deleteRsvp(a1, { eventId: evA2.id, rsvpId: rA2.id, actorUserId: ACTOR_A }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      unsafe.deleteRsvp(
        { orgId: a1.orgId, communityId: b1.communityId },
        { eventId: evB1.id, rsvpId: rB1.id, actorUserId: ACTOR_A },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await rawRsvp(rA2.id)).toBeDefined();
    expect(await rawRsvp(rB1.id)).toBeDefined();

    // Positive control deletes own RSVP
    expect(
      await repo.deleteRsvp(a1, { eventId: ev1.id, rsvpId: r1.id, actorUserId: ACTOR_A }),
    ).toEqual({
      deleted: 1,
      personId: p1,
      source: "staff",
    });
    expect(await rawRsvp(r1.id)).toBeUndefined();
  });

  it("pin 56: minor, hidden and foreign contacts are refused as not_found and a removed contact reads as removed", async () => {
    const ev = await repo.create(a1, fields({ title: "Contacts Check" }), actorA);
    const minorId = await seedPerson(a1, { name: "Ava Testchild, 4", kind: "minor" });
    const hiddenId = await seedPerson(a1, { name: "Hidden Contact", kind: "hidden" });
    const foreignId = await seedPerson(a2, { name: "Foreign Contact", kind: "foreign" });
    const unknownId = randomUUID();

    for (const id of [minorId, hiddenId, foreignId, unknownId]) {
      await expect(
        repo.addRsvp(a1, { eventId: ev.id, personId: id, status: "attending" }, actorA),
      ).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await repo.get(a1, { id: ev.id, timeZone: SYDNEY })).rsvpTotal).toBe(0);
    const logText = JSON.stringify(logs);
    expect(logText).not.toContain("Ava Testchild");

    // Adult added, then removed from the directory (port returns absent)
    const adultId = await seedPerson(a1, {
      name: "Sam Example",
      email: "sam@example.test",
      phone: "0491 570 111",
    });
    await repo.addRsvp(a1, { eventId: ev.id, personId: adultId, status: "attending" }, actorA);
    fakePeople.remove(adultId);

    const listed = await repo.listRsvps(a1, {
      eventId: ev.id,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(listed.stats).toEqual({
      total: 1,
      attending: 1,
      pending: 0,
      maybe: 0,
      declined: 0,
      seatsLeft: 49,
    });
    expect(listed.rsvps).toEqual([
      {
        id: listed.rsvps[0]!.id,
        kind: "removed",
        name: null,
        email: null,
        phone: null,
        status: "attending",
        appliedAt: TODAY,
        source: "staff",
      },
    ]);

    const exported = await repo.listRsvpsForExport(a1, {
      eventId: ev.id,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(exported).toEqual([
      {
        kind: "removed",
        name: null,
        email: null,
        phone: null,
        status: "attending",
        appliedAt: TODAY,
      },
    ]);
  });

  it("pin 57: addRsvp calls adultContacts with lock share", async () => {
    const ev = await repo.create(a1, fields({ title: "Lock Share" }), actorA);
    const adultId = await seedPerson(a1);
    fakePeople.clearCalls();

    await repo.addRsvp(a1, { eventId: ev.id, personId: adultId, status: "attending" }, actorA);

    expect(fakePeople.calls).toHaveLength(1);
    expect(fakePeople.calls[0]).toEqual({
      personIds: [adultId],
      idCount: 1,
      actorUserId: ACTOR_A,
      withDetails: false,
      lock: "share",
    });
  });

  it("pin 58: listRsvps and listRsvpsForExport filter by status, search, and page on the server", async () => {
    const ev = await repo.create(a1, fields({ title: "Report Filter", capacity: 5 }), actorA);
    const p1 = await seedPerson(a1, {
      name: "Alice Brown",
      email: "alice@example.test",
      phone: "0491 570 101",
    });
    const p2 = await seedPerson(a1, {
      name: "Bob Carter",
      email: "BOB.CARTER@example.test",
      phone: "(04) 9157 0202",
    });
    const p3 = await seedPerson(a1, {
      name: "Charlie Removed",
      email: "charlie@example.test",
      phone: "0491 570 303",
    });
    const p4 = await seedPerson(a1, {
      name: "Diana Declined",
      email: "diana@example.test",
      phone: "0491 570 404",
    });

    await repo.addRsvp(a1, { eventId: ev.id, personId: p1, status: "attending" }, actorA);
    tick();
    await repo.addRsvp(a1, { eventId: ev.id, personId: p2, status: "maybe" }, actorA);
    tick();
    await repo.addRsvp(a1, { eventId: ev.id, personId: p3, status: "pending" }, actorA);
    tick();
    await repo.addRsvp(a1, { eventId: ev.id, personId: p4, status: "declined" }, actorA);

    fakePeople.remove(p3);

    // Status filter leaves stats reflecting whole event
    const onlyMaybe = await repo.listRsvps(a1, {
      eventId: ev.id,
      status: "maybe",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(onlyMaybe.stats).toEqual({
      total: 4,
      attending: 1,
      pending: 1,
      maybe: 1,
      declined: 1,
      seatsLeft: 2,
    });
    expect(onlyMaybe.total).toBe(1);
    expect(onlyMaybe.rsvps.map((r) => r.name)).toEqual(["Bob Carter"]);

    // Search by name part, email case-insensitive, phone with spaces
    const byName = await repo.listRsvps(a1, {
      eventId: ev.id,
      search: "lice",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(byName.rsvps.map((r) => r.name)).toEqual(["Alice Brown"]);

    const byEmail = await repo.listRsvps(a1, {
      eventId: ev.id,
      search: "BOB.CARTER@example.test",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(byEmail.rsvps.map((r) => r.name)).toEqual(["Bob Carter"]);

    const byPhone = await repo.listRsvps(a1, {
      eventId: ev.id,
      search: "0491 570 202",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(byPhone.rsvps.map((r) => r.name)).toEqual(["Bob Carter"]);

    // Removed row is excluded by non-empty search
    const missRemoved = await repo.listRsvps(a1, {
      eventId: ev.id,
      search: "Charlie",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(missRemoved.rsvps).toEqual([]);
    expect(missRemoved.total).toBe(0);

    // Export respects status and search filters
    const exported = await repo.listRsvpsForExport(a1, {
      eventId: ev.id,
      status: "declined",
      search: "diana",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(exported.map((r) => r.name)).toEqual(["Diana Declined"]);

    // Paging after search (60 matching rows -> 50, 10)
    const evPaged = await seedEvent(a1, { title: "Search Paging" });
    const ids = await seedManyRsvps(a1, evPaged, 65);
    for (let i = 0; i < 60; i += 1) {
      fakePeople.set({
        id: ids[i]!,
        name: `MatchMember ${i}`,
        email: `match-${i}@example.test`,
        phone: "0491 570 555",
      });
    }
    for (let i = 60; i < 65; i += 1) {
      fakePeople.set({
        id: ids[i]!,
        name: `OtherPerson ${i}`,
        email: `other-${i}@example.test`,
        phone: "0491 570 666",
      });
    }
    const searchP1 = await repo.listRsvps(a1, {
      eventId: evPaged,
      search: "MatchMember",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 1,
    });
    expect(searchP1.total).toBe(60);
    expect(searchP1.rsvps).toHaveLength(50);
    const searchP2 = await repo.listRsvps(a1, {
      eventId: evPaged,
      search: "MatchMember",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 2,
    });
    expect(searchP2.total).toBe(60);
    expect(searchP2.rsvps).toHaveLength(10);

    // Unlimited capacity -> seatsLeft is null; over-capacity clamps seatsLeft to 0
    const unlimited = await repo.create(a1, fields({ capacity: null }), actorA);
    const unlimitedReport = await repo.listRsvps(a1, {
      eventId: unlimited.id,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(unlimitedReport.stats.seatsLeft).toBeNull();

    const overCap = await seedEvent(a1, { title: "Over Capacity", capacity: 1 });
    await seedRsvp(a1, { eventId: overCap, personId: p1, status: "attending" });
    await seedRsvp(a1, { eventId: overCap, personId: p2, status: "attending" });
    const overReport = await repo.listRsvps(a1, {
      eventId: overCap,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(overReport.stats.seatsLeft).toBe(0);
  });

  it("pin 59: addRsvp never asks for details and listRsvps asks only for the ids it needs", async () => {
    const ev = await seedEvent(a1, { title: "Port Call Budget" });
    const p1 = await seedPerson(a1);
    fakePeople.clearCalls();

    const added = await repo.addRsvp(
      a1,
      { eventId: ev, personId: p1, status: "attending" },
      actorA,
    );
    expect(added.email).toBeNull();
    expect(added.phone).toBeNull();
    expect(fakePeople.calls).toHaveLength(1);
    expect(fakePeople.calls[0]?.withDetails).toBe(false);

    // Seed 119 more RSVPs (120 total); without search, listRsvps asks for only 50 ids
    await seedManyRsvps(a1, ev, 119);
    fakePeople.clearCalls();
    const page1 = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
      page: 1,
    });
    expect(page1.rsvps).toHaveLength(50);
    expect(fakePeople.calls).toHaveLength(1);
    expect(fakePeople.calls[0]?.withDetails).toBe(true);
    expect(fakePeople.calls[0]?.idCount).toBe(50);
    expect(fakePeople.calls[0]?.lock).toBeUndefined();

    // With search, asks once for all matching ids
    fakePeople.clearCalls();
    await repo.listRsvps(a1, {
      eventId: ev,
      search: "Contact 1",
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(fakePeople.calls).toHaveLength(1);
    expect(fakePeople.calls[0]?.withDetails).toBe(true);
    expect(fakePeople.calls[0]?.idCount).toBe(120);
  });

  it("pin 67: RSVP list order is created_at desc then id desc", async () => {
    const ev = await seedEvent(a1, { title: "Order Test" });
    const p1 = await seedPerson(a1, { name: "Alpha" });
    const p2 = await seedPerson(a1, { name: "Beta" });
    const p3 = await seedPerson(a1, { name: "Gamma" });

    // Choose deterministic UUIDs where older row has higher UUID than newer row, plus tie-break
    const idLow = "00000000-0000-4000-8000-000000000001";
    const idMid = "00000000-0000-4000-8000-000000000002";
    const idHigh = "00000000-0000-4000-8000-000000000003";

    await seedRsvp(a1, { id: idHigh, eventId: ev, personId: p1, createdAt: EARLIER });
    await seedRsvp(a1, { id: idLow, eventId: ev, personId: p2, createdAt: T0 });
    await seedRsvp(a1, { id: idMid, eventId: ev, personId: p3, createdAt: T0 });

    const listed = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    // T0 tie-broken by id desc (idMid > idLow), then EARLIER (idHigh)
    expect(listed.rsvps.map((r) => r.id)).toEqual([idMid, idLow, idHigh]);

    const exported = await repo.listRsvpsForExport(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    expect(exported.map((r) => r.name)).toEqual(["Gamma", "Beta", "Alpha"]);
  });
});

// ---------------------------------------------------------------------------------------------

describe("hooks, usage, audit names, logs, and time", () => {
  it("pin 60: usage facts are recorded on create, update and duplicate only", async () => {
    const usageEventHook: EventWriteHooks = {
      onCommitting: (tx) => recordEventUsage(tx, clock),
    };
    const noopEventHook: EventWriteHooks = { onCommitting: () => Promise.resolve() };
    const noopRsvpHook: RsvpWriteHooks = { onCommitting: () => Promise.resolve() };
    const noopRsvpDeleteHook: RsvpDeleteHooks = { onCommitting: () => Promise.resolve() };
    const noopEventDeleteHook: EventDeleteHooks = { onCommitting: () => Promise.resolve() };

    const p1 = await seedPerson(a1);
    expect(await usageCount(a1)).toBe(0);

    const created = await inRequest(() => repo.create(a1, fields(), actorA, usageEventHook));
    expect(await usageCount(a1)).toBe(1);

    tick();
    const updated = await inRequest(() =>
      repo.update(a1, updateOf(created, { title: "Edited" }), usageEventHook),
    );
    expect(await usageCount(a1)).toBe(2);

    const copy = await inRequest(() =>
      repo.duplicate(a1, { id: created.id, timeZone: SYDNEY }, actorA, usageEventHook),
    );
    expect(await usageCount(a1)).toBe(3);

    // Operations that do NOT record usage
    await repo.view(a1, { id: updated.id, timeZone: SYDNEY });
    tick();
    await inRequest(() =>
      repo.unpublish(
        a1,
        { id: updated.id, expectedUpdatedAt: updated.updatedAt, timeZone: SYDNEY },
        noopEventHook,
      ),
    );
    const pub = await seedEvent(a1, { title: "For RSVP" });
    const rsvp = await inRequest(() =>
      repo.addRsvp(a1, { eventId: pub, personId: p1, status: "attending" }, actorA, noopRsvpHook),
    );
    await inRequest(() =>
      repo.deleteRsvp(
        a1,
        { eventId: pub, rsvpId: rsvp.id, actorUserId: ACTOR_A },
        noopRsvpDeleteHook,
      ),
    );
    await inRequest(() =>
      repo.delete(a1, { id: copy.id, actorUserId: ACTOR_A }, noopEventDeleteHook),
    );

    expect(await usageCount(a1)).toBe(3);
    expect(await usageCount(b1)).toBe(0);
  });

  it("pin 61: a throwing onCommitting hook rolls back every write", async () => {
    const p1 = await seedPerson(a1);

    // create
    await expect(
      repo.create(a1, fields({ title: "Rolled Back" }), actorA, failingEventHook()),
    ).rejects.toThrow("audit down");
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(0);

    // update
    const ev = await repo.create(a1, fields({ title: "Kept" }), actorA);
    tick();
    await expect(
      repo.update(a1, updateOf(ev, { title: "Never Written" }), failingEventHook()),
    ).rejects.toThrow("audit down");
    expect((await rawEvent(ev.id))?.title).toBe("Kept");

    // unpublish
    await expect(
      repo.unpublish(
        a1,
        { id: ev.id, expectedUpdatedAt: ev.updatedAt, timeZone: SYDNEY },
        failingEventHook(),
      ),
    ).rejects.toThrow("audit down");
    expect((await rawEvent(ev.id))?.status).toBe("published");

    // duplicate
    await expect(
      repo.duplicate(a1, { id: ev.id, timeZone: SYDNEY }, actorA, failingEventHook()),
    ).rejects.toThrow("audit down");
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(1);

    // addRsvp
    await expect(
      repo.addRsvp(
        a1,
        { eventId: ev.id, personId: p1, status: "attending" },
        actorA,
        failingRsvpHook(),
      ),
    ).rejects.toThrow("audit down");
    expect((await repo.get(a1, { id: ev.id, timeZone: SYDNEY })).rsvpTotal).toBe(0);

    // deleteRsvp
    const rsvp = await repo.addRsvp(
      a1,
      { eventId: ev.id, personId: p1, status: "attending" },
      actorA,
    );
    await expect(
      repo.deleteRsvp(
        a1,
        { eventId: ev.id, rsvpId: rsvp.id, actorUserId: ACTOR_A },
        failingRsvpDeleteHook(),
      ),
    ).rejects.toThrow("audit down");
    expect(await rawRsvp(rsvp.id)).toBeDefined();

    // delete event
    await expect(
      repo.delete(a1, { id: ev.id, actorUserId: ACTOR_A }, failingDeleteHook()),
    ).rejects.toThrow("audit down");
    expect(await rawEvent(ev.id)).toBeDefined();
    expect(await rawRsvp(rsvp.id)).toBeDefined();
  });

  it("pin 62: logs carry opaque ids, outcome and errorClass, never a title, name, email, phone or link", async () => {
    const p1 = await seedPerson(a1, {
      name: SENTINEL_NAME,
      email: SENTINEL_EMAIL,
      phone: SENTINEL_PHONE,
    });
    const created = await repo.create(
      a1,
      fields({
        title: SENTINEL_TITLE,
        description: SENTINEL_DESC,
        locationType: "hybrid",
        onlinePlatform: "Zoom",
        meetingLink: SENTINEL_LINK,
        externalTicketingUrl: SENTINEL_LINK,
        videoUrl: SENTINEL_LINK,
      }),
      actorA,
    );
    tick();
    await repo.update(a1, updateOf(created, { title: `${SENTINEL_TITLE}-2` }));
    await repo
      .update(a1, { ...updateOf(created, { title: "Stale" }), expectedUpdatedAt: EARLIER })
      .catch(() => undefined);
    await repo
      .create(a1, fields({ title: "x".repeat(260) + SENTINEL_TITLE }), actorA)
      .catch(() => undefined);
    await repo
      .create(a1, fields({ title: SENTINEL_TITLE }), actorA, {
        onCommitting: () =>
          Promise.reject(new Error(`audit down ${SENTINEL_TITLE} ${SENTINEL_NAME}`)),
      })
      .catch(() => undefined);

    const current = await repo.get(a1, { id: created.id, timeZone: SYDNEY });
    const rsvp = await repo.addRsvp(
      a1,
      { eventId: current.id, personId: p1, status: "attending" },
      actorA,
    );
    await repo
      .addRsvp(a1, { eventId: current.id, personId: p1, status: "attending" }, actorA)
      .catch(() => undefined);
    await repo.list(a1, { timeZone: SYDNEY, search: SENTINEL_TITLE });
    await repo.listRsvps(a1, {
      eventId: current.id,
      search: SENTINEL_NAME,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    await repo.listRsvpsForExport(a1, {
      eventId: current.id,
      search: SENTINEL_EMAIL,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    await repo.deleteRsvp(a1, { eventId: current.id, rsvpId: rsvp.id, actorUserId: ACTOR_A });
    await repo.unpublish(a1, {
      id: current.id,
      expectedUpdatedAt: current.updatedAt,
      timeZone: SYDNEY,
    });
    await repo.duplicate(a1, { id: current.id, timeZone: SYDNEY }, actorA);
    await repo.delete(a1, { id: current.id, actorUserId: ACTOR_A });
    await repo.get(a1, { id: randomUUID(), timeZone: SYDNEY }).catch(() => undefined);

    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(logs);
    expect(text).not.toContain("SENTINEL");
    expect(text).not.toContain("sentinel");
    expect(text).not.toContain("0491 570 999");
    expect(text).not.toContain("audit down");
    expect(logs.some((l) => l.outcome === "ok" && l.eventId === created.id)).toBe(true);
    expect(logs.some((l) => l.errorClass === "EventsError")).toBe(true);
    expect(logs.some((l) => l.errorClass === "Error")).toBe(true);
    for (const entry of logs) {
      expect(
        Object.keys(entry).every((k) =>
          ["event", "eventId", "rsvpId", "outcome", "errorClass", "count"].includes(k),
        ),
      ).toBe(true);
    }

    // A logger that throws never breaks an operation
    const noisy = createEventsRepository({
      sql: app,
      people: fakePeople,
      now: () => clock,
      logger: {
        log: () => {
          throw new Error("logger down");
        },
      },
    });
    const ok = await noisy.create(a1, fields({ title: "Survives noisy logger" }), actorA);
    expect(ok.title).toBe("Survives noisy logger");
  });

  it("pin 63: moving the injected clock turns scheduled into published with no database write", async () => {
    const created = await repo.create(
      a1,
      fields({ title: "Scheduled Event", action: "publish", publishAt: LATER }),
      actorA,
    );
    const beforeRaw = await rawEvent(created.id);
    expect(created.status).toBe("scheduled");

    clock = new Date(LATER.getTime() + 1);
    const got = await repo.get(a1, { id: created.id, timeZone: SYDNEY });
    const listed = await repo.list(a1, { timeZone: SYDNEY, status: "published" });
    const exported = await repo.listForExport(a1, { timeZone: SYDNEY, status: "published" });

    expect(got.status).toBe("published");
    expect(listed.events.map((e) => e.id)).toEqual([created.id]);
    expect(exported.map((e) => e.status)).toEqual(["published"]);
    expect(await rawEvent(created.id)).toEqual(beforeRaw);
  });

  it("pin 64: dates use the injected clock and the requested timeZone across two zones", async () => {
    expect(TODAY).toBe("2026-06-11");
    expect(LOS_ANGELES_TODAY).toBe("2026-06-10");

    // Starts on 2026-06-11 (Sydney's today, Los Angeles's tomorrow)
    const startsSydney = await seedEvent(a1, {
      title: "Starts Sydney Day",
      startDate: TODAY,
      endDate: TODAY,
      publishAt: EARLIER,
    });
    // Ends on 2026-06-10 (Sydney's yesterday, Los Angeles's today)
    const endsLa = await seedEvent(a1, {
      title: "Ends LA Day",
      startDate: LOS_ANGELES_TODAY,
      endDate: LOS_ANGELES_TODAY,
      publishAt: EARLIER,
    });

    const sydneyList = await repo.list(a1, { timeZone: SYDNEY });
    expect(sydneyList.events.find((e) => e.id === startsSydney)?.lifecycle).toBe("ongoing");
    expect(sydneyList.events.find((e) => e.id === endsLa)?.lifecycle).toBe("completed");
    expect(sydneyList.stats).toEqual({ total: 2, upcoming: 0, draft: 0, completed: 1 });

    const laList = await repo.list(a1, { timeZone: LOS_ANGELES });
    expect(laList.events.find((e) => e.id === startsSydney)?.lifecycle).toBe("upcoming");
    expect(laList.events.find((e) => e.id === endsLa)?.lifecycle).toBe("ongoing");
    expect(laList.stats).toEqual({ total: 2, upcoming: 1, draft: 0, completed: 0 });

    expect(
      (await repo.list(a1, { timeZone: LOS_ANGELES, lifecycle: "upcoming" })).events.map(
        (e) => e.id,
      ),
    ).toEqual([startsSydney]);
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, lifecycle: "completed" })).events.map((e) => e.id),
    ).toEqual([endsLa]);

    await expect(repo.list(a1, { timeZone: "Mars/Olympus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("pin 66: appliedAt formats RSVP created_at in the viewer's timeZone", async () => {
    // At T0 = 2026-06-10T16:00:00.000Z: Sydney is 2026-06-11, Los Angeles is 2026-06-10
    const ev = await repo.create(a1, fields({ title: "Zone Applied" }), actorA);
    const p1 = await seedPerson(a1, { name: "Zone Contact" });
    await repo.addRsvp(a1, { eventId: ev.id, personId: p1, status: "attending" }, actorA);

    const sydneyReport = await repo.listRsvps(a1, {
      eventId: ev.id,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    const laReport = await repo.listRsvps(a1, {
      eventId: ev.id,
      timeZone: LOS_ANGELES,
      actorUserId: ACTOR_A,
    });
    expect(sydneyReport.rsvps[0]?.appliedAt).toBe("2026-06-11");
    expect(laReport.rsvps[0]?.appliedAt).toBe("2026-06-10");

    const sydneyExport = await repo.listRsvpsForExport(a1, {
      eventId: ev.id,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    const laExport = await repo.listRsvpsForExport(a1, {
      eventId: ev.id,
      timeZone: LOS_ANGELES,
      actorUserId: ACTOR_A,
    });
    expect(sydneyExport[0]?.appliedAt).toBe("2026-06-11");
    expect(laExport[0]?.appliedAt).toBe("2026-06-10");
  });

  it("registers all nine audit actions and purposes and exposes expected public exports", () => {
    expect(engagementPublic.EventsError).toBe(EventsError);
    const names = [
      "engagement.event.saved",
      "engagement.event.unpublished",
      "engagement.event.duplicated",
      "engagement.event.deleted",
      "engagement.event.rsvp_added",
      "engagement.event.rsvp_deleted",
      "engagement.event.rsvps_listed",
      "engagement.event.rsvps_exported",
      "engagement.event.pictures_confirmed",
    ];
    for (const name of names) {
      expect(name.split(".")).toHaveLength(3);
      expect(isAuditAction(name), name).toBe(true);
      expect(isAuditPurpose(name), name).toBe(true);
    }
    expect(engagementPublic.EVENT_TITLE_MAX).toBe(255);
    expect(engagementPublic.RSVP_STATUSES).toEqual(RSVP_STATUSES);
    expect(engagementPublic.PUBLIC_EVENT_COLUMNS.length).toBe(19);
    expect(engagementPublic.PUBLIC_EVENT_STRUCTURAL_COLUMNS).toEqual([
      "id",
      "status",
      "publish_at",
    ]);
    expect(engagementPublic.PUBLIC_EVENT_DERIVED).toEqual(["id"]);
    expect(typeof engagementPublic.toPublicEvents).toBe("function");
    expect(typeof engagementPublic.createEventsRepository).toBe("function");
    expect(typeof engagementPublic.recordEventUsage).toBe("function");
  });
});

// ---------------------------------------------------------------------------------------------

describe("readPublic: the engagement.events collection", () => {
  const MINOR = "Ava Testchild, 4";

  async function plantEvent(orgId: string, communityId: string, title: string): Promise<string> {
    const id = newId();
    await direct`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, status, publish_at, views,
        author_user_id, created_at, updated_at
      ) values (
        ${orgId}::uuid, ${communityId}::uuid, ${id}::uuid, ${title}, 'Planted event.',
        array['Community']::text[], array[]::text[],
        ${TODAY}::date, '10:00'::time, ${TODAY}::date, '12:00'::time,
        'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
        'published', ${EARLIER}, 0, ${ACTOR_A}::uuid, ${clock}, ${clock}
      )
    `;
    return id;
  }

  async function seedCommunity(
    scope: Scope,
    label: string,
    withExcluded: boolean,
  ): Promise<{ physical: string; online: string; hybrid: string }> {
    const physical = await seedEvent(scope, {
      title: `${label} Physical`,
      description: "Physical event.",
      categories: ["Community"],
      tags: ["outdoor"],
      startDate: TODAY,
      startTime: "11:30",
      endDate: TODAY,
      endTime: "14:30",
      locationType: "physical",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      capacity: 50,
      requireRsvp: true,
      externalTicketingUrl: "https://example.org/tickets",
      videoUrl: "https://example.org/video",
      publishAt: EARLIER,
      views: 9,
    });
    const online = await seedEvent(scope, {
      title: `${label} Online`,
      description: "Online event.",
      categories: ["Study"],
      tags: [],
      startDate: TOMORROW,
      startTime: "18:30",
      endDate: TOMORROW,
      endTime: "19:30",
      locationType: "online",
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/zoom",
      capacity: null,
      requireRsvp: false,
      publishAt: EARLIER,
    });
    const hybrid = await seedEvent(scope, {
      title: `${label} Hybrid`,
      description: "Hybrid event.",
      categories: ["Governance"],
      tags: ["members"],
      startDate: shift(TODAY, 2),
      startTime: "19:00",
      endDate: shift(TODAY, 2),
      endTime: "21:00",
      locationType: "hybrid",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      onlinePlatform: "Microsoft Teams",
      meetingLink: "https://example.org/teams",
      capacity: 120,
      requireRsvp: true,
      publishAt: EARLIER,
    });
    if (withExcluded) {
      await seedEvent(scope, {
        title: `Baptism of ${MINOR} (draft)`,
        status: "draft",
        publishAt: null,
      });
      await seedEvent(scope, {
        title: `Baptism of ${MINOR} (scheduled)`,
        status: "published",
        publishAt: LATER,
        startDate: TODAY,
        endDate: TODAY,
      });
      await seedEvent(scope, {
        title: `Baptism of ${MINOR} (completed)`,
        status: "published",
        publishAt: EARLIER,
        startDate: shift(TODAY, -4),
        endDate: YESTERDAY,
      });
    }
    return { physical, online, hybrid };
  }

  it("returns only live events of the scope in order without RSVPs, contacts, minors, internal fields or image keys", async () => {
    const own = await seedCommunity(a1, "A1", true);
    await seedCommunity(a2, "A2", true);
    await seedCommunity(b1, "B1", true);

    const sam = await seedPerson(a1, { name: "Sam Example" });
    await seedRsvp(a1, { eventId: own.physical, personId: sam, status: "attending" });

    const items = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(items.map((i) => i.id)).toEqual([own.physical, own.online, own.hybrid]);
    expect(items[0]).toEqual({
      id: own.physical,
      title: "A1 Physical",
      description: "Physical event.",
      categories: ["Community"],
      tags: ["outdoor"],
      startDate: TODAY,
      startTime: "11:30",
      endDate: TODAY,
      endTime: "14:30",
      locationType: "physical",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      capacity: 50,
      requireRsvp: true,
      externalTicketingUrl: "https://example.org/tickets",
      videoUrl: "https://example.org/video",
    });
    expect(items[1]).toEqual({
      id: own.online,
      title: "A1 Online",
      description: "Online event.",
      categories: ["Study"],
      tags: [],
      startDate: TOMORROW,
      startTime: "18:30",
      endDate: TOMORROW,
      endTime: "19:30",
      locationType: "online",
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/zoom",
      requireRsvp: false,
    });
    expect(items[2]).toEqual({
      id: own.hybrid,
      title: "A1 Hybrid",
      description: "Hybrid event.",
      categories: ["Governance"],
      tags: ["members"],
      startDate: shift(TODAY, 2),
      startTime: "19:00",
      endDate: shift(TODAY, 2),
      endTime: "21:00",
      locationType: "hybrid",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      onlinePlatform: "Microsoft Teams",
      meetingLink: "https://example.org/teams",
      capacity: 120,
      requireRsvp: true,
    });

    for (const item of items) {
      for (const key of Object.keys(item)) {
        expect(key).not.toMatch(/image|banner|gallery|photo/i);
      }
    }

    const text = JSON.stringify(items);
    expect(text).not.toContain("Ava");
    expect(text).not.toContain("Testchild");
    expect(text).not.toContain("Baptism");
    expect(text).not.toContain("Sam");
    expect(text).not.toContain("Example");
    expect(text).not.toContain("views");
    expect(text).not.toContain("author");
    expect(text).not.toContain("status");
    expect(text).not.toContain("publishAt");
    expect(text).not.toContain("seats");
    expect(text).not.toContain("rsvpTotal");
    expect(text).not.toContain(ACTOR_A);
    expect(text).not.toContain(a1.orgId);
    expect(text).not.toContain(a1.communityId);
    expect(text).not.toContain(sam);

    expect((await repo.readPublic(a2, { timeZone: SYDNEY })).map((i) => i.title)).toEqual([
      "A2 Physical",
      "A2 Online",
      "A2 Hybrid",
    ]);
    expect((await repo.readPublic(b1, { timeZone: SYDNEY })).map((i) => i.title)).toEqual([
      "B1 Physical",
      "B1 Online",
      "B1 Hybrid",
    ]);
  });

  it("enforces draft, scheduled, completed and inclusive date boundaries in SQL", async () => {
    const keep = await seedEvent(a1, {
      title: "Live",
      publishAt: EARLIER,
      startDate: TODAY,
      endDate: TODAY,
    });
    await seedEvent(a1, { title: "Draft", status: "draft" });
    await seedEvent(a1, {
      title: "Scheduled 1ms",
      publishAt: ONE_MS_AFTER,
      startDate: TODAY,
      endDate: TODAY,
    });
    await seedEvent(a1, {
      title: "Completed",
      publishAt: EARLIER,
      startDate: shift(TODAY, -3),
      endDate: YESTERDAY,
    });
    const publishAtNow = await seedEvent(a1, {
      title: "Publish at now",
      publishAt: clock,
      startDate: TODAY,
      endDate: TODAY,
    });
    const endsToday = await seedEvent(a1, {
      title: "Ends today",
      publishAt: EARLIER,
      startDate: shift(TODAY, -2),
      endDate: TODAY,
    });
    const startsTomorrow = await seedEvent(a1, {
      title: "Starts tomorrow",
      publishAt: EARLIER,
      startDate: TOMORROW,
      endDate: TOMORROW,
    });

    const items = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(items.map((i) => i.id))).toEqual(
      new Set([keep, publishAtNow, endsToday, startsTomorrow]),
    );
  });

  it("pin 77: readPublic is scoped to one community of one organisation, even on a connection bypassing RLS", async () => {
    const own = await seedEvent(a1, {
      title: "Own",
      publishAt: EARLIER,
      startDate: TODAY,
      endDate: TODAY,
    });
    const sameOrgOtherCommunity = await seedEvent(a2, {
      title: "Other community",
      publishAt: EARLIER,
      startDate: TODAY,
      endDate: TODAY,
    });
    const otherOrg = await seedEvent(b1, {
      title: "Other organisation",
      publishAt: EARLIER,
      startDate: TODAY,
      endDate: TODAY,
    });
    const wrongOrgRightCommunity = await plantEvent(b1.orgId, a1.communityId, "Wrong organisation");
    const rightOrgOtherCommunity = await plantEvent(a1.orgId, b1.communityId, "Wrong community");

    for (const sql of [app, direct]) {
      const reader = build(sql);
      // Positive control: the same call reaches its own row.
      const items = await reader.readPublic(a1, { timeZone: SYDNEY });
      expect(items.map((i) => i.id)).toEqual([own]);
      expect((await reader.readPublic(a2, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
        sameOrgOtherCommunity,
      ]);
      expect((await reader.readPublic(b1, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
        otherOrg,
      ]);
    }

    const bypassing = build(direct);
    expect(
      (
        await bypassing.readPublic(
          { orgId: a1.orgId, communityId: b1.communityId },
          { timeZone: SYDNEY },
        )
      ).map((i) => i.id),
    ).toEqual([rightOrgOtherCommunity]);
    expect(
      (
        await bypassing.readPublic(
          { orgId: b1.orgId, communityId: a1.communityId },
          { timeZone: SYDNEY },
        )
      ).map((i) => i.id),
    ).toEqual([wrongOrgRightCommunity]);
    expect((await bypassing.readPublic(a1, { timeZone: SYDNEY })).map((i) => i.id)).not.toContain(
      wrongOrgRightCommunity,
    );
  });

  it("moving the injected clock one day drops completed events and surfaces scheduled ones with no write", async () => {
    const stays = await seedEvent(a1, {
      title: "Stays",
      publishAt: EARLIER,
      startDate: TOMORROW,
      endDate: shift(TODAY, 3),
    });
    const endsToday = await seedEvent(a1, {
      title: "Ends today",
      publishAt: EARLIER,
      startDate: TODAY,
      endDate: TODAY,
    });
    const tomorrowInstant = new Date(T0.getTime() + 24 * 60 * 60 * 1000);
    const scheduledTomorrow = await seedEvent(a1, {
      title: "Scheduled tomorrow",
      publishAt: tomorrowInstant,
      startDate: TOMORROW,
      endDate: TOMORROW,
    });
    const before = await snapshot();

    const first = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(first.map((i) => i.id))).toEqual(new Set([stays, endsToday]));

    tick(24 * 60 * 60 * 1000);
    const second = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(second.map((i) => i.id))).toEqual(new Set([stays, scheduledTomorrow]));
    expect(await snapshot()).toBe(before);
  });

  it("pin 78: readPublic defaults to Australia/Sydney and honours a given timeZone", async () => {
    // At T0 = 2026-06-10T16:00:00.000Z: Sydney is 2026-06-11, UTC and Los Angeles are 2026-06-10.
    expect(TODAY).toBe("2026-06-11");
    expect(LOS_ANGELES_TODAY).toBe("2026-06-10");
    expect(todayInZone(clock, "UTC")).toBe("2026-06-10");

    const endsOnLaDay = await seedEvent(a1, {
      title: "Ends LA Day",
      startDate: LOS_ANGELES_TODAY,
      endDate: LOS_ANGELES_TODAY,
      publishAt: EARLIER,
    });
    const onSydneyDay = await seedEvent(a1, {
      title: "Ends Sydney Day",
      startDate: TODAY,
      endDate: TODAY,
      publishAt: EARLIER,
    });
    const before = await snapshot();

    // Default is Australia/Sydney: the event ending 2026-06-10 is already completed.
    expect((await repo.readPublic(a1)).map((i) => i.id)).toEqual([onSydneyDay]);
    expect((await repo.readPublic(a1, {})).map((i) => i.id)).toEqual([onSydneyDay]);
    expect((await repo.readPublic(a1, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
      onSydneyDay,
    ]);

    // In Los Angeles and UTC at the exact same instant, both are still live.
    expect((await repo.readPublic(a1, { timeZone: LOS_ANGELES })).map((i) => i.id)).toEqual([
      endsOnLaDay,
      onSydneyDay,
    ]);
    expect((await repo.readPublic(a1, { timeZone: "UTC" })).map((i) => i.id)).toEqual([
      endsOnLaDay,
      onSydneyDay,
    ]);
    expect(await snapshot()).toBe(before);
  });

  it("refuses an invalid timeZone or non-UUID scope, and returns [] for an empty community", async () => {
    await expect(repo.readPublic(a1, { timeZone: "Mars/Olympus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      repo.readPublic({ orgId: "not-a-uuid", communityId: a1.communityId }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.readPublic({ orgId: a1.orgId, communityId: "x" }, { timeZone: SYDNEY }),
    ).rejects.toBeInstanceOf(EventsError);
    expect(await repo.readPublic(a1, { timeZone: SYDNEY })).toEqual([]);
  });
});

describe("public RSVP: the open-event read, the public add, RSVP activity and titles", () => {
  type PublicResult = Awaited<ReturnType<typeof addPublicRsvpIn>>;

  function readOpen(
    scope: Scope,
    eventId: string,
    over: { now?: Date; timeZone?: string; forUpdate?: boolean } = {},
  ) {
    return withAppTransaction(app, scope, (tx) =>
      readOpenEventIn(tx, scope, {
        eventId,
        now: over.now ?? clock,
        timeZone: over.timeZone ?? SYDNEY,
        forUpdate: over.forUpdate ?? false,
      }),
    );
  }

  async function addPublic(
    scope: Scope,
    eventId: string,
    status: RsvpStatus,
    personId: string | null,
    over: {
      rsvpLimit?: number;
      afterDuplicateCheck?: (tx: Parameters<typeof readOpenEventIn>[0]) => Promise<void>;
    } = {},
  ): Promise<{ result: PublicResult; contactCalls: number }> {
    let contactCalls = 0;
    const result = await withAppTransaction(app, scope, async (tx) => {
      const event = await readOpenEventIn(tx, scope, {
        eventId,
        now: clock,
        timeZone: SYDNEY,
        forUpdate: true,
      });
      if (event === null) {
        throw new Error("the test event is not open");
      }
      return addPublicRsvpIn(tx, scope, {
        event,
        source: "public",
        status,
        rsvpLimit: over.rsvpLimit ?? RSVP_LIMIT,
        now: clock,
        people: fakePeople,
        contact: async () => {
          contactCalls += 1;
          return personId === null
            ? ({ kind: "none" } as const)
            : ({ kind: "person", personId } as const);
        },
        ...(over.afterDuplicateCheck === undefined
          ? {}
          : { afterDuplicateCheck: over.afterDuplicateCheck }),
      });
    });
    return { result, contactCalls };
  }

  async function rsvpRows(eventId: string) {
    return direct<
      { person_id: string; status: string; source: string; added_by_user_id: string | null }[]
    >`
      select person_id, status, source, added_by_user_id
      from app.event_rsvps
      where event_id = ${eventId}::uuid
      order by created_at, id
    `;
  }

  it("pin 48: readOpenEventIn with forUpdate holds the event row lock", async () => {
    const ev = await seedEvent(a1, {});
    const probeOutcome = async (forUpdate: boolean): Promise<string> =>
      withAppTransaction(app, a1, async (tx) => {
        await readOpenEventIn(tx, a1, {
          eventId: ev,
          now: clock,
          timeZone: SYDNEY,
          forUpdate,
        });
        try {
          await probe.begin(async (t) => {
            await t`select id from app.events where id = ${ev}::uuid for update nowait`;
          });
          return "locked-by-nobody";
        } catch (error) {
          return (error as { code?: string }).code ?? "unknown";
        }
      });

    expect(await probeOutcome(true)).toBe("55P03");
    // Without the flag the row is not locked
    expect(await probeOutcome(false)).toBe("locked-by-nobody");
  });

  it("pin 49: readEventTitlesIn is scoped in its own SQL, on a connection that bypasses RLS", async () => {
    const own = await seedEvent(a1, { title: "Own title" });
    const otherCommunity = await seedEvent(a2, { title: "Other community title" });
    const otherOrg = await seedEvent(b1, { title: "Other org title" });
    const ids = [own, otherCommunity, otherOrg];

    const titles = await withAppTransaction(direct, a1, (tx) => readEventTitlesIn(tx, a1, ids));
    expect([...titles.entries()]).toEqual([[own, "Own title"]]);
    // A mismatched pair: the organisation of one scope with the community of another
    const mismatched = { orgId: a1.orgId, communityId: b1.communityId };
    const none = await withAppTransaction(direct, mismatched, (tx) =>
      readEventTitlesIn(tx, mismatched, ids),
    );
    expect(none.size).toBe(0);
    // The sibling community sees only its own title
    const second = await withAppTransaction(direct, a2, (tx) => readEventTitlesIn(tx, a2, ids));
    expect([...second.entries()]).toEqual([[otherCommunity, "Other community title"]]);
  });

  it("pin 50: addPublicRsvpIn refuses a person of a sibling community or another organisation", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const sibling = await seedPerson(a2, { kind: "foreign" });
    const foreign = await seedPerson(b1, { kind: "foreign" });
    const minor = await seedPerson(a1, { kind: "minor" });
    const hidden = await seedPerson(a1, { kind: "hidden" });
    const adult = await seedPerson(a1);

    for (const person of [sibling, foreign, minor, hidden]) {
      await expect(addPublic(a1, ev, "attending", person)).rejects.toMatchObject({
        code: "not_found",
      });
    }
    expect(await rsvpRows(ev)).toHaveLength(0);
    expect(fakePeople.activity).toEqual([]);
    // The check runs on the person the callback returned, after capacity: a full event is still full
    const full = await seedEvent(a1, { capacity: 1 });
    await seedRsvp(a1, { eventId: full, personId: adult, status: "attending" });
    expect((await addPublic(a1, full, "attending", sibling)).result).toEqual({ kind: "full" });
    // positive control
    expect((await addPublic(a1, ev, "attending", adult)).result).toMatchObject({ kind: "added" });
  });

  it("pin 4: an event of another organisation is never found", async () => {
    const eventB = await seedEvent(b1, { title: "Org B event" });
    const eventA = await seedEvent(a1, { title: "Org A event" });

    expect(await readOpen(a1, eventB)).toBeNull();
    expect(await readOpen(a1, eventB, { forUpdate: true })).toBeNull();
    expect(await readOpen(b1, eventB)).toMatchObject({ id: eventB, title: "Org B event" });
    expect(await readOpen(b1, eventA)).toBeNull();
    expect(await readOpen(a1, eventA)).toMatchObject({ id: eventA });
  });

  it("pin 5: an event of another community in the same organisation is never found", async () => {
    const eventA2 = await seedEvent(a2, { title: "Second community event" });
    const eventA1 = await seedEvent(a1, { title: "First community event" });

    expect(await readOpen(a1, eventA2)).toBeNull();
    expect(await readOpen(a1, eventA2, { forUpdate: true })).toBeNull();
    expect(await readOpen(a2, eventA2)).toMatchObject({ id: eventA2 });
    expect(await readOpen(a2, eventA1)).toBeNull();
    expect(await readOpen(a1, eventA1)).toMatchObject({ id: eventA1 });
  });

  it("pin 66: the event read filters organisation and community in its own SQL, locking and plain, on a connection that bypasses RLS", async () => {
    const own = await seedEvent(a1, { title: "Own event" });
    const sibling = await seedEvent(a2, { title: "Sibling community event" });
    const otherOrg = await seedEvent(b1, { title: "Other org event" });
    // The organisation of one scope with the community of another: each predicate alone must refuse
    const wrongOrg = { orgId: b1.orgId, communityId: a1.communityId };
    const wrongCommunity = { orgId: a1.orgId, communityId: a2.communityId };
    const unsafe = build(direct);

    const readDirect = (scope: Scope, eventId: string, forUpdate: boolean) =>
      withAppTransaction(direct, scope, (tx) =>
        readOpenEventIn(tx, scope, { eventId, now: clock, timeZone: SYDNEY, forUpdate }),
      );

    for (const forUpdate of [true, false]) {
      // positive control: the own event is found
      expect(await readDirect(a1, own, forUpdate)).toMatchObject({ id: own });
      // a live event of a sibling community, and one of another organisation
      expect(await readDirect(a1, sibling, forUpdate)).toBeNull();
      expect(await readDirect(a1, otherOrg, forUpdate)).toBeNull();
      // the own event through a scope whose organisation, or whose community, is not its own
      expect(await readDirect(wrongOrg, own, forUpdate)).toBeNull();
      expect(await readDirect(wrongCommunity, own, forUpdate)).toBeNull();
    }

    // The plain branch through a public function: get
    expect((await unsafe.get(a1, { id: own, timeZone: SYDNEY })).id).toBe(own);
    for (const [scope, eventId] of [
      [a1, sibling],
      [a1, otherOrg],
      [wrongOrg, own],
      [wrongCommunity, own],
    ] as const) {
      await expect(unsafe.get(scope, { id: eventId, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
    }
  });

  it("pin 6: an event is open only when published, live, not ended and requiring an RSVP", async () => {
    // Open: published now, upcoming, requires an RSVP. The read also answers what the write needs.
    const open = await seedEvent(a1, { title: "Open event", capacity: 7, startTime: "09:15" });
    expect(await readOpen(a1, open)).toEqual({
      id: open,
      title: "Open event",
      startDate: TOMORROW,
      startTime: "09:15",
      endDate: TOMORROW,
      endTime: "14:30",
      capacity: 7,
    });
    expect(await readOpen(a1, open, { forUpdate: true })).toMatchObject({ id: open });
    expect(await readOpen(a1, newId())).toBeNull();

    // require_rsvp off
    const noRsvp = await seedEvent(a1, { requireRsvp: false });
    expect(await readOpen(a1, noRsvp)).toBeNull();

    // A draft is not open
    const draft = await seedEvent(a1, { status: "draft" });
    expect(await readOpen(a1, draft)).toBeNull();

    // publish_at: reached at the instant, not before it
    const atNow = await seedEvent(a1, { publishAt: clock });
    const justBefore = await seedEvent(a1, { publishAt: ONE_MS_BEFORE });
    const justAfter = await seedEvent(a1, { publishAt: ONE_MS_AFTER });
    const later = await seedEvent(a1, { publishAt: LATER });
    expect(await readOpen(a1, atNow)).not.toBeNull();
    expect(await readOpen(a1, justBefore)).not.toBeNull();
    expect(await readOpen(a1, justAfter)).toBeNull();
    expect(await readOpen(a1, later)).toBeNull();

    // Lifecycle: an event that has ended is not open, one that ends today is, in the zone asked
    const ended = await seedEvent(a1, { startDate: shift(YESTERDAY, -1), endDate: YESTERDAY });
    const endsToday = await seedEvent(a1, { startDate: YESTERDAY, endDate: TODAY });
    expect(await readOpen(a1, ended)).toBeNull();
    expect(await readOpen(a1, endsToday)).not.toBeNull();
    // YESTERDAY in Sydney is still today in Los Angeles at this instant
    expect(await readOpen(a1, ended, { timeZone: LOS_ANGELES })).not.toBeNull();
  });

  it("pin 10: capacity is checked first, before the contact callback and the duplicate", async () => {
    const full = await seedEvent(a1, { capacity: 1 });
    const holder = await seedPerson(a1);
    const newcomer = await seedPerson(a1);
    await seedRsvp(a1, { eventId: full, personId: holder, status: "attending" });

    // A repeat on a full event is "full", not "repeat", and the callback never runs
    const repeat = await addPublic(a1, full, "attending", holder);
    expect(repeat).toEqual({ result: { kind: "full" }, contactCalls: 0 });
    // A new person and a visitor with no contact get the same answer
    expect(await addPublic(a1, full, "maybe", newcomer)).toEqual({
      result: { kind: "full" },
      contactCalls: 0,
    });
    expect(await addPublic(a1, full, "pending", null)).toEqual({
      result: { kind: "full" },
      contactCalls: 0,
    });
    expect(await rsvpRows(full)).toHaveLength(1);

    // With room, the callback runs and a repeat is a repeat
    const roomy = await seedEvent(a1, { capacity: 5 });
    await seedRsvp(a1, { eventId: roomy, personId: holder, status: "attending" });
    expect(await addPublic(a1, roomy, "attending", holder)).toEqual({
      result: { kind: "repeat" },
      contactCalls: 1,
    });
    expect(await addPublic(a1, roomy, "attending", null)).toEqual({
      result: { kind: "none" },
      contactCalls: 1,
    });
    const added = await addPublic(a1, roomy, "attending", newcomer);
    expect(added.result).toMatchObject({ kind: "added", personId: newcomer });
    expect(added.contactCalls).toBe(1);
  });

  it("pin 11: declined takes no seat", async () => {
    const full = await seedEvent(a1, { capacity: 1 });
    const holder = await seedPerson(a1);
    const guest = await seedPerson(a1);
    await seedRsvp(a1, { eventId: full, personId: holder, status: "attending" });

    // Declined is accepted on a full event; attending is not
    const declined = await addPublic(a1, full, "declined", guest);
    expect(declined.result).toMatchObject({ kind: "added", personId: guest });
    expect((await rsvpRows(full)).map((r) => r.status).sort()).toEqual(["attending", "declined"]);

    // A declined RSVP already stored holds no seat for the next visitor
    const oneSeat = await seedEvent(a1, { capacity: 1 });
    const decliner = await seedPerson(a1);
    await seedRsvp(a1, { eventId: oneSeat, personId: decliner, status: "declined" });
    const taker = await seedPerson(a1);
    const taken = await addPublic(a1, oneSeat, "attending", taker);
    expect(taken.result).toMatchObject({ kind: "added", personId: taker });
    // and now the seat is gone
    const late = await seedPerson(a1);
    expect((await addPublic(a1, oneSeat, "attending", late)).result).toEqual({ kind: "full" });
  });

  it("pin 12: the RSVP limit applies on the public path", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const p1 = await seedPerson(a1);
    const p2 = await seedPerson(a1);
    const p3 = await seedPerson(a1);

    const first = await addPublic(a1, ev, "attending", p1, { rsvpLimit: 1 });
    expect(first.result).toMatchObject({ kind: "added" });
    // At the limit: full for a new person, a repeat, a visitor with no contact and a decline
    for (const [status, person] of [
      ["attending", p2],
      ["attending", p1],
      ["attending", null],
      ["declined", p3],
    ] as const) {
      const again = await addPublic(a1, ev, status, person, { rsvpLimit: 1 });
      expect(again).toEqual({ result: { kind: "full" }, contactCalls: 0 });
    }
    expect(await rsvpRows(ev)).toHaveLength(1);
    // Without the injected limit the same event takes more
    expect((await addPublic(a1, ev, "attending", p2)).result).toMatchObject({ kind: "added" });
  });

  it("pin 15: the staff add keeps its order, duplicate before capacity and the limit", async () => {
    const full = await seedEvent(a1, { capacity: 1 });
    const holder = await seedPerson(a1);
    const other = await seedPerson(a1);
    await seedRsvp(a1, { eventId: full, personId: holder, status: "attending" });

    await expect(
      repo.addRsvp(a1, { eventId: full, personId: holder, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "duplicate" });
    await expect(
      repo.addRsvp(a1, { eventId: full, personId: other, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "full" });

    const limited = createEventsRepository({
      sql: app,
      people: fakePeople,
      now: () => clock,
      rsvpLimit: 1,
    });
    await expect(
      limited.addRsvp(a1, { eventId: full, personId: holder, status: "declined" }, actorA),
    ).rejects.toMatchObject({ code: "duplicate" });
    await expect(
      limited.addRsvp(a1, { eventId: full, personId: other, status: "declined" }, actorA),
    ).rejects.toMatchObject({ code: "limit" });
  });

  it("pin 23: a public row has source public and no adding user, a staff row has both", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const publicPerson = await seedPerson(a1, { name: "Sentinel Alpha" });
    const staffPerson = await seedPerson(a1, { name: "Sentinel Beta" });

    const publicAdd = await addPublic(a1, ev, "maybe", publicPerson);
    expect(publicAdd.result).toMatchObject({ kind: "added", personId: publicPerson });
    await repo.addRsvp(a1, { eventId: ev, personId: staffPerson, status: "attending" }, actorA);

    const rows = await rsvpRows(ev);
    expect(rows.find((r) => r.person_id === publicPerson)).toMatchObject({
      status: "maybe",
      source: "public",
      added_by_user_id: null,
    });
    expect(rows.find((r) => r.person_id === staffPerson)).toMatchObject({
      status: "attending",
      source: "staff",
      added_by_user_id: ACTOR_A,
    });

    // The staff list carries the source
    const listed = await repo.listRsvps(a1, {
      eventId: ev,
      timeZone: SYDNEY,
      actorUserId: ACTOR_A,
    });
    const bySource = new Map(listed.rsvps.map((r) => [r.name, r.source]));
    expect(bySource.get("Sentinel Alpha")).toBe("public");
    expect(bySource.get("Sentinel Beta")).toBe("staff");
  });

  it("pin 36: a staff add writes the RSVP activity line, ids only", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const person = await seedPerson(a1);
    fakePeople.clearCalls();

    await repo.addRsvp(a1, { eventId: ev, personId: person, status: "attending" }, actorA);
    expect(fakePeople.activity).toEqual([
      {
        personId: person,
        eventId: ev,
        action: "added",
        source: "staff",
        actorUserId: ACTOR_A,
        now: clock,
      },
    ]);

    // A refused add writes no line
    fakePeople.clearCalls();
    await expect(
      repo.addRsvp(a1, { eventId: ev, personId: person, status: "attending" }, actorA),
    ).rejects.toMatchObject({ code: "duplicate" });
    expect(fakePeople.activity).toEqual([]);
  });

  it("pin 36: a staff delete writes the removed line and returns the person and source", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const staffPerson = await seedPerson(a1);
    const publicPerson = await seedPerson(a1);
    const staffRsvp = await repo.addRsvp(
      a1,
      { eventId: ev, personId: staffPerson, status: "attending" },
      actorA,
    );
    await addPublic(a1, ev, "attending", publicPerson);
    const publicRsvp = (
      await direct<{ id: string }[]>`
        select id from app.event_rsvps where person_id = ${publicPerson}::uuid
      `
    )[0]!;
    fakePeople.clearCalls();

    const removedStaff = await repo.deleteRsvp(a1, {
      eventId: ev,
      rsvpId: staffRsvp.id,
      actorUserId: ACTOR_B,
    });
    expect(removedStaff).toEqual({ deleted: 1, personId: staffPerson, source: "staff" });
    const removedPublic = await repo.deleteRsvp(a1, {
      eventId: ev,
      rsvpId: publicRsvp.id,
      actorUserId: ACTOR_B,
    });
    expect(removedPublic).toEqual({ deleted: 1, personId: publicPerson, source: "public" });
    expect(fakePeople.activity).toEqual([
      {
        personId: staffPerson,
        eventId: ev,
        action: "removed",
        source: "staff",
        actorUserId: ACTOR_B,
        now: clock,
      },
      {
        personId: publicPerson,
        eventId: ev,
        action: "removed",
        source: "public",
        actorUserId: ACTOR_B,
        now: clock,
      },
    ]);

    // A delete that finds nothing writes nothing
    fakePeople.clearCalls();
    await expect(
      repo.deleteRsvp(a1, { eventId: ev, rsvpId: newId(), actorUserId: ACTOR_B }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(fakePeople.activity).toEqual([]);
  });

  it("pin 36: a public add writes the RSVP activity line with no actor, and a repeat writes none", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const person = await seedPerson(a1);
    fakePeople.clearCalls();

    const added = await addPublic(a1, ev, "attending", person);
    expect(added.result.kind).toBe("added");
    expect(fakePeople.activity).toEqual([
      {
        personId: person,
        eventId: ev,
        action: "added",
        source: "public",
        actorUserId: null,
        now: clock,
      },
    ]);

    fakePeople.clearCalls();
    const repeat = await addPublic(a1, ev, "attending", person);
    expect(repeat.result).toEqual({ kind: "repeat" });
    expect(fakePeople.activity).toEqual([]);
  });

  it("pin 39: a conflicting insert after the duplicate check is a repeat, with no database text", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    const person = await seedPerson(a1);

    const raced = await addPublic(a1, ev, "attending", person, {
      afterDuplicateCheck: async (tx) => {
        // The conflicting row lands between the check and the insert, in the same transaction
        await tx`
          insert into app.event_rsvps (
            org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at
          ) values (
            ${a1.orgId}::uuid, ${a1.communityId}::uuid, ${newId()}::uuid,
            ${ev}::uuid, ${person}::uuid, 'maybe', ${ACTOR_A}::uuid, ${clock}
          )
        `;
      },
    });
    expect(raced.result).toEqual({ kind: "repeat" });
    const rows = await rsvpRows(ev);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "maybe", source: "staff" });
    expect(fakePeople.activity).toEqual([]);
  });

  it("the public add runs the hook only after the duplicate check, and a missing contact stores nothing", async () => {
    const ev = await seedEvent(a1, { capacity: null });
    let hookCalls = 0;
    const none = await addPublic(a1, ev, "attending", null, {
      afterDuplicateCheck: async () => {
        hookCalls += 1;
      },
    });
    expect(none.result).toEqual({ kind: "none" });
    expect(hookCalls).toBe(0);
    expect(await rsvpRows(ev)).toHaveLength(0);
    expect(fakePeople.activity).toEqual([]);
  });

  it("readEventTitlesIn returns titles only for events in the scope", async () => {
    const own = await seedEvent(a1, { title: "Own title" });
    const ownSecond = await seedEvent(a1, { title: "Draft title", status: "draft" });
    const otherCommunity = await seedEvent(a2, { title: "Other community title" });
    const otherOrg = await seedEvent(b1, { title: "Other org title" });
    const missing = newId();

    const titles = await withAppTransaction(app, a1, (tx) =>
      readEventTitlesIn(tx, a1, [own, ownSecond, otherCommunity, otherOrg, missing]),
    );
    expect([...titles.entries()].sort()).toEqual(
      [
        [own, "Own title"],
        [ownSecond, "Draft title"],
      ].sort(),
    );
    const none = await withAppTransaction(app, a1, (tx) => readEventTitlesIn(tx, a1, []));
    expect(none.size).toBe(0);
  });
});

describe("dashboard: recent events read", () => {
  async function plantDirect(
    orgId: string,
    communityId: string,
    title: string,
    dates: { startDate: string; endDate: string } = { startDate: TOMORROW, endDate: TOMORROW },
  ): Promise<string> {
    const id = newId();
    await direct`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, status, publish_at, views,
        author_user_id, created_at, updated_at
      ) values (
        ${orgId}::uuid, ${communityId}::uuid, ${id}::uuid, ${title}, 'Planted event.',
        array['Community']::text[], array[]::text[],
        ${dates.startDate}::date, '10:00'::time, ${dates.endDate}::date, '12:00'::time,
        'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
        'published', ${EARLIER}, 0, ${ACTOR_A}::uuid, ${clock}, ${clock}
      )
    `;
    return id;
  }

  const PAST = { startDate: shift(TODAY, -3), endDate: YESTERDAY };

  function ids(rows: { id: string }[]): string[] {
    return rows.map((r) => r.id);
  }

  it("dash pin 1: recent events stay in their organisation, even on a connection bypassing RLS", async () => {
    const own = await seedEvent(a1, { title: "Own", startDate: TOMORROW, endDate: TOMORROW });
    await seedEvent(a2, { title: "Other community", startDate: TOMORROW, endDate: TOMORROW });
    await seedEvent(b1, { title: "Other organisation", startDate: TOMORROW, endDate: TOMORROW });
    const wrongOrgRightCommunity = await plantDirect(
      b1.orgId,
      a1.communityId,
      "Wrong organisation",
    );

    for (const sql of [app, direct]) {
      // Positive control: the same call reaches its own row on either connection.
      const own1 = await build(sql).recent(a1, SYDNEY);
      expect(own1.activeCount).toBe(1);
      expect(ids(own1.events)).toEqual([own]);
    }
    const bypassing = build(direct);
    const mixed = await bypassing.recent({ orgId: b1.orgId, communityId: a1.communityId }, SYDNEY);
    expect(mixed.activeCount).toBe(1);
    expect(ids(mixed.events)).toEqual([wrongOrgRightCommunity]);
  });

  it("dash pin 2: recent events stay in their community, even on a connection bypassing RLS", async () => {
    const own = await seedEvent(a1, { title: "Own", startDate: TOMORROW, endDate: TOMORROW });
    const sameOrgOtherCommunity = await seedEvent(a2, {
      title: "Other community",
      startDate: TOMORROW,
      endDate: TOMORROW,
    });
    await seedEvent(b1, { title: "Other organisation", startDate: TOMORROW, endDate: TOMORROW });
    const rightOrgOtherCommunity = await plantDirect(a1.orgId, b1.communityId, "Wrong community");

    const ownRead = await build(app).recent(a1, SYDNEY);
    expect(ids(ownRead.events)).toEqual([own]);
    expect(ids((await build(app).recent(a2, SYDNEY)).events)).toEqual([sameOrgOtherCommunity]);
    const bypassing = build(direct);
    const mixed = await bypassing.recent({ orgId: a1.orgId, communityId: b1.communityId }, SYDNEY);
    expect(mixed.activeCount).toBe(1);
    expect(ids(mixed.events)).toEqual([rightOrgOtherCommunity]);
  });

  it("dash pin 5: only published, due events count: drafts and scheduled rows are left out", async () => {
    const live = await seedEvent(a1, { title: "Live", startDate: TOMORROW, endDate: TOMORROW });
    await seedEvent(a1, {
      title: "Draft",
      status: "draft",
      startDate: TOMORROW,
      endDate: TOMORROW,
    });
    await seedEvent(a1, {
      title: "Scheduled",
      publishAt: LATER,
      startDate: TOMORROW,
      endDate: TOMORROW,
    });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(1);
    expect(ids(read.events)).toEqual([live]);
  });

  it("dash pin 6: the count, the month and the day are Sydney's: 00:30 on 1 January counts 31 December as ended", async () => {
    // 2026-12-31T13:30Z is 00:30 on 1 January 2027 in Sydney.
    clock = new Date("2026-12-31T13:30:00.000Z");
    await seedEvent(a1, {
      title: "Ended 31 December",
      startDate: "2026-12-30",
      endDate: "2026-12-31",
    });
    const startsSecond = await seedEvent(a1, {
      title: "Starts 2 January",
      startDate: "2027-01-02",
      endDate: "2027-01-02",
    });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(1);
    expect(read.startingThisMonth).toBe(1);
    expect(ids(read.events)).toEqual([startsSecond]);
  });

  it("an event ending today is active; one that started last month and ends tomorrow is active but not starting this month; one that ended earlier this month is neither", async () => {
    const startedLastMonth = await seedEvent(a1, {
      title: "Started last month",
      startDate: shift(TODAY, -40),
      endDate: TOMORROW,
    });
    const endsToday = await seedEvent(a1, {
      title: "Ends today",
      startDate: YESTERDAY,
      endDate: TODAY,
    });
    await seedEvent(a1, {
      title: "Ended earlier this month",
      startDate: shift(TODAY, -9),
      endDate: shift(TODAY, -8),
    });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(2);
    expect(read.startingThisMonth).toBe(1);
    expect(read.startingThisMonth).toBeLessThanOrEqual(read.activeCount);
    expect(ids(read.events)).toEqual([startedLastMonth, endsToday]);
    expect(read.events[1]?.lifecycle).toBe("ongoing");
    expect(read.events[0]?.authorUserId).toBe(ACTOR_A);
  });

  it("a null start time sorts after timed events on the same day", async () => {
    const untimed = await seedEvent(a1, {
      title: "Untimed",
      startDate: TOMORROW,
      endDate: TOMORROW,
      startTime: null,
    });
    const timed = await seedEvent(a1, {
      title: "Timed",
      startDate: TOMORROW,
      endDate: TOMORROW,
      startTime: "09:00",
    });

    expect(ids((await repo.recent(a1, SYDNEY)).events)).toEqual([timed, untimed]);
  });

  it("a full tie falls back to id", async () => {
    const first = newId();
    const second = newId();
    const [low, high] = [first, second].sort() as [string, string];
    await seedEvent(a1, { id: high, title: "Higher id", startDate: TOMORROW, endDate: TOMORROW });
    await seedEvent(a1, { id: low, title: "Lower id", startDate: TOMORROW, endDate: TOMORROW });

    expect(ids((await repo.recent(a1, SYDNEY)).events)).toEqual([low, high]);
  });

  it("the past fallback is used only when the active set is empty: the three latest published past events, newest first", async () => {
    const oldest = await seedEvent(a1, {
      title: "Oldest",
      startDate: shift(TODAY, -12),
      endDate: shift(TODAY, -11),
    });
    const older = await seedEvent(a1, {
      title: "Older",
      startDate: shift(TODAY, -10),
      endDate: shift(TODAY, -9),
    });
    const middle = await seedEvent(a1, {
      title: "Middle",
      startDate: shift(TODAY, -5),
      endDate: shift(TODAY, -4),
    });
    const latest = await seedEvent(a1, {
      title: "Latest",
      startDate: shift(TODAY, -2),
      endDate: YESTERDAY,
    });
    await seedEvent(a1, {
      title: "Draft past",
      status: "draft",
      startDate: shift(TODAY, -1),
      endDate: YESTERDAY,
    });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(0);
    expect(read.startingThisMonth).toBe(0);
    expect(ids(read.events)).toEqual([latest, middle, older]);
    expect(ids(read.events)).not.toContain(oldest);

    await seedEvent(a1, { title: "Now", startDate: TODAY, endDate: TODAY });
    const withActive = await repo.recent(a1, SYDNEY);
    expect(withActive.activeCount).toBe(1);
    expect(withActive.events.every((e) => e.lifecycle !== "completed")).toBe(true);
  });

  it("dash pin 1 (past): the past fallback stays in its organisation, even on a connection bypassing RLS", async () => {
    const own = await seedEvent(a1, { title: "Own past", ...PAST });
    await seedEvent(a2, { title: "Other community past", ...PAST });
    await seedEvent(b1, { title: "Other organisation past", ...PAST });
    const wrongOrgRightCommunity = await plantDirect(
      b1.orgId,
      a1.communityId,
      "Wrong organisation past",
      PAST,
    );

    for (const sql of [app, direct]) {
      // Positive control: the same call reaches its own row on either connection.
      const read = await build(sql).recent(a1, SYDNEY);
      expect(read.activeCount).toBe(0);
      expect(ids(read.events)).toEqual([own]);
    }
    const mixed = await build(direct).recent(
      { orgId: b1.orgId, communityId: a1.communityId },
      SYDNEY,
    );
    expect(mixed.activeCount).toBe(0);
    expect(ids(mixed.events)).toEqual([wrongOrgRightCommunity]);
  });

  it("dash pin 2 (past): the past fallback stays in its community, even on a connection bypassing RLS", async () => {
    const own = await seedEvent(a1, { title: "Own past", ...PAST });
    const sameOrgOtherCommunity = await seedEvent(a2, { title: "Other community past", ...PAST });
    await seedEvent(b1, { title: "Other organisation past", ...PAST });
    const rightOrgOtherCommunity = await plantDirect(
      a1.orgId,
      b1.communityId,
      "Wrong community past",
      PAST,
    );

    expect(ids((await build(app).recent(a1, SYDNEY)).events)).toEqual([own]);
    expect(ids((await build(app).recent(a2, SYDNEY)).events)).toEqual([sameOrgOtherCommunity]);
    const mixed = await build(direct).recent(
      { orgId: a1.orgId, communityId: b1.communityId },
      SYDNEY,
    );
    expect(mixed.activeCount).toBe(0);
    expect(ids(mixed.events)).toEqual([rightOrgOtherCommunity]);
  });

  it("dash pin 5 (past): a past scheduled event and a past draft are left out of the fallback", async () => {
    const valid = await seedEvent(a1, { title: "Valid past", ...PAST });
    await seedEvent(a1, { title: "Past scheduled", publishAt: LATER, ...PAST });
    await seedEvent(a1, { title: "Past draft", status: "draft", ...PAST });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(0);
    expect(ids(read.events)).toEqual([valid]);
  });

  it("in the past fallback an untimed event comes before a timed one on the same day", async () => {
    const day = { startDate: shift(TODAY, -2), endDate: YESTERDAY };
    const timed = await seedEvent(a1, { title: "Timed past", ...day, startTime: "09:00" });
    const untimed = await seedEvent(a1, { title: "Untimed past", ...day, startTime: null });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(0);
    expect(ids(read.events)).toEqual([untimed, timed]);
  });

  it("no events at all gives 0, 0 and an empty list", async () => {
    expect(await repo.recent(a1, SYDNEY)).toEqual({
      activeCount: 0,
      startingThisMonth: 0,
      events: [],
    });
  });

  it("dash pin 39: recent events refuse an unknown zone", async () => {
    await expect(repo.recent(a1, "Not/AZone")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("dash pin 40: an event starting on the first of next month does not start this month", async () => {
    // The clock is T0, 11 June 2026 in Sydney: 30 June starts this month and 1 July does not.
    const lastDay = await seedEvent(a1, {
      title: "Starts 30 June",
      startDate: "2026-06-30",
      endDate: "2026-06-30",
    });
    const firstOfNext = await seedEvent(a1, {
      title: "Starts 1 July",
      startDate: "2026-07-01",
      endDate: "2026-07-01",
    });

    const read = await repo.recent(a1, SYDNEY);
    expect(read.activeCount).toBe(2);
    expect(read.startingThisMonth).toBe(1);
    expect(ids(read.events)).toEqual([lastDay, firstOfNext]);
  });
});
