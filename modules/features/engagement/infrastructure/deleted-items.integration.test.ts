import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, type FileActor, type FilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";

import {
  listCurrentNoticesIn,
  listPublishedBulletinsIn,
  readPublicTitlesIn,
} from "../public/index.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  createBulletinsRepository,
  purgeDeletedBulletins,
  type BulletinsRepository,
} from "./bulletins.js";
import { createNoticesRepository, purgeDeletedNotices, type NoticesRepository } from "./notices.js";

// Delete, the Deleted list, Restore and Delete now of notices and bulletins (ADR 0056). The
// database's own clock decides when an item was deleted and when its time is up. Synthetic data
// only.

const T0 = new Date("2026-06-10T02:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const ZONE = "Australia/Sydney";
const BASE_URL = "https://files.example.test";
const STAFF = randomUUID();
const OTHER_STAFF = randomUUID();
const manager: FileActor = { userId: STAFF, permissions: ["bulletins.manage"] };
const approver = { userId: STAFF, canApprove: true };
const by = { actorUserId: STAFF };

type Scope = { orgId: string; communityId: string };
type Table = "bulletins" | "notices";

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let scope: Scope;
let other: Scope;
let clock: Date;
let store: FakeObjectStore;
let cdn: FakePublicFileCdn;
let files: FilesService;
let bulletins: BulletinsRepository;
let notices: NoticesRepository;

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
  const communityId = newId();
  await platform`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${communityId}, ${scope.orgId}, ${`scope-${communityId}`}, 'au')
  `;
  other = { orgId: scope.orgId, communityId };
  clock = new Date(T0);
  store = new FakeObjectStore();
  cdn = new FakePublicFileCdn();
  files = createFilesService({ sql: app, store, cdn, now: () => clock });
  bulletins = createBulletinsRepository({
    sql: app,
    files,
    publicBaseUrl: BASE_URL,
    now: () => clock,
  });
  notices = createNoticesRepository({ sql: app, now: () => clock });
});

afterEach(async () => {
  try {
    await direct`delete from app.notices where org_id = ${scope.orgId}::uuid`;
    await cleanScope(direct, scope);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

const inRequest = <T>(run: () => Promise<T>): Promise<T> =>
  withRequest({ requestId: newId() }, run);

async function checkedFile(): Promise<string> {
  const pdf = new Uint8Array(2048).fill(0x20);
  pdf.set(new TextEncoder().encode("%PDF-1.7"), 0);
  const created = await files.createUpload(scope, manager, {
    purpose: "bulletin_pdf",
    contentType: "application/pdf",
    size: 2048,
  });
  store.put(`uploads/${scope.orgId}/${scope.communityId}/${created.uploadId}`, pdf);
  await files.completeUpload(scope, manager, created.uploadId);
  return created.uploadId;
}

async function savePdf(
  over: {
    title?: string;
    status?: "draft" | "publish" | "archived";
    publishAt?: Date | null;
    id?: string;
    fileId?: string;
  } = {},
) {
  return inRequest(async () =>
    bulletins.save(scope, {
      ...(over.id === undefined ? {} : { id: over.id }),
      title: over.title ?? "Synthetic bulletin",
      kind: "pdf",
      fileId: over.fileId ?? (await checkedFile()),
      status: over.status ?? "draft",
      publishAt: over.publishAt ?? null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: STAFF,
    }),
  );
}

const noticeFields = (title: string) => ({
  title,
  html: "<p>Synthetic words</p>",
  link: null,
  category: "general" as const,
  priority: "medium" as const,
  publishDate: "2026-06-10",
  expiryDate: null,
  isActive: true,
  timeZone: ZONE,
});

const createNotice = (title = "Synthetic notice") =>
  inRequest(() => notices.create(scope, noticeFields(title), approver));

/** The row as it is stored, deleted or not, read past row level security. */
async function stored(table: Table, id: string) {
  const [row] = await direct<Record<string, unknown>[]>`
    select * from ${direct(`app.${table}`)} where id = ${id}::uuid
  `;
  return row;
}

/** Moves a deletion into the past, which the trigger otherwise forbids. */
async function age(table: Table, id: string, interval: string): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe(`alter table app.${table} disable trigger user`);
    await tx`
      update ${tx(`app.${table}`)}
      set deleted_at = now() - ${interval}::interval, deleted_by = ${STAFF}::uuid
      where id = ${id}::uuid
    `;
    await tx.unsafe(`alter table app.${table} enable trigger user`);
  });
}

async function fileStatus(id: string): Promise<string | undefined> {
  const [row] = await direct<{ status: string }[]>`
    select status from app.files where id = ${id}::uuid
  `;
  return row?.status;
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
  throw new Error("nothing waited");
}

const outcomes = (results: PromiseSettledResult<unknown>[]) =>
  results
    .map((r) => (r.status === "fulfilled" ? "done" : (r.reason as { code?: string }).code))
    .sort();

describe("deleting a bulletin", () => {
  it("hides it everywhere, takes the public copy down and keeps the file", async () => {
    const saved = await savePdf({ status: "publish" });
    const kept = await savePdf({ title: "Kept" });
    expect(await bulletins.deleteMany(scope, [saved.id], undefined, by)).toBe(1);

    const row = await stored("bulletins", saved.id);
    expect(row).toMatchObject({
      status: "published",
      public_object_key: null,
      deleted_by: STAFF,
    });
    expect(row?.deleted_at).toBeInstanceOf(Date);
    expect(store.publicObjects.size).toBe(0);
    expect(cdn.invalidations).toHaveLength(1);
    expect(await fileStatus(saved.fileId!)).toBe("ready");
    await files.sweepStale(scope);
    expect(store.objects.has(`files/${scope.orgId}/${scope.communityId}/${saved.fileId}`)).toBe(
      true,
    );

    for (const gone of [
      () => bulletins.get(scope, saved.id),
      () => bulletins.view(scope, saved.id),
      () => bulletins.open(scope, saved.id),
      () => bulletins.download(scope, saved.id),
      () => bulletins.setStatus(scope, { id: saved.id, status: "draft", timeZone: ZONE }),
      () => bulletins.duplicate(scope, { id: saved.id, actorUserId: STAFF }),
      () => savePdf({ id: saved.id }),
    ]) {
      await expect(gone()).rejects.toMatchObject({ code: "not_found" });
    }
    const list = await bulletins.list(scope);
    expect(list.bulletins.map((b) => b.id)).toEqual([kept.id]);
    expect(list.stats).toMatchObject({ total: 1, published: 0 });
    expect(await bulletins.recent(scope)).toEqual([]);
    expect(await bulletins.readPublic(scope)).toEqual([]);
    const forApp = await withAppTransaction(app, scope, async (tx) => ({
      items: await listPublishedBulletinsIn(tx, scope, { publicBaseUrl: BASE_URL, limit: 10 }),
      titles: [
        ...(await readPublicTitlesIn(tx, scope, {
          type: "bulletin",
          ids: [saved.id],
          now: clock,
          timeZone: ZONE,
        })),
      ],
    }));
    expect(JSON.stringify(forApp)).not.toContain(saved.id);
  });

  it("does not delete a second time, move the date or count it", async () => {
    const first = await savePdf();
    const second = await savePdf();
    await bulletins.deleteMany(scope, [first.id], undefined, by);
    const before = await stored("bulletins", first.id);
    let audited: readonly string[] = [];
    expect(
      await bulletins.deleteMany(
        scope,
        [first.id, second.id],
        {
          onCommitting: (_tx, ids) => {
            audited = ids;
            return Promise.resolve();
          },
        },
        { actorUserId: OTHER_STAFF },
      ),
    ).toBe(1);
    expect(audited).toEqual([second.id]);
    expect(await stored("bulletins", first.id)).toEqual(before);
    expect(await bulletins.deleteMany(scope, [first.id], undefined, by)).toBe(0);
  });

  it("never publishes a deleted scheduled bulletin", async () => {
    const due = await savePdf({ status: "publish", publishAt: new Date(T0.getTime() + HOUR) });
    await bulletins.deleteMany(scope, [due.id], undefined, by);
    clock = new Date(T0.getTime() + 2 * HOUR);
    expect(await bulletins.promoteDue(scope)).toBe(0);
    expect(await bulletins.readPublic(scope)).toEqual([]);
    expect(store.publicObjects.size).toBe(0);
  });

  it("needs to know who is deleting", async () => {
    const saved = await savePdf();
    await expect(bulletins.deleteMany(scope, [saved.id])).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("restoring a bulletin", () => {
  it("brings a published one back as a draft whose PDF opens, and publishing makes a new copy", async () => {
    const saved = await savePdf({ status: "publish" });
    const oldKey = [...store.publicObjects.keys()][0];
    await bulletins.deleteMany(scope, [saved.id], undefined, by);
    await bulletins.restore(scope, saved.id);

    const restored = await bulletins.get(scope, saved.id);
    expect(restored).toMatchObject({
      status: "draft",
      publishAt: null,
      publishedAt: null,
      hasPublicCopy: false,
      fileId: saved.fileId,
      publishDate: saved.publishDate,
    });
    expect(await stored("bulletins", saved.id)).toMatchObject({
      deleted_at: null,
      deleted_by: null,
    });
    expect(await bulletins.open(scope, saved.id)).toMatch(/^https:\/\//);
    expect(await bulletins.readPublic(scope)).toEqual([]);
    expect(store.publicObjects.size).toBe(0);

    await inRequest(() =>
      bulletins.setStatus(scope, {
        id: saved.id,
        status: "published",
        timeZone: ZONE,
        actorUserId: STAFF,
      }),
    );
    expect(store.publicObjects.size).toBe(1);
    expect([...store.publicObjects.keys()][0]).not.toBe(oldKey);
  });

  it("does not schedule a scheduled one again", async () => {
    const due = await savePdf({ status: "publish", publishAt: new Date(T0.getTime() + HOUR) });
    await bulletins.deleteMany(scope, [due.id], undefined, by);
    await bulletins.restore(scope, due.id);
    clock = new Date(T0.getTime() + 2 * HOUR);
    expect(await bulletins.promoteDue(scope)).toBe(0);
    expect(await bulletins.get(scope, due.id)).toMatchObject({ status: "draft", publishAt: null });
  });

  it("keeps an archived one archived", async () => {
    const saved = await savePdf({ status: "archived" });
    await bulletins.deleteMany(scope, [saved.id], undefined, by);
    await bulletins.restore(scope, saved.id);
    expect((await bulletins.get(scope, saved.id)).status).toBe("archived");
  });
});

describe("deleting a notice and restoring it", () => {
  it("hides it everywhere and brings it back switched off", async () => {
    const saved = await createNotice();
    expect(await notices.deleteMany(scope, [saved.id], undefined, by)).toBe(1);

    await expect(notices.get(scope, { id: saved.id, timeZone: ZONE })).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await notices.list(scope, { timeZone: ZONE })).total).toBe(0);
    expect(await notices.listForExport(scope, { timeZone: ZONE })).toEqual([]);
    expect(await notices.recent(scope, ZONE)).toEqual([]);
    expect(await notices.readPublic(scope)).toEqual([]);
    const forApp = await withAppTransaction(app, scope, async (tx) => ({
      items: await listCurrentNoticesIn(tx, scope, { now: clock, timeZone: ZONE }),
      titles: [
        ...(await readPublicTitlesIn(tx, scope, {
          type: "notice",
          ids: [saved.id],
          now: clock,
          timeZone: ZONE,
        })),
      ],
    }));
    expect(JSON.stringify(forApp)).not.toContain(saved.id);
    for (const write of [
      () =>
        notices.update(
          scope,
          { ...noticeFields("Edited"), id: saved.id, expectedUpdatedAt: saved.updatedAt },
          approver,
        ),
      () => notices.pin(scope, { id: saved.id, timeZone: ZONE }),
      () => notices.duplicate(scope, { id: saved.id, timeZone: ZONE }, approver),
      () => notices.view(scope, { id: saved.id, timeZone: ZONE }),
    ]) {
      await expect(write()).rejects.toMatchObject({ code: "not_found" });
    }

    clock = new Date(T0.getTime() + HOUR);
    await notices.restore(scope, saved.id);
    const restored = await notices.get(scope, { id: saved.id, timeZone: ZONE });
    expect(restored).toMatchObject({ isActive: false, approval: "approved" });
    expect(restored.updatedAt).toEqual(clock);
    expect(await notices.readPublic(scope)).toEqual([]);
  });

  it("does not delete a second time, move the date or count it", async () => {
    const first = await createNotice("First");
    const second = await createNotice("Second");
    await notices.deleteMany(scope, [first.id], undefined, by);
    const before = await stored("notices", first.id);
    expect(
      await notices.deleteMany(scope, [first.id, second.id], undefined, {
        actorUserId: OTHER_STAFF,
      }),
    ).toBe(1);
    expect(await stored("notices", first.id)).toEqual(before);
  });
});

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

/** The two tables behave the same from here. */
const kinds = [
  {
    table: "bulletins" as const,
    repo: () => bulletins,
    make: async (title: string) => (await savePdf({ title })).id,
    through: (sql: typeof app) =>
      createBulletinsRepository({ sql, files, publicBaseUrl: BASE_URL, now: () => clock }),
    purge: () => inRequest(() => purgeDeletedBulletins(app, files, scope, 50)),
    restored: { status: "draft", public_object_key: null },
  },
  {
    table: "notices" as const,
    repo: () => notices,
    make: async (title: string) => (await createNotice(title)).id,
    through: (sql: typeof app) => createNoticesRepository({ sql, now: () => clock }),
    purge: () => inRequest(() => purgeDeletedNotices(app, scope, 50)),
    restored: { is_active: false },
  },
];

describe.each(kinds)("the Deleted list of $table", ({ table, repo, make }) => {
  const remove = (ids: string[]) => repo().deleteMany(scope, ids, undefined, by);

  it("lists the newest first with who, when and the day it goes, and nothing else", async () => {
    const older = await make("Older");
    const newer = await make("Newer");
    await make("Not deleted");
    await remove([older]);
    await remove([newer]);

    const page = await repo().listDeleted(scope);
    expect(page.items.map((i) => [i.id, i.title, i.deletedByUserId])).toEqual([
      [newer, "Newer", STAFF],
      [older, "Older", STAFF],
    ]);
    expect(page.nextCursor).toBeNull();
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual([
        "deletedAt",
        "deletedByUserId",
        "id",
        "purgeAfter",
        "title",
      ]);
      expect(item.purgeAfter.getTime() - item.deletedAt.getTime()).toBe(720 * HOUR);
    }
    expect((await repo().listDeleted(other)).items).toEqual([]);
  });

  it("pages through items deleted at one moment, each once and in the same order", async () => {
    const ids = [await make("A"), await make("B"), await make("C")];
    await remove(ids);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<ReturnType<typeof repo>["listDeleted"]>> =
        await repo().listDeleted(scope, { limit: 1, cursor });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual([...ids].sort());
    await expect(repo().listDeleted(scope, { cursor: "bm90LWEtY3Vyc29y" })).rejects.toMatchObject({
      code: "invalid_cursor",
    });
  });

  it("drops an item at 720 hours, and neither restores it nor deletes it now", async () => {
    const inTime = await make("In time");
    const over = await make("Over");
    await age(table, inTime, "719 hours 59 minutes");
    await age(table, over, "720 hours");

    expect((await repo().listDeleted(scope)).items.map((i) => i.id)).toEqual([inTime]);
    for (const refused of [
      () => repo().restore(scope, over),
      () => repo().deleteNow(scope, over),
    ]) {
      await expect(refused()).rejects.toMatchObject({ code: "not_restorable" });
    }
    expect(await stored(table, over)).toBeDefined();
    await repo().restore(scope, inTime);
    expect((await stored(table, inTime))?.deleted_at).toBeNull();
  });

  it("restores and deletes now only what is in this community's list", async () => {
    const live = await make("Live");
    const deleted = await make("Deleted");
    await remove([deleted]);
    for (const refused of [
      () => repo().restore(scope, live),
      () => repo().deleteNow(scope, live),
      () => repo().restore(scope, randomUUID()),
      () => repo().restore(other, deleted),
      () => repo().deleteNow(other, deleted),
    ]) {
      await expect(refused()).rejects.toMatchObject({ code: "not_restorable" });
    }
    expect((await stored(table, live))?.deleted_at).toBeNull();
    expect((await stored(table, deleted))?.deleted_at).toBeInstanceOf(Date);
  });

  it("deletes now for good", async () => {
    const id = await make("Gone");
    await remove([id]);
    await repo().deleteNow(scope, id);
    expect(await stored(table, id)).toBeUndefined();
    expect((await repo().listDeleted(scope)).items).toEqual([]);
    await expect(repo().restore(scope, id)).rejects.toMatchObject({ code: "not_restorable" });
  });

  it("changes nothing when the audit cannot be written", async () => {
    const id = await make("Kept");
    const onCommitting = () => Promise.reject(new Error("audit down"));
    await expect(repo().deleteMany(scope, [id], { onCommitting }, by)).rejects.toThrow(
      "audit down",
    );
    expect((await stored(table, id))?.deleted_at).toBeNull();
    await remove([id]);
    await expect(repo().restore(scope, id, { onCommitting })).rejects.toThrow("audit down");
    await expect(repo().deleteNow(scope, id, { onCommitting })).rejects.toThrow("audit down");
    expect((await stored(table, id))?.deleted_at).toBeInstanceOf(Date);
  });

  it.each([
    ["restore", "restore"],
    ["restore", "deleteNow"],
    ["deleteNow", "restore"],
    ["deleteNow", "deleteNow"],
  ] as const)("lets %s win over a %s at the same moment", async (first, second) => {
    const id = await make("Raced");
    await remove([id]);
    const winner = held();
    const one = repo()[first](scope, id, { onCommitting: winner.hook });
    await winner.inside;
    const two = repo()[second](scope, id);
    const results = Promise.allSettled([one, two]);
    await untilBlocked();
    winner.release();
    expect(outcomes(await results)).toEqual(["done", "not_restorable"]);
    expect((await stored(table, id)) === undefined).toBe(first === "deleteNow");
  });
});

describe.each(kinds)(
  "a restore of $table that meets the timer",
  ({ table, make, repo, through, purge, restored }) => {
    async function nearlyOver() {
      const id = await make("Nearly over");
      await repo().deleteMany(scope, [id], undefined, by);
      const fileId = (await stored(table, id))?.file_id as string | undefined;
      await age(table, id, NEARLY_OVER);
      return { id, fileId };
    }

    it(
      "is passed over by the timer while the restore holds it, and stays whole",
      { timeout: 30_000 },
      async () => {
        const { id, fileId } = await nearlyOver();
        const gate = gatedSql("worked");
        const restoring = through(gate.sql).restore(scope, id);
        await gate.inside;
        await untilOver();
        const taking = purge();
        const early = await unlessItWaits(taking);
        gate.release();
        await restoring;
        await taking;
        expect(early).toEqual([]);
        expect(await stored(table, id)).toMatchObject({ ...restored, deleted_at: null });
        if (fileId) {
          expect(await fileStatus(fileId)).toBe("ready");
        }
      },
    );

    it(
      "is refused when the timer takes it first, and nothing of it is left",
      { timeout: 30_000 },
      async () => {
        const { id, fileId } = await nearlyOver();
        const gate = gatedSql("begun");
        const restoring = through(gate.sql).restore(scope, id);
        const outcome = Promise.allSettled([restoring]);
        await gate.inside;
        await untilOver();
        expect(await purge()).toEqual([id]);
        gate.release();
        expect(outcomes(await outcome)).toEqual(["not_restorable"]);
        expect(await stored(table, id)).toBeUndefined();
        if (fileId) {
          expect(await fileStatus(fileId)).toBe("discarded");
        }
      },
    );
  },
);

describe("the file of a deleted bulletin", () => {
  it("goes with Delete now", async () => {
    const saved = await savePdf({ status: "publish" });
    await bulletins.deleteMany(scope, [saved.id], undefined, by);
    await bulletins.deleteNow(scope, saved.id);
    expect(await fileStatus(saved.fileId!)).toBe("discarded");
    await files.sweepStale(scope);
    expect(store.objects.has(`files/${scope.orgId}/${scope.communityId}/${saved.fileId}`)).toBe(
      false,
    );
  });

  it("cannot be attached to another bulletin", async () => {
    const saved = await savePdf();
    await bulletins.deleteMany(scope, [saved.id], undefined, by);
    await expect(savePdf({ fileId: saved.fileId! })).rejects.toMatchObject({
      code: "file_in_use",
    });
  });
});

describe("a delete at the same moment as another write", () => {
  it("leaves a publish with not_found and no public copy", async () => {
    const saved = await savePdf();
    const winner = held();
    const deletion = bulletins.deleteMany(scope, [saved.id], { onCommitting: winner.hook }, by);
    await winner.inside;
    const publish = inRequest(() =>
      bulletins.setStatus(scope, {
        id: saved.id,
        status: "published",
        timeZone: ZONE,
        actorUserId: STAFF,
      }),
    );
    const results = Promise.allSettled([deletion, publish]);
    await untilBlocked();
    winner.release();
    expect(outcomes(await results)).toEqual(["done", "not_found"]);
    expect(store.publicObjects.size).toBe(0);
    expect((await stored("bulletins", saved.id))?.status).toBe("draft");
  });

  it("takes down the copy of a publish that committed first", async () => {
    const saved = await savePdf();
    const writer = held();
    const publish = inRequest(() =>
      bulletins.setStatus(
        scope,
        { id: saved.id, status: "published", timeZone: ZONE, actorUserId: STAFF },
        { onCommitting: writer.hook },
      ),
    );
    await writer.inside;
    const deletion = bulletins.deleteMany(scope, [saved.id], undefined, by);
    const results = Promise.allSettled([publish, deletion]);
    await untilBlocked();
    writer.release();
    expect(outcomes(await results)).toEqual(["done", "done"]);
    expect(store.publicObjects.size).toBe(0);
    expect((await stored("bulletins", saved.id))?.public_object_key).toBeNull();
  });

  it("leaves a notice edit with not_found and the notice as it was", async () => {
    const saved = await createNotice();
    const winner = held();
    const deletion = notices.deleteMany(scope, [saved.id], { onCommitting: winner.hook }, by);
    await winner.inside;
    const edit = notices.update(
      scope,
      { ...noticeFields("Edited"), id: saved.id, expectedUpdatedAt: saved.updatedAt },
      approver,
    );
    const results = Promise.allSettled([deletion, edit]);
    await untilBlocked();
    winner.release();
    expect(outcomes(await results)).toEqual(["done", "not_found"]);
    expect((await stored("notices", saved.id))?.title).toBe("Synthetic notice");
  });
});

describe("the timer deletes what has been in a Deleted list for 720 hours", () => {
  const OLD = "720 hours 1 second";
  const YOUNG = "719 hours 59 minutes";

  async function auditOf(action: string) {
    return direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
      select actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${scope.orgId}::uuid and action = ${action}
    `;
  }

  async function makeOld(table: Table, id: string) {
    await direct.begin(async (tx) => {
      await tx.unsafe(`alter table app.${table} disable trigger user`);
      await tx`
        update ${tx(`app.${table}`)}
        set created_at = now() - interval '5 years' where id = ${id}::uuid
      `;
      await tx.unsafe(`alter table app.${table} enable trigger user`);
    });
  }

  it("notices: takes what is due and nothing else", async () => {
    const [due, young, live] = [await createNotice(), await createNotice(), await createNotice()];
    const theirs = await inRequest(() => notices.create(other, noticeFields("Theirs"), approver));
    await age("notices", due.id, OLD);
    await age("notices", young.id, YOUNG);
    await age("notices", theirs.id, OLD);
    await makeOld("notices", live.id);

    expect(await inRequest(() => purgeDeletedNotices(app, scope, 50))).toEqual([due.id]);
    expect(await stored("notices", due.id)).toBeUndefined();
    for (const kept of [young.id, live.id, theirs.id]) {
      expect(await stored("notices", kept)).toBeDefined();
    }
    expect(await auditOf("engagement.notice.purged")).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [due.id] },
    ]);
    expect(await inRequest(() => purgeDeletedNotices(app, scope, 50))).toEqual([]);
    expect(await auditOf("engagement.notice.purged")).toHaveLength(1);
  });

  it("notices: the oldest first, no more than the limit", async () => {
    const newer = await createNotice("Newer");
    const older = await createNotice("Older");
    await age("notices", newer.id, "721 hours");
    await age("notices", older.id, "900 hours");
    expect(await inRequest(() => purgeDeletedNotices(app, scope, 1))).toEqual([older.id]);
    expect(await inRequest(() => purgeDeletedNotices(app, scope, 1))).toEqual([newer.id]);
  });

  it("notices: passes over a row somebody holds, without waiting", async () => {
    const held_ = await createNotice("Held");
    const free = await createNotice("Free");
    await age("notices", held_.id, OLD);
    await age("notices", free.id, OLD);
    const lock = held();
    const holder = direct.begin(async (tx) => {
      await tx`select 1 from app.notices where id = ${held_.id}::uuid for update`;
      await lock.hook();
    });
    await lock.inside;
    const purge = inRequest(() => purgeDeletedNotices(app, scope, 50));
    const first = await Promise.race([
      purge,
      new Promise((resolve) => setTimeout(() => resolve("waited"), 3000)),
    ]);
    lock.release();
    await holder;
    await purge;
    expect(first).toEqual([free.id]);
    expect(await stored("notices", held_.id)).toBeDefined();
  });

  it("bulletins: takes what is due with its file, and leaves the rest", async () => {
    const due = await savePdf({ status: "publish" });
    const young = await savePdf();
    const live = await savePdf();
    await bulletins.deleteMany(scope, [due.id, young.id], undefined, by);
    await age("bulletins", due.id, OLD);
    await age("bulletins", young.id, YOUNG);
    await makeOld("bulletins", live.id);

    expect(await inRequest(() => purgeDeletedBulletins(app, files, scope, 50))).toEqual([due.id]);
    expect(await stored("bulletins", due.id)).toBeUndefined();
    expect(await fileStatus(due.fileId!)).toBe("discarded");
    for (const kept of [young, live]) {
      expect(await stored("bulletins", kept.id)).toBeDefined();
      expect(await fileStatus(kept.fileId!)).toBe("ready");
    }
    expect(await auditOf("engagement.bulletin.purged")).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [due.id] },
    ]);
  });

  it("bulletins: without a files service one with a file waits, and one without goes", async () => {
    const withFile = await savePdf();
    const text = await inRequest(() =>
      bulletins.save(scope, {
        title: "Words",
        kind: "text",
        html: "<p>Synthetic words</p>",
        status: "draft",
        publishAt: null,
        publishDate: null,
        timeZone: ZONE,
        actorUserId: STAFF,
      }),
    );
    await bulletins.deleteMany(scope, [withFile.id, text.id], undefined, by);
    await age("bulletins", withFile.id, "900 hours");
    await age("bulletins", text.id, OLD);
    expect(await inRequest(() => purgeDeletedBulletins(app, undefined, scope, 1))).toEqual([
      text.id,
    ]);
    expect(await stored("bulletins", withFile.id)).toBeDefined();
    expect(await fileStatus(withFile.fileId!)).toBe("ready");
  });
});
