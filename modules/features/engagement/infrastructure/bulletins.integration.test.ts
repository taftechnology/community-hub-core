import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { createFilesService, type FileActor, type FilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";

import { BulletinsError } from "../domain/bulletins-error.js";
import { createBulletinsRepository, type BulletinsRepository } from "./bulletins.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";

const T0 = new Date("2026-06-10T02:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const BASE_URL = "https://files.example.test";
const ZONE = "Australia/Sydney";
const manager: FileActor = { userId: randomUUID(), permissions: ["bulletins.manage"] };
const AUTHOR = randomUUID();

function pdfBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let scope: Scope;
let other: Scope;
let clock: Date;
let store: FakeObjectStore;
let cdn: FakePublicFileCdn;
let files: FilesService;
let repo: BulletinsRepository;

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

/** The repository on the app connection, or on the RLS-bypassing one for the mixed-pair pins. */
function build(
  filesImpl: FilesService,
  conn: typeof app | typeof direct = app,
): BulletinsRepository {
  return createBulletinsRepository({
    sql: conn,
    files: filesImpl,
    publicBaseUrl: BASE_URL,
    now: () => clock,
  });
}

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
  repo = build(files);
});

afterEach(async () => {
  try {
    await cleanScope(direct, scope);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return withRequest({ requestId: newId() }, fn);
}

/** An uploaded and checked PDF, as the browser and the upload routes leave it. */
async function checkedFile(where: Scope = scope): Promise<string> {
  const created = await files.createUpload(where, manager, {
    purpose: "bulletin_pdf",
    contentType: "application/pdf",
    size: 2048,
  });
  store.put(`uploads/${where.orgId}/${where.communityId}/${created.uploadId}`, pdfBytes());
  await files.completeUpload(where, manager, created.uploadId);
  return created.uploadId;
}

interface PdfOptions {
  status?: "draft" | "publish" | "archived";
  publishAt?: Date | null;
  publishDate?: string | null;
  title?: string;
  fileId?: string;
  id?: string;
}

async function savePdf(opts: PdfOptions = {}, where: Scope = scope) {
  return repo.save(where, {
    ...(opts.id === undefined ? {} : { id: opts.id }),
    title: opts.title ?? "Weekly bulletin",
    kind: "pdf",
    fileId: opts.fileId ?? (await checkedFile(where)),
    status: opts.status ?? "draft",
    publishAt: opts.publishAt ?? null,
    publishDate: opts.publishDate ?? null,
    timeZone: ZONE,
    actorUserId: AUTHOR,
  });
}

async function fileStatus(id: string): Promise<string | undefined> {
  const rows = await direct<
    { status: string }[]
  >`select status from app.files where id = ${id}::uuid`;
  return rows[0]?.status;
}

async function removalCount(): Promise<number> {
  const rows = await direct<{ n: string }[]>`
    select count(*)::text as n from app.public_file_removals where org_id = ${scope.orgId}::uuid
  `;
  return Number(rows[0]?.n);
}

describe("save", () => {
  it("saves a PDF draft: file ready under files/, no public copy", async () => {
    const fileId = await checkedFile();
    const saved = await savePdf({ fileId });
    expect(saved).toMatchObject({
      status: "draft",
      kind: "pdf",
      fileId,
      hasPublicCopy: false,
      views: 0,
      downloads: 0,
      authorUserId: AUTHOR,
    });
    expect(await fileStatus(fileId)).toBe("ready");
    expect(store.objects.has(`files/${scope.orgId}/${scope.communityId}/${fileId}`)).toBe(true);
    expect(store.callsOf("putPublicCopy")).toHaveLength(0);
  });

  it("publishes a PDF: one public copy under p/, recorded on the bulletin and listed", async () => {
    const saved = await savePdf({ status: "publish" });
    expect(saved).toMatchObject({ status: "published", hasPublicCopy: true });
    expect(store.callsOf("putPublicCopy")).toHaveLength(1);
    const items = await repo.readPublic(scope);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "pdf", title: "Weekly bulletin" });
    expect(items[0]?.pdfUrl).toMatch(/^https:\/\/files\.example\.test\/p\/[0-9a-f-]{36}\.pdf$/);
    expect(items[0]?.date).toBe("2026-06-10");
  });

  it("saves a text bulletin with sanitised HTML, and refuses an empty one", async () => {
    const saved = await repo.save(scope, {
      title: "Notices",
      kind: "text",
      html: '<p onclick="x">Picnic <b>Sunday</b></p><script>1</script>',
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    expect(saved).toMatchObject({
      kind: "text",
      bodyHtml: "<p>Picnic <strong>Sunday</strong></p>",
      status: "published",
      fileId: null,
      hasPublicCopy: false,
    });
    expect((await repo.readPublic(scope))[0]).toMatchObject({ kind: "text" });
    await expect(
      repo.save(scope, {
        title: "Empty",
        kind: "text",
        html: "<p> </p>",
        status: "draft",
        publishAt: null,
        publishDate: null,
        timeZone: ZONE,
        actorUserId: AUTHOR,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("schedules a future bulletin without a public copy", async () => {
    const saved = await savePdf({
      status: "publish",
      publishAt: new Date(T0.getTime() + HOUR),
      publishDate: "2026-06-10",
    });
    expect(saved).toMatchObject({ status: "scheduled", hasPublicCopy: false });
    expect(store.callsOf("putPublicCopy")).toHaveLength(0);
    expect(await repo.readPublic(scope)).toEqual([]);
  });

  it("refuses a file held by another bulletin, a file of another community and a pending file", async () => {
    const first = await savePdf();
    await expect(savePdf({ fileId: first.fileId! })).rejects.toMatchObject({
      code: "file_in_use",
    });

    const foreign = await checkedFile(other);
    await expect(savePdf({ fileId: foreign })).rejects.toMatchObject({ code: "file_invalid" });

    const pending = await files.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 100,
    });
    await expect(savePdf({ fileId: pending.uploadId })).rejects.toMatchObject({
      code: "file_invalid",
    });
    expect((await repo.list(scope)).bulletins).toHaveLength(1);
  });

  it("a file in use is refused before any public copy is left behind", async () => {
    const first = await savePdf();
    await expect(savePdf({ fileId: first.fileId!, status: "publish" })).rejects.toMatchObject({
      code: "file_in_use",
    });
    expect(store.publicObjects.size).toBe(0);
  });

  it("deletes its own public copy when the commit fails, and leaves the file checked for a retry", async () => {
    const fileId = await checkedFile();
    const failing = build({
      ...files,
      claimForAttach: () => Promise.reject(new Error("boom")),
    });
    await expect(
      failing.save(scope, {
        title: "X",
        kind: "pdf",
        fileId,
        status: "publish",
        publishAt: null,
        publishDate: null,
        timeZone: ZONE,
        actorUserId: AUTHOR,
      }),
    ).rejects.toThrow("boom");
    expect(store.callsOf("putPublicCopy")).toHaveLength(1);
    expect(store.callsOf("deletePublic")).toHaveLength(1);
    expect(store.publicObjects.size).toBe(0);
    expect(await fileStatus(fileId)).toBe("checked");
    const retried = await savePdf({ fileId, status: "publish" });
    expect(retried.status).toBe("published");
    expect(store.callsOf("copy")).toHaveLength(1);
  });

  it("rolls the save back and deletes its public copy when the in-transaction hook fails", async () => {
    const fileId = await checkedFile();
    const hookTx: unknown[] = [];
    await expect(
      repo.save(
        scope,
        {
          title: "Audited",
          kind: "pdf",
          fileId,
          status: "publish",
          publishAt: null,
          publishDate: null,
          timeZone: ZONE,
          actorUserId: AUTHOR,
        },
        {
          onCommitting: (tx, record) => {
            hookTx.push(tx);
            expect(record.title).toBe("Audited");
            return Promise.reject(new Error("audit down"));
          },
        },
      ),
    ).rejects.toThrow("audit down");
    expect(hookTx).toHaveLength(1);
    expect((await repo.list(scope)).bulletins).toHaveLength(0);
    expect(store.callsOf("putPublicCopy")).toHaveLength(1);
    expect(store.publicObjects.size).toBe(0);
    expect(await fileStatus(fileId)).toBe("checked");
  });

  it("leaves a removal record when the commit fails and the cleanup fails too, and a later drain deletes the copy", async () => {
    const fileId = await checkedFile();
    store.failOn.add("deletePublic");
    await expect(
      repo.save(
        scope,
        {
          title: "Orphan risk",
          kind: "pdf",
          fileId,
          status: "publish",
          publishAt: null,
          publishDate: null,
          timeZone: ZONE,
          actorUserId: AUTHOR,
        },
        { onCommitting: () => Promise.reject(new Error("audit down")) },
      ),
    ).rejects.toThrow("audit down");
    expect(store.publicObjects.size).toBe(1);
    expect(await removalCount()).toBe(1);

    store.failOn.clear();
    // Inside the 15 minute window the copy might belong to a commit still in flight.
    expect(await files.drainRemovals(scope)).toBe(0);
    expect(store.publicObjects.size).toBe(1);
    clock = new Date(T0.getTime() + 16 * 60 * 1000);
    expect(await files.drainRemovals(scope)).toBe(1);
    expect(store.publicObjects.size).toBe(0);
    expect(await removalCount()).toBe(0);
  });

  it("a successful publish leaves no removal record", async () => {
    await savePdf({ status: "publish" });
    expect(store.publicObjects.size).toBe(1);
    expect(await removalCount()).toBe(0);
  });

  it("a drain while the commit is still to come does not delete the new copy", async () => {
    const mid = build({
      ...files,
      publishCopy: async (s, f) => {
        const key = await files.publishCopy(s, f);
        await files.drainRemovals(s);
        expect(store.publicObjects.has(key)).toBe(true);
        return key;
      },
    });
    const fileId = await checkedFile();
    const saved = await mid.save(scope, {
      title: "In flight",
      kind: "pdf",
      fileId,
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    expect(saved.hasPublicCopy).toBe(true);
    expect(store.publicObjects.size).toBe(1);
    expect(await removalCount()).toBe(0);
  });

  it("rolls a status change and a delete back when the in-transaction hook fails", async () => {
    const saved = await savePdf({ status: "publish" });
    const failing = { onCommitting: () => Promise.reject(new Error("audit down")) };
    await expect(
      repo.setStatus(scope, { id: saved.id, status: "draft", timeZone: ZONE }, failing),
    ).rejects.toThrow("audit down");
    expect((await repo.get(scope, saved.id)).status).toBe("published");
    expect(await removalCount()).toBe(0);
    await expect(
      repo.deleteMany(scope, [saved.id], failing, { actorUserId: AUTHOR }),
    ).rejects.toThrow("audit down");
    expect((await repo.get(scope, saved.id)).id).toBe(saved.id);
    expect(await fileStatus(saved.fileId ?? "")).toBe("ready");
    expect(await removalCount()).toBe(0);
    expect(store.publicObjects.size).toBe(1);
  });

  it("refuses the save when the public copy cannot be made, and saves nothing", async () => {
    store.failOn.add("putPublicCopy");
    await expect(savePdf({ status: "publish" })).rejects.toMatchObject({
      code: "public_copy_failed",
    });
    expect((await repo.list(scope)).bulletins).toHaveLength(0);
  });

  it("replacing the PDF discards the old file and queues the old public copy", async () => {
    const first = await savePdf({ status: "publish" });
    const oldKey = [...store.publicObjects.keys()][0]!;
    const replacement = await checkedFile();
    const second = await repo.save(scope, {
      id: first.id,
      title: first.title,
      kind: "pdf",
      fileId: replacement,
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    expect(second.fileId).toBe(replacement);
    expect(await fileStatus(first.fileId!)).toBe("discarded");
    expect(await fileStatus(replacement)).toBe("ready");
    expect(store.publicObjects.has(oldKey)).toBe(false);
    expect(store.publicObjects.size).toBe(1);
    expect(cdn.invalidations).toEqual([[`/${oldKey}`]]);
    expect(await removalCount()).toBe(0);
  });

  it("another community's bulletin cannot be saved over", async () => {
    const theirs = await savePdf({}, other);
    await expect(savePdf({ id: theirs.id })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("unpublish, archive and the removal queue", () => {
  it("unpublish commits first, then deletes the copy and invalidates its path", async () => {
    const published = await savePdf({ status: "publish" });
    const key = [...store.publicObjects.keys()][0]!;
    const drafted = await repo.setStatus(scope, {
      id: published.id,
      status: "draft",
      timeZone: ZONE,
    });
    expect(drafted).toMatchObject({ status: "draft", hasPublicCopy: false });
    expect(store.publicObjects.size).toBe(0);
    expect(cdn.invalidations).toEqual([[`/${key}`]]);
    expect(await removalCount()).toBe(0);
    expect(await repo.readPublic(scope)).toEqual([]);
  });

  it("with the CDN failing the change is still saved, the row stays, and the next drain retries", async () => {
    const published = await savePdf({ status: "publish" });
    cdn.fail = true;
    const drafted = await repo.setStatus(scope, {
      id: published.id,
      status: "draft",
      timeZone: ZONE,
    });
    expect(drafted.status).toBe("draft");
    expect(await removalCount()).toBe(1);
    expect((await repo.list(scope)).pendingRemovals).toBe(1);
    cdn.fail = false;
    expect(await files.drainRemovals(scope)).toBe(1);
    expect(await removalCount()).toBe(0);
  });

  it("archiving from the form removes the public copy the same way", async () => {
    const published = await savePdf({ status: "publish" });
    const archived = await repo.save(scope, {
      id: published.id,
      title: published.title,
      kind: "pdf",
      fileId: published.fileId!,
      status: "archived",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    expect(archived).toMatchObject({ status: "archived", hasPublicCopy: false });
    expect(store.publicObjects.size).toBe(0);
    expect(await repo.readPublic(scope)).toEqual([]);
  });

  it("the switch publishes a scheduled bulletin now and clears publish_at", async () => {
    const scheduled = await savePdf({
      status: "publish",
      publishAt: new Date(T0.getTime() + 5 * HOUR),
      publishDate: "2026-06-10",
    });
    const published = await repo.setStatus(scope, {
      id: scheduled.id,
      status: "published",
      timeZone: ZONE,
    });
    expect(published).toMatchObject({ status: "published", publishAt: null, hasPublicCopy: true });
    expect(published.publishedAt).toEqual(T0);
  });
});

describe("delete", () => {
  it("hides the bulletin, keeps its file and queues its public copy", async () => {
    const published = await savePdf({ status: "publish" });
    expect(await repo.deleteMany(scope, [published.id], undefined, { actorUserId: AUTHOR })).toBe(
      1,
    );
    expect(await fileStatus(published.fileId!)).toBe("ready");
    expect(store.publicObjects.size).toBe(0);
    expect(cdn.invalidations).toHaveLength(1);
    await expect(repo.get(scope, published.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("bulk delete sends one invalidation for all the paths", async () => {
    const a = await savePdf({ status: "publish", title: "A" });
    const b = await savePdf({ status: "publish", title: "B" });
    expect(await repo.deleteMany(scope, [a.id, b.id], undefined, { actorUserId: AUTHOR })).toBe(2);
    expect(cdn.invalidations).toHaveLength(1);
    expect(cdn.invalidations[0]).toHaveLength(2);
  });

  it("refuses 101 IDs, none, and a repeated or malformed ID", async () => {
    const ids = Array.from({ length: 101 }, () => randomUUID());
    await expect(
      repo.deleteMany(scope, ids, undefined, { actorUserId: AUTHOR }),
    ).rejects.toMatchObject({ code: "too_many" });
    await expect(
      repo.deleteMany(scope, [], undefined, { actorUserId: AUTHOR }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.deleteMany(scope, ["../x"], undefined, { actorUserId: AUTHOR }),
    ).rejects.toBeInstanceOf(BulletinsError);
  });
});

describe("duplicate", () => {
  it("copies the file, so deleting the copy for good leaves the original's object in place", async () => {
    const original = await savePdf({ title: "Easter", status: "publish" });
    const copy = await repo.duplicate(scope, { id: original.id, actorUserId: AUTHOR });
    expect(copy).toMatchObject({
      title: "Easter (Copy)",
      status: "draft",
      kind: "pdf",
      authorUserId: AUTHOR,
      hasPublicCopy: false,
      views: 0,
    });
    expect(copy.fileId).not.toBe(original.fileId);
    expect(await fileStatus(copy.fileId!)).toBe("ready");

    expect(await repo.deleteMany(scope, [copy.id], undefined, { actorUserId: AUTHOR })).toBe(1);
    await repo.deleteNow(scope, copy.id);
    await files.sweepStale(scope);
    expect(store.objects.has(`files/${scope.orgId}/${scope.communityId}/${original.fileId}`)).toBe(
      true,
    );
    expect(store.objects.has(`files/${scope.orgId}/${scope.communityId}/${copy.fileId}`)).toBe(
      false,
    );
    expect((await repo.get(scope, original.id)).status).toBe("published");
  });

  it("duplicates a text bulletin as a draft", async () => {
    const text = await repo.save(scope, {
      title: "Notices",
      kind: "text",
      html: "<p>Hi</p>",
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    const copy = await repo.duplicate(scope, { id: text.id, actorUserId: AUTHOR });
    expect(copy).toMatchObject({
      kind: "text",
      status: "draft",
      bodyHtml: "<p>Hi</p>",
      fileId: null,
    });
  });
});

describe("counters and links", () => {
  it("view adds one view, get and open add none, download adds one download", async () => {
    const saved = await savePdf();
    await repo.get(scope, saved.id);
    expect(await repo.open(scope, saved.id)).toBe("https://download.invalid/signed");
    expect((await repo.get(scope, saved.id)).views).toBe(0);
    expect((await repo.view(scope, saved.id)).views).toBe(1);
    expect(await repo.download(scope, saved.id)).toBe("https://download.invalid/signed");
    const after = await repo.get(scope, saved.id);
    expect(after).toMatchObject({ views: 1, downloads: 1 });
    const gets = store.callsOf("presignGet");
    expect(gets.map((c) => (c.args as { disposition: string }).disposition)).toEqual([
      "inline",
      "attachment",
    ]);
    for (const call of gets) {
      expect(call.args).toMatchObject({ filename: "bulletin.pdf", expiresSeconds: 300 });
    }
  });

  it("a text bulletin has no PDF to open or download", async () => {
    const text = await repo.save(scope, {
      title: "Notices",
      kind: "text",
      html: "<p>Hi</p>",
      status: "draft",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    await expect(repo.download(scope, text.id)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(repo.open(scope, text.id)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("list", () => {
  it("lists newest created first with stats", async () => {
    const a = await savePdf({ title: "A", status: "publish" });
    clock = new Date(clock.getTime() + 1000);
    const b = await savePdf({ title: "B" });
    await repo.view(scope, a.id);
    await repo.view(scope, a.id);
    await repo.download(scope, a.id);
    const list = await repo.list(scope);
    expect(list.bulletins.map((r) => r.title)).toEqual(["B", "A"]);
    expect(list.stats).toEqual({ total: 2, published: 1, draft: 1, views: 2, downloads: 1 });
    expect(b.status).toBe("draft");
  });
});

describe("promoteDue", () => {
  async function scheduledPdf(title = "Later"): Promise<string> {
    const saved = await savePdf({
      title,
      status: "publish",
      publishAt: new Date(T0.getTime() + HOUR),
      publishDate: "2026-06-10",
    });
    return saved.id;
  }

  it("promotes only what is due, and the projection lists it", async () => {
    const id = await scheduledPdf();
    expect(await repo.promoteDue(scope)).toBe(0);
    clock = new Date(T0.getTime() + 2 * HOUR);
    expect(await repo.promoteDue(scope)).toBe(1);
    const row = await repo.get(scope, id);
    expect(row).toMatchObject({ status: "published", hasPublicCopy: true, publishAt: null });
    expect(row.publishedAt).toEqual(clock);
    expect(await repo.readPublic(scope)).toHaveLength(1);
  });

  it("readPublic promotes a due bulletin before it answers", async () => {
    await scheduledPdf();
    clock = new Date(T0.getTime() + 2 * HOUR);
    expect(await repo.readPublic(scope)).toHaveLength(1);
  });

  it("two concurrent promotions of one bulletin leave one public object and delete the loser's copy", async () => {
    await scheduledPdf();
    clock = new Date(T0.getTime() + 2 * HOUR);
    // Both readers copy before either commits, so the race is real.
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racing = build({
      ...files,
      publishCopy: async (s, f) => {
        arrived += 1;
        if (arrived === 2) {
          release();
        }
        await barrier;
        return files.publishCopy(s, f);
      },
    });
    const [a, b] = await inRequest(() =>
      Promise.all([racing.promoteDue(scope), racing.promoteDue(scope)]),
    );
    expect(a + b).toBe(1);
    expect(store.callsOf("putPublicCopy")).toHaveLength(2);
    expect(store.callsOf("deletePublic")).toHaveLength(1);
    expect(store.publicObjects.size).toBe(1);
    const keys = await direct<{ public_object_key: string }[]>`
      select public_object_key from app.bulletins where org_id = ${scope.orgId}::uuid
    `;
    expect(keys).toHaveLength(1);
    expect(store.publicObjects.has(keys[0]!.public_object_key)).toBe(true);
  });

  it("a failing copy leaves that bulletin scheduled, promotes the rest, and does not throw", async () => {
    const bad = await scheduledPdf("Bad");
    const good = await repo.save(scope, {
      title: "Notices",
      kind: "text",
      html: "<p>Hi</p>",
      status: "publish",
      publishAt: new Date(T0.getTime() + HOUR),
      publishDate: "2026-06-10",
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    clock = new Date(T0.getTime() + 2 * HOUR);
    store.failOn.add("putPublicCopy");
    expect(await repo.promoteDue(scope)).toBe(1);
    expect((await repo.get(scope, bad)).status).toBe("scheduled");
    expect((await repo.get(scope, good.id)).status).toBe("published");
    expect(store.publicObjects.size).toBe(0);
    store.failOn.clear();
    expect(await repo.promoteDue(scope)).toBe(1);
    expect((await repo.get(scope, bad)).status).toBe("published");
  });
});

describe("projection against the database (spec setting 9)", () => {
  it("returns exactly the two published items, with no minor's name and no restricted field", async () => {
    await savePdf({
      title: "Bulletin 7 June",
      status: "publish",
      publishDate: "2026-06-07",
      publishAt: new Date("2026-06-06T20:00:00Z"),
    });
    await repo.save(scope, {
      title: "Notices",
      kind: "text",
      html: "<p>Picnic</p>",
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    await savePdf({ title: "Baptism of Ava Testchild, 4", status: "draft" });
    await savePdf({
      title: "Baptism of Ava Testchild, 4 (later)",
      status: "publish",
      publishAt: new Date(T0.getTime() + 24 * HOUR),
      publishDate: "2026-06-11",
    });
    await savePdf({ title: "Archived one", status: "archived" });
    const items = await repo.readPublic(scope);
    expect(items.map((i) => i.title)).toEqual(["Notices", "Bulletin 7 June"]);
    const text = JSON.stringify(items);
    expect(text).not.toMatch(/Ava|Testchild|views|downloads|author/);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(
        item.kind === "pdf"
          ? ["date", "id", "kind", "pdfUrl", "publishedAt", "title"]
          : ["date", "html", "id", "kind", "publishedAt", "title"],
      );
    }
  });
});

describe("tenant isolation", () => {
  it("community B's bulletins are invisible from community A for every call", async () => {
    const theirs = await savePdf({ title: "Theirs", status: "publish" }, other);
    expect((await repo.list(scope)).bulletins).toEqual([]);
    expect(await repo.readPublic(scope)).toEqual([]);
    await expect(repo.get(scope, theirs.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(repo.view(scope, theirs.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(repo.open(scope, theirs.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(repo.download(scope, theirs.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.duplicate(scope, { id: theirs.id, actorUserId: AUTHOR }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      repo.setStatus(scope, { id: theirs.id, status: "draft", timeZone: ZONE }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await repo.deleteMany(scope, [theirs.id], undefined, { actorUserId: AUTHOR })).toBe(0);
    const still = await repo.get(other, theirs.id);
    expect(still).toMatchObject({ status: "published", views: 0, downloads: 0 });
  });
});

describe("dashboard: recent bulletins read", () => {
  let alien: Scope;

  beforeEach(async () => {
    alien = await createScope(platform);
  });

  afterEach(async () => {
    await cleanScope(direct, alien);
  });

  async function publishedText(where: Scope, title: string): Promise<string> {
    const saved = await repo.save(where, {
      title,
      kind: "text",
      html: "<p>Published text.</p>",
      status: "publish",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    return saved.id;
  }

  /** A published row written on the RLS-bypassing connection under any organisation and community. */
  async function plantDirect(orgId: string, communityId: string, title: string): Promise<string> {
    const id = newId();
    await direct`
      insert into app.bulletins (
        org_id, community_id, id, title, kind, body_html, status, publish_date, views, downloads,
        author_user_id, created_at, updated_at
      ) values (
        ${orgId}::uuid, ${communityId}::uuid, ${id}::uuid, ${title}, 'text', '<p>Planted.</p>',
        'published', '2026-06-10'::date, 0, 0, ${AUTHOR}::uuid, ${clock}, ${clock}
      )
    `;
    return id;
  }

  function ids(rows: { id: string }[]): string[] {
    return rows.map((r) => r.id);
  }

  it("dash pin 7: recent bulletins stay in their organisation and community, even on a connection bypassing RLS", async () => {
    // Four pairs: own (org, community), the same organisation's other community, another
    // organisation's community, and the two mixed pairs planted on the direct connection.
    const own = await publishedText(scope, "Own");
    const sameOrgOtherCommunity = await publishedText(other, "Other community");
    const otherOrg = await publishedText(alien, "Other organisation");
    const mixedA = await plantDirect(scope.orgId, alien.communityId, "Mixed one");
    const mixedB = await plantDirect(alien.orgId, scope.communityId, "Mixed two");

    // Positive control: each scope reaches its own rows on either connection.
    for (const sql of [app, direct]) {
      expect(ids(await build(files, sql).recent(scope))).toEqual([own]);
      expect(ids(await build(files, sql).recent(other))).toEqual([sameOrgOtherCommunity]);
      expect(ids(await build(files, sql).recent(alien))).toEqual([otherOrg]);
    }
    const bypassing = build(files, direct);
    const mixedScopeA = { orgId: scope.orgId, communityId: alien.communityId };
    const mixedScopeB = { orgId: alien.orgId, communityId: scope.communityId };
    expect(ids(await bypassing.recent(mixedScopeA))).toEqual([mixedA]);
    expect(ids(await bypassing.recent(mixedScopeB))).toEqual([mixedB]);
  });

  it("dash pin 9: only stored published bulletins show, so a scheduled one whose time has come and a draft are left out", async () => {
    const published = await publishedText(scope, "Published");
    const due = await repo.save(scope, {
      title: "Due",
      kind: "text",
      html: "<p>Due.</p>",
      status: "publish",
      publishAt: new Date(T0.getTime() + HOUR),
      publishDate: "2026-06-10",
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    expect(due.status).toBe("scheduled");
    await repo.save(scope, {
      title: "Draft",
      kind: "text",
      html: "<p>Draft.</p>",
      status: "draft",
      publishAt: null,
      publishDate: null,
      timeZone: ZONE,
      actorUserId: AUTHOR,
    });
    clock = new Date(T0.getTime() + 2 * HOUR);

    expect(ids(await repo.recent(scope))).toEqual([published]);
    // The Dashboard read publishes nothing: the due row is still scheduled afterwards.
    const stored = await direct<{ status: string }[]>`
      select status from app.bulletins where id = ${due.id}::uuid
    `;
    expect(stored[0]?.status).toBe("scheduled");
  });

  it("lists the four newest published bulletins, newest created first, and an empty list when there are none", async () => {
    expect(await repo.recent(scope)).toEqual([]);
    const made: string[] = [];
    for (const title of ["One", "Two", "Three", "Four", "Five"]) {
      clock = new Date(clock.getTime() + 1000);
      made.push(await publishedText(scope, title));
    }
    const rows = await repo.recent(scope);
    expect(rows.map((r) => r.title)).toEqual(["Five", "Four", "Three", "Two"]);
    expect(rows[0]).toEqual({
      id: made[4],
      title: "Five",
      publishDate: "2026-06-10",
      views: 0,
      authorUserId: AUTHOR,
    });
  });
});
