import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { deletedItemsListResponse } from "@community-hub/contracts/deleted-items";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRecordsSealer } from "./records-sealer.js";
import { recordsRoutes } from "./records-routes.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// Task 4 of the records plan: the nine staff routes over a real server, real Postgres and an
// in-memory file store. Everything here is synthetic.

const PORT = 18795;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => createLocalKmsPort(),
};

const BASE = "/v1/records";
const TITLE = "Titlesentinel insurance";
const FILE_NAME = "Namesentinel-policy.pdf";
const actor: FileActor = {
  userId: "00000000-0000-4000-8000-0000000000cc",
  permissions: ["records.manage"],
};

const WRITES = [
  "/create",
  "/update",
  "/delete",
  "/restore",
  "/delete-now",
  "/documents/add",
  "/documents/remove",
];
const ROUTES = [...WRITES, "/list", "/read", "/deleted/list", "/documents/list", "/documents/open"];

function bodies(): [string, Record<string, unknown>][] {
  const fields = { title: "Lease", dueDate: "2027-06-01", autoRenewal: false };
  return [
    ["/list", {}],
    ["/read", { id: newId() }],
    ["/create", fields],
    ["/update", { ...fields, id: newId(), version: 1, state: "open" }],
    ["/delete", { id: newId() }],
    ["/deleted/list", {}],
    ["/restore", { id: newId() }],
    ["/delete-now", { id: newId() }],
    ["/documents/list", {}],
    [
      "/documents/add",
      { recordId: newId(), files: [{ fileId: newId(), name: "a.pdf" }], noChildDetails: true },
    ],
    ["/documents/open", { id: newId() }],
    ["/documents/remove", { id: newId() }],
  ];
}

function pdfBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

describe("the records routes", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let bare: World;
  let slug: string;
  let bareSlug: string;
  let admin: Session;
  let manager: Session;
  let outsider: Session;
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const filesFor = (sql: unknown) => createFilesService({ sql: sql as never, store, cdn });

  const call = (route: string, session: Session | undefined, body: Record<string, unknown>) =>
    t.post(`${BASE}${route}`, { communitySlug: slug, ...body }, session?.accessToken);
  const rows = (action: string) => t.auditRows(w.scope.orgId, action);

  async function readyUpload(): Promise<string> {
    const files = filesFor(t.app);
    const created = await files.createUpload(w.scope, actor, {
      purpose: "record_document",
      contentType: "application/pdf",
      size: 2048,
    });
    store.put(`uploads/${w.scope.orgId}/${w.scope.communityId}/${created.uploadId}`, pdfBytes());
    await files.completeUpload(w.scope, actor, created.uploadId);
    return created.uploadId;
  }

  async function newRecord(title = TITLE): Promise<string> {
    const made = await call("/create", manager, {
      title,
      dueDate: "2027-06-01",
      autoRenewal: true,
    });
    expect(made.status, made.text).toBe(200);
    return (JSON.parse(made.text) as { id: string }).id;
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      recordsRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: createRecordsSealer({ kms: () => t.kms, keyArn: arn() }),
        files: (sql) => filesFor(sql),
      }),
    );
    await t.start();
    w = await t.h.newWorld("rec");
    bare = await t.h.newWorld("recbare");
    // The first world has Records in its plan; the second does not.
    const planKey = `synth_rec_plan_${w.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.records", limit: null },
        { key: "module.forms", limit: null },
      ],
    });
    await assignPlan(t.platform, { organisationId: w.scope.orgId, planKey, now: CLOCK });
    slug = await t.slugOf(w.scope);
    bareSlug = await t.slugOf(bare.scope);
    admin = await t.owner(w.scope);
    manager = await t.withRole(w.scope, admin, "manager", { permissions: ["records.manage"] });
    outsider = await t.withRole(w.scope, admin, "outsider", { permissions: ["enquiries.view"] });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  it("checks module.records before the permission: no row is written for an unentitled community", async () => {
    const before = (await t.auditRows(bare.scope.orgId, "records.%")).length;
    for (const [route, body] of bodies()) {
      const answer = await t.post(
        `${BASE}${route}`,
        { communitySlug: bareSlug, ...body },
        admin.accessToken,
      );
      expect(answer.status, route).toBe(403);
    }
    expect((await t.auditRows(bare.scope.orgId, "records.%")).length).toBe(before);
  });

  it("refuses a caller without records.manage on every route with a denial row, and no session", async () => {
    const before = (await rows("records.permission.denied")).length;
    for (const [route, body] of bodies()) {
      const answer = await call(route, outsider, body);
      expect(answer.status, route).toBe(403);
      expect(answer.text).toBe("");
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
    expect((await rows("records.permission.denied")).length).toBe(before + ROUTES.length);
  });

  it("refuses a staff member of another community", async () => {
    const other = await t.h.newWorld("recother");
    const stranger = await t.owner(other.scope);
    for (const [route, body] of bodies()) {
      expect((await call(route, stranger, body)).status, route).toBe(403);
    }
  });

  it("is on no support session route list", () => {
    for (const route of ROUTES) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("creates, lists, reads and updates a record, never cached", async () => {
    const id = await newRecord();
    const list = await call("/list", manager, {});
    expect(list.headers.get("cache-control")).toContain("no-store");
    const listed = JSON.parse(list.text) as { records: { id: string }[]; timeZone: string };
    expect(listed.timeZone).toBe("Australia/Sydney");
    expect(listed.records.find((r) => r.id === id)).toMatchObject({
      title: TITLE,
      dueDate: "2027-06-01",
      notifyBeforeDays: 5,
      autoRenewal: true,
      state: "open",
      version: 1,
    });
    const fields = { title: TITLE, dueDate: "2027-07-01", autoRenewal: false, state: "completed" };
    expect((await call("/update", manager, { ...fields, id, version: 1 })).status).toBe(200);
    const stale = await call("/update", manager, { ...fields, id, version: 1 });
    expect([stale.status, JSON.parse(stale.text)]).toEqual([409, { code: "conflict" }]);
    const read = await call("/read", manager, { id });
    expect(JSON.parse(read.text)).toMatchObject({
      record: { id, version: 2, status: "completed" },
      documents: [],
    });
    expect((await call("/read", manager, { id: newId() })).status).toBe(404);
    expect((await call("/create", manager, { ...fields, title: "  " })).status).toBe(400);
    expect((await call("/create", manager, { ...fields, dueDate: "2027-02-30" })).status).toBe(400);
  });

  it("adds documents only with the tick, opens one by a link after the check, and removes it", async () => {
    const id = await newRecord();
    const fileId = await readyUpload();
    const files = [{ fileId, name: FILE_NAME }];
    const unticked = await call("/documents/add", manager, { recordId: id, files });
    expect(unticked.status).toBe(400);
    const added = await call("/documents/add", manager, {
      recordId: id,
      files,
      noChildDetails: true,
    });
    expect(added.status, added.text).toBe(200);
    const documentId = (JSON.parse(added.text) as { ids: string[] }).ids[0]!;
    const list = JSON.parse((await call("/documents/list", manager, {})).text);
    expect(list.documents).toMatchObject([
      { id: documentId, name: FILE_NAME, recordTitle: TITLE, sizeBytes: 2048 },
    ]);

    const links = store.callsOf("presignGet").length;
    expect((await call("/documents/open", outsider, { id: documentId })).status).toBe(403);
    expect((await call("/documents/open", manager, { id: newId() })).status).toBe(404);
    expect(store.callsOf("presignGet")).toHaveLength(links);
    const opened = await call("/documents/open", manager, { id: documentId });
    expect(opened.status, opened.text).toBe(200);
    expect(opened.headers.get("cache-control")).toContain("no-store");
    expect(JSON.parse(opened.text).url).toEqual(expect.stringMatching(/^https?:/));
    expect(store.callsOf("presignGet").at(-1)?.args).toMatchObject({
      filename: "document.pdf",
      expiresSeconds: 300,
    });

    expect((await call("/documents/remove", manager, { id: documentId })).status).toBe(200);
    const left = await t.direct`select 1 from app.files where id = ${fileId}::uuid`;
    expect(left).toHaveLength(0);
    expect((await call("/documents/remove", manager, { id: documentId })).status).toBe(404);
  });

  it("hides a deleted record, restores it, and removes it for good with Delete now", async () => {
    const id = await newRecord("Fire safety");
    const fileId = await readyUpload();
    const added = await call("/documents/add", manager, {
      recordId: id,
      files: [{ fileId, name: "a.pdf" }],
      noChildDetails: true,
    });
    const documentId = (JSON.parse(added.text) as { ids: string[] }).ids[0]!;
    const removed = await call("/delete", manager, { id });
    expect(JSON.parse(removed.text)).toEqual({ deleted: true });
    expect((await call("/delete", manager, { id })).status).toBe(404);
    expect((await call("/read", manager, { id })).status).toBe(404);
    const links = store.callsOf("presignGet").length;
    expect((await call("/documents/open", manager, { id: documentId })).status).toBe(404);
    expect(store.callsOf("presignGet")).toHaveLength(links);
    expect(await t.direct`select 1 from app.files where id = ${fileId}::uuid`).toHaveLength(1);

    const listed = await call("/deleted/list", manager, {});
    expect(listed.headers.get("cache-control")).toBe("private, no-store");
    const page = deletedItemsListResponse.parse(JSON.parse(listed.text));
    expect(page.items.find((item) => item.id === id)).toMatchObject({ title: "Fire safety" });
    const badCursor = await call("/deleted/list", manager, { cursor: "bm8" });
    expect([badCursor.status, badCursor.text]).toEqual([400, ""]);

    const restored = await call("/restore", manager, { id });
    expect([restored.status, restored.text]).toEqual([204, ""]);
    expect(restored.headers.get("cache-control")).toBe("private, no-store");
    const read = JSON.parse((await call("/read", manager, { id })).text);
    expect(read.documents).toHaveLength(1);
    await filesFor(t.app).sweepStale(w.scope);
    const reopened = await call("/documents/open", manager, { id: read.documents[0].id });
    expect(reopened.status, reopened.text).toBe(200);
    expect(JSON.parse(reopened.text).url).toEqual(expect.stringMatching(/^https?:/));
    expect(store.objects.has(`files/${w.scope.orgId}/${w.scope.communityId}/${fileId}`)).toBe(true);
    for (const route of ["/restore", "/delete-now"]) {
      const refused = await call(route, manager, { id });
      expect([refused.status, JSON.parse(refused.text)]).toEqual([
        409,
        { error: "not_restorable" },
      ]);
    }

    await call("/delete", manager, { id });
    const gone = await call("/delete-now", manager, { id });
    expect([gone.status, gone.text]).toEqual([204, ""]);
    expect(await t.direct`select 1 from app.files where id = ${fileId}::uuid`).toHaveLength(0);
    expect(await t.direct`select 1 from app.records where id = ${id}::uuid`).toHaveLength(0);
  });

  it("answers a file of another record with a 409", async () => {
    const fileId = await readyUpload();
    const add = async (recordId: string) =>
      call("/documents/add", manager, {
        recordId,
        files: [{ fileId, name: "a.pdf" }],
        noChildDetails: true,
      });
    expect((await add(await newRecord("One"))).status).toBe(200);
    const again = await add(await newRecord("Two"));
    expect([again.status, JSON.parse(again.text)]).toEqual([409, { code: "file_in_use" }]);
  });

  it("answers an upload that has gone or changed with an empty 409, and adds nothing", async () => {
    const id = await newRecord("Expired upload");
    for (const reason of ["missing", "changed"]) {
      const fileId = await readyUpload();
      const key = `uploads/${w.scope.orgId}/${w.scope.communityId}/${fileId}`;
      if (reason === "missing") {
        await store.delete(key);
      } else {
        store.put(key, pdfBytes());
      }
      const logged = t.log.length;
      const answer = await call("/documents/add", manager, {
        recordId: id,
        files: [{ fileId, name: FILE_NAME }],
        noChildDetails: true,
      });
      expect([answer.status, answer.text], reason).toEqual([409, ""]);
      expect(answer.headers.get("cache-control"), reason).toContain("no-store");
      const lines = JSON.stringify(t.log.slice(logged));
      expect(lines).not.toContain(reason);
      expect(lines).not.toContain("Namesentinel");
    }
    const read = JSON.parse((await call("/read", manager, { id })).text);
    expect(read.documents).toEqual([]);
  });

  it("sends no-store on its empty error answers too", async () => {
    const fileId = await readyUpload();
    await store.delete(`uploads/${w.scope.orgId}/${w.scope.communityId}/${fileId}`);
    const gone = {
      recordId: await newRecord("No store"),
      files: [{ fileId, name: "a.pdf" }],
      noChildDetails: true,
    };
    const answers = [
      [400, await call("/read", manager, {})],
      [401, await call("/list", undefined, {})],
      [403, await call("/list", outsider, {})],
      [403, await t.post(`${BASE}/list`, { communitySlug: bareSlug }, admin.accessToken)],
      [404, await call("/read", manager, { id: newId() })],
      [409, await call("/documents/add", manager, gone)],
    ] as const;
    for (const [status, answer] of answers) {
      expect([answer.status, answer.text]).toEqual([status, ""]);
      expect(answer.headers.get("cache-control"), String(status)).toBe("private, no-store");
    }
  });

  it("writes no title or file name into a log line or an audit row", async () => {
    const audited = JSON.stringify(await t.auditRows(w.scope.orgId, "records.%"));
    for (const value of ["Titlesentinel", "Namesentinel"]) {
      expect(JSON.stringify(t.log)).not.toContain(value);
      expect(audited).not.toContain(value);
    }
  });
});
