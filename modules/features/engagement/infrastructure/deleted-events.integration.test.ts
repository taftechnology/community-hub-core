import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, uploadKey, type FilePurpose } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";

import { createFakePeoplePort, type FakePeoplePort } from "../test/fixtures/fake-people.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  addPublicRsvpIn,
  createEventsRepository,
  listMemberRsvpsIn,
  readEventTitlesIn,
  readMemberRsvpIn,
  readOpenEventIn,
  readPublishedEventIn,
  type CreateEventInput,
  type EventDetail,
  type EventsLogEvent,
  type EventsRepository,
} from "./events.js";
import { eventExists, eventRsvpPersonIds } from "./item-email.js";
import { purgeDeletedEvents } from "../public/index.js";

// Delete, the Deleted list, Restore and Delete now of events, with their RSVPs and pictures (ADR
// 0056). The database's own clock decides when an event was deleted and when its time is up.
// Synthetic data only. 2026-06-10T16:00Z is 2026-06-11 02:00 in Sydney.
const T0 = new Date("2026-06-10T16:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const BASE_URL = "https://cdn.example.test";

const ACTOR = randomUUID();
const actor = { actorUserId: ACTOR };
const editor = { userId: ACTOR, permissions: ["events.manage", "settings.manage"] };

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let a1: Scope;
let a2: Scope;
let clock: Date;
let store: FakeObjectStore;
let cdn: FakePublicFileCdn;
let files: ReturnType<typeof createFilesService>;
let logs: EventsLogEvent[];
let repo: EventsRepository;
let people: FakePeoplePort;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

function build(service = files): EventsRepository {
  return createEventsRepository({
    sql: app,
    people,
    now: () => clock,
    logger: { log: (event) => logs.push(event) },
    pictures: { files: service, publicBaseUrl: BASE_URL },
  });
}

beforeEach(async () => {
  const runtime = loadRuntime();
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  a1 = await createScope(platform);
  const communityId = newId();
  await platform`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${communityId}, ${a1.orgId}, ${`scope-${communityId}`}, 'au')
  `;
  a2 = { orgId: a1.orgId, communityId };
  clock = new Date(T0);
  store = new FakeObjectStore();
  cdn = new FakePublicFileCdn();
  logs = [];
  files = createFilesService({ sql: app, store, cdn, now: () => clock });
  people = createFakePeoplePort();
  repo = build();
});

afterEach(async () => {
  try {
    await direct`delete from app.event_rsvps where org_id = ${a1.orgId}::uuid`;
    await direct`delete from app.events where org_id = ${a1.orgId}::uuid`;
    await direct`delete from app.persons where org_id = ${a1.orgId}::uuid`;
    await cleanScope(direct, a1);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

/** An uploaded and checked picture, as the admin leaves it before a save. */
async function picture(scope = a1, purpose: FilePurpose = "event_picture"): Promise<string> {
  const bytes = jpeg();
  const created = await files.createUpload(scope, editor, {
    purpose,
    contentType: "image/jpeg",
    size: bytes.length,
  });
  store.put(uploadKey(scope, created.uploadId), bytes);
  return files.completeUpload(scope, editor, created.uploadId);
}

const shown = async (alt: string | null = null) => ({ fileId: await picture(), alt });

function fields(over: Partial<CreateEventInput> = {}): CreateEventInput {
  return {
    title: "Synthetic picnic",
    description: "A synthetic event",
    categories: ["Community"],
    startDate: "2026-06-20",
    startTime: "10:00",
    endDate: "2026-06-20",
    endTime: "12:00",
    locationType: "online",
    onlinePlatform: "Zoom",
    meetingLink: "https://example.org/meet",
    action: "publish",
    timeZone: SYDNEY,
    ...over,
  };
}

interface Row {
  role: string;
  position: number;
  file_id: string;
  alt: string | null;
  public_object_key: string | null;
  confirmed_at: Date | null;
  confirmed_by: string | null;
}

function rows(eventId: string): Promise<Row[]> {
  return direct<Row[]>`
    select role, position, file_id, alt, public_object_key,
           no_children_confirmed_at as confirmed_at,
           no_children_confirmed_by_user_id as confirmed_by
    from app.event_pictures where event_id = ${eventId}::uuid
    order by role, position
  `;
}

const publicKeys = () => [...store.publicObjects.keys()].sort();

async function published(count = 2): Promise<EventDetail> {
  const gallery = [];
  for (let i = 1; i < count; i += 1) {
    gallery.push(await shown(`picture ${i}`));
  }
  return repo.create(
    a1,
    fields({ banner: await shown("banner"), gallery, noChildrenConfirmed: true }),
    actor,
  );
}

const inRequest = <T>(run: () => Promise<T>): Promise<T> =>
  withRequest({ requestId: newId() }, run);

const remove = (id: string) => repo.delete(a1, { id, ...actor });

const inScope = <T>(run: Parameters<typeof withAppTransaction<T>>[2]) =>
  withAppTransaction(app, a1, run);

const listedQuery = { timeZone: SYDNEY };

async function adult(): Promise<string> {
  const id = newId();
  await withAppTransaction(direct, a1, async (tx) => {
    await tx`
      insert into app.persons (
        id, org_id, community_id, version, is_minor, age_basis, given_name, family_name
      ) values (
        ${id}, ${a1.orgId}, ${a1.communityId}, 1, false, 'declared_adult', 'Synthetic', 'Adult'
      )
    `;
  });
  people.set({ id, name: "Synthetic Adult", email: null, phone: null });
  return id;
}

async function addRsvp(eventId: string, personId?: string) {
  const person = personId ?? (await adult());
  return inRequest(() =>
    repo.addRsvp(a1, { eventId, personId: person, status: "attending" }, actor),
  );
}

/** The event as it is stored, deleted or not, read past row level security. */
async function stored(id: string) {
  const [row] = await direct<Record<string, unknown>[]>`
    select * from app.events where id = ${id}::uuid
  `;
  return row;
}

async function rsvpCount(eventId: string): Promise<number> {
  const [row] = await direct<{ n: number }[]>`
    select count(*)::int as n from app.event_rsvps where event_id = ${eventId}::uuid
  `;
  return row?.n ?? 0;
}

async function fileStatuses(ids: readonly string[]): Promise<string[]> {
  const found = await direct<{ status: string }[]>`
    select distinct status from app.files where id = any(${[...ids]}::uuid[]) order by status
  `;
  return found.map((row) => row.status);
}

/** Moves a deletion into the past, which the trigger otherwise forbids. */
async function age(id: string, interval: string): Promise<void> {
  await direct.begin(async (tx) => {
    await tx`alter table app.events disable trigger user`;
    await tx`
      update app.events
      set deleted_at = now() - ${interval}::interval, deleted_by = ${ACTOR}::uuid
      where id = ${id}::uuid
    `;
    await tx`alter table app.events enable trigger user`;
  });
}

/** A hook that holds its transaction open until released. */
function held() {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (reached = resolve));
  return {
    inside,
    release,
    hook: async () => {
      reached();
      await gate;
    },
  };
}

/** Waits until a statement of this database is waiting for another's lock. */
async function untilBlocked(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const [row] = await direct<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `;
    if ((row?.n ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing is waiting for a lock");
}

const outcomes = (results: PromiseSettledResult<unknown>[]) =>
  results.map((result) =>
    result.status === "fulfilled" ? "done" : (result.reason as { code?: string }).code,
  );

const refused = async (run: () => Promise<unknown>, code: string) =>
  expect(run()).rejects.toMatchObject({ code });

/**
 * `app` with its next transaction held open on a second connection: just after it began, so the
 * database's `now()` is already fixed, or with its work done and not yet committed.
 */
function gatedSql(at: "begun" | "worked") {
  let release!: () => void;
  let reached!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (reached = resolve));
  const pause = async () => {
    reached();
    await open;
  };
  const sql = {
    begin: (work: (tx: unknown) => Promise<unknown>) =>
      app.begin(async (tx) => {
        if (at === "begun") {
          await pause();
        }
        const result = await work(tx);
        if (at === "worked") {
          await pause();
        }
        return result;
      }),
  } as unknown as typeof app;
  return { sql, inside, release };
}

/** Three seconds from now the item's 720 hours are over. */
const NEARLY_OVER = "719 hours 59 minutes 57 seconds";
const untilOver = () => new Promise((resolve) => setTimeout(resolve, 3500));
const unlessItWaits = <T>(work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 3000)),
  ]);

describe("a restore of an event that meets the timer", () => {
  const purge = () => inRequest(() => purgeDeletedEvents(app, files, a1, 50));

  async function nearlyOver() {
    const event = await published(2);
    await addRsvp(event.id);
    const pictures = await rows(event.id);
    await remove(event.id);
    await age(event.id, NEARLY_OVER);
    return { id: event.id, pictures, fileIds: pictures.map((row) => row.file_id) };
  }

  it(
    "is passed over by the timer while the restore holds it, and stays whole",
    { timeout: 30_000 },
    async () => {
      const { id, pictures, fileIds } = await nearlyOver();
      const gate = gatedSql("worked");
      const restoring = createEventsRepository({ sql: gate.sql, people, now: () => clock }).restore(
        a1,
        id,
      );
      await gate.inside;
      await untilOver();
      const taking = purge();
      const early = await unlessItWaits(taking);
      gate.release();
      await restoring;
      await taking;
      expect(early).toEqual({ ids: [], fileIds: [] });
      expect(await stored(id)).toMatchObject({ status: "draft", deleted_at: null });
      expect(await rsvpCount(id)).toBe(1);
      expect(await rows(id)).toEqual(pictures.map((row) => ({ ...row, public_object_key: null })));
      expect(await fileStatuses(fileIds)).toEqual(["ready"]);
    },
  );

  it(
    "is refused when the timer takes it first, and nothing of it is left",
    { timeout: 30_000 },
    async () => {
      const { id, fileIds } = await nearlyOver();
      const gate = gatedSql("begun");
      const outcome = Promise.allSettled([
        createEventsRepository({ sql: gate.sql, people, now: () => clock }).restore(a1, id),
      ]);
      await gate.inside;
      await untilOver();
      expect((await purge()).ids).toEqual([id]);
      gate.release();
      expect(outcomes(await outcome)).toEqual(["not_restorable"]);
      expect(await stored(id)).toBeUndefined();
      expect(await rsvpCount(id)).toBe(0);
      expect(await rows(id)).toEqual([]);
      expect(await fileStatuses(fileIds)).toEqual(["discarded"]);
    },
  );
});

describe("a deleted event", () => {
  it("is gone from every read, with its RSVPs, and comes back with a restore", async () => {
    const event = await published(2);
    const person = await adult();
    await addRsvp(event.id, person);
    const views = async () => ({
      list: (await repo.list(a1, listedQuery)).events.map((row) => row.id),
      recent: (await repo.recent(a1, SYDNEY)).events.map((row) => row.id),
      export: (await repo.listForExport(a1, listedQuery)).map((row) => row.title),
      website: (await repo.readPublic(a1, { timeZone: SYDNEY })).length,
      mine: (
        await inScope((tx) =>
          listMemberRsvpsIn(tx, a1, { personId: person, now: clock, limit: 10 }),
        )
      ).length,
      myRsvp:
        (await inScope((tx) =>
          readMemberRsvpIn(tx, a1, { personId: person, eventId: event.id }),
        )) !== null,
      published:
        (await inScope((tx) => readPublishedEventIn(tx, a1, { eventId: event.id, now: clock }))) !==
        null,
      open:
        (await inScope((tx) =>
          readOpenEventIn(tx, a1, {
            eventId: event.id,
            now: clock,
            timeZone: SYDNEY,
            forUpdate: false,
          }),
        )) !== null,
      title: (await inScope((tx) => readEventTitlesIn(tx, a1, [event.id]))).size,
      recipients: (await inScope((tx) => eventRsvpPersonIds(tx, a1, { eventId: event.id }))).length,
      exists: await inScope((tx) => eventExists(tx, a1, { eventId: event.id })),
    });
    const before = await views();

    expect(await remove(event.id)).toEqual({ deleted: 1 });

    expect(await views()).toEqual({
      list: [],
      recent: [],
      export: [],
      website: 0,
      mine: 0,
      myRsvp: false,
      published: false,
      open: false,
      title: 0,
      recipients: 0,
      exists: false,
    });
    await refused(() => repo.get(a1, { id: event.id, timeZone: SYDNEY }), "not_found");
    await refused(() => repo.view(a1, { id: event.id, timeZone: SYDNEY }), "not_found");
    await refused(
      () => repo.listRsvps(a1, { eventId: event.id, timeZone: SYDNEY, ...actor }),
      "not_found",
    );
    await refused(() => addRsvp(event.id), "not_found");
    await refused(() => remove(event.id), "not_found");
    await refused(() => repo.duplicate(a1, { id: event.id, timeZone: SYDNEY }, actor), "not_found");

    await repo.restore(a1, event.id);
    // A restored event is a draft, so only what needs no published event is back yet.
    const draft = await views();
    expect(draft).toMatchObject({
      list: [event.id],
      website: 0,
      myRsvp: true,
      published: false,
      title: 1,
      recipients: 1,
      exists: true,
    });
    expect(draft.export).toEqual(before.export);
  });

  it("keeps its rows and files, and loses its public copies and their keys", async () => {
    const event = await published(3);
    await addRsvp(event.id);
    const kept = await rows(event.id);
    expect(publicKeys()).toHaveLength(3);

    await remove(event.id);

    expect(await stored(event.id)).toMatchObject({ deleted_by: ACTOR, status: "published" });
    expect((await stored(event.id))?.deleted_at).toBeInstanceOf(Date);
    expect(await rsvpCount(event.id)).toBe(1);
    expect(await rows(event.id)).toEqual(kept.map((row) => ({ ...row, public_object_key: null })));
    expect(publicKeys()).toEqual([]);
    expect(await fileStatuses(kept.map((row) => row.file_id))).toEqual(["ready"]);
    await files.sweepStale(a1);
    for (const row of kept) {
      expect(store.objects.has(`files/${a1.orgId}/${a1.communityId}/${row.file_id}`)).toBe(true);
    }
    await expect(
      repo.create(
        a1,
        fields({ banner: { fileId: kept[0]!.file_id, alt: null }, noChildrenConfirmed: true }),
        actor,
      ),
    ).rejects.toMatchObject({ code: "picture_invalid" });
  });

  it("comes back as a draft that nothing publishes, and publishes under new keys", async () => {
    const event = await published(3);
    const kept = await rows(event.id);
    const oldKeys = publicKeys();
    await remove(event.id);
    await repo.restore(a1, event.id);

    expect(await stored(event.id)).toMatchObject({
      status: "draft",
      publish_at: null,
      deleted_at: null,
      deleted_by: null,
    });
    expect(await rows(event.id)).toEqual(kept.map((row) => ({ ...row, public_object_key: null })));
    expect(await repo.readPublic(a1, { timeZone: SYDNEY })).toEqual([]);
    expect(await repo.promotePictures(a1, { timeZone: SYDNEY })).toBe(0);
    expect(publicKeys()).toEqual([]);

    const draft = await repo.get(a1, { id: event.id, timeZone: SYDNEY });
    await repo.update(a1, {
      ...fields({ noChildrenConfirmed: true }),
      id: event.id,
      expectedUpdatedAt: draft.updatedAt,
      actorUserId: ACTOR,
    });
    expect(publicKeys()).toHaveLength(3);
    for (const key of oldKeys) {
      expect(publicKeys()).not.toContain(key);
    }
  });

  it("opens its pictures again after a restore, and not while it is deleted", async () => {
    const event = await published(2);
    const fileIds = (await rows(event.id)).map((row) => row.file_id);
    await remove(event.id);
    const linksBefore = store.callsOf("presignGet").length;
    await refused(() => repo.get(a1, { id: event.id, timeZone: SYDNEY }), "not_found");
    expect(store.callsOf("presignGet")).toHaveLength(linksBefore);

    await repo.restore(a1, event.id);
    await files.sweepStale(a1);

    const opened = await repo.get(a1, { id: event.id, timeZone: SYDNEY });
    expect([opened.banner, ...opened.gallery].map((picture) => picture?.url)).toEqual(
      fileIds.map(() => expect.stringMatching(/^https:/)),
    );
    for (const fileId of fileIds) {
      expect(store.objects.has(`files/${a1.orgId}/${a1.communityId}/${fileId}`)).toBe(true);
    }
  });

  it("is listed for this community with who deleted it", async () => {
    const event = await repo.create(a1, fields({ action: "draft" }), actor);
    await repo.create(a1, fields({ title: "Still live" }), actor);
    await remove(event.id);

    const page = await repo.listDeleted(a1);
    expect(page).toMatchObject({
      items: [{ id: event.id, title: "Synthetic picnic", deletedByUserId: ACTOR }],
      nextCursor: null,
    });
    const [item] = page.items;
    expect(item!.purgeAfter.getTime() - item!.deletedAt.getTime()).toBe(720 * 3_600_000);
    expect((await repo.listDeleted(a2)).items).toEqual([]);
  });

  it("restores and deletes now only what is in this community's list, for 720 hours", async () => {
    const live = await repo.create(a1, fields(), actor);
    const inTime = await repo.create(a1, fields(), actor);
    const over = await repo.create(a1, fields(), actor);
    await remove(inTime.id);
    await age(inTime.id, "719 hours 59 minutes");
    await age(over.id, "720 hours");

    expect((await repo.listDeleted(a1)).items.map((item) => item.id)).toEqual([inTime.id]);
    for (const [scope, id] of [
      [a1, live.id],
      [a1, over.id],
      [a1, randomUUID()],
      [a2, inTime.id],
    ] as const) {
      await refused(() => repo.restore(scope, id), "not_restorable");
      await refused(() => repo.deleteNow(scope, id), "not_restorable");
    }
    expect(await stored(over.id)).toBeDefined();
    expect(await stored(live.id)).toMatchObject({ deleted_at: null, status: "published" });
  });

  it("goes for good with Delete now, with its RSVPs, pictures and files", async () => {
    const event = await published(2);
    await addRsvp(event.id);
    const fileIds = (await rows(event.id)).map((row) => row.file_id);
    await remove(event.id);

    await repo.deleteNow(a1, event.id);

    expect(await stored(event.id)).toBeUndefined();
    expect(await rsvpCount(event.id)).toBe(0);
    expect(await rows(event.id)).toEqual([]);
    expect(await fileStatuses(fileIds)).toEqual([]);
    await files.sweepStale(a1);
    for (const fileId of fileIds) {
      expect(store.objects.has(`files/${a1.orgId}/${a1.communityId}/${fileId}`)).toBe(false);
    }
    await refused(() => repo.restore(a1, event.id), "not_restorable");
  });

  it("changes nothing when the audit cannot be written", async () => {
    const event = await published(2);
    const keys = publicKeys();
    const onCommitting = () => Promise.reject(new Error("audit down"));
    await expect(repo.delete(a1, { id: event.id, ...actor }, { onCommitting })).rejects.toThrow(
      "audit down",
    );
    expect((await stored(event.id))?.deleted_at).toBeNull();
    expect(publicKeys()).toEqual(keys);

    await remove(event.id);
    await expect(repo.restore(a1, event.id, { onCommitting })).rejects.toThrow("audit down");
    await expect(repo.deleteNow(a1, event.id, { onCommitting })).rejects.toThrow("audit down");
    expect((await stored(event.id))?.deleted_at).toBeInstanceOf(Date);
    expect(await rows(event.id)).toHaveLength(2);
  });
});

describe("two writes to an event at the same moment", () => {
  it.each([
    ["restore", "restore"],
    ["restore", "deleteNow"],
    ["deleteNow", "restore"],
    ["deleteNow", "deleteNow"],
  ] as const)("lets %s win over a %s", async (first, second) => {
    const event = await published(2);
    await remove(event.id);
    const winner = held();
    const one = repo[first](a1, event.id, { onCommitting: winner.hook });
    await winner.inside;
    const two = repo[second](a1, event.id);
    const results = Promise.allSettled([one, two]);
    await untilBlocked();
    winner.release();
    expect(outcomes(await results)).toEqual(["done", "not_restorable"]);
    expect((await stored(event.id)) === undefined).toBe(first === "deleteNow");
  });

  /** Holds a delete open, starts the other write, and answers with how both ended. */
  async function behindADelete(eventId: string, other: () => Promise<unknown>) {
    const winner = held();
    const deletion = repo.delete(a1, { id: eventId, ...actor }, { onCommitting: winner.hook });
    await winner.inside;
    const results = Promise.allSettled([deletion, other()]);
    await untilBlocked();
    winner.release();
    return outcomes(await results);
  }

  it("leaves an edit behind a delete with not_found", async () => {
    const event = await repo.create(a1, fields({ action: "draft" }), actor);
    const edit = () =>
      repo.update(a1, {
        ...fields({ title: "Edited", action: "publish" }),
        id: event.id,
        expectedUpdatedAt: event.updatedAt,
        actorUserId: ACTOR,
      });
    expect(await behindADelete(event.id, edit)).toEqual(["done", "not_found"]);
    expect(await stored(event.id)).toMatchObject({ title: "Synthetic picnic", status: "draft" });
  });

  it("leaves a new picture behind a delete with not_found, and keeps no new file or copy", async () => {
    const event = await published(1);
    const banner = await shown("new banner");
    const edit = () =>
      repo.update(a1, {
        ...fields({ banner, noChildrenConfirmed: true }),
        id: event.id,
        expectedUpdatedAt: event.updatedAt,
        actorUserId: ACTOR,
      });
    expect(await behindADelete(event.id, edit)).toEqual(["done", "not_found"]);
    expect(publicKeys()).toEqual([]);
    expect(await rows(event.id)).toHaveLength(1);
  });

  it("leaves a staff RSVP behind a delete with not_found", async () => {
    const event = await repo.create(a1, fields(), actor);
    expect(await behindADelete(event.id, () => addRsvp(event.id))).toEqual(["done", "not_found"]);
    expect(await rsvpCount(event.id)).toBe(0);
  });

  it("leaves a public RSVP behind a delete with a closed event", async () => {
    const event = await repo.create(a1, fields({ requireRsvp: true }), actor);
    const personId = await adult();
    const rsvp = () =>
      inRequest(() =>
        inScope(async (tx) => {
          const open = await readOpenEventIn(tx, a1, {
            eventId: event.id,
            now: clock,
            timeZone: SYDNEY,
            forUpdate: true,
          });
          if (open === null) {
            return "closed";
          }
          await addPublicRsvpIn(tx, a1, {
            event: open,
            source: "public",
            status: "attending",
            rsvpLimit: 10,
            now: clock,
            people,
            contact: () => Promise.resolve({ kind: "person", personId }),
          });
          return "added";
        }),
      );
    const winner = held();
    const deletion = repo.delete(a1, { id: event.id, ...actor }, { onCommitting: winner.hook });
    await winner.inside;
    const answer = rsvp();
    await untilBlocked();
    winner.release();
    await deletion;
    expect(await answer).toBe("closed");
  });

  it("keeps an RSVP that committed first through the delete", async () => {
    const event = await repo.create(a1, fields(), actor);
    const personId = await adult();
    const writer = held();
    const adding = inRequest(() =>
      repo.addRsvp(a1, { eventId: event.id, personId, status: "attending" }, actor, {
        onCommitting: writer.hook,
      }),
    );
    await writer.inside;
    const results = Promise.allSettled([adding, remove(event.id)]);
    await untilBlocked();
    writer.release();
    expect(outcomes(await results)).toEqual(["done", "done"]);
    expect(await rsvpCount(event.id)).toBe(1);
  });
});

describe("the timer deletes an event that has been in the Deleted list for 720 hours", () => {
  const purge = (service: typeof files | null = files, limit = 50) =>
    inRequest(() => purgeDeletedEvents(app, service ?? undefined, a1, limit));

  const purged = () =>
    direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
      select actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${a1.orgId}::uuid and action = 'engagement.event.purged'
    `;

  it("takes the event with its RSVPs, pictures and files, and keeps the contact", async () => {
    const due = await published(2);
    const young = await published(1);
    const live = await published(1);
    const person = await adult();
    await addRsvp(due.id, person);
    await addRsvp(young.id);
    await remove(due.id);
    await remove(young.id);
    await age(due.id, "720 hours 1 second");
    await age(young.id, "719 hours 59 minutes");
    const gone = [due.banner!.fileId, ...due.gallery.map((p) => p.fileId)];

    const result = await purge();
    expect(result.ids).toEqual([due.id]);
    expect([...result.fileIds].sort()).toEqual([...gone].sort());
    expect(await stored(due.id)).toBeUndefined();
    expect(await rsvpCount(due.id)).toBe(0);
    expect(await rows(due.id)).toEqual([]);
    expect(await fileStatuses(gone)).toEqual(["discarded"]);
    expect(await direct`select 1 from app.persons where id = ${person}`).toHaveLength(1);

    for (const kept of [young, live]) {
      expect(await stored(kept.id)).toBeDefined();
      expect(await fileStatuses([kept.banner!.fileId])).toEqual(["ready"]);
      expect(await rows(kept.id)).toHaveLength(1);
    }
    expect(await rsvpCount(young.id)).toBe(1);
    expect(await purged()).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [due.id] },
    ]);
    expect((await purge()).ids).toEqual([]);
    expect(await purged()).toHaveLength(1);
  });

  it("without a files service takes an event without pictures and leaves one with", async () => {
    const pictured = await published(1);
    const plain = await repo.create(a1, fields(), actor);
    await remove(pictured.id);
    await remove(plain.id);
    await age(pictured.id, "900 hours");
    await age(plain.id, "721 hours");
    expect((await purge(null, 1)).ids).toEqual([plain.id]);
    expect(await stored(pictured.id)).toBeDefined();
    expect(await fileStatuses([pictured.banner!.fileId])).toEqual(["ready"]);
  });

  it("leaves another community's event", async () => {
    const theirs = await repo.create(a2, fields(), actor);
    await repo.delete(a2, { id: theirs.id, ...actor });
    await age(theirs.id, "721 hours");
    expect((await purge()).ids).toEqual([]);
    expect(await stored(theirs.id)).toBeDefined();
  });
});
