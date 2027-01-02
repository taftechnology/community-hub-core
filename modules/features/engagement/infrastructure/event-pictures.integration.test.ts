import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, uploadKey, type FilePurpose } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";

import { createFakePeoplePort } from "../test/fixtures/fake-people.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  createEventsRepository,
  type CreateEventInput,
  type EventDetail,
  type EventsLogEvent,
  type EventsRepository,
} from "./events.js";

// Synthetic data only. 2026-06-10T16:00Z is 2026-06-11 02:00 in Sydney.
const T0 = new Date("2026-06-10T16:00:00.000Z");
const LATER = new Date("2026-06-12T00:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const BASE_URL = "https://cdn.example.test";

const ACTOR = randomUUID();
const OTHER_ACTOR = randomUUID();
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
    people: createFakePeoplePort(),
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
  repo = build();
});

afterEach(async () => {
  try {
    await direct`delete from app.events where org_id = ${a1.orgId}::uuid`;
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

function change(event: EventDetail, over: Partial<CreateEventInput> = {}) {
  return repo.update(a1, {
    ...fields(over),
    id: event.id,
    expectedUpdatedAt: event.updatedAt,
    actorUserId: ACTOR,
  });
}

const tick = () => {
  clock = new Date(clock.getTime() + 1000);
};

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

async function removals(): Promise<number> {
  const found = await direct<{ n: number }[]>`
    select count(*)::int as n from app.public_file_removals where org_id = ${a1.orgId}::uuid
  `;
  return found[0]?.n ?? 0;
}

async function fileCount(): Promise<number> {
  const found = await direct<{ n: number }[]>`
    select count(*)::int as n from app.files where org_id = ${a1.orgId}::uuid
  `;
  return found[0]?.n ?? 0;
}

const eventCount = async () =>
  (await direct`select id from app.events where org_id = ${a1.orgId}::uuid`).length;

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

describe("event pictures: save", () => {
  it("keeps a draft's pictures private and unconfirmed", async () => {
    const banner = await shown("Tables under trees");
    const second = await shown("   ");
    const event = await repo.create(
      a1,
      fields({ action: "draft", banner, gallery: [second] }),
      actor,
    );
    expect(event.banner).toMatchObject({
      fileId: banner.fileId,
      alt: "Tables under trees",
      confirmed: false,
    });
    expect(event.banner?.url).toBe("https://download.invalid/signed");
    expect(event.gallery.map((p) => [p.fileId, p.alt])).toEqual([[second.fileId, null]]);
    expect(await rows(event.id)).toMatchObject([
      { role: "banner", position: 0, public_object_key: null, confirmed_at: null },
      { role: "gallery", position: 0, public_object_key: null, confirmed_at: null },
    ]);
    expect(publicKeys()).toEqual([]);
    expect(await repo.get(a1, { id: event.id, timeZone: SYDNEY })).toMatchObject({
      banner: { fileId: banner.fileId },
    });
  });

  it("publishes each picture with who confirmed it", async () => {
    const event = await published(3);
    const found = await rows(event.id);
    expect(found.map((r) => r.public_object_key).sort()).toEqual(publicKeys());
    expect(publicKeys()).toHaveLength(3);
    for (const row of found) {
      expect(row).toMatchObject({ confirmed_at: T0, confirmed_by: ACTOR });
    }
    expect(event.banner?.confirmed).toBe(true);
    expect(await removals()).toBe(0);
  });

  it("Publish with an unconfirmed picture is refused and copies nothing", async () => {
    for (const over of [{}, { publishAt: LATER }]) {
      await expect(
        repo.create(a1, fields({ ...over, banner: await shown() }), actor),
      ).rejects.toMatchObject({ code: "confirm_no_children", field: "noChildrenConfirmed" });
    }
    const draft = await repo.create(a1, fields({ action: "draft", banner: await shown() }), actor);
    tick();
    await expect(change(draft)).rejects.toMatchObject({ code: "confirm_no_children" });
    expect(publicKeys()).toEqual([]);
    expect(store.callsOf("putPublicCopy")).toHaveLength(0);
    expect(await eventCount()).toBe(1);
  });

  it("Change one picture on a published event asks again, words and order do not", async () => {
    const event = await published(3);
    const first = event.gallery[0]!;
    const second = event.gallery[1]!;
    const before = await rows(event.id);
    clock = LATER;

    const words = await change(event, { title: "Synthetic fete" });
    tick();
    const order = await repo.update(a1, {
      ...fields({
        title: "Synthetic fete",
        gallery: [
          { fileId: second.fileId, alt: "moved" },
          { fileId: first.fileId, alt: null },
        ],
      }),
      id: event.id,
      expectedUpdatedAt: words.updatedAt,
      actorUserId: OTHER_ACTOR,
    });
    expect(order.gallery.map((p) => [p.fileId, p.alt])).toEqual([
      [second.fileId, "moved"],
      [first.fileId, null],
    ]);
    const after = await rows(event.id);
    expect(after.map((r) => r.confirmed_by)).toEqual([ACTOR, ACTOR, ACTOR]);
    expect(after.map((r) => r.public_object_key).sort()).toEqual(
      before.map((r) => r.public_object_key).sort(),
    );

    const fresh = await shown();
    tick();
    const gallery = [{ fileId: first.fileId, alt: null }, fresh];
    await expect(change(order, { gallery })).rejects.toMatchObject({
      code: "confirm_no_children",
    });
    expect(publicKeys()).toHaveLength(3);
    const saved = await change(order, { gallery, noChildrenConfirmed: true });
    const found = await rows(saved.id);
    expect(found.find((r) => r.file_id === fresh.fileId)?.confirmed_at).toEqual(clock);
    expect(found.find((r) => r.file_id === first.fileId)?.confirmed_at).toEqual(T0);
    expect(publicKeys()).toHaveLength(3);
  });

  it("changes nothing for a key left out, and saves a change of pictures alone", async () => {
    const event = await published(2);
    const copies = publicKeys();
    tick();
    const same = await change(event);
    expect(same.updatedAt).toEqual(event.updatedAt);
    expect(await rows(event.id)).toHaveLength(2);
    expect(publicKeys()).toEqual(copies);

    const only = await change(event, { gallery: [] });
    expect(only.updatedAt).toEqual(clock);
    expect(only.banner?.fileId).toBe(event.banner?.fileId);
    expect(only.gallery).toEqual([]);
    expect(await rows(event.id)).toHaveLength(1);
  });

  it("keeps the confirmation when a picture moves between gallery and banner", async () => {
    const event = await published(2);
    const promoted = event.gallery[0]!.fileId;
    tick();
    await change(event, { banner: { fileId: promoted, alt: null }, gallery: [] });
    expect(await rows(event.id)).toMatchObject([
      { role: "banner", file_id: promoted, confirmed_by: ACTOR },
    ]);
    expect(publicKeys()).toHaveLength(1);
  });

  it("The fake store shows the copy deleted: a removed picture leaves at once", async () => {
    const event = await published(2);
    const gone = (await rows(event.id)).find((r) => r.role === "banner")!;
    const privateBefore = await fileCount();
    tick();
    await change(event, { banner: null });
    expect(publicKeys()).toHaveLength(1);
    expect(publicKeys()).not.toContain(gone.public_object_key);
    expect(cdn.invalidations.flat()).toEqual([`/${gone.public_object_key}`]);
    expect(await removals()).toBe(0);
    expect(await fileCount()).toBe(privateBefore - 1);
  });

  it("keeps a failed removal and does it with the next save", async () => {
    const event = await published(2);
    store.failOn.add("deletePublic");
    tick();
    const saved = await change(event, { banner: null });
    expect(await removals()).toBe(1);
    expect(publicKeys()).toHaveLength(2);
    store.failOn.delete("deletePublic");
    tick();
    await change(saved, { title: "Synthetic again" });
    expect(await removals()).toBe(0);
    expect(publicKeys()).toHaveLength(1);
  });

  it("Move to drafts removes the copies and the confirmation, and publishing again asks", async () => {
    for (const way of ["unpublish", "update"] as const) {
      const event = await published(2);
      tick();
      const draft =
        way === "unpublish"
          ? await repo.unpublish(a1, {
              id: event.id,
              expectedUpdatedAt: event.updatedAt,
              timeZone: SYDNEY,
              actorUserId: ACTOR,
            })
          : await change(event, { action: "draft" });
      expect(publicKeys(), way).toEqual([]);
      expect(await removals(), way).toBe(0);
      expect(cdn.invalidations.flat(), way).toHaveLength(way === "unpublish" ? 2 : 6);
      for (const row of await rows(event.id)) {
        expect(row, way).toMatchObject({
          public_object_key: null,
          confirmed_at: null,
          confirmed_by: null,
        });
      }
      expect(draft.gallery).toHaveLength(1);
      tick();
      await expect(change(draft)).rejects.toMatchObject({ code: "confirm_no_children" });
      const again = await change(draft, { noChildrenConfirmed: true });
      expect(publicKeys(), way).toHaveLength(2);
      tick();
      await change(again, { banner: null, gallery: [] });
    }
  });

  it("gives a duplicate its own files, kept as an unconfirmed draft", async () => {
    const event = await published(3);
    tick();
    const copy = await repo.duplicate(a1, { id: event.id, timeZone: SYDNEY }, actor);
    expect(copy.status).toBe("draft");
    expect(copy.banner?.alt).toBe("banner");
    expect(copy.gallery.map((p) => p.alt)).toEqual(["picture 1", "picture 2"]);
    const originals = new Set((await rows(event.id)).map((r) => r.file_id));
    for (const row of await rows(copy.id)) {
      expect(originals.has(row.file_id)).toBe(false);
      expect(row).toMatchObject({ public_object_key: null, confirmed_at: null });
    }
    expect(publicKeys()).toHaveLength(3);
  });

  it("leaves no files behind when a duplicate can't be copied", async () => {
    const event = await published(3);
    const before = await fileCount();
    let copies = 0;
    const flaky = build({
      ...files,
      copyFile: (scope, fileId) => {
        copies += 1;
        return copies === 3 ? Promise.reject(new Error("boom")) : files.copyFile(scope, fileId);
      },
    });
    await expect(
      flaky.duplicate(a1, { id: event.id, timeZone: SYDNEY }, actor),
    ).rejects.toMatchObject({ code: "pictures_failed" });
    expect(await eventCount()).toBe(1);
    expect(await fileCount()).toBe(before);
  });

  it("removes the copies and the files of a deleted event", async () => {
    const event = await published(2);
    await repo.delete(a1, { id: event.id, actorUserId: ACTOR });
    expect(publicKeys()).toEqual([]);
    expect(cdn.invalidations.flat()).toHaveLength(2);
    expect(await removals()).toBe(0);
    // The files stay until the event goes for good.
    expect(await fileCount()).toBe(2);
    await repo.deleteNow(a1, event.id);
    expect(await fileCount()).toBe(0);
    expect([...store.objects.keys()].filter((key) => key.startsWith("files/"))).toEqual([]);
  });

  it("A file of another community, purpose or event is refused with a field error", async () => {
    const taken = await published(1);
    const bad = [
      await picture(a2),
      await picture(a1, "community_logo"),
      taken.banner!.fileId,
      randomUUID(),
    ];
    // The check before the save let it through: the one inside the save still refuses.
    const unchecked = build({
      ...files,
      prepareAttach: (scope, fileId, purpose) =>
        files
          .prepareAttach(scope, fileId, purpose)
          .catch(() => ({ fileId, contentType: "image/jpeg", sizeBytes: 1 })),
    });
    for (const used of [repo, unchecked]) {
      for (const fileId of bad) {
        for (const action of ["draft", "publish"] as const) {
          await expect(
            used.create(
              a1,
              fields({ action, gallery: [{ fileId, alt: null }], noChildrenConfirmed: true }),
              actor,
            ),
          ).rejects.toMatchObject({
            name: "EventsError",
            code: "picture_invalid",
            field: "gallery",
          });
        }
      }
    }
    const fileId = await picture();
    await expect(
      repo.create(
        a1,
        fields({
          action: "draft",
          banner: { fileId, alt: null },
          gallery: [{ fileId, alt: null }],
        }),
        actor,
      ),
    ).rejects.toMatchObject({ code: "picture_invalid" });
    expect(await eventCount()).toBe(1);
    expect(publicKeys()).toHaveLength(1);
  });

  it("refuses a 13th gallery picture and a description over 200 characters", async () => {
    const gallery = Array.from({ length: 13 }, () => ({ fileId: randomUUID(), alt: null }));
    await expect(
      repo.create(a1, fields({ action: "draft", gallery }), actor),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.create(
        a1,
        fields({ action: "draft", banner: { fileId: randomUUID(), alt: "x".repeat(201) } }),
        actor,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("saves nothing when the third of four copies fails", async () => {
    let copies = 0;
    const flaky = build({
      ...files,
      publishCopy: (scope, fileId) => {
        copies += 1;
        return copies === 3 ? Promise.reject(new Error("boom")) : files.publishCopy(scope, fileId);
      },
    });
    const gallery = [await shown(), await shown(), await shown()];
    await expect(
      flaky.create(
        a1,
        fields({ banner: await shown(), gallery, noChildrenConfirmed: true }),
        actor,
      ),
    ).rejects.toMatchObject({ code: "pictures_failed" });
    expect(await eventCount()).toBe(0);
    expect(publicKeys()).toEqual([]);
  });

  it("leaves one set of copies when two saves run at once", async () => {
    const draft = await repo.create(
      a1,
      fields({ action: "draft", banner: await shown(), gallery: [await shown()] }),
      actor,
    );
    tick();
    const outcomes = await Promise.allSettled([
      change(draft, { noChildrenConfirmed: true }),
      change(draft, { noChildrenConfirmed: true }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
      reason: { code: "stale" },
    });
    expect((await rows(draft.id)).map((r) => r.public_object_key).sort()).toEqual(publicKeys());
    expect(publicKeys()).toHaveLength(2);
  });

  it("removes its own copies when the commit fails", async () => {
    await expect(
      repo.create(a1, fields({ banner: await shown(), noChildrenConfirmed: true }), actor, {
        onCommitting: () => Promise.reject(new Error("audit failed")),
      }),
    ).rejects.toThrow("audit failed");
    expect(publicKeys()).toEqual([]);
    expect(await eventCount()).toBe(0);
  });

  it("logs ids and counts only", async () => {
    const event = await published(2);
    await change(event, { banner: null });
    const text = JSON.stringify(logs);
    for (const secret of ["p/", "files/", "picture 1", "banner"]) {
      expect(text, secret).not.toContain(secret);
    }
  });
});

describe("event pictures: the confirmation hook", () => {
  const ids = (event: EventDetail) =>
    [...(event.banner === null ? [] : [event.banner]), ...event.gallery].map((p) => p.id);

  it("reports only the pictures a save newly confirms", async () => {
    const calls: { eventId: string; pictureIds: readonly string[] }[] = [];
    const hooks = {
      onPicturesConfirmed: (_tx: unknown, eventId: string, pictureIds: readonly string[]) => {
        calls.push({ eventId, pictureIds });
        return Promise.resolve();
      },
    };
    const banner = await shown("banner");
    const made = await repo.create(a1, fields({ banner, noChildrenConfirmed: true }), actor, hooks);
    expect(calls).toEqual([{ eventId: made.id, pictureIds: ids(made) }]);

    const save = (event: EventDetail, over: Partial<CreateEventInput>) => {
      tick();
      calls.length = 0;
      return repo.update(
        a1,
        { ...fields(over), id: event.id, expectedUpdatedAt: event.updatedAt, actorUserId: ACTOR },
        hooks,
      );
    };
    const words = await save(made, { title: "New words", noChildrenConfirmed: true });
    expect(calls).toEqual([]);
    const added = await save(words, { gallery: [await shown()], noChildrenConfirmed: true });
    expect(calls).toEqual([{ eventId: made.id, pictureIds: [added.gallery[0]?.id] }]);
    const draft = await save(added, { action: "draft", noChildrenConfirmed: true });
    expect(calls).toEqual([]);
    const again = await save(draft, { noChildrenConfirmed: true });
    expect(calls).toEqual([{ eventId: made.id, pictureIds: ids(again) }]);

    calls.length = 0;
    await repo.create(a1, fields({ action: "draft", banner: await shown() }), actor, hooks);
    tick();
    const out = await repo.unpublish(
      a1,
      {
        id: again.id,
        expectedUpdatedAt: again.updatedAt,
        actorUserId: ACTOR,
        timeZone: SYDNEY,
      },
      hooks,
    );
    await repo.duplicate(a1, { id: out.id, timeZone: SYDNEY }, actor, hooks);
    await repo.delete(a1, { id: out.id, actorUserId: ACTOR });
    expect(calls).toEqual([]);
  });

  it("rolls the save back when the hook fails", async () => {
    const onPicturesConfirmed = () => Promise.reject(new Error("audit down"));
    const banner = await shown("banner");
    await expect(
      repo.create(a1, fields({ banner, noChildrenConfirmed: true }), actor, {
        onPicturesConfirmed,
      }),
    ).rejects.toThrow("audit down");
    expect(await eventCount()).toBe(0);
    expect(publicKeys()).toEqual([]);

    const draft = await repo.create(a1, fields({ action: "draft", banner }), actor);
    tick();
    await expect(
      repo.update(
        a1,
        {
          ...fields({ title: "New words", noChildrenConfirmed: true }),
          id: draft.id,
          expectedUpdatedAt: draft.updatedAt,
          actorUserId: ACTOR,
        },
        { onPicturesConfirmed },
      ),
    ).rejects.toThrow("audit down");
    expect((await repo.get(a1, { id: draft.id, timeZone: SYDNEY })).title).toBe(draft.title);
    expect((await rows(draft.id))[0]?.confirmed_at).toBeNull();
    expect(publicKeys()).toEqual([]);
  });
});

describe("event pictures: a private link that can't be made", () => {
  it("gives no link, logs the error's class and the event's id, and lets reads and writes answer", async () => {
    store.failOn.add("presignGet");
    const banner = await shown("banner");
    const saved = await repo.create(a1, fields({ banner, noChildrenConfirmed: true }), actor);
    expect(saved.banner).toMatchObject({ fileId: banner.fileId, url: null });
    expect((await repo.get(a1, { id: saved.id, timeZone: SYDNEY })).banner?.url).toBeNull();
    expect(await eventCount()).toBe(1);
    const failures = logs.filter((log) => log.event === "events.pictures.link_failed");
    expect(failures).toHaveLength(2);
    expect(failures[0]).toEqual({
      event: "events.pictures.link_failed",
      eventId: saved.id,
      outcome: "error",
      errorClass: "Error",
    });
  });
});

describe("event pictures: a scheduled event", () => {
  async function scheduled(start = "2026-06-20"): Promise<EventDetail> {
    return repo.create(
      a1,
      fields({
        startDate: start,
        endDate: start,
        publishAt: LATER,
        banner: await shown(),
        gallery: [await shown()],
        noChildrenConfirmed: true,
      }),
      actor,
    );
  }

  it("A scheduled event has no public copy before its time", async () => {
    const event = await scheduled();
    expect(event.status).toBe("scheduled");
    expect(publicKeys()).toEqual([]);
    expect(await repo.promotePictures(a1, { timeZone: SYDNEY })).toBe(0);
    expect(publicKeys()).toEqual([]);
    expect((await rows(event.id)).map((r) => r.confirmed_by)).toEqual([ACTOR, ACTOR]);
  });

  it("copies nothing when a draft is scheduled or a live event is moved to a later time", async () => {
    const draft = await repo.create(a1, fields({ action: "draft", banner: await shown() }), actor);
    tick();
    const later = await change(draft, { publishAt: LATER, noChildrenConfirmed: true });
    expect(later.status).toBe("scheduled");
    expect(publicKeys()).toEqual([]);
    expect(store.callsOf("putPublicCopy")).toHaveLength(0);
    tick();
    const now = await change(later);
    expect(publicKeys()).toHaveLength(1);
    tick();
    await change(now, { publishAt: LATER });
    expect(publicKeys()).toEqual([]);
  });

  it("gets its copies after its time, once, also when two reads race", async () => {
    const event = await scheduled();
    clock = new Date(LATER.getTime() + 1);
    const done = await Promise.all([
      repo.promotePictures(a1, { timeZone: SYDNEY }),
      repo.promotePictures(a1, { timeZone: SYDNEY }),
    ]);
    expect(done.reduce((a, b) => a + b, 0)).toBe(1);
    expect((await rows(event.id)).map((r) => r.public_object_key).sort()).toEqual(publicKeys());
    expect(publicKeys()).toHaveLength(2);
  });

  it("copies three events at most in one read, soonest first", async () => {
    const ids: string[] = [];
    for (const day of ["23", "21", "24", "22"]) {
      ids.push((await scheduled(`2026-06-${day}`)).id);
    }
    clock = new Date(LATER.getTime() + 1);
    expect(await repo.promotePictures(a1, { timeZone: SYDNEY })).toBe(3);
    expect(publicKeys()).toHaveLength(6);
    expect((await rows(ids[2]!)).map((r) => r.public_object_key)).toEqual([null, null]);
    expect(await repo.promotePictures(a1, { timeZone: SYDNEY })).toBe(1);
    expect(publicKeys()).toHaveLength(8);
  });

  it("leaves an event without copies when one fails, and the next read tries again", async () => {
    const event = await scheduled();
    clock = new Date(LATER.getTime() + 1);
    let copies = 0;
    const flaky = build({
      ...files,
      publishCopy: (scope, fileId) => {
        copies += 1;
        return copies === 2 ? Promise.reject(new Error("boom")) : files.publishCopy(scope, fileId);
      },
    });
    expect(await flaky.promotePictures(a1, { timeZone: SYDNEY })).toBe(0);
    expect(publicKeys()).toEqual([]);
    expect((await rows(event.id)).map((r) => r.public_object_key)).toEqual([null, null]);
    expect(await repo.promotePictures(a1, { timeZone: SYDNEY })).toBe(1);
    expect(publicKeys()).toHaveLength(2);
  });
});

describe("event pictures: the website collection", () => {
  const read = () => repo.readPublic(a1, { timeZone: SYDNEY });
  const address = (fileKeys: string[]) => fileKeys.map((key) => `${BASE_URL}/${key}`).sort();

  it("gives a published event its banner and gallery, and others neither key", async () => {
    const event = await published(3);
    const [item] = await read();
    expect(item?.banner?.alt).toBe("banner");
    expect(item?.gallery?.map((p) => p.alt)).toEqual(["picture 1", "picture 2"]);
    expect([item?.banner?.url, ...(item?.gallery ?? []).map((p) => p.url)].sort()).toEqual(
      address(publicKeys()),
    );
    tick();
    await change(event, { banner: null, gallery: [] });
    const [bare] = await read();
    expect(bare).not.toHaveProperty("banner");
    expect(bare).not.toHaveProperty("gallery");
  });

  it("gives no address for a draft, a removed picture or a scheduled event before its time", async () => {
    await repo.create(a1, fields({ action: "draft", banner: await shown() }), actor);
    await repo.create(
      a1,
      fields({ publishAt: LATER, banner: await shown(), noChildrenConfirmed: true }),
      actor,
    );
    expect(await read()).toEqual([]);
    expect(publicKeys()).toEqual([]);
    const event = await published(2);
    tick();
    await change(event, { gallery: [] });
    const [item] = await read();
    expect(item?.banner).toBeDefined();
    expect(item).not.toHaveProperty("gallery");
  });

  it("makes a due event's copies on the first read, one set for two reads at once", async () => {
    await repo.create(
      a1,
      fields({ publishAt: LATER, banner: await shown(), noChildrenConfirmed: true }),
      actor,
    );
    clock = new Date(LATER.getTime() + 1);
    const [first, second] = await Promise.all([read(), read()]);
    expect(publicKeys()).toHaveLength(1);
    expect((await read())[0]?.banner).toEqual({ url: address(publicKeys())[0] });
    expect([first[0]?.banner, second[0]?.banner].some((banner) => banner !== undefined)).toBe(true);
  });

  it("answers the event without pictures when its copy fails", async () => {
    await repo.create(
      a1,
      fields({ publishAt: LATER, banner: await shown(), noChildrenConfirmed: true }),
      actor,
    );
    clock = new Date(LATER.getTime() + 1);
    store.failOn.add("putPublicCopy");
    const [item] = await read();
    expect(item?.title).toBe("Synthetic picnic");
    expect(item).not.toHaveProperty("banner");
    expect(publicKeys()).toEqual([]);
  });
});
