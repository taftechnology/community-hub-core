import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import {
  allAuditText,
  auditRows,
  connect,
  createFakeFiles,
  createFakeSealer,
  documentFile,
  fileStatus,
  inScope,
  leaks,
  makeScope,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { RECORD_AUDIT } from "./audit.js";
import {
  addDocumentsIn,
  listDocumentsIn,
  listRecordDocumentsIn,
  openDocumentIn,
  removeDocumentIn,
  type DocumentListInput,
} from "./documents.js";
import { createRecordIn } from "./records.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const ZONE = "Australia/Sydney";
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const files = createFakeFiles();
const sealer = createFakeSealer();
const deps = { sealer, files };

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function record(scope: Scope, title = "Building insurance"): Promise<string> {
  const { id } = await inScope(app, scope, (tx) =>
    createRecordIn(tx, {
      actorUserId: ACTOR,
      now: NOW,
      fields: {
        title,
        dueDate: "2027-06-01",
        notifyBeforeDays: 5,
        autoRenewal: false,
        state: "open",
      },
    }),
  );
  return id;
}

async function uploaded(scope: Scope, count: number) {
  const out: { fileId: string; name: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({ fileId: await documentFile(direct, scope), name: `paper-${i}.pdf` });
  }
  return out;
}

function add(
  scope: Scope,
  recordId: string,
  documents: readonly { fileId: string; name: string }[],
  now = NOW,
) {
  return inScope(app, scope, (tx) =>
    addDocumentsIn(tx, deps, scope, { actorUserId: ACTOR, recordId, documents, now }),
  );
}

function ofRecord(scope: Scope, recordId: string) {
  return inScope(app, scope, (tx) => listRecordDocumentsIn(tx, deps, { recordId }));
}

function page(scope: Scope, input: Partial<DocumentListInput> = {}) {
  return inScope(app, scope, (tx) =>
    listDocumentsIn(tx, deps, { timeZone: ZONE, today: "2027-03-10", ...input }),
  );
}

describe("add", () => {
  it("adds up to 10 at once and 20 in all, and refuses the 21st", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    await expect(add(scope, id, await uploaded(scope, 11))).rejects.toMatchObject({
      code: "invalid_input",
    });
    await add(scope, id, await uploaded(scope, 10));
    await add(scope, id, await uploaded(scope, 9));
    await expect(add(scope, id, await uploaded(scope, 2))).rejects.toMatchObject({
      code: "limit_reached",
    });
    await add(scope, id, await uploaded(scope, 1));
    await expect(add(scope, id, await uploaded(scope, 1))).rejects.toMatchObject({
      code: "limit_reached",
    });
    expect(await ofRecord(scope, id)).toHaveLength(20);
  });

  it("answers the name, type, size and date of each", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    const [document] = await uploaded(scope, 1);
    const { ids } = await add(scope, id, [{ fileId: document!.fileId, name: " Policy\n.pdf " }]);
    expect(await ofRecord(scope, id)).toEqual([
      {
        id: ids[0],
        recordId: id,
        name: "Policy.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
        createdAt: NOW,
      },
    ]);
  });

  it("refuses a file of another purpose, another community, a pending one and one already held", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct, scope.orgId);
    const id = await record(scope);
    const wrong = await documentFile(direct, scope, { purpose: "certificate_pdf" });
    const theirs = await documentFile(direct, other);
    const pending = await documentFile(direct, scope, { status: "pending" });
    for (const fileId of [wrong, theirs, pending]) {
      await expect(add(scope, id, [{ fileId, name: "a.pdf" }])).rejects.toThrow();
    }
    const [held] = await uploaded(scope, 1);
    await add(scope, id, [held!]);
    await expect(add(scope, await record(scope), [held!])).rejects.toMatchObject({
      code: "file_in_use",
    });
    expect(await ofRecord(scope, id)).toHaveLength(1);
  });

  it("refuses another community's record, a repeated file and a name of nothing", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const theirs = await record(other);
    await expect(add(scope, theirs, await uploaded(scope, 1))).rejects.toMatchObject({
      code: "not_found",
    });
    const id = await record(scope);
    const [one] = await uploaded(scope, 1);
    for (const documents of [[], [one!, one!], [{ fileId: one!.fileId, name: " \n" }]]) {
      await expect(add(scope, id, documents)).rejects.toMatchObject({ code: "invalid_input" });
    }
  });

  it("does not hold the file name readable in the table or in an audit row", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    const [one] = await uploaded(scope, 1);
    const { ids } = await add(scope, id, [{ fileId: one!.fileId, name: "Sentinel-name.pdf" }]);
    const rows = await direct`
      select to_jsonb(d) as row, encode(d.name, 'escape') as name from app.record_documents d
      where community_id = ${scope.communityId}
    `;
    expect(leaks(JSON.stringify(rows), "Sentinel-name")).toBe(false);
    expect(await auditRows(direct, scope, RECORD_AUDIT.documentAdded)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.documentAdded, target_ids: [id, ids[0]] },
    ]);
    expect(leaks(await allAuditText(direct, scope), "Sentinel-name")).toBe(false);
  });
});

describe("the community's list", () => {
  it("pages 50 at a time, newest first, without a gap or a repeat", async () => {
    const scope = await makeScope(direct);
    const all: string[] = [];
    // Six adds, three of them at the same instant, so the pages split equal times.
    for (let i = 0; i < 6; i += 1) {
      const at = new Date(NOW.getTime() + Math.floor(i / 3) * 1000);
      const { ids } = await add(scope, await record(scope), await uploaded(scope, 10), at);
      all.push(...ids);
    }
    const first = await page(scope);
    expect(first.documents).toHaveLength(50);
    expect(first.next).not.toBeNull();
    const second = await page(scope, { cursor: first.next! });
    expect(second.documents).toHaveLength(10);
    expect(second.next).toBeNull();
    const listed = [...first.documents, ...second.documents];
    expect(listed.map((d) => d.id).sort()).toEqual([...all].sort());
    const times = listed.map((d) => d.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("searches by the record's title, taking wildcards as text", async () => {
    const scope = await makeScope(direct);
    await add(scope, await record(scope, "Fire safety"), await uploaded(scope, 1));
    await add(scope, await record(scope, "Lease 100%"), await uploaded(scope, 1));
    const titles = async (search: string) =>
      (await page(scope, { search })).documents.map((d) => d.recordTitle);
    expect(await titles("FIRE")).toEqual(["Fire safety"]);
    expect(await titles("%")).toEqual(["Lease 100%"]);
    expect(await titles("_")).toEqual([]);
  });

  it("filters by the community's own day, week, month and year", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    const at = async (iso: string) =>
      (await add(scope, id, await uploaded(scope, 1), new Date(iso))).ids[0]!;
    // 23:30 UTC on 9 March is 10 March in Sydney.
    const today = await at("2027-03-09T23:30:00Z");
    const monday = await at("2027-03-08T01:00:00Z");
    const month = await at("2027-03-01T01:00:00Z");
    const year = await at("2027-01-05T01:00:00Z");
    const last = await at("2026-12-20T01:00:00Z");
    const ids = async (input: Partial<DocumentListInput>) =>
      (await page(scope, input)).documents.map((d) => d.id);
    expect(await ids({ period: "today" })).toEqual([today]);
    expect(await ids({ period: "week" })).toEqual([today, monday]);
    expect(await ids({ period: "month" })).toEqual([today, monday, month]);
    expect(await ids({ period: "year" })).toEqual([today, monday, month, year]);
    expect(await ids({ day: "2026-12-20" })).toEqual([last]);
    await expect(page(scope, { day: "2026-13-01" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("shows nothing of another community", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct, scope.orgId);
    const id = await record(other);
    const { ids } = await add(other, id, await uploaded(other, 1));
    expect((await page(scope)).documents).toEqual([]);
    expect(await ofRecord(scope, id)).toBeNull();
    expect(
      await inScope(app, scope, (tx) => openDocumentIn(tx, { actorUserId: ACTOR, id: ids[0]! })),
    ).toBeNull();
    expect(
      await inScope(app, scope, (tx) =>
        removeDocumentIn(tx, files, scope, { actorUserId: ACTOR, id: ids[0]! }),
      ),
    ).toBeNull();
    expect(await ofRecord(other, id)).toHaveLength(1);
  });
});

describe("open and remove", () => {
  it("answers the file to open and audits it", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    const [one] = await uploaded(scope, 1);
    const { ids } = await add(scope, id, [one!]);
    expect(
      await inScope(app, scope, (tx) => openDocumentIn(tx, { actorUserId: ACTOR, id: ids[0]! })),
    ).toEqual({ fileId: one!.fileId });
    expect(await auditRows(direct, scope, RECORD_AUDIT.documentOpened)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.documentOpened, target_ids: [ids[0]] },
    ]);
  });

  it("removes the row and discards the file", async () => {
    const scope = await makeScope(direct);
    const id = await record(scope);
    const [one, two] = await uploaded(scope, 2);
    const { ids } = await add(scope, id, [one!, two!]);
    const out = await inScope(app, scope, (tx) =>
      removeDocumentIn(tx, files, scope, { actorUserId: ACTOR, id: ids[0]! }),
    );
    expect(out).toEqual({ fileId: one!.fileId });
    expect(await fileStatus(direct, one!.fileId)).toBe("discarded");
    expect(await fileStatus(direct, two!.fileId)).toBe("ready");
    expect((await ofRecord(scope, id))?.map((d) => d.id)).toEqual([ids[1]]);
    expect(await auditRows(direct, scope, RECORD_AUDIT.documentRemoved)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.documentRemoved, target_ids: [ids[0]] },
    ]);
  });
});
