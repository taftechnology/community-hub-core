import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";

import { RSVP_LIMIT, todayInZone, type RsvpStatus } from "../domain/events.js";
import { createFakePeoplePort, type FakePeoplePort } from "../test/fixtures/fake-people.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  createEventsRepository,
  listMemberRsvpsIn,
  readMemberRsvpIn,
  readOpenEventIn,
  readPublishedEventIn,
  setMemberRsvpStatusIn,
  type EventsRepository,
} from "./events.js";

const T0 = new Date("2026-06-10T16:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const TODAY = todayInZone(T0, SYDNEY);
const ACTOR = randomUUID();

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const TOMORROW = shift(TODAY, 1);
const YESTERDAY = shift(TODAY, -1);

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let scope: Scope;
let clock: Date;
let people: FakePeoplePort;
let repo: EventsRepository;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

beforeEach(async () => {
  const runtime = loadRuntime();
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  scope = await createScope(platform);
  clock = new Date(T0);
  people = createFakePeoplePort();
  repo = createEventsRepository({ sql: app, people, now: () => clock, logger: { log: () => {} } });
});

afterEach(async () => {
  try {
    await direct`delete from app.event_rsvps where org_id = ${scope.orgId}::uuid`;
    await direct`delete from app.events where org_id = ${scope.orgId}::uuid`;
    await direct`delete from app.life_events where org_id = ${scope.orgId}::uuid`;
    await direct`delete from app.persons where org_id = ${scope.orgId}::uuid`;
    await direct`delete from app.households where org_id = ${scope.orgId}::uuid`;
    await cleanScope(direct, scope);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

async function seedEvent(
  over: {
    status?: "draft" | "published";
    publishAt?: Date | null;
    capacity?: number | null;
    startDate?: string;
    endDate?: string;
    title?: string;
  } = {},
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  const publishAt = status === "published" ? (over.publishAt ?? clock) : null;
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, capacity, require_rsvp,
        status, publish_at, views, author_user_id, created_at, updated_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
        ${over.title ?? "Synthetic Event"}, 'Seeded event.', ${["Community"]}::text[], ${[]}::text[],
        ${over.startDate ?? TOMORROW}::date, '11:30'::time, ${over.endDate ?? TOMORROW}::date, '14:30'::time,
        'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
        ${over.capacity ?? null}, true,
        ${status}, ${publishAt}, 0, ${ACTOR}::uuid, ${clock}, ${clock}
      )
    `;
  });
  return id;
}

async function seedPerson(kind: "adult" | "minor" = "adult"): Promise<string> {
  const personId = newId();
  if (kind === "minor") {
    const householdId = newId();
    const fakeEnc = Buffer.from("0123456789abcdef0123456789abcdef");
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${householdId}, ${scope.orgId}, ${scope.communityId})`;
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis,
          given_name_restricted, family_name_restricted)
        values (${personId}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true, 'unknown', ${fakeEnc}, ${fakeEnc})
      `;
    });
  } else {
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sam', 'Example')
      `;
    });
  }
  people.set({ id: personId, name: "Sam Example", email: null, phone: null, kind });
  return personId;
}

async function seedStaffRsvp(
  eventId: string,
  personId: string,
  status: RsvpStatus = "attending",
  createdAt: Date = clock,
): Promise<string> {
  const id = newId();
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${eventId}::uuid,
        ${personId}::uuid, ${status}, ${ACTOR}::uuid, ${createdAt})
    `;
  });
  return id;
}

function setStatus(eventId: string, personId: string, status: RsvpStatus) {
  return withAppTransaction(app, scope, async (tx) => {
    const event = await readOpenEventIn(tx, scope, {
      eventId,
      now: clock,
      timeZone: SYDNEY,
      forUpdate: true,
    });
    if (event === null) {
      throw new Error("the test event is not open");
    }
    return setMemberRsvpStatusIn(tx, scope, {
      event,
      personId,
      status,
      rsvpLimit: RSVP_LIMIT,
      now: clock,
      people,
      contact: async () => ({ kind: "person", personId }),
    });
  });
}

function rows(eventId: string) {
  return direct<
    { person_id: string; status: string; source: string; added_by_user_id: string | null }[]
  >`
    select person_id, status, source, added_by_user_id::text
    from app.event_rsvps where event_id = ${eventId}::uuid order by created_at, id
  `;
}

describe("member RSVPs", () => {
  it("adds the first RSVP with source member and an added activity line", async () => {
    const ev = await seedEvent();
    const p = await seedPerson();
    expect(await setStatus(ev, p, "attending")).toEqual({
      kind: "added",
      rsvpId: expect.any(String),
    });
    expect(await rows(ev)).toEqual([
      { person_id: p, status: "attending", source: "member", added_by_user_id: null },
    ]);
    expect(people.activity).toMatchObject([
      { personId: p, eventId: ev, action: "added", source: "member", actorUserId: null },
    ]);
  });

  it("writes a removed line with source member when staff delete an app RSVP", async () => {
    const ev = await seedEvent();
    const p = await seedPerson();
    await setStatus(ev, p, "attending");
    const [row] = await direct<
      { id: string }[]
    >`select id from app.event_rsvps where event_id = ${ev}::uuid`;
    people.clearCalls();
    await repo.deleteRsvp(scope, { eventId: ev, rsvpId: row?.id ?? "", actorUserId: ACTOR });
    expect(people.activity).toMatchObject([
      { personId: p, action: "removed", source: "member", actorUserId: ACTOR },
    ]);
    expect(await rows(ev)).toEqual([]);
  });

  it("changes the status of a staff RSVP and keeps its source and adding user", async () => {
    const ev = await seedEvent();
    const p = await seedPerson();
    await seedStaffRsvp(ev, p, "attending");
    expect(await setStatus(ev, p, "maybe")).toEqual({ kind: "changed" });
    expect(await rows(ev)).toEqual([
      { person_id: p, status: "maybe", source: "staff", added_by_user_id: ACTOR },
    ]);
    expect(people.activity).toMatchObject([
      { personId: p, eventId: ev, action: "changed", source: "member", actorUserId: null },
    ]);
  });

  it("does nothing, and writes no line, for the same status", async () => {
    const ev = await seedEvent();
    const p = await seedPerson();
    await setStatus(ev, p, "attending");
    people.clearCalls();
    expect(await setStatus(ev, p, "attending")).toEqual({ kind: "unchanged" });
    expect(people.activity).toEqual([]);
  });

  it("refuses declined to attending on a full event and leaves the row", async () => {
    const ev = await seedEvent({ capacity: 1 });
    const holder = await seedPerson();
    const p = await seedPerson();
    await seedStaffRsvp(ev, holder, "attending");
    await seedStaffRsvp(ev, p, "declined");
    people.clearCalls();
    expect(await setStatus(ev, p, "attending")).toEqual({ kind: "full" });
    expect((await rows(ev)).find((r) => r.person_id === p)?.status).toBe("declined");
    expect(people.activity).toEqual([]);
  });

  it("lets attending move to maybe on a full event", async () => {
    const ev = await seedEvent({ capacity: 1 });
    const p = await seedPerson();
    await seedStaffRsvp(ev, p, "attending");
    expect(await setStatus(ev, p, "maybe")).toEqual({ kind: "changed" });
  });

  it("frees the seat when a member moves to declined", async () => {
    const ev = await seedEvent({ capacity: 1 });
    const a = await seedPerson();
    const b = await seedPerson();
    expect(await setStatus(ev, a, "attending")).toEqual({
      kind: "added",
      rsvpId: expect.any(String),
    });
    expect(await setStatus(ev, b, "attending")).toEqual({ kind: "full" });
    expect(await setStatus(ev, a, "declined")).toEqual({ kind: "changed" });
    expect(await setStatus(ev, b, "attending")).toEqual({
      kind: "added",
      rsvpId: expect.any(String),
    });
  });

  it("gives the last seat to exactly one of two racing members", async () => {
    const ev = await seedEvent({ capacity: 1 });
    const a = await seedPerson();
    const b = await seedPerson();
    const results = await Promise.all([
      setStatus(ev, a, "attending"),
      setStatus(ev, b, "attending"),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["added", "full"]);
    expect(await rows(ev)).toHaveLength(1);
  });

  it("lists only RSVPs to published events, newest first", async () => {
    const live = await seedEvent({ title: "Live" });
    const older = await seedEvent({ title: "Older" });
    const draft = await seedEvent({ status: "draft", startDate: TOMORROW, endDate: TOMORROW });
    const later = await seedEvent({ publishAt: new Date(clock.getTime() + 3_600_000) });
    const p = await seedPerson();
    await seedStaffRsvp(older, p, "maybe", new Date(clock.getTime() - 5000));
    await seedStaffRsvp(live, p, "attending", new Date(clock.getTime() - 1000));
    await seedStaffRsvp(draft, p);
    await seedStaffRsvp(later, p);
    const listed = await withAppTransaction(app, scope, (tx) =>
      listMemberRsvpsIn(tx, scope, { personId: p, now: clock, limit: 200 }),
    );
    expect(listed.map((r) => [r.eventId, r.eventTitle, r.status])).toEqual([
      [live, "Live", "attending"],
      [older, "Older", "maybe"],
    ]);
    expect(listed[0]?.createdAt).toBeInstanceOf(Date);
  });

  it("returns the published event id only for a published event past publish_at", async () => {
    const draft = await seedEvent({ status: "draft" });
    const future = await seedEvent({ publishAt: new Date(clock.getTime() + 3_600_000) });
    const ended = await seedEvent({ startDate: YESTERDAY, endDate: YESTERDAY });
    const read = (eventId: string) =>
      withAppTransaction(app, scope, (tx) =>
        readPublishedEventIn(tx, scope, { eventId, now: clock }),
      );
    expect(await read(draft)).toBeNull();
    expect(await read(future)).toBeNull();
    expect(await read(ended)).toBe(ended);
    expect(await read(newId())).toBeNull();
  });

  it("reads only the caller's own RSVP, and never a minor's", async () => {
    const ev = await seedEvent();
    const mine = await seedPerson();
    const other = await seedPerson();
    const child = await seedPerson("minor");
    await seedStaffRsvp(ev, other, "maybe");
    await seedStaffRsvp(ev, child, "attending");
    const read = (personId: string) =>
      withAppTransaction(app, scope, (tx) =>
        readMemberRsvpIn(tx, scope, { personId, eventId: ev }),
      );
    expect(await read(mine)).toBeNull();
    expect(await read(other)).toMatchObject({ status: "maybe" });
    const listed = await withAppTransaction(app, scope, (tx) =>
      listMemberRsvpsIn(tx, scope, { personId: mine, now: clock, limit: 200 }),
    );
    expect(listed).toEqual([]);
    const childId = child;
    expect(JSON.stringify(listed)).not.toContain(childId);
  });
});
