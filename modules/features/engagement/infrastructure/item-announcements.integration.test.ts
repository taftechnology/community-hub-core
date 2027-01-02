import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, type FileActor, type FilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";

import { createFakePeoplePort } from "../test/fixtures/fake-people.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import { createBulletinsRepository, type BulletinsRepository } from "./bulletins.js";
import { createEventsRepository, type CreateEventInput, type EventsRepository } from "./events.js";
import type { ItemAnnouncer, ItemLiveChange } from "./item-announcer.js";
import {
  eventExists,
  eventRsvpPersonIds,
  readItemForEmail,
  type ReadItemForEmailInput,
} from "./item-email.js";
import {
  createNoticesRepository,
  type CreateNoticeInput,
  type NoticesRepository,
} from "./notices.js";

// Every write that can change whether an item is live tells the announcer, in the write's own
// transaction, and the item as its email reads it. Synthetic data only.

// 12:00 on 10 June 2026 in Sydney.
const T0 = new Date("2026-06-10T02:00:00.000Z");
const HOUR = 3_600_000;
const later = (hours: number) => new Date(T0.getTime() + hours * HOUR);
const ZONE = "Australia/Sydney";
const BASE_URL = "https://files.example.test";
const SITE = "https://parish.example.test";
const AUTHOR = randomUUID();
const STAFF = randomUUID();
const manager: FileActor = { userId: AUTHOR, permissions: ["bulletins.manage"] };

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let scope: Scope;
let clock: Date;
let files: FilesService;
let store: FakeObjectStore;
let told: ItemLiveChange[];
let refuse: boolean;
let savedZone: string | null;
let bulletins: BulletinsRepository;
let notices: NoticesRepository;
let events: EventsRepository;

const announcer: ItemAnnouncer = {
  async changed(_tx, _scope, change) {
    told.push(change);
    if (refuse) {
      throw new Error("synthetic refusal");
    }
  },
};

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
});

afterAll(async () => {
  await Promise.all([platform?.end(), app?.end(), direct?.end()]);
});

beforeEach(async () => {
  scope = await createScope(platform);
  clock = new Date(T0);
  told = [];
  refuse = false;
  savedZone = null;
  store = new FakeObjectStore();
  files = createFilesService({
    sql: app,
    store,
    cdn: new FakePublicFileCdn(),
    now: () => clock,
  });
  bulletins = createBulletinsRepository({
    sql: app,
    files,
    publicBaseUrl: BASE_URL,
    announcer,
    now: () => clock,
  });
  notices = createNoticesRepository({
    sql: app,
    announcer,
    communityZone: async () => savedZone,
    now: () => clock,
  });
  events = createEventsRepository({
    sql: app,
    people: createFakePeoplePort(),
    announcer,
    communityZone: async () => savedZone,
    now: () => clock,
  });
});

afterEach(async () => {
  await direct`delete from app.event_rsvps where org_id = ${scope.orgId}::uuid`;
  await direct`delete from app.events where org_id = ${scope.orgId}::uuid`;
  await direct`delete from app.notices where org_id = ${scope.orgId}::uuid`;
  await direct`delete from app.persons where org_id = ${scope.orgId}::uuid`;
  await direct`delete from app.households where org_id = ${scope.orgId}::uuid`;
  await cleanScope(direct, scope);
});

const inRequest = <T>(fn: () => Promise<T>): Promise<T> => withRequest({ requestId: newId() }, fn);

/** What was told since the last call, without the parts a test does not look at. */
function took() {
  const taken = told.map(({ type, id, wasLive, liveAt, wasDueAt, over, actorUserId }) => ({
    type,
    id,
    wasLive,
    liveAt: liveAt?.toISOString() ?? null,
    wasDueAt: wasDueAt?.toISOString() ?? null,
    over,
    actorUserId,
  }));
  told = [];
  return taken;
}

const iso = (date: Date) => date.toISOString();

async function count(table: "bulletins" | "notices" | "events"): Promise<number> {
  const rows = await direct<{ n: number }[]>`
    select count(*)::int as n from app.${direct(table)} where org_id = ${scope.orgId}::uuid
  `;
  return rows[0]!.n;
}

function pdfBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

async function pdf(): Promise<string> {
  const created = await files.createUpload(scope, manager, {
    purpose: "bulletin_pdf",
    contentType: "application/pdf",
    size: 2048,
  });
  store.put(`uploads/${scope.orgId}/${scope.communityId}/${created.uploadId}`, pdfBytes());
  await files.completeUpload(scope, manager, created.uploadId);
  return created.uploadId;
}

interface BulletinOptions {
  id?: string;
  status?: "draft" | "publish" | "archived";
  publishAt?: Date | null;
  fileId?: string;
  html?: string;
  announcement?: unknown;
}

function saveBulletin(
  opts: BulletinOptions = {},
  hooks?: Parameters<BulletinsRepository["save"]>[2],
) {
  const isPdf = opts.fileId !== undefined;
  return inRequest(() =>
    bulletins.save(
      scope,
      {
        ...(opts.id === undefined ? {} : { id: opts.id }),
        title: "Weekly bulletin",
        kind: isPdf ? "pdf" : "text",
        ...(isPdf ? { fileId: opts.fileId! } : { html: opts.html ?? "<p>News</p>" }),
        status: opts.status ?? "draft",
        publishAt: opts.publishAt ?? null,
        publishDate: null,
        timeZone: ZONE,
        actorUserId: AUTHOR,
        announcement: opts.announcement,
      },
      hooks,
    ),
  );
}

function noticeInput(over: Partial<CreateNoticeInput> = {}): CreateNoticeInput {
  return {
    title: "Working bee",
    html: "<p>Bring gloves.</p>",
    category: "general",
    priority: "medium",
    publishDate: "2026-06-10",
    expiryDate: null,
    isActive: true,
    timeZone: ZONE,
    ...over,
  };
}

const approver = { userId: STAFF, canApprove: true };
const writer = { userId: STAFF, canApprove: false };

const createNotice = (over: Partial<CreateNoticeInput> = {}, actor = approver) =>
  inRequest(() => notices.create(scope, noticeInput(over), actor));

function eventInput(over: Partial<CreateEventInput> = {}): CreateEventInput {
  return {
    title: "Parish Picnic",
    description: "Bring a plate to share.",
    categories: ["Community"],
    tags: [],
    startDate: "2026-06-20",
    startTime: "10:00",
    endDate: "2026-06-20",
    endTime: "11:30",
    locationType: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    onlinePlatform: null,
    meetingLink: null,
    capacity: null,
    requireRsvp: false,
    externalTicketingUrl: null,
    videoUrl: null,
    action: "publish",
    publishAt: null,
    timeZone: ZONE,
    ...over,
  };
}

const createEvent = (over: Partial<CreateEventInput> = {}) =>
  inRequest(() => events.create(scope, eventInput(over), { actorUserId: STAFF }));

describe("bulletins tell the announcer", () => {
  const b = (id: string, rest: object) => ({
    type: "bulletin",
    id,
    wasLive: false,
    liveAt: null,
    wasDueAt: null,
    over: false,
    actorUserId: AUTHOR,
    ...rest,
  });

  it("on every write that can change whether one is live", async () => {
    const draft = await saveBulletin();
    expect(took()).toEqual([b(draft.id, {})]);

    await saveBulletin({ id: draft.id, status: "publish", publishAt: later(5) });
    expect(took()).toEqual([b(draft.id, { liveAt: iso(later(5)) })]);

    await saveBulletin({ id: draft.id, status: "publish", publishAt: later(7) });
    expect(took()).toEqual([b(draft.id, { liveAt: iso(later(7)), wasDueAt: iso(later(5)) })]);

    const switched = { id: draft.id, timeZone: ZONE, actorUserId: STAFF };
    await inRequest(() => bulletins.setStatus(scope, { ...switched, status: "draft" }));
    expect(took()).toEqual([b(draft.id, { wasDueAt: iso(later(7)), actorUserId: STAFF })]);

    await inRequest(() => bulletins.setStatus(scope, { ...switched, status: "published" }));
    expect(took()).toEqual([b(draft.id, { liveAt: iso(T0), actorUserId: STAFF })]);

    await saveBulletin({ id: draft.id, status: "archived" });
    expect(took()).toEqual([b(draft.id, { wasLive: true })]);

    const copy = await inRequest(() =>
      bulletins.duplicate(scope, { id: draft.id, actorUserId: STAFF }),
    );
    expect(took()).toEqual([b(copy.id, { actorUserId: STAFF })]);
  });

  it("for each one of a bulk delete", async () => {
    const live = await saveBulletin({ status: "publish" });
    const due = await saveBulletin({ status: "publish", publishAt: later(3) });
    took();
    await inRequest(() =>
      bulletins.deleteMany(scope, [live.id, due.id], undefined, {
        actorUserId: STAFF,
        announcement: "asked",
      }),
    );
    expect(told.map((change) => change.request)).toEqual(["asked", "asked"]);
    expect(took()).toEqual(
      expect.arrayContaining([
        b(live.id, { wasLive: true, actorUserId: STAFF }),
        b(due.id, { wasDueAt: iso(later(3)), actorUserId: STAFF }),
      ]),
    );
    await expect(inRequest(() => bulletins.deleteMany(scope, [live.id]))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("passes what the route asked on as it is", async () => {
    const asked = { confirmed: true };
    await saveBulletin({ announcement: asked });
    expect(told[0]!.request).toBe(asked);
  });

  it("publishes on time with nobody looking, and tells then and not before", async () => {
    const due = await saveBulletin({ status: "publish", publishAt: later(2) });
    took();
    expect(await bulletins.promoteDue(scope)).toBe(0);
    expect(took()).toEqual([]);

    clock = later(2.5);
    expect(await bulletins.promoteDue(scope)).toBe(1);
    expect(took()).toEqual([b(due.id, { liveAt: iso(later(2.5)), actorUserId: null })]);
    expect(await bulletins.promoteDue(scope)).toBe(0);
    expect(took()).toEqual([]);
  });

  it("rolls the write back when the announcer throws", async () => {
    const draft = await saveBulletin();
    refuse = true;
    await expect(saveBulletin({ id: draft.id, status: "publish" })).rejects.toThrow(
      "synthetic refusal",
    );
    await expect(saveBulletin()).rejects.toThrow("synthetic refusal");
    await expect(
      inRequest(() => bulletins.deleteMany(scope, [draft.id], undefined, { actorUserId: STAFF })),
    ).rejects.toThrow("synthetic refusal");
    expect(await count("bulletins")).toBe(1);
    expect((await bulletins.get(scope, draft.id)).status).toBe("draft");
  });

  it("leaves a due bulletin scheduled when the announcer throws on publishing it", async () => {
    const due = await saveBulletin({ status: "publish", publishAt: later(1) });
    clock = later(2);
    refuse = true;
    await bulletins.promoteDue(scope);
    expect((await bulletins.get(scope, due.id)).status).toBe("scheduled");
  });
});

describe("a stale write and a publish", () => {
  it("cannot put a published bulletin back to scheduled", async () => {
    const due = await saveBulletin({ status: "publish", publishAt: later(1) });
    took();
    let published = false;
    const saved = await saveBulletin(
      { id: due.id, status: "publish", publishAt: later(1) },
      {
        afterRead: async () => {
          if (!published) {
            published = true;
            clock = later(2);
            await bulletins.promoteDue(scope);
          }
        },
      },
    );
    expect(saved.status).toBe("published");
    expect((await bulletins.get(scope, due.id)).status).toBe("published");
    // The publish, then the save as made from a fresh read.
    expect(took().map((change) => change.wasLive)).toEqual([false, true]);
  });

  async function publicCopies(id: string) {
    const rows = await direct<{ key: string | null; removals: number }[]>`
      select b.public_object_key as key,
        (select count(*)::int from app.public_file_removals r where r.org_id = b.org_id) as removals
      from app.bulletins b where b.id = ${id}::uuid
    `;
    const copies = [...store.publicObjects.keys()];
    return { key: rows[0]!.key, copies };
  }

  it("keeps one public copy of a PDF saved at the moment it is published", async () => {
    const fileId = await pdf();
    const due = await saveBulletin({ fileId, status: "publish", publishAt: later(1) });
    let published = false;
    await saveBulletin(
      { id: due.id, fileId, status: "publish", publishAt: later(1) },
      {
        afterRead: async () => {
          if (!published) {
            published = true;
            clock = later(2);
            await bulletins.promoteDue(scope);
          }
        },
      },
    );
    const found = await publicCopies(due.id);
    expect(found.key).not.toBeNull();
    expect(found.copies).toEqual([found.key]);
  });

  it.each([
    ["draft", null],
    ["publish", 9],
  ] as const)("leaves no public copy of a PDF put to %s at that moment", async (status, hours) => {
    const fileId = await pdf();
    const due = await saveBulletin({ fileId, status: "publish", publishAt: later(1) });
    let published = false;
    const saved = await saveBulletin(
      {
        id: due.id,
        fileId,
        status,
        publishAt: hours === null ? null : later(hours),
      },
      {
        afterRead: async () => {
          if (!published) {
            published = true;
            clock = later(2);
            await bulletins.promoteDue(scope);
          }
        },
      },
    );
    expect(saved.status).toBe(hours === null ? "draft" : "scheduled");
    const found = await publicCopies(due.id);
    expect(found.key).toBeNull();
    expect(found.copies).toEqual([]);
  });

  it("gives up with a conflict after three tries", async () => {
    const draft = await saveBulletin();
    let tries = 0;
    await expect(
      saveBulletin(
        { id: draft.id, status: "publish" },
        {
          afterRead: async () => {
            tries += 1;
            await direct`
              update app.bulletins set publish_at = ${later(tries)} where id = ${draft.id}::uuid
            `;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(tries).toBe(3);
  });
});

describe("notices tell the announcer", () => {
  const n = (id: string, rest: object) => ({
    type: "notice",
    id,
    wasLive: false,
    liveAt: null,
    wasDueAt: null,
    over: false,
    actorUserId: STAFF,
    ...rest,
  });
  // 8:00 am on 10 June 2026 in Sydney.
  const EIGHT = "2026-06-09T22:00:00.000Z";

  it("on every write that can change whether one is live", async () => {
    const pending = await createNotice({}, writer);
    expect(took()).toEqual([n(pending.id, {})]);

    const review = { id: pending.id, timeZone: ZONE };
    const approved = await inRequest(() =>
      notices.approve(scope, { ...review, expectedUpdatedAt: pending.updatedAt }, approver),
    );
    expect(took()).toEqual([n(pending.id, { liveAt: EIGHT })]);

    // Approving again changes nothing, and still tells: the email switch may have changed.
    await inRequest(() =>
      notices.approve(scope, { ...review, expectedUpdatedAt: approved.updatedAt }, approver),
    );
    expect(took()).toEqual([n(pending.id, { wasLive: true, liveAt: EIGHT })]);

    const save = (expectedUpdatedAt: Date, over: Partial<CreateNoticeInput> = {}) =>
      inRequest(() =>
        notices.update(
          scope,
          { ...noticeInput(over), id: pending.id, expectedUpdatedAt },
          approver,
        ),
      );
    await save(approved.updatedAt);
    expect(took()).toEqual([n(pending.id, { wasLive: true, liveAt: EIGHT })]);

    const off = await save(approved.updatedAt, { isActive: false });
    expect(took()).toEqual([n(pending.id, { wasLive: true })]);

    await inRequest(() =>
      notices.reject(scope, { ...review, expectedUpdatedAt: off.updatedAt }, approver),
    );
    expect(took()).toEqual([n(pending.id, {})]);

    const copy = await inRequest(() => notices.duplicate(scope, review, approver));
    expect(took()).toEqual([n(copy.id, {})]);
  });

  it("goes at 8:00 am on its date in the community's zone, across daylight saving", async () => {
    savedZone = "Australia/Sydney";
    const before = await createNotice({ publishDate: "2026-10-03" });
    const after = await createNotice({ publishDate: "2026-10-04" });
    expect(took()).toEqual([
      n(before.id, { liveAt: "2026-10-02T22:00:00.000Z" }),
      n(after.id, { liveAt: "2026-10-03T21:00:00.000Z" }),
    ]);
    // The saved zone counts over the one the browser sent.
    savedZone = "Australia/Perth";
    const perth = await createNotice({ publishDate: "2026-06-12" });
    expect(took()).toEqual([n(perth.id, { liveAt: "2026-06-12T00:00:00.000Z" })]);
  });

  it("is not live at 7:00 am on its date, and is at 8:00", async () => {
    clock = new Date("2026-06-09T21:00:00.000Z");
    const early = await createNotice();
    expect(took()).toEqual([n(early.id, { liveAt: EIGHT })]);
    await inRequest(() =>
      notices.update(
        scope,
        { ...noticeInput(), id: early.id, expectedUpdatedAt: early.updatedAt },
        approver,
      ),
    );
    expect(took()).toEqual([n(early.id, { liveAt: EIGHT })]);
    clock = new Date(EIGHT);
    await inRequest(() =>
      notices.update(
        scope,
        { ...noticeInput(), id: early.id, expectedUpdatedAt: early.updatedAt },
        approver,
      ),
    );
    expect(took()).toEqual([n(early.id, { wasLive: true, liveAt: EIGHT })]);
  });

  it("says an expired one is over, and tells each one of a bulk delete", async () => {
    const expired = await createNotice({ publishDate: "2026-06-01", expiryDate: "2026-06-09" });
    const live = await createNotice();
    expect(took().map((change) => change.over)).toEqual([true, false]);
    await inRequest(() =>
      notices.deleteMany(scope, [expired.id, live.id], undefined, { actorUserId: STAFF }),
    );
    expect(took()).toEqual(
      expect.arrayContaining([n(expired.id, { wasLive: true }), n(live.id, { wasLive: true })]),
    );
    await expect(inRequest(() => notices.deleteMany(scope, [live.id]))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("rolls the write back when the announcer throws", async () => {
    const live = await createNotice();
    refuse = true;
    await expect(createNotice()).rejects.toThrow("synthetic refusal");
    await expect(
      inRequest(() => notices.deleteMany(scope, [live.id], undefined, { actorUserId: STAFF })),
    ).rejects.toThrow("synthetic refusal");
    expect(await count("notices")).toBe(1);
  });
});

describe("events tell the announcer", () => {
  const e = (id: string, rest: object) => ({
    type: "event",
    id,
    wasLive: false,
    liveAt: null,
    wasDueAt: null,
    over: false,
    actorUserId: STAFF,
    ...rest,
  });

  it("on every write that can change whether one is live", async () => {
    const draft = await createEvent({ action: "draft" });
    expect(took()).toEqual([e(draft.id, {})]);

    const save = (expectedUpdatedAt: Date, over: Partial<CreateEventInput> = {}) =>
      inRequest(() =>
        events.update(scope, {
          ...eventInput(over),
          id: draft.id,
          expectedUpdatedAt,
          actorUserId: STAFF,
        }),
      );
    const scheduled = await save(draft.updatedAt, { publishAt: later(4) });
    expect(took()).toEqual([e(draft.id, { liveAt: iso(later(4)) })]);

    clock = later(5);
    const live = await save(scheduled.updatedAt, { publishAt: later(4) });
    expect(took()).toEqual([e(draft.id, { wasLive: true, liveAt: iso(later(4)) })]);
    await save(live.updatedAt, { publishAt: later(4) });
    expect(took()).toEqual([e(draft.id, { wasLive: true, liveAt: iso(later(4)) })]);

    const unpublish = (expectedUpdatedAt: Date) =>
      inRequest(() =>
        events.unpublish(scope, {
          id: draft.id,
          expectedUpdatedAt,
          timeZone: ZONE,
          actorUserId: STAFF,
        }),
      );
    const unpublished = await unpublish(live.updatedAt);
    expect(took()).toEqual([e(draft.id, { wasLive: true })]);
    await unpublish(unpublished.updatedAt);
    expect(took()).toEqual([e(draft.id, {})]);

    const copy = await inRequest(() =>
      events.duplicate(scope, { id: draft.id, timeZone: ZONE }, { actorUserId: STAFF }),
    );
    expect(took()).toEqual([e(copy.id, {})]);

    await inRequest(() => events.delete(scope, { id: draft.id, actorUserId: STAFF }));
    expect(took()).toEqual([e(draft.id, {})]);
  });

  it("says one that has ended is over", async () => {
    const past = await createEvent({ startDate: "2026-06-10", endDate: "2026-06-10" });
    const tonight = await createEvent({
      startDate: "2026-06-10",
      endDate: "2026-06-10",
      startTime: "18:00",
      endTime: "19:00",
    });
    expect(took()).toEqual([
      e(past.id, { liveAt: iso(T0), over: true }),
      e(tonight.id, { liveAt: iso(T0) }),
    ]);
  });

  it("rolls the write back when the announcer throws", async () => {
    const live = await createEvent();
    refuse = true;
    await expect(createEvent()).rejects.toThrow("synthetic refusal");
    await expect(
      inRequest(() => events.delete(scope, { id: live.id, actorUserId: STAFF })),
    ).rejects.toThrow("synthetic refusal");
    expect(await count("events")).toBe(1);
  });
});

describe("every repository method is decided", () => {
  // A new method fails here until someone says whether it can change whether an item is live.
  // "tells" methods are exercised by the tests above.
  const METHODS = {
    bulletins: {
      tells: ["save", "setStatus", "duplicate", "deleteMany", "promoteDue"],
      // readPublic publishes through promoteDue; view and download count only. A restored
      // bulletin is a draft or archived, and Delete now takes one that is hidden already.
      never: [
        "recent",
        "list",
        "get",
        "view",
        "open",
        "download",
        "readPublic",
        "listDeleted",
        "restore",
        "deleteNow",
      ],
    },
    notices: {
      tells: ["create", "update", "approve", "reject", "duplicate", "deleteMany"],
      // Pinning orders the list only. A restored notice is switched off, and Delete now takes one
      // that is hidden already.
      never: [
        "recent",
        "list",
        "listForExport",
        "get",
        "view",
        "pin",
        "unpin",
        "readPublic",
        "listDeleted",
        "restore",
        "deleteNow",
      ],
    },
    events: {
      tells: ["create", "update", "unpublish", "duplicate", "delete"],
      // An RSVP does not change the event. A restored event is a draft, and Delete now takes one
      // that is hidden already.
      never: [
        "list",
        "recent",
        "listForExport",
        "get",
        "view",
        "listRsvps",
        "listRsvpsForExport",
        "addRsvp",
        "deleteRsvp",
        "readPublic",
        // Makes the public copies of an event that is already live.
        "promotePictures",
        "listDeleted",
        "restore",
        "deleteNow",
      ],
    },
  };

  it.each(["bulletins", "notices", "events"] as const)("%s", (name) => {
    const repo = { bulletins, notices, events }[name];
    expect(Object.keys(repo).sort()).toEqual(
      [...METHODS[name].tells, ...METHODS[name].never].sort(),
    );
  });
});

describe("an item as its email reads it", () => {
  const read = (
    type: ReadItemForEmailInput["type"],
    id: string,
    over: Partial<ReadItemForEmailInput> = {},
  ) =>
    withAppTransaction(app, scope, (tx) =>
      readItemForEmail(tx, scope, {
        type,
        id,
        website: SITE,
        now: clock,
        timeZone: ZONE,
        publicBaseUrl: BASE_URL,
        ...over,
      }),
    );

  it("reads a bulletin's text, and a due one is not gone", async () => {
    const draft = await saveBulletin({ html: "<h2>Sunday</h2><ul><li>Tea</li></ul>" });
    expect(await read("bulletin", draft.id)).toEqual({ state: "gone" });
    await saveBulletin({ id: draft.id, status: "publish", publishAt: later(1) });
    expect(await read("bulletin", draft.id)).toEqual({ state: "later", at: later(1) });
    expect(await read("bulletin", draft.id, { now: later(2) })).toMatchObject({ state: "live" });
    expect(await read("bulletin", newId())).toEqual({ state: "gone" });
  });

  it("links a PDF bulletin to its file, once it has a public copy", async () => {
    const due = await saveBulletin({
      fileId: await pdf(),
      status: "publish",
      publishAt: later(1),
    });
    clock = later(2);
    expect(await read("bulletin", due.id)).toEqual({
      state: "later",
      at: new Date(clock.getTime() + 60_000),
    });
    await bulletins.promoteDue(scope);
    const [row] = await direct<{ key: string }[]>`
      select public_object_key as key from app.bulletins where id = ${due.id}::uuid
    `;
    expect(await read("bulletin", due.id)).toEqual({
      state: "live",
      title: "Weekly bulletin",
      text: `Weekly bulletin\n\nRead the PDF: ${BASE_URL}/${row!.key}\nOur website: ${SITE}`,
    });
  });

  it("reads a notice from 8:00 am on its date until it expires", async () => {
    const notice = await createNotice({
      publishDate: "2026-06-12",
      expiryDate: "2026-06-13",
      link: "https://signup.example.test/bee",
    });
    const eight = new Date("2026-06-11T22:00:00.000Z");
    expect(await read("notice", notice.id)).toEqual({ state: "later", at: eight });
    expect(await read("notice", notice.id, { now: eight, website: null })).toEqual({
      state: "live",
      title: "Working bee",
      text: "Working bee\n\nBring gloves.\n\nMore information: https://signup.example.test/bee",
    });
    expect(await read("notice", notice.id, { now: new Date("2026-06-13T14:00:00.000Z") })).toEqual({
      state: "gone",
    });
    const pending = await createNotice({}, writer);
    expect(await read("notice", pending.id)).toEqual({ state: "gone" });
  });

  it("reads an event's date, time, place, text and ticket link", async () => {
    const event = await createEvent({
      externalTicketingUrl: "https://tickets.example.test/picnic",
      publishAt: later(1),
    });
    expect(await read("event", event.id)).toEqual({ state: "later", at: later(1) });
    expect(await read("event", event.id, { now: later(2) })).toEqual({
      state: "live",
      title: "Parish Picnic",
      text:
        "Parish Picnic\n\nSaturday 20 June 2026, 10:00 am to 11:30 am\n" +
        "12 Church St, Sydney NSW 2000\n\nBring a plate to share.\n\n" +
        `Tickets: https://tickets.example.test/picnic\nOur website: ${SITE}`,
    });
    expect(await read("event", event.id, { now: new Date("2026-06-20T01:30:00.000Z") })).toEqual({
      state: "gone",
    });
    const draft = await createEvent({ action: "draft" });
    expect(await read("event", draft.id)).toEqual({ state: "gone" });
  });

  it.each([
    ["online", true],
    ["hybrid", true],
    ["physical", false],
  ] as const)("shows the meeting link of an %s event: %s", async (locationType, shown) => {
    const event = await createEvent({
      locationType,
      onlinePlatform: "Zoom",
      meetingLink: "https://meet.example.test/room",
    });
    // A physical event keeps no link on save, so plant one.
    await direct`
      update app.events set meeting_link = 'https://meet.example.test/room'
      where id = ${event.id}::uuid
    `;
    const found = await read("event", event.id);
    expect(found.state === "live" && found.text.includes("https://meet.example.test/room")).toBe(
      shown,
    );
  });

  it("says whether an event is still there", async () => {
    const event = await createEvent();
    const exists = () =>
      withAppTransaction(app, scope, (tx) => eventExists(tx, scope, { eventId: event.id }));
    expect(await exists()).toBe(true);
    await inRequest(() => events.delete(scope, { id: event.id, actorUserId: STAFF }));
    expect(await exists()).toBe(false);
  });

  it("lists the contacts whose RSVP still counts", async () => {
    const event = await createEvent();
    const persons = [newId(), newId(), newId(), newId()];
    const statuses = ["attending", "maybe", "pending", "declined"];
    for (const [index, personId] of persons.entries()) {
      await direct`
        insert into app.persons (
          id, org_id, community_id, version, is_minor, age_basis, given_name, family_name
        ) values (
          ${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
          'Test', 'Person'
        )
      `;
      await direct`
        insert into app.event_rsvps (id, org_id, community_id, event_id, person_id, status, source, created_at)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${event.id}, ${personId},
                ${statuses[index]!}, 'public', now())
      `;
    }
    const ids = (eventId: string, personId?: string) =>
      withAppTransaction(app, scope, (tx) =>
        eventRsvpPersonIds(tx, scope, {
          eventId,
          ...(personId === undefined ? {} : { personId }),
        }),
      );
    expect((await ids(event.id)).sort()).toEqual(persons.slice(0, 3).sort());
    expect(await ids(event.id, persons[1])).toEqual([persons[1]]);
    expect(await ids(event.id, persons[3])).toEqual([]);
    expect(await ids(newId())).toEqual([]);
  });
});
