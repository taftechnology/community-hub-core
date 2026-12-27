import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  FileRejected,
  FilesError,
  PURPOSES,
  createFilesService,
  fileKey,
  purposeRule,
  requiredPermissions,
  uploadKey,
  type FileActor,
  type FilePurpose,
  type UserFileActor,
} from "../public/index.js";
import { CapturingLogger, FakeObjectStore, FakePublicFileCdn } from "../test-support/fakes.js";
import { exifSegment, GPS_TAG, jpeg, ORIENTATION_TAG, xmpSegment } from "../test-support/jpeg.js";
import { buildZip, officeZip } from "../test-support/zip.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";

const T0 = new Date("2026-06-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function pdfBytes(size = 4096): Uint8Array {
  const out = new Uint8Array(size).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

const PNG = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new Array(2048).fill(0),
]);

const manager: FileActor = {
  userId: randomUUID(),
  permissions: ["bulletins.manage", "settings.manage"],
};
const nobody: FileActor = { userId: randomUUID(), permissions: ["people.read"] };

type Platform = ReturnType<typeof createPlaintextPlatformSql>;
type App = ReturnType<typeof createPlaintextAppSql>;
type Direct = ReturnType<typeof createPlaintextDirectSql>;

let platform: Platform;
let app: App;
let direct: Direct;
let scope: { orgId: string; communityId: string };
let otherCommunity: { orgId: string; communityId: string };
let clock: Date;
let store: FakeObjectStore;
let cdn: FakePublicFileCdn;
let logger: CapturingLogger;
let service: ReturnType<typeof createFilesService>;

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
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
  otherCommunity = { orgId: scope.orgId, communityId };
  clock = new Date(T0);
  store = new FakeObjectStore();
  cdn = new FakePublicFileCdn();
  logger = new CapturingLogger();
  service = createFilesService({ sql: app, store, cdn, logger, now: () => clock });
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

async function upload(bytes: Uint8Array = pdfBytes(), size = bytes.length): Promise<string> {
  const created = await service.createUpload(scope, manager, {
    purpose: "bulletin_pdf",
    contentType: "application/pdf",
    size,
  });
  store.put(uploadKey(scope, created.uploadId), bytes);
  return created.uploadId;
}

async function rowOf(id: string): Promise<{ status: string; etag: string | null } | undefined> {
  const rows = await direct<{ status: string; etag: string | null }[]>`
    select status, etag from app.files where id = ${id}::uuid
  `;
  return rows[0];
}

async function count(): Promise<number> {
  const rows = await direct<{ n: string }[]>`
    select count(*)::text as n from app.files where org_id = ${scope.orgId}::uuid
  `;
  return Number(rows[0]?.n);
}

describe("createUpload", () => {
  it("inserts a pending row and presigns exactly the key, type, size range and 10 minutes", async () => {
    const created = await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 1234,
    });
    expect(await rowOf(created.uploadId)).toMatchObject({ status: "pending" });
    expect(store.callsOf("presignPost")).toEqual([
      {
        op: "presignPost",
        args: {
          key: uploadKey(scope, created.uploadId),
          contentType: "application/pdf",
          minBytes: 1,
          maxBytes: 52_428_800,
          expiresSeconds: 600,
        },
      },
    ]);
  });

  it("refuses a caller without bulletins.manage before any row or S3 call", async () => {
    await expect(
      service.createUpload(scope, nobody, {
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 10,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await count()).toBe(0);
    expect(store.calls).toEqual([]);
  });

  it("refuses an unknown purpose, a wrong content type and a bad size", async () => {
    const base = { purpose: "bulletin_pdf", contentType: "application/pdf", size: 10 };
    for (const bad of [
      { ...base, purpose: "avatar" },
      { ...base, contentType: "image/png" },
      { ...base, size: 0 },
      { ...base, size: 52_428_801 },
      { ...base, size: 1.5 },
    ]) {
      await expect(service.createUpload(scope, manager, bad)).rejects.toBeInstanceOf(FilesError);
    }
    expect(await count()).toBe(0);
    expect(store.calls).toEqual([]);
  });

  it("sweeps stale rows at the start", async () => {
    const stale = await upload();
    await service.completeUpload(scope, manager, stale);
    clock = new Date(T0.getTime() + 25 * HOUR);
    await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
    });
    expect(await rowOf(stale)).toBeUndefined();
  });
});

describe("completeUpload and attach", () => {
  it("ends checked with the object still under uploads/, then ready at files/", async () => {
    const id = await upload();
    expect(await service.completeUpload(scope, manager, id)).toBe(id);
    expect(await rowOf(id)).toMatchObject({ status: "checked" });
    expect((await rowOf(id))?.etag).toBeTruthy();
    expect(store.objects.has(uploadKey(scope, id))).toBe(true);
    expect(store.objects.has(fileKey(scope, id))).toBe(false);

    // A second complete returns the same ID without new S3 work.
    const before = store.calls.length;
    expect(await service.completeUpload(scope, manager, id)).toBe(id);
    expect(store.calls.length).toBe(before);

    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    // The upload is never deleted by the attach; the lifecycle rule does that.
    expect(store.objects.has(uploadKey(scope, id))).toBe(true);
    expect(store.callsOf("delete")).toEqual([]);
  });

  it("FU-76 copies with CopySourceIfMatch set to the checked ETag", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    const etag = (await rowOf(id))?.etag;
    // The ETag checked at completion is still the object's: prepareAttach passes that one.
    expect(etag).toBe(store.objects.get(uploadKey(scope, id))?.etag);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    expect(store.callsOf("copy")).toEqual([
      {
        op: "copy",
        args: { fromKey: uploadKey(scope, id), toKey: fileKey(scope, id), ifMatchEtag: etag },
      },
    ]);
  });

  it("survives a retried save: a rolled-back save leaves the file checked and copies once", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);

    await service.prepareAttach(scope, id, "bulletin_pdf");
    await expect(
      inRequest(() =>
        withAppTransaction(app, scope, async (tx) => {
          await service.claimForAttach(tx, scope, id, "bulletin_pdf");
          throw new Error("injected rollback");
        }),
      ),
    ).rejects.toThrow("injected rollback");
    expect(await rowOf(id)).toMatchObject({ status: "checked" });

    await service.prepareAttach(scope, id, "bulletin_pdf");
    expect(store.callsOf("copy")).toHaveLength(1);
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
  });

  it("rejects a PDF-looking upload whose bytes changed after the check, and the claim then fails", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    // The browser replays a presigned POST and swaps the object: its ETag changes.
    store.put(uploadKey(scope, id), pdfBytes(8192));

    await expect(service.prepareAttach(scope, id, "bulletin_pdf")).rejects.toMatchObject({
      reason: "changed",
    });
    expect(store.objects.has(fileKey(scope, id))).toBe(false);
    await expect(
      inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, id, "bulletin_pdf"),
        ),
      ),
    ).rejects.toBeInstanceOf(FilesError);
    // A checked row is marked discarded (A27 L1); the sweep removes it.
    expect(await rowOf(id)).toMatchObject({ status: "discarded" });
  });

  it("rejects an object swapped between the ETag read and the type check, and never copies it", async () => {
    const id = await upload();
    // A holder of the still-valid presigned POST replaces the object after head, before the read.
    store.before.set("readPrefix", () => store.put(uploadKey(scope, id), pdfBytes(8192)));

    await expect(service.completeUpload(scope, manager, id)).rejects.toMatchObject({
      reason: "changed",
    });
    expect(store.callsOf("copy")).toEqual([]);
    expect(await rowOf(id)).toBeUndefined();
    expect(store.callsOf("readPrefix")[0]?.args).toMatchObject({ ifMatchEtag: expect.any(String) });
  });

  it("refuses to copy a checked file that has no recorded ETag", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await direct`update app.files set etag = null where id = ${id}::uuid`;

    await expect(service.prepareAttach(scope, id, "bulletin_pdf")).rejects.toMatchObject({
      code: "store_failed",
    });
    expect(store.callsOf("copy")).toEqual([]);
  });

  it("copyFile and publishCopy always pin the source ETag", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    const before = store.callsOf("copy").length;
    await service.copyFile(scope, id);
    await service.publishCopy(scope, id);
    const copies = store.callsOf("copy").slice(before);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.args).toMatchObject({ ifMatchEtag: expect.any(String) });
    expect(store.callsOf("putPublicCopy")[0]?.args).toMatchObject({
      ifMatchEtag: expect.any(String),
    });
  });

  it("refuses a file of another purpose or not yet checked", async () => {
    const pending = await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
    });
    await expect(
      service.prepareAttach(scope, pending.uploadId, "bulletin_pdf"),
    ).rejects.toMatchObject({ code: "not_ready" });
    await expect(
      service.prepareAttach(scope, pending.uploadId, "avatar" as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.prepareAttach(scope, randomUUID(), "bulletin_pdf")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("FU-A26-H1 a late attach whose source a saved attach removed answers the saved file and keeps its row", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    // While this attach's copy is in flight, a saved attach copies the file, makes the row ready and
    // removes uploads/. This attach's copy then fails, and its source is found missing.
    const racing = Object.create(store) as FakeObjectStore;
    racing.copy = async () => {
      await inRequest(() => service.prepareAttach(scope, id, "bulletin_pdf"));
      await inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, id, "bulletin_pdf"),
        ),
      );
      store.objects.delete(uploadKey(scope, id));
      throw new Error("synthetic_copy_timeout");
    };
    const late = createFilesService({ sql: app, store: racing, cdn, logger, now: () => clock });
    await expect(late.prepareAttach(scope, id, "bulletin_pdf")).resolves.toEqual({
      fileId: id,
      contentType: "application/pdf",
      sizeBytes: 4096,
    });
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
  });

  it("FU-A27-L1 a refused checked upload whose files/ copy an earlier attach made is marked discarded, and the sweep removes both keys and the row", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    // Attach A copies the file to files/<id>. Before attach B's copy, the visitor posts the file again on
    // the same presigned POST, so B's ETag check fails and B refuses a checked row.
    const racing = Object.create(store) as FakeObjectStore;
    racing.copy = async (input) => {
      await inRequest(() => service.prepareAttach(scope, id, "bulletin_pdf"));
      store.put(uploadKey(scope, id), pdfBytes(5000));
      return store.copy(input);
    };
    const late = createFilesService({ sql: app, store: racing, cdn, logger, now: () => clock });
    await expect(late.prepareAttach(scope, id, "bulletin_pdf")).rejects.toMatchObject({
      reason: "changed",
    });
    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
    expect(await rowOf(id)).toMatchObject({ status: "discarded" });
    expect(store.objects.has(fileKey(scope, id))).toBe(true);

    clock = new Date(T0.getTime() + 48 * HOUR);
    await service.sweepStale(scope);
    expect([...store.objects.keys()]).toEqual([]);
    expect(await rowOf(id)).toBeUndefined();
  });

  it("FU-A27-L4 a complete whose head finds the source gone after a concurrent save made the row ready returns that file, throws nothing and keeps files/", async () => {
    const id = await upload();
    // This complete loads the row as pending. While its head is in flight, a concurrent complete checks
    // the file, a saved attach copies it and makes the row ready, and the save removes uploads/.
    const racing = Object.create(store) as FakeObjectStore;
    racing.head = async () => {
      await inRequest(() => service.completeUpload(scope, manager, id));
      await inRequest(() => service.prepareAttach(scope, id, "bulletin_pdf"));
      await inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, id, "bulletin_pdf"),
        ),
      );
      store.objects.delete(uploadKey(scope, id));
      return { status: "missing" as const };
    };
    const late = createFilesService({ sql: app, store: racing, cdn, logger, now: () => clock });

    await expect(late.completeUpload(scope, manager, id)).resolves.toBe(id);
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
  });

  it.each([
    ["a PNG", PNG, "wrong_type"],
    ["an empty file", new Uint8Array(0), "too_large"],
    [
      "a PDF signature past 1,024 bytes",
      (() => {
        const b = new Uint8Array(4096).fill(0x20);
        b.set(new TextEncoder().encode("%PDF-"), 1030);
        return b;
      })(),
      "wrong_type",
    ],
  ])("rejects %s and leaves no row and no object", async (_name, bytes, reason) => {
    const id = await upload(bytes, Math.max(bytes.length, 1));
    await expect(service.completeUpload(scope, manager, id)).rejects.toMatchObject({ reason });
    expect(await rowOf(id)).toBeUndefined();
    expect(store.objects.size).toBe(0);
  });

  it("rejects an oversize object and leaves no row and no object", async () => {
    const id = await upload(pdfBytes(10), 10);
    store.objects.get(uploadKey(scope, id))!.bytes = new Uint8Array(52_428_801).fill(0x20);
    await expect(service.completeUpload(scope, manager, id)).rejects.toBeInstanceOf(FileRejected);
    expect(await rowOf(id)).toBeUndefined();
    expect(store.objects.size).toBe(0);
  });

  it("treats a missing object (S3 answers 403 or 404) as a rejected upload", async () => {
    const created = await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
    });
    await expect(service.completeUpload(scope, manager, created.uploadId)).rejects.toMatchObject({
      reason: "missing",
    });
    expect(await rowOf(created.uploadId)).toBeUndefined();
  });

  it("returns not-found for another community's uploadId, with no S3 call", async () => {
    const id = await upload();
    store.calls.length = 0;
    await expect(service.completeUpload(otherCommunity, manager, id)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(store.calls).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "pending" });
  });

  it("refuses completion by a caller without bulletins.manage, with no S3 call", async () => {
    const id = await upload();
    store.calls.length = 0;
    await expect(service.completeUpload(scope, nobody, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(store.calls).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "pending" });
  });
});

describe("sweepStale", () => {
  async function checked(): Promise<string> {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    return id;
  }

  it("removes a 25-hour-old checked row and its files/ object, keeps a 23-hour-old one", async () => {
    const old = await checked();
    clock = new Date(T0.getTime() + 2 * HOUR);
    const young = await checked();
    clock = new Date(T0.getTime() + 25 * HOUR);
    await service.sweepStale(scope);
    expect(await rowOf(old)).toBeUndefined();
    expect(store.objects.has(fileKey(scope, old))).toBe(false);
    // young is 23 hours old here
    expect(await rowOf(young)).toMatchObject({ status: "checked" });
    expect(store.objects.has(fileKey(scope, young))).toBe(true);
  });

  it("removes a discarded row and its object at any age, and a stale pending row", async () => {
    const id = await checked();
    await inRequest(() => withAppTransaction(app, scope, (tx) => service.discard(tx, scope, id)));
    const pending = await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
    });
    await service.sweepStale(scope);
    expect(await rowOf(id)).toBeUndefined();
    expect(store.objects.has(fileKey(scope, id))).toBe(false);
    expect(await rowOf(pending.uploadId)).toMatchObject({ status: "pending" });

    clock = new Date(T0.getTime() + 25 * HOUR);
    await service.sweepStale(scope);
    expect(await rowOf(pending.uploadId)).toBeUndefined();
  });

  it("keeps a discarded row when its object delete fails", async () => {
    const id = await checked();
    await inRequest(() => withAppTransaction(app, scope, (tx) => service.discard(tx, scope, id)));
    store.failOn.add("delete");
    await service.sweepStale(scope);
    expect(await rowOf(id)).toMatchObject({ status: "discarded" });
    store.failOn.clear();
    await service.sweepStale(scope);
    expect(await rowOf(id)).toBeUndefined();
  });
});

/** Counts the app transactions open at any moment, so a store call can tell whether it is inside one. */
function trackTransactions(sql: App): { open: { count: number }; sql: App } {
  const open = { count: 0 };
  const tracked = new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop !== "begin") {
        return Reflect.get(target, prop, receiver);
      }
      const begin = Reflect.get(target, prop, target) as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => {
        open.count += 1;
        return begin.apply(target, args).finally(() => {
          open.count -= 1;
        });
      };
    },
  });
  return { open, sql: tracked };
}

/** A store whose deletes can be watched: each delete records whether a transaction was open. */
class SpyStore extends FakeObjectStore {
  readonly deletesInTransaction: boolean[] = [];
  /** Awaited before the nth delete (1-based) goes ahead. */
  onDelete: (key: string, nth: number) => Promise<void> = async () => {};
  private readonly isOpen: () => boolean;

  constructor(isOpen: () => boolean) {
    super();
    this.isOpen = isOpen;
  }

  override async delete(key: string): Promise<void> {
    this.deletesInTransaction.push(this.isOpen());
    await this.onDelete(key, this.deletesInTransaction.length);
    await super.delete(key);
  }
}

describe("sweepStale bounds, transactions and races, and purgeDiscarded", () => {
  const OWNER = randomUUID();
  let txOpen: { count: number };
  let spy: SpyStore;

  beforeEach(() => {
    const tracked = trackTransactions(app);
    txOpen = tracked.open;
    spy = new SpyStore(() => tracked.open.count > 0);
    store = spy;
    service = createFilesService({ sql: tracked.sql, store: spy, cdn, logger, now: () => clock });
  });

  /** Rows that are stale at T0 (48 hours or more old), oldest first. */
  function staleRows(
    count: number,
    status: "pending" | "checked" | "discarded" = "checked",
  ): { id: string; status: string; createdAt: Date }[] {
    return Array.from({ length: count }, (_, i) => ({
      id: newId(),
      status,
      createdAt: new Date(T0.getTime() - 48 * HOUR + i * 1000),
    }));
  }

  /** Inserts rows straight into app.files, so a test can have 200 without 200 uploads. */
  async function seed(rows: { id: string; status: string; createdAt: Date }[]): Promise<void> {
    await direct`
      insert into app.files (
        org_id, community_id, id, purpose, content_type, size_bytes,
        status, etag, object_key, created_by, created_at, updated_at
      )
      select ${scope.orgId}::uuid, ${scope.communityId}::uuid, r.id, 'bulletin_pdf',
        'application/pdf', 4096,
        r.status, case when r.status = 'pending' then null else '"synthetic-etag"' end,
        r.object_key, ${OWNER}::uuid, r.created_at, r.created_at
      from unnest(
        ${rows.map((row) => row.id)}::uuid[],
        ${rows.map((row) => row.status)}::text[],
        ${rows.map((row) => uploadKey(scope, row.id))}::text[],
        ${rows.map((row) => row.createdAt.toISOString())}::timestamptz[]
      ) as r(id, status, object_key, created_at)
    `;
  }

  async function remainingIds(): Promise<string[]> {
    const rows = await direct<{ id: string }[]>`
      select id::text as id from app.files
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    return rows.map((row) => row.id);
  }

  /** A checked upload: created, completed and attached (its files/ copy exists). */
  async function attached(): Promise<string> {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    return id;
  }

  async function readyUpload(): Promise<string> {
    const id = await attached();
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    return id;
  }

  async function discardIn(id: string): Promise<void> {
    await inRequest(() => withAppTransaction(app, scope, (tx) => service.discard(tx, scope, id)));
  }

  function deletedKeys(): string[] {
    return spy.callsOf("delete").map((call) => (call.args as { key: string }).key);
  }

  it("FU-33 sweepStale with a limit of 50 handles at most 50 of 200 stale rows, oldest first", async () => {
    const rows = staleRows(200);
    await seed(rows);
    expect(await service.sweepStale(scope, { limit: 50 })).toBe(50);
    const removed = rows.slice(0, 50).map((row) => row.id);
    expect(new Set(await remainingIds())).toEqual(new Set(rows.slice(50).map((row) => row.id)));
    // Both keys of each removed row, and nothing else.
    const expected = removed.flatMap((id) => [uploadKey(scope, id), fileKey(scope, id)]);
    expect(new Set(deletedKeys())).toEqual(new Set(expected));
    expect(deletedKeys()).toHaveLength(100);
  });

  it("FU-33 a staff caller's sweepStale is unbounded and removes all 200 stale rows", async () => {
    await seed(staleRows(200));
    expect(await service.sweepStale(scope)).toBe(200);
    expect(await remainingIds()).toEqual([]);
  });

  it("FU-33 sweepStale makes no store delete while a transaction is open", async () => {
    await seed([...staleRows(3, "discarded"), ...staleRows(3, "checked")]);
    await service.sweepStale(scope);
    // Two keys per row: three discarded rows and three checked rows.
    expect(spy.deletesInTransaction).toHaveLength(12);
    expect(spy.deletesInTransaction.some((open) => open)).toBe(false);
  });

  it("FU-33 createUpload with sweep false runs no sweep; with a limit it sweeps at most that many", async () => {
    const seeded = staleRows(2, "discarded");
    await seed(seeded);
    await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
      sweep: false,
    });
    // The two discarded rows and the new pending row are all still there.
    expect(await remainingIds()).toHaveLength(3);
    expect(spy.callsOf("delete")).toHaveLength(0);

    await service.createUpload(scope, manager, {
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 10,
      sweep: { limit: 1 },
    });
    const remaining = new Set(await remainingIds());
    expect(seeded.filter((row) => remaining.has(row.id))).toHaveLength(1);
  });

  it("FU-33 a claim between the sweep's two phases is refused, and the row is then removed", async () => {
    const id = await attached();
    clock = new Date(T0.getTime() + 25 * HOUR);
    let statusAtFirstDelete: string | undefined;
    let claim: unknown = "not run";
    spy.onDelete = async (_key, nth) => {
      if (nth !== 1) {
        return;
      }
      statusAtFirstDelete = (await rowOf(id))?.status;
      // A claim inside the sweep's own transaction would wait for the sweep's lock, so it runs
      // only when no transaction is open. Phase one has committed by now either way.
      if (txOpen.count > 0) {
        return;
      }
      claim = await inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, id, "bulletin_pdf"),
        ),
      ).then(
        () => "claimed",
        (error: unknown) => error,
      );
    };
    await service.sweepStale(scope);
    expect(statusAtFirstDelete).toBe("discarded");
    expect(claim).toMatchObject({ code: "not_ready" });
    expect(await rowOf(id)).toBeUndefined();
    expect(store.objects.has(fileKey(scope, id))).toBe(false);
  });

  it("FU-73 sweepStale deletes both the files/ and the uploads/ key of a removed row, and no files/ key of a pending one", async () => {
    const id = await attached();
    const pending = (
      await service.createUpload(scope, manager, {
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 10,
      })
    ).uploadId;
    clock = new Date(T0.getTime() + 25 * HOUR);
    await service.sweepStale(scope);
    const keys = deletedKeys();
    expect(keys).toEqual(
      expect.arrayContaining([fileKey(scope, id), uploadKey(scope, id), uploadKey(scope, pending)]),
    );
    expect(keys).not.toContain(fileKey(scope, pending));
    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
    expect(store.objects.has(fileKey(scope, id))).toBe(false);
  });

  it("FU-74 a ready row is never swept, and its files/ and uploads/ objects stay", async () => {
    const id = await readyUpload();
    clock = new Date(T0.getTime() + 25 * HOUR);
    await service.sweepStale(scope);
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    expect(store.objects.has(uploadKey(scope, id))).toBe(true);
  });

  it("FU-74 an unused pending or checked row is swept after 24 hours, and not before", async () => {
    const pending = (
      await service.createUpload(scope, manager, {
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 10,
      })
    ).uploadId;
    const checkedId = await attached();
    // Older than 24 hours means strictly older: at exactly 24 hours the rows stay.
    for (const hours of [23, 24]) {
      clock = new Date(T0.getTime() + hours * HOUR);
      await service.sweepStale(scope);
      expect(await rowOf(pending)).toMatchObject({ status: "pending" });
      expect(await rowOf(checkedId)).toMatchObject({ status: "checked" });
    }
    clock = new Date(T0.getTime() + 24 * HOUR + 1);
    await service.sweepStale(scope);
    expect(await rowOf(pending)).toBeUndefined();
    expect(await rowOf(checkedId)).toBeUndefined();
  });

  it("FU-74 a discarded row is swept at once, at the instant it is discarded", async () => {
    const id = await attached();
    await discardIn(id);
    await service.sweepStale(scope);
    expect(await rowOf(id)).toBeUndefined();
    expect(store.objects.has(fileKey(scope, id))).toBe(false);
  });

  it("FU-74 purgeDiscarded removes exactly the given ids, objects first, then rows", async () => {
    const a = await attached();
    const b = await attached();
    const c = await attached();
    await discardIn(a);
    await discardIn(b);
    // Each object delete sees the row still there, so the objects go before the rows.
    const statusAtDelete: (string | undefined)[] = [];
    spy.onDelete = async () => {
      statusAtDelete.push((await rowOf(a))?.status);
    };
    expect(await service.purgeDiscarded(scope, [a])).toBe(1);
    expect(statusAtDelete).toEqual(["discarded", "discarded"]);
    expect(await rowOf(a)).toBeUndefined();
    expect(await rowOf(b)).toMatchObject({ status: "discarded" });
    expect(await rowOf(c)).toMatchObject({ status: "checked" });
    expect(store.objects.has(fileKey(scope, a))).toBe(false);
    expect(store.objects.has(fileKey(scope, b))).toBe(true);
    expect(store.objects.has(fileKey(scope, c))).toBe(true);
  });

  it("FU-74 purgeDiscarded is unbounded, and leaves a ready row alone", async () => {
    // The ready upload first: its createUpload sweeps, and would remove the discarded rows.
    const kept = await readyUpload();
    const rows = staleRows(200, "discarded");
    await seed(rows);
    expect(await service.purgeDiscarded(scope, [...rows.map((row) => row.id), kept])).toBe(200);
    expect(await rowOf(kept)).toMatchObject({ status: "ready" });
    expect(await remainingIds()).toEqual([kept]);
  });

  it("FU-74 purgeDiscarded and sweepStale never touch another community's or organisation's rows", async () => {
    // The second community is in the same organisation; the second organisation is a new one.
    const foreignOrg = await createScope(platform);
    const foreignOrgScope = { orgId: foreignOrg.orgId, communityId: foreignOrg.communityId };
    const foreignScopes = [otherCommunity, foreignOrgScope];
    try {
      /** An upload attached (checked, with its files/ copy), and optionally discarded. */
      async function attachedIn(
        target: { orgId: string; communityId: string },
        discardIt: boolean,
      ): Promise<string> {
        // No sweep on setup: a later createUpload in the same scope would remove the discarded row.
        const created = await service.createUpload(target, manager, {
          purpose: "bulletin_pdf",
          contentType: "application/pdf",
          size: 4096,
          sweep: false,
        });
        store.put(uploadKey(target, created.uploadId), pdfBytes());
        await service.completeUpload(target, manager, created.uploadId);
        await service.prepareAttach(target, created.uploadId, "bulletin_pdf");
        if (discardIt) {
          await inRequest(() =>
            withAppTransaction(app, target, (tx) => service.discard(tx, target, created.uploadId)),
          );
        }
        return created.uploadId;
      }

      const foreign: {
        target: { orgId: string; communityId: string };
        id: string;
        status: string;
      }[] = [];
      for (const target of foreignScopes) {
        foreign.push({
          target,
          id: await attachedIn(target, true),
          status: "discarded",
        });
        foreign.push({
          target,
          id: await attachedIn(target, false),
          status: "checked",
        });
      }
      // A control row in the first scope, so the sweep is seen to run.
      const local = await attachedIn(scope, true);

      // Both foreign rows are now past the 24-hour mark for the sweep.
      clock = new Date(T0.getTime() + 25 * HOUR);
      expect(
        await service.purgeDiscarded(
          scope,
          foreign.map((row) => row.id),
        ),
      ).toBe(0);
      expect(await service.sweepStale(scope)).toBe(1);
      expect(await rowOf(local)).toBeUndefined();

      for (const row of foreign) {
        expect(await rowOf(row.id)).toMatchObject({ status: row.status });
        expect(store.objects.has(uploadKey(row.target, row.id))).toBe(true);
        expect(store.objects.has(fileKey(row.target, row.id))).toBe(true);
      }
      const foreignKeys = foreign.flatMap((row) => [
        uploadKey(row.target, row.id),
        fileKey(row.target, row.id),
      ]);
      expect(deletedKeys().filter((key) => foreignKeys.includes(key))).toEqual([]);
    } finally {
      await cleanScope(direct, foreignOrgScope);
    }
  });
});

describe("public copies", () => {
  async function ready(): Promise<string> {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    return id;
  }

  it("publishCopy copies a ready file to a random p/ key with REPLACE-style metadata", async () => {
    const id = await ready();
    const key = await service.publishCopy(scope, id);
    expect(key).toMatch(/^p\/[0-9a-f-]{36}\.pdf$/);
    expect(key).not.toContain(id);
    expect(store.callsOf("putPublicCopy")).toEqual([
      {
        op: "putPublicCopy",
        args: {
          fromKey: fileKey(scope, id),
          toKey: key,
          contentType: "application/pdf",
          cacheControl: "public, max-age=3600",
          ifMatchEtag: store.objects.get(fileKey(scope, id))?.etag,
        },
      },
    ]);
    await service.deletePublicCopy(key);
    expect(store.publicObjects.has(key)).toBe(false);
    await expect(service.deletePublicCopy("../x")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("publishCopy accepts a checked file only once its files/ copy exists", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "not_ready" });
    await service.prepareAttach(scope, id, "bulletin_pdf");
    const key = await service.publishCopy(scope, id);
    expect(store.publicObjects.has(key)).toBe(true);
  });

  it("refuses to publish or open a file that is not ready", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "not_ready" });
    await expect(service.openUrl(scope, id, "inline")).rejects.toMatchObject({ code: "not_ready" });
  });

  it("openUrl lasts 5 minutes and always names the file bulletin.pdf", async () => {
    const id = await ready();
    await service.openUrl(scope, id, "inline");
    await service.openUrl(scope, id, "attachment");
    const base = {
      key: fileKey(scope, id),
      expiresSeconds: 300,
      filename: "bulletin.pdf",
      contentType: "application/pdf",
    };
    expect(store.callsOf("presignGet")).toEqual([
      { op: "presignGet", args: { ...base, disposition: "inline" } },
      { op: "presignGet", args: { ...base, disposition: "attachment" } },
    ]);
  });

  describe("a certificate PDF (ADR 0042 point 4)", () => {
    const clerk: FileActor = { userId: randomUUID(), permissions: ["certifications.manage"] };

    async function readyCertificate(): Promise<string> {
      const created = await service.createUpload(scope, clerk, {
        purpose: "certificate_pdf",
        contentType: "application/pdf",
        size: 4096,
      });
      store.put(uploadKey(scope, created.uploadId), pdfBytes());
      await service.completeUpload(scope, clerk, created.uploadId);
      await service.prepareAttach(scope, created.uploadId, "certificate_pdf");
      await inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, created.uploadId, "certificate_pdf"),
        ),
      );
      return created.uploadId;
    }

    it("is uploaded only by someone holding certifications.manage, and at most 10 MB", async () => {
      await expect(
        service.createUpload(scope, manager, {
          purpose: "certificate_pdf",
          contentType: "application/pdf",
          size: 4096,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        service.createUpload(scope, clerk, {
          purpose: "certificate_pdf",
          contentType: "application/pdf",
          size: 10_485_761,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      await expect(
        service.createUpload(scope, clerk, {
          purpose: "certificate_pdf",
          contentType: "image/png",
          size: 100,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("publishCopy refuses it, ready or not, and makes no store call", async () => {
      const id = await readyCertificate();
      const before = store.calls.length;
      await expect(service.publishCopy(scope, id)).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(store.calls.length).toBe(before);
      expect(store.callsOf("putPublicCopy")).toEqual([]);
      expect(store.publicObjects.size).toBe(0);

      const created = await service.createUpload(scope, clerk, {
        purpose: "certificate_pdf",
        contentType: "application/pdf",
        size: 4096,
      });
      store.put(uploadKey(scope, created.uploadId), pdfBytes());
      await service.completeUpload(scope, clerk, created.uploadId);
      const mid = store.calls.length;
      await expect(service.publishCopy(scope, created.uploadId)).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(store.calls.length).toBe(mid);
    });

    it("opens by a presigned link that names it certificate.pdf, for 5 minutes or the lifetime the caller asks", async () => {
      const id = await readyCertificate();
      await service.openUrl(scope, id, "inline");
      await service.openUrl(scope, id, "attachment", { expiresSeconds: 900 });
      const base = {
        key: fileKey(scope, id),
        filename: "certificate.pdf",
        contentType: "application/pdf",
      };
      expect(store.callsOf("presignGet")).toEqual([
        { op: "presignGet", args: { ...base, expiresSeconds: 300, disposition: "inline" } },
        { op: "presignGet", args: { ...base, expiresSeconds: 900, disposition: "attachment" } },
      ]);
    });
  });

  it("copyFile makes a new checked file that can be attached on its own", async () => {
    const id = await ready();
    const copy = await service.copyFile(scope, id);
    expect(copy).not.toBe(id);
    expect(await rowOf(copy)).toMatchObject({ status: "checked" });
    await service.prepareAttach(scope, copy, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) =>
        service.claimForAttach(tx, scope, copy, "bulletin_pdf"),
      ),
    );
    expect(await rowOf(copy)).toMatchObject({ status: "ready" });
    expect(store.objects.has(fileKey(scope, copy))).toBe(true);
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
  });

  it("drainRemovals sends one invalidation with all three paths, and deletes the rows", async () => {
    const keys = [randomUUID(), randomUUID(), randomUUID()].map((k) => `p/${k}.pdf`);
    for (const key of keys) {
      store.publicObjects.set(key, {
        bytes: pdfBytes(),
        contentType: "application/pdf",
        etag: "x",
      });
    }
    await inRequest(() =>
      withAppTransaction(app, scope, async (tx) => {
        for (const key of keys) {
          await service.queueRemoval(tx, scope, key);
        }
      }),
    );
    expect(await service.drainRemovals(scope)).toBe(3);
    expect(cdn.invalidations).toHaveLength(1);
    expect([...(cdn.invalidations[0] ?? [])].sort()).toEqual(keys.map((k) => `/${k}`).sort());
    expect(store.publicObjects.size).toBe(0);
    const left =
      await direct`select 1 from app.public_file_removals where org_id = ${scope.orgId}::uuid`;
    expect(left).toHaveLength(0);
  });

  it("drainRemovals keeps all rows when the CDN fails, and drains them next time", async () => {
    const keys = [randomUUID(), randomUUID(), randomUUID()].map((k) => `p/${k}.pdf`);
    await inRequest(() =>
      withAppTransaction(app, scope, async (tx) => {
        for (const key of keys) {
          await service.queueRemoval(tx, scope, key);
        }
      }),
    );
    cdn.fail = true;
    expect(await service.drainRemovals(scope)).toBe(0);
    const left =
      await direct`select 1 from app.public_file_removals where org_id = ${scope.orgId}::uuid`;
    expect(left).toHaveLength(3);
    cdn.fail = false;
    expect(await service.drainRemovals(scope)).toBe(3);
  });

  it("publishCopy records the intended key before it copies, so a failed copy leaves a record", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    store.failOn.add("putPublicCopy");
    await expect(service.publishCopy(scope, id)).rejects.toThrow();
    const rows = await direct<{ object_key: string; not_before: Date | null }[]>`
      select object_key, not_before from app.public_file_removals where org_id = ${scope.orgId}::uuid
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.object_key).toMatch(/^p\/[0-9a-f-]{36}\.pdf$/);
    expect(rows[0]?.not_before?.getTime()).toBe(T0.getTime() + 15 * 60 * 1000);
  });

  it("drainRemovals leaves a row until its not_before passes, then deletes the object", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    const key = await service.publishCopy(scope, id);
    expect(await service.drainRemovals(scope)).toBe(0);
    expect(store.publicObjects.has(key)).toBe(true);
    clock = new Date(T0.getTime() + 16 * 60 * 1000);
    expect(await service.drainRemovals(scope)).toBe(1);
    expect(store.publicObjects.has(key)).toBe(false);
  });

  it("confirmPublicCopy deletes the intent row in the caller's transaction", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    const key = await service.publishCopy(scope, id);
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.confirmPublicCopy(tx, scope, key)),
    );
    const left =
      await direct`select 1 from app.public_file_removals where org_id = ${scope.orgId}::uuid`;
    expect(left).toHaveLength(0);
  });

  it("queueRemoval refuses a key that is not a public key", async () => {
    await expect(
      inRequest(() =>
        withAppTransaction(app, scope, (tx) => service.queueRemoval(tx, scope, "files/x")),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("logs", () => {
  it("carry file IDs, purpose, size, outcome and error class, and no key or name", async () => {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await service.copyFile(scope, id);
    const bad = await upload(PNG);
    await service.completeUpload(scope, manager, bad).catch(() => undefined);
    await service.publishCopy(scope, id).catch(() => undefined);

    expect(logger.events.length).toBeGreaterThan(0);
    const allowed = new Set([
      "event",
      "fileId",
      "purpose",
      "size",
      "outcome",
      "errorClass",
      "count",
    ]);
    for (const event of logger.events) {
      for (const field of Object.keys(event)) {
        expect(allowed.has(field), field).toBe(true);
      }
    }
    const text = JSON.stringify(logger.events);
    for (const forbidden of ["uploads/", "files/", "p/", scope.orgId, scope.communityId, ".pdf"]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
  });
});

describe("community logo images", () => {
  const imageBytes: Record<string, Uint8Array> = {
    "image/png": new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...new Array(64).fill(0),
    ]),
    "image/jpeg": new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]),
    "image/webp": new Uint8Array([
      0x52,
      0x49,
      0x46,
      0x46,
      0,
      0,
      0,
      0,
      0x57,
      0x45,
      0x42,
      0x50,
      ...new Array(64).fill(0),
    ]),
  };

  async function uploadImage(contentType: string, bytes: Uint8Array): Promise<string> {
    const created = await service.createUpload(scope, manager, {
      purpose: "community_logo",
      contentType,
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    return created.uploadId;
  }

  it.each([
    ["image/png", ".png"],
    ["image/jpeg", ".jpg"],
    ["image/webp", ".webp"],
  ])("accepts %s, publishes it under its own type and extension", async (type, extension) => {
    const id = await uploadImage(type, imageBytes[type]!);
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "community_logo");
    const key = await service.publishCopy(scope, id);
    expect(key.endsWith(extension)).toBe(true);
    expect(store.callsOf("putPublicCopy")[0]?.args).toMatchObject({ contentType: type });
  });

  it("refuses SVG, a PDF renamed as an image and a 3 MB image", async () => {
    await expect(
      service.createUpload(scope, manager, {
        purpose: "community_logo",
        contentType: "image/svg+xml",
        size: 100,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const renamed = await uploadImage("image/png", pdfBytes());
    await expect(service.completeUpload(scope, manager, renamed)).rejects.toMatchObject({
      reason: "wrong_type",
    });
    await expect(
      service.createUpload(scope, manager, {
        purpose: "community_logo",
        contentType: "image/png",
        size: 3 * 1024 * 1024,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a logo upload without settings.manage", async () => {
    await expect(
      service.createUpload(
        scope,
        { userId: randomUUID(), permissions: ["bulletins.manage"] },
        {
          purpose: "community_logo",
          contentType: "image/png",
          size: 100,
        },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("serves a logo under a fixed name and its own type, and a PDF as before", async () => {
    const id = await uploadImage("image/png", imageBytes["image/png"]!);
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "community_logo");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) =>
        service.claimForAttach(tx, scope, id, "community_logo"),
      ),
    );
    await service.openUrl(scope, id, "inline");
    expect(store.callsOf("presignGet").at(-1)?.args).toMatchObject({
      filename: "logo.png",
      contentType: "image/png",
    });
  });
});

describe("event pictures", () => {
  const editor: FileActor = {
    userId: randomUUID(),
    permissions: ["events.manage", "settings.manage"],
  };

  async function uploaded(purpose: FilePurpose, bytes: Uint8Array): Promise<string> {
    const created = await service.createUpload(scope, editor, {
      purpose,
      contentType: "image/jpeg",
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    return created.uploadId;
  }

  it("is uploaded only by someone who manages events", async () => {
    await expect(
      service.createUpload(
        scope,
        { userId: randomUUID(), permissions: ["bulletins.manage", "settings.manage"] },
        { purpose: "event_picture", contentType: "image/jpeg", size: 100 },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("takes a JPEG without a location and publishes it", async () => {
    const id = await uploaded("event_picture", jpeg(exifSegment([ORIENTATION_TAG])));
    await service.completeUpload(scope, editor, id);
    await service.prepareAttach(scope, id, "event_picture");
    expect((await service.publishCopy(scope, id)).endsWith(".jpg")).toBe(true);
  });

  it("refuses a JPEG with a location, or one it cannot read, and removes the object", async () => {
    for (const bytes of [
      jpeg(exifSegment([GPS_TAG], "MM")),
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]),
    ]) {
      const id = await uploaded("event_picture", bytes);
      await expect(service.completeUpload(scope, editor, id)).rejects.toMatchObject({
        reason: "wrong_type",
      });
      expect(store.objects.has(uploadKey(scope, id))).toBe(false);
      expect(await rowOf(id)).toBeUndefined();
    }
  });

  it("finds a location that starts past the signature window", async () => {
    const padding = xmpSegment("x".repeat(4000));
    const id = await uploaded("event_picture", jpeg(padding, exifSegment([GPS_TAG])));
    await expect(service.completeUpload(scope, editor, id)).rejects.toMatchObject({
      reason: "wrong_type",
    });
  });

  it("still accepts a logo that carries a location", async () => {
    const id = await uploaded("community_logo", jpeg(exifSegment([GPS_TAG])));
    await expect(service.completeUpload(scope, editor, id)).resolves.toBe(id);
  });

  it("refuses SVG, PNG, over 2 MB and a user without events.manage", async () => {
    for (const contentType of ["image/svg+xml", "image/png", "image/webp"]) {
      await expect(
        service.createUpload(scope, editor, {
          purpose: "event_picture",
          contentType,
          size: 100,
        }),
        contentType,
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(
      service.createUpload(scope, editor, {
        purpose: "event_picture",
        contentType: "image/jpeg",
        size: 2_097_153,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.createUpload(scope, manager, {
        purpose: "event_picture",
        contentType: "image/jpeg",
        size: 100,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("life event photos", () => {
  const staff: FileActor = {
    userId: randomUUID(),
    permissions: ["people.manage", "people.restricted.read"],
  };

  async function uploaded(bytes: Uint8Array): Promise<string> {
    const created = await service.createUpload(scope, staff, {
      purpose: "life_event_photo",
      contentType: "image/jpeg",
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    return created.uploadId;
  }

  it("takes a JPEG up to 2 MB and refuses PNG, SVG and anything larger", async () => {
    const create = (contentType: string, size: number) =>
      service.createUpload(scope, staff, { purpose: "life_event_photo", contentType, size });
    await expect(create("image/jpeg", 2_097_152)).resolves.toBeDefined();
    for (const contentType of ["image/png", "image/svg+xml", "image/webp"]) {
      await expect(create(contentType, 100), contentType).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(create("image/jpeg", 2_097_153)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a JPEG with a location and removes the object", async () => {
    const id = await uploaded(jpeg(exifSegment([GPS_TAG])));
    await expect(service.completeUpload(scope, staff, id)).rejects.toMatchObject({
      reason: "wrong_type",
    });
    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
  });

  it("never makes a public copy", async () => {
    const id = await uploaded(jpeg(exifSegment([ORIENTATION_TAG])));
    await service.completeUpload(scope, staff, id);
    await service.prepareAttach(scope, id, "life_event_photo");
    store.calls.length = 0;
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.calls).toEqual([]);
  });

  it("needs both permissions to start and to complete an upload", async () => {
    const id = await uploaded(jpeg());
    for (const permission of ["people.manage", "people.restricted.read"]) {
      const one: FileActor = { userId: randomUUID(), permissions: [permission] };
      await expect(
        service.createUpload(scope, one, {
          purpose: "life_event_photo",
          contentType: "image/jpeg",
          size: 100,
        }),
        permission,
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(service.completeUpload(scope, one, id), permission).rejects.toMatchObject({
        code: "forbidden",
      });
    }
  });

  it("names an upload's purpose inside its own community only", async () => {
    const id = await uploaded(jpeg());
    expect(await service.uploadPurpose(scope, id)).toBe("life_event_photo");
    expect(await service.uploadPurpose(scope, randomUUID())).toBeNull();
    expect(await service.uploadPurpose(scope, "not-an-id")).toBeNull();
    const other = { orgId: scope.orgId, communityId: randomUUID() };
    expect(await service.uploadPurpose(other, id)).toBeNull();
  });

  async function attached(): Promise<string> {
    const id = await uploaded(jpeg(exifSegment([ORIENTATION_TAG])));
    await service.completeUpload(scope, staff, id);
    await service.prepareAttach(scope, id, "life_event_photo");
    await withAppTransaction(app, scope, (tx) =>
      service.claimForAttach(tx, scope, id, "life_event_photo"),
    );
    store.calls.length = 0;
    return id;
  }

  it("links only for its own purpose, under a fixed name, never cached", async () => {
    const id = await attached();
    await expect(service.openUrl(scope, id, "inline")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(store.calls).toEqual([]);
    await service.openUrl(scope, id, "inline", { purpose: "life_event_photo" });
    await service.openUrl(scope, id, "inline", {
      purpose: "life_event_photo",
      filename: "Ada-and-Sam.jpg",
      cacheControl: "public, max-age=3600",
    });
    const args = {
      key: fileKey(scope, id),
      expiresSeconds: 300,
      filename: "photo.jpg",
      contentType: "image/jpeg",
      disposition: "inline",
      cacheControl: "no-store",
    };
    expect(store.callsOf("presignGet").map((call) => call.args)).toEqual([args, args]);
  });
});

describe("form attachments: the visitor actor (Task 7)", () => {
  const visitor: FileActor = { kind: "visitor" };

  async function visitorUpload(): Promise<string> {
    const created = await service.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType: "application/pdf",
      size: 4096,
    });
    store.put(uploadKey(scope, created.uploadId), pdfBytes());
    return created.uploadId;
  }

  async function createdByOf(id: string): Promise<string | null | undefined> {
    const rows = await direct<{ created_by: string | null }[]>`
      select created_by from app.files where id = ${id}::uuid
    `;
    return rows[0]?.created_by;
  }

  it("FU-52 a visitor creates and completes form_attachment only", async () => {
    const id = await visitorUpload();
    expect(await rowOf(id)).toMatchObject({ status: "pending" });
    await expect(service.completeUpload(scope, visitor, id)).resolves.toBe(id);
    expect(await rowOf(id)).toMatchObject({ status: "checked" });

    const before = await count();
    for (const purpose of ["bulletin_pdf", "community_logo", "mobile_home_picture"] as const) {
      const contentType = purpose === "bulletin_pdf" ? "application/pdf" : "image/png";
      await expect(
        service.createUpload(scope, visitor, { purpose, contentType, size: 100 }),
        purpose,
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(
      service.createUpload(scope, visitor, {
        purpose: "certificate_pdf",
        contentType: "application/pdf",
        size: 100,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await count()).toBe(before);
  });

  it("FU-52 a visitor cannot complete a staff file", async () => {
    const staff = await upload();
    await expect(service.completeUpload(scope, visitor, staff)).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("FU-52 completeUpload refuses a visitor for every purpose but form_attachment", async () => {
    const purposes = Object.keys(PURPOSES) as FilePurpose[];
    expect(purposes).toContain("form_attachment");
    for (const purpose of purposes) {
      const rule = purposeRule(purpose);
      if (rule === null || rule.visitorUpload === true) {
        continue;
      }
      // A staff actor holding the purpose's own permission creates the row, so the only thing
      // under test is the visitor's completion.
      const holder: UserFileActor = {
        userId: randomUUID(),
        permissions: requiredPermissions(rule) ?? [],
      };
      const created = await service.createUpload(scope, holder, {
        purpose,
        contentType: rule.contentTypes[0] ?? "application/pdf",
        size: 100,
      });
      await expect(
        service.completeUpload(scope, visitor, created.uploadId),
        purpose,
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(await rowOf(created.uploadId), purpose).toMatchObject({ status: "pending" });
    }
  });

  it("FU-55 no user actor creates or completes form_attachment: the purpose has no permission", async () => {
    await expect(
      service.createUpload(scope, manager, {
        purpose: "form_attachment",
        contentType: "application/pdf",
        size: 4096,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      service.createUpload(scope, nobody, {
        purpose: "form_attachment",
        contentType: "application/pdf",
        size: 4096,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const id = await visitorUpload();
    await expect(service.completeUpload(scope, manager, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await rowOf(id)).toMatchObject({ status: "pending" });
  });

  it("FU-A26-L2 claimForAttach refuses a form_attachment id under another purpose and leaves the row checked", async () => {
    const id = await visitorUpload();
    await expect(service.completeUpload(scope, visitor, id)).resolves.toBe(id);
    // prepareAttach accepts this purpose, so the claim's own purpose check is what is under test.
    await service.prepareAttach(scope, id, "form_attachment");
    await expect(
      inRequest(() =>
        withAppTransaction(app, scope, (tx) =>
          service.claimForAttach(tx, scope, id, "bulletin_pdf"),
        ),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await rowOf(id)).toMatchObject({ status: "checked" });
  });

  it("FU-87 created_by is null for a visitor's upload and the user's id for a staff upload", async () => {
    const visitorId = await visitorUpload();
    expect(await createdByOf(visitorId)).toBeNull();
    const staffId = await upload();
    expect(await createdByOf(staffId)).toBe((manager as UserFileActor).userId);
  });

  it("FU-53 publishCopy refuses a ready form_attachment and makes no store or CDN call", async () => {
    const id = await visitorUpload();
    await service.completeUpload(scope, visitor, id);
    await service.prepareAttach(scope, id, "form_attachment");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) =>
        service.claimForAttach(tx, scope, id, "form_attachment"),
      ),
    );
    expect(await rowOf(id)).toMatchObject({ status: "ready" });
    const before = store.calls.length;
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.calls.length).toBe(before);
    // Residency (ADR 0025, spec Residency): nothing reaches the public bucket or the CDN list.
    expect(store.callsOf("putPublicCopy")).toEqual([]);
    expect(store.publicObjects.size).toBe(0);
    expect(cdn.invalidations).toEqual([]);
  });

  it("FU-56 a form attachment never reaches the public bucket or the CDN list", async () => {
    const id = await visitorUpload();
    await service.completeUpload(scope, visitor, id);
    await service.prepareAttach(scope, id, "form_attachment");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) =>
        service.claimForAttach(tx, scope, id, "form_attachment"),
      ),
    );
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "invalid_input" });
    // The CDN list is the set of queued public copies: a refused publish queues nothing.
    await expect(inRequest(() => service.drainRemovals(scope))).resolves.toBe(0);
    expect(store.callsOf("putPublicCopy")).toEqual([]);
    expect(store.publicObjects.size).toBe(0);
    expect(cdn.invalidations).toEqual([]);
    const queued = await direct<{ n: string }[]>`
      select count(*)::text as n from app.public_file_removals where org_id = ${scope.orgId}::uuid
    `;
    expect(Number(queued[0]?.n)).toBe(0);
  });

  it("FU-53 publishCopy refuses a checked form_attachment before any store call", async () => {
    const id = await visitorUpload();
    await service.completeUpload(scope, visitor, id);
    const before = store.calls.length;
    await expect(service.publishCopy(scope, id)).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.calls.length).toBe(before);
    expect(store.publicObjects.size).toBe(0);
  });

  it("FU-53 copyFile refuses a checked form_attachment: no new row, no store call", async () => {
    const id = await visitorUpload();
    await service.completeUpload(scope, visitor, id);
    const before = store.calls.length;
    const rowsBefore = await count();
    await expect(service.copyFile(scope, id)).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.calls.length).toBe(before);
    expect(await count()).toBe(rowsBefore);
  });

  it("FU-7c prepareAttach throws not_ready for a pending or discarded row and passes a checked one", async () => {
    const pending = await visitorUpload();
    await expect(service.prepareAttach(scope, pending, "form_attachment")).rejects.toMatchObject({
      code: "not_ready",
    });
    await service.completeUpload(scope, visitor, pending);
    await expect(service.prepareAttach(scope, pending, "form_attachment")).resolves.toEqual({
      fileId: pending,
      contentType: "application/pdf",
      sizeBytes: 4096,
    });
    const discarded = await visitorUpload();
    await service.completeUpload(scope, visitor, discarded);
    await withAppTransaction(app, scope, (tx) => service.discard(tx, scope, discarded));
    await expect(service.prepareAttach(scope, discarded, "form_attachment")).rejects.toMatchObject({
      code: "not_ready",
    });
  });
});

describe("form attachments: openUrl, presign and the cache header (Task 8)", () => {
  const visitor: FileActor = { kind: "visitor" };
  const MAX_BYTES = 10_485_760;
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(2048).fill(0)]);

  /** A form attachment that is ready: created, completed, attached and claimed. */
  async function readyForm(contentType = "application/pdf", bytes = pdfBytes()): Promise<string> {
    const created = await service.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType,
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    await service.completeUpload(scope, visitor, created.uploadId);
    await service.prepareAttach(scope, created.uploadId, "form_attachment");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) =>
        service.claimForAttach(tx, scope, created.uploadId, "form_attachment"),
      ),
    );
    return created.uploadId;
  }

  /** A staff bulletin PDF that is ready, for the cross-purpose refusals. */
  async function readyBulletin(): Promise<string> {
    const id = await upload();
    await service.completeUpload(scope, manager, id);
    await service.prepareAttach(scope, id, "bulletin_pdf");
    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.claimForAttach(tx, scope, id, "bulletin_pdf")),
    );
    return id;
  }

  it("FU-57 the visitor's upload policy is pinned to its key, type, 1 to 10,485,760 bytes and 10 minutes", async () => {
    const created = await service.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType: "application/pdf",
      size: 4096,
    });
    expect(store.callsOf("presignPost")).toEqual([
      {
        op: "presignPost",
        args: {
          key: uploadKey(scope, created.uploadId),
          contentType: "application/pdf",
          minBytes: 1,
          maxBytes: MAX_BYTES,
          expiresSeconds: 600,
        },
      },
    ]);
  });

  it("FU-53 openUrl refuses a form_attachment row unless the caller names its purpose, and makes no presign call", async () => {
    const id = await readyForm();
    // A valid fixed name, so only the missing purpose can be the reason for the refusal.
    await expect(
      service.openUrl(scope, id, "inline", { filename: "REF-1.pdf" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.openUrl(scope, id, "inline", { filename: "REF-1.pdf", expiresSeconds: 300 }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.callsOf("presignGet")).toHaveLength(0);
  });

  it("FU-53 openUrl refuses a mismatched purpose on a staff row, and makes no presign call", async () => {
    const id = await readyBulletin();
    await expect(
      service.openUrl(scope, id, "inline", { purpose: "form_attachment", filename: "REF-1.pdf" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(store.callsOf("presignGet")).toHaveLength(0);
  });

  it("FU-77 openUrl refuses a pending, checked or discarded form_attachment row", async () => {
    const created = await service.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType: "application/pdf",
      size: 4096,
    });
    const options = { purpose: "form_attachment" as const, filename: "REF-1.pdf" };
    await expect(
      service.openUrl(scope, created.uploadId, "inline", options),
      "pending",
    ).rejects.toMatchObject({ code: "not_ready" });

    store.put(uploadKey(scope, created.uploadId), pdfBytes());
    await service.completeUpload(scope, visitor, created.uploadId);
    await expect(
      service.openUrl(scope, created.uploadId, "inline", options),
      "checked",
    ).rejects.toMatchObject({ code: "not_ready" });

    await inRequest(() =>
      withAppTransaction(app, scope, (tx) => service.discard(tx, scope, created.uploadId)),
    );
    await expect(
      service.openUrl(scope, created.uploadId, "inline", options),
      "discarded",
    ).rejects.toMatchObject({ code: "not_ready" });
    expect(store.callsOf("presignGet")).toHaveLength(0);
  });

  it("FU-66 every GET of a form attachment carries no-store, the verified type, the disposition and the fixed name", async () => {
    const id = await readyForm();
    const base = {
      key: fileKey(scope, id),
      contentType: "application/pdf",
      filename: "REF-1.pdf",
      cacheControl: "no-store",
    };
    // A caller's own cache header cannot weaken the purpose's.
    await service.openUrl(scope, id, "inline", {
      purpose: "form_attachment",
      filename: "REF-1.pdf",
      expiresSeconds: 300,
      cacheControl: "public, max-age=3600",
    });
    await service.openUrl(scope, id, "attachment", {
      purpose: "form_attachment",
      filename: "REF-1.pdf",
      expiresSeconds: 60,
    });
    expect(store.callsOf("presignGet")).toEqual([
      { op: "presignGet", args: { ...base, expiresSeconds: 300, disposition: "inline" } },
      { op: "presignGet", args: { ...base, expiresSeconds: 60, disposition: "attachment" } },
    ]);
  });

  it("FU-66 a jpeg attachment is inline with the jpg extension, and a name that is not plain or has another extension is refused", async () => {
    const id = await readyForm("image/jpeg", JPEG);
    const url = await service.openUrl(scope, id, "inline", {
      purpose: "form_attachment",
      filename: "REF-2.jpg",
      expiresSeconds: 300,
    });
    expect(url).toBe("https://download.invalid/signed");
    expect(store.callsOf("presignGet")).toEqual([
      {
        op: "presignGet",
        args: {
          key: fileKey(scope, id),
          expiresSeconds: 300,
          filename: "REF-2.jpg",
          contentType: "image/jpeg",
          disposition: "inline",
          cacheControl: "no-store",
        },
      },
    ]);
    for (const filename of [
      "REF-2.pdf",
      "REF-2",
      'REF-2".jpg',
      "../REF-2.jpg",
      "REF-2\r\n.jpg",
      "REF-2.jpg\n",
      "R\u00c9F-2.jpg",
      "REF 2.jpg",
      "REF-2.jpg\\",
      "",
    ]) {
      await expect(
        service.openUrl(scope, id, "inline", { purpose: "form_attachment", filename }),
        filename,
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(store.callsOf("presignGet")).toHaveLength(1);
  });

  it("FU-66 a Word attachment is saved, not shown, even when the caller asks for inline", async () => {
    // A genuine Word package, uploaded, checked by completeUpload and attached like any visitor file.
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const id = await readyForm(docx, officeZip("docx"));
    await service.openUrl(scope, id, "inline", {
      purpose: "form_attachment",
      filename: "REF-3.docx",
    });
    expect(store.callsOf("presignGet")).toEqual([
      {
        op: "presignGet",
        args: {
          key: fileKey(scope, id),
          expiresSeconds: 300,
          filename: "REF-3.docx",
          contentType: docx,
          disposition: "attachment",
          cacheControl: "no-store",
        },
      },
    ]);
  });

  it("FU-66 a staff link keeps its own lifetime and name, and gets no cache header unless it asks for one", async () => {
    const id = await readyBulletin();
    await service.openUrl(scope, id, "inline");
    const [call] = store.callsOf("presignGet");
    expect(call?.args).toEqual({
      key: fileKey(scope, id),
      expiresSeconds: 300,
      filename: "bulletin.pdf",
      contentType: "application/pdf",
      disposition: "inline",
    });
    expect(call?.args).not.toHaveProperty("cacheControl");
  });
});

describe("form attachments: content checks, ranged reads and the ETag (Task 10)", () => {
  const visitor: FileActor = { kind: "visitor" };
  const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const DOC = "application/msword";
  const XLS = "application/vnd.ms-excel";
  const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
  const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

  /** A visitor's upload of these bytes under the declared type: created and put, not yet completed. */
  async function visitorFile(contentType: string, bytes: Uint8Array): Promise<string> {
    const created = await service.createUpload(scope, visitor, {
      purpose: "form_attachment",
      contentType,
      size: bytes.length,
    });
    store.put(uploadKey(scope, created.uploadId), bytes);
    return created.uploadId;
  }

  function sized(head: readonly number[] | Uint8Array, length = 2048): Uint8Array {
    const out = new Uint8Array(length).fill(0x20);
    out.set(head, 0);
    return out;
  }

  const GENUINE: [string, Uint8Array][] = [
    ["application/pdf", sized(enc("%PDF-1.7"))],
    ["image/png", sized([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["image/jpeg", sized([0xff, 0xd8, 0xff, 0xe0])],
    ["image/webp", sized([...enc("RIFF"), 1, 2, 3, 4, ...enc("WEBPVP8 ")])],
    ["image/gif", sized(enc("GIF87a"))],
    [DOC, sized(OLE2)],
    [XLS, sized(OLE2)],
    [DOCX, officeZip("docx")],
    [XLSX, officeZip("xlsx")],
    ["text/plain", enc("Synthetic note, line one.\nLine two.\n")],
    ["text/csv", enc("name,amount\r\nSentinel Alpha,12\r\n")],
  ];

  it("FU-41 completeUpload accepts a genuine sample of each of the eleven types", async () => {
    for (const [type, bytes] of GENUINE) {
      const id = await visitorFile(type, bytes);
      await service.completeUpload(scope, visitor, id);
      expect(await rowOf(id), type).toMatchObject({ status: "checked" });
    }
  });

  it("FU-41 completeUpload refuses another type's bytes under each declared type, and keeps no row or object", async () => {
    const wrong: [string, Uint8Array][] = [
      ["application/pdf", sized([0x4d, 0x5a, 0x90, 0x00])],
      ["image/png", sized([0xff, 0xd8, 0xff, 0xe0])],
      ["image/jpeg", sized([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      ["image/webp", sized(enc("GIF89a"))],
      ["image/gif", sized(enc("GIF88a"))],
      [DOC, sized(enc("%PDF-1.7"))],
      [XLS, sized(enc("%PDF-1.7"))],
      [DOCX, officeZip("xlsx")],
      [XLSX, officeZip("docx")],
      ["text/plain", new Uint8Array([0x41, 0x00, 0x42])],
      ["text/csv", sized([0x89, 0x50, 0x4e, 0x47, 0x00])],
    ];
    for (const [type, bytes] of wrong) {
      const id = await visitorFile(type, bytes);
      await expect(service.completeUpload(scope, visitor, id), type).rejects.toMatchObject({
        reason: "wrong_type",
      });
      expect(await rowOf(id), type).toBeUndefined();
    }
    expect(store.objects.size).toBe(0);
  });

  it("FU-42 completeUpload refuses a macro-enabled Word or Excel package, and keeps no row or object", async () => {
    const parts = [{ name: "word/document.xml" }, { name: "[Content_Types].xml" }];
    const macro: [string, Uint8Array][] = [
      [DOCX, buildZip([...parts, { name: "word/vbaProject.bin" }])],
      [DOCX, buildZip([...parts, { name: "WORD/VBAProject.BIN" }])],
      [DOCX, buildZip([...parts, { name: "word/embeddings/oleObject1.bin" }])],
      [
        XLSX,
        buildZip([
          { name: "xl/workbook.xml" },
          { name: "xl/macrosheets/sheet1.xml" },
          { name: "[Content_Types].xml" },
        ]),
      ],
    ];
    for (const [type, bytes] of macro) {
      const id = await visitorFile(type, bytes);
      await expect(service.completeUpload(scope, visitor, id), type).rejects.toMatchObject({
        reason: "wrong_type",
      });
      expect(await rowOf(id), type).toBeUndefined();
    }
    expect(store.objects.size).toBe(0);
  });

  it("FU-43 completeUpload reads text through the 64 KiB window: a NUL at byte 65,535 is refused, one at 65,536 is not checked", async () => {
    const withNul = (at: number): Uint8Array => {
      const bytes = new Uint8Array(70_000).fill(0x61);
      bytes[at] = 0;
      return bytes;
    };
    const refused = await visitorFile("text/csv", withNul(65_535));
    await expect(service.completeUpload(scope, visitor, refused)).rejects.toMatchObject({
      reason: "wrong_type",
    });
    const accepted = await visitorFile("text/csv", withNul(65_536));
    await service.completeUpload(scope, visitor, accepted);
    expect(await rowOf(accepted)).toMatchObject({ status: "checked" });
    const reads = store.callsOf("readPrefix").map((call) => (call.args as { bytes: number }).bytes);
    expect(reads).toEqual([65_536, 65_536]);
  });

  it("FU-44 completeUpload reads the directory by a suffix range pinned to the checked ETag", async () => {
    const bytes = officeZip("docx");
    const id = await visitorFile(DOCX, bytes);
    await service.completeUpload(scope, visitor, id);
    const reads = store.callsOf("readRange");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.args).toEqual({
      key: uploadKey(scope, id),
      range: { suffix: bytes.length },
      ifMatchEtag: store.objects.get(uploadKey(scope, id))?.etag,
    });
  });

  it("FU-44 a directory read that finds the object changed refuses the upload and copies nothing", async () => {
    const id = await visitorFile(DOCX, officeZip("docx"));
    store.before.set("readRange", () =>
      store.put(uploadKey(scope, id), officeZip("docx", [{ name: "synthetic/extra.bin" }])),
    );
    await expect(service.completeUpload(scope, visitor, id)).rejects.toMatchObject({
      reason: "changed",
    });
    expect(store.callsOf("copy")).toEqual([]);
    expect(await rowOf(id)).toBeUndefined();
  });

  it("FU-44 a ranged read without an ETag fails, and so does a read of a missing object", async () => {
    const id = await visitorFile(DOCX, officeZip("docx"));
    await expect(
      store.readRange(uploadKey(scope, id), { suffix: 10 }, undefined as never),
    ).rejects.toThrow();
    await expect(
      store.readRange(uploadKey(scope, randomUUID()), { suffix: 10 }, { ifMatchEtag: '"x"' }),
    ).rejects.toThrow();
  });

  it("FU-44 the fake refuses an empty or missing ETag on the guard's own error, and a bad range, before any read", async () => {
    const id = await visitorFile(DOCX, officeZip("docx"));
    const key = uploadKey(scope, id);
    const unpinned: unknown[] = [{ ifMatchEtag: "" }, {}];
    for (const options of unpinned) {
      await expect(
        store.readRange(key, { suffix: 10 }, options as never),
        JSON.stringify(options),
      ).rejects.toThrow("fake_range_without_etag");
    }
    const before = store.callsOf("readRange").length;
    const etag = store.objects.get(key)?.etag ?? '"x"';
    const bad: { start: number; end: number }[] = [
      { start: Number.NaN, end: 10 },
      { start: -1, end: 10 },
      { start: 5, end: 4 },
    ];
    for (const range of bad) {
      await expect(
        store.readRange(key, range, { ifMatchEtag: etag }),
        JSON.stringify(range),
      ).rejects.toThrow("fake_range_invalid");
    }
    expect(store.callsOf("readRange")).toHaveLength(before);
  });
});

describe("form attachments: verified facts and the source delete (Task 17, A20)", () => {
  const visitor: FileActor = { kind: "visitor" };

  /** A visitor's upload declared at `declared` bytes, with `bytes` put under its key, and completed. */
  async function completedUpload(
    bytes: Uint8Array,
    declared: number,
    contentType = "application/pdf",
    target = scope,
  ): Promise<string> {
    const created = await service.createUpload(target, visitor, {
      purpose: "form_attachment",
      contentType,
      size: declared,
    });
    store.put(uploadKey(target, created.uploadId), bytes);
    await service.completeUpload(target, visitor, created.uploadId);
    return created.uploadId;
  }

  it("FU-20 prepareAttach returns the verified size and type, not the size the upload declared", async () => {
    const id = await completedUpload(pdfBytes(3000), 2048);
    const expected = { fileId: id, contentType: "application/pdf", sizeBytes: 3000 };
    await expect(service.prepareAttach(scope, id, "form_attachment")).resolves.toEqual(expected);
    // A second call, once the copy exists (the ready path), returns the same verified facts.
    await expect(service.prepareAttach(scope, id, "form_attachment")).resolves.toEqual(expected);

    const png = new Uint8Array(PNG);
    const picture = await completedUpload(png, 2048, "image/png");
    await expect(service.prepareAttach(scope, picture, "form_attachment")).resolves.toEqual({
      fileId: picture,
      contentType: "image/png",
      sizeBytes: png.length,
    });
  });

  it("FU-20 deleteUploadSource deletes only uploads/<id> of a file of its scope", async () => {
    const id = await completedUpload(pdfBytes(), 4096);
    await service.prepareAttach(scope, id, "form_attachment");
    expect(store.objects.has(uploadKey(scope, id))).toBe(true);
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    store.calls.length = 0;

    await expect(service.deleteUploadSource(scope, id)).resolves.toEqual({ ok: true });

    expect(store.objects.has(uploadKey(scope, id))).toBe(false);
    expect(store.objects.has(fileKey(scope, id))).toBe(true);
    expect(store.callsOf("delete").map((c) => c.args)).toEqual([{ key: uploadKey(scope, id) }]);
  });

  it("FU-20 deleteUploadSource refuses another community's file id and deletes nothing", async () => {
    const theirs = await completedUpload(pdfBytes(), 4096, "application/pdf", otherCommunity);
    store.calls.length = 0;

    const outcome = await service.deleteUploadSource(scope, theirs);

    expect(outcome.ok).toBe(false);
    expect(store.callsOf("delete")).toEqual([]);
    expect(store.objects.has(uploadKey(otherCommunity, theirs))).toBe(true);
  });

  it("FU-20 deleteUploadSource refuses another organisation's file id and deletes nothing", async () => {
    // A second organisation with its own community and its own completed upload.
    const elsewhere = await createScope(platform);
    try {
      const theirs = await completedUpload(pdfBytes(), 4096, "application/pdf", elsewhere);
      store.calls.length = 0;

      const outcome = await service.deleteUploadSource(scope, theirs);

      expect(outcome.ok).toBe(false);
      expect(store.callsOf("delete")).toEqual([]);
      expect(store.objects.has(uploadKey(elsewhere, theirs))).toBe(true);
    } finally {
      await cleanScope(direct, elsewhere);
    }
  });

  it("FU-20 deleteUploadSource runs its store delete with no transaction open", async () => {
    const tracked = trackTransactions(app);
    const spy = new SpyStore(() => tracked.open.count > 0);
    store = spy;
    service = createFilesService({ sql: tracked.sql, store: spy, cdn, logger, now: () => clock });
    const id = await completedUpload(pdfBytes(), 4096);
    spy.deletesInTransaction.length = 0;

    await expect(service.deleteUploadSource(scope, id)).resolves.toEqual({ ok: true });

    expect(spy.deletesInTransaction).toEqual([false]);
  });

  it("FU-20 deleteUploadSource never throws: a failed delete answers a class and keeps the object", async () => {
    const id = await completedUpload(pdfBytes(), 4096);
    store.failOn.add("delete");

    const outcome = await service.deleteUploadSource(scope, id);

    expect(outcome).toEqual({ ok: false, errorClass: "Error" });
    expect(store.objects.has(uploadKey(scope, id))).toBe(true);
    const events = logger.events.filter((e) => e.event === "files.upload.source_failed");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(logger.events)).not.toContain("fake_delete_failed");
  });
});

describe("record documents", () => {
  it.each([
    ["application/pdf", "pdf"],
    ["application/msword", "doc"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
    ["application/vnd.ms-excel", "xls"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
    ["text/plain", "txt"],
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
  ])("saves %s as document.%s, never under another name", async (contentType, ending) => {
    const id = randomUUID();
    await direct`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 'record_document', ${contentType}, 10, 'ready', 'etag', ${`k/${id}`}, ${randomUUID()}, now(), now())
    `;
    await expect(service.openUrl(scope, id, "attachment")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await service.openUrl(scope, id, "attachment", { purpose: "record_document" });
    expect(store.callsOf("presignGet")).toEqual([
      {
        op: "presignGet",
        args: {
          key: fileKey(scope, id),
          filename: `document.${ending}`,
          contentType,
          expiresSeconds: 300,
          disposition: "attachment",
          cacheControl: "no-store",
        },
      },
    ]);
  });
});

describe("volunteer documents", () => {
  it.each([
    ["application/pdf", "pdf"],
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
  ])(
    "saves %s as document.%s, for five minutes, never under another name",
    async (contentType, ending) => {
      const id = randomUUID();
      await direct`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 'volunteer_document', ${contentType}, 10, 'ready', 'etag', ${`k/${id}`}, ${randomUUID()}, now(), now())
    `;
      await expect(service.openUrl(scope, id, "attachment")).rejects.toMatchObject({
        code: "invalid_input",
      });
      await service.openUrl(scope, id, "attachment", { purpose: "volunteer_document" });
      expect(store.callsOf("presignGet")).toEqual([
        {
          op: "presignGet",
          args: {
            key: fileKey(scope, id),
            filename: `document.${ending}`,
            contentType,
            expiresSeconds: 300,
            disposition: "attachment",
            cacheControl: "no-store",
          },
        },
      ]);
    },
  );
});
