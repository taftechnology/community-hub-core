import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";

import { VolunteersError } from "../domain/error.js";
import { parseCheck, parseVolunteer } from "../domain/volunteer.js";
import {
  adult,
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
  setHidden,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { VOLUNTEER_AUDIT } from "./audit.js";
import {
  addDocumentsIn,
  listDocumentsIn,
  listVolunteerDocumentsIn,
  openDocumentIn,
  removeDocumentIn,
} from "./documents.js";
import { addCheckIn, createVolunteerIn } from "./volunteers.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const sealer = createFakeSealer();
const files = createFakeFiles();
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

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof VolunteersError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

async function volunteerOf(scope: Scope, given = "Alex", checked = false) {
  const personId = await adult(direct, scope, sealer, { given });
  const { id } = await run(scope, (tx) =>
    createVolunteerIn(tx, deps, {
      actorUserId: ACTOR,
      now: NOW,
      personId,
      fields: parseVolunteer(
        {
          birthDate: "1990-05-01",
          ministryAreas: ["other"],
          roleTitle: "Reader",
          worksWithChildren: false,
        },
        TODAY,
      ),
    }),
  );
  if (checked) {
    await run(scope, (tx) =>
      addCheckIn(tx, deps, {
        actorUserId: ACTOR,
        volunteerId: id,
        now: NOW,
        check: parseCheck(
          { kind: "other", state: "QLD", result: "cleared", checkedOn: TODAY, confirmed: true },
          TODAY,
        ),
      }),
    );
  }
  return { id, personId };
}

async function upload(scope: Scope, name = "certificate.pdf") {
  return { fileId: await documentFile(direct, scope, { status: "checked" }), name };
}

const add = (
  scope: Scope,
  volunteerId: string,
  documents: { fileId: string; name: string }[],
  over: { noChildDetails?: boolean; now?: Date } = {},
) =>
  run(scope, (tx) =>
    addDocumentsIn(tx, deps, scope, {
      actorUserId: ACTOR,
      volunteerId,
      documents,
      noChildDetails: over.noChildDetails ?? true,
      now: over.now ?? NOW,
    }),
  );
const listOne = (scope: Scope, volunteerId: string) =>
  run(scope, (tx) => listVolunteerDocumentsIn(tx, deps, { volunteerId }));
const listAll = (
  scope: Scope,
  input: { search?: string; cursor?: { createdAt: string; id: string } } = {},
) => run(scope, (tx) => listDocumentsIn(tx, deps, input));
const openOne = (scope: Scope, id: string) =>
  run(scope, (tx) => openDocumentIn(tx, deps, { actorUserId: ACTOR, id }));
const removeOne = (scope: Scope, id: string) =>
  run(scope, (tx) => removeDocumentIn(tx, files, scope, { actorUserId: ACTOR, id }));

describe("adding documents", () => {
  it("claims the files and seals the names", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const file = await upload(scope, "Sentinel\u0007 certificate.pdf");
    const { ids } = await add(scope, id, [file]);
    expect(await listOne(scope, id)).toEqual([
      {
        id: ids[0],
        volunteerId: id,
        name: "Sentinel certificate.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
        createdAt: NOW,
      },
    ]);
    expect(await fileStatus(direct, file.fileId)).toBe("ready");
    const stored = await direct`select to_jsonb(d) as d from app.volunteer_documents d`;
    expect(leaks(JSON.stringify(stored), "Sentinel")).toBe(false);
    expect(leaks(await allAuditText(direct, scope), "Sentinel")).toBe(false);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.documentAdded)).toEqual([
      expect.objectContaining({ target_ids: [id, ids[0]] }),
    ]);
  });

  it("needs the staff member's word that they hold no child's details", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const file = await upload(scope);
    expect(await codeOf(add(scope, id, [file], { noChildDetails: false }))).toBe("invalid_input");
    expect(await listOne(scope, id)).toEqual([]);
    expect(await fileStatus(direct, file.fileId)).toBe("checked");
  });

  it("takes at most 10 at once and 20 in all, all or none", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const many = (n: number) => Promise.all(Array.from({ length: n }, () => upload(scope)));
    expect(await codeOf(add(scope, id, await many(11)))).toBe("invalid_input");
    expect(await codeOf(add(scope, id, []))).toBe("invalid_input");
    await add(scope, id, await many(10));
    await add(scope, id, await many(9));
    const two = await many(2);
    expect(await codeOf(add(scope, id, two))).toBe("limit_reached");
    expect(await listOne(scope, id)).toHaveLength(19);
    await add(scope, id, two.slice(0, 1));
    expect(await listOne(scope, id)).toHaveLength(20);
  });

  it("refuses a file already attached, a name with nothing left and an unknown volunteer", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const file = await upload(scope);
    await add(scope, id, [file]);
    expect(await codeOf(add(scope, id, [file]))).toBe("file_in_use");
    expect(await codeOf(add(scope, id, [await upload(scope, "\u0001 ")]))).toBe("invalid_input");
    expect(await codeOf(add(scope, newId(), [await upload(scope)]))).toBe("not_found");
  });
});

describe("the documents of every volunteer", () => {
  it("are newest first, found by the volunteer's name, 50 a page", async () => {
    const scope = await makeScope(direct);
    const alex = await volunteerOf(scope, "Alex");
    const blake = await volunteerOf(scope, "Blake");
    const casey = await volunteerOf(scope, "Casey");
    let minute = 0;
    const later = () => ({ now: new Date(NOW.getTime() + (minute += 1) * 60_000) });
    for (const volunteer of [alex, blake, casey]) {
      const many = await Promise.all(Array.from({ length: 10 }, () => upload(scope)));
      await add(scope, volunteer.id, many, later());
      const more = await Promise.all(Array.from({ length: 8 }, () => upload(scope)));
      await add(scope, volunteer.id, more, later());
    }
    const first = await listAll(scope);
    expect(first.documents).toHaveLength(50);
    expect(first.documents[0]).toMatchObject({
      volunteerId: casey.id,
      volunteerName: "Casey Sample",
    });
    const second = await listAll(scope, { cursor: first.next! });
    expect(second.documents).toHaveLength(4);
    expect(second.next).toBeNull();
    const all = [...first.documents, ...second.documents];
    expect(new Set(all.map((document) => document.id)).size).toBe(54);
    const found = await listAll(scope, { search: "  blAKE sam " });
    expect(found.documents).toHaveLength(18);
    expect(new Set(found.documents.map((document) => document.volunteerId))).toEqual(
      new Set([blake.id]),
    );
    expect((await listAll(scope, { search: "nobody" })).documents).toEqual([]);
  });
});

describe("opening and removing", () => {
  it("audits each open and discards a removed file", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const file = await upload(scope);
    const { ids } = await add(scope, id, [file]);
    const documentId = ids[0]!;
    expect(await openOne(scope, documentId)).toEqual({ fileId: file.fileId });
    expect(await removeOne(scope, documentId)).toEqual({ fileId: file.fileId });
    expect(await fileStatus(direct, file.fileId)).toBe("discarded");
    expect(await openOne(scope, documentId)).toBeNull();
    expect(await removeOne(scope, documentId)).toBeNull();
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.documentOpened)).toHaveLength(1);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.documentRemoved)).toHaveLength(1);
  });

  it("of a hidden contact: opened under the name on the check, never changed", async () => {
    const scope = await makeScope(direct);
    const checked = await volunteerOf(scope, "Alex", true);
    const unchecked = await volunteerOf(scope, "Blake");
    const kept = (await add(scope, checked.id, [await upload(scope)])).ids[0]!;
    const unseen = (await add(scope, unchecked.id, [await upload(scope)])).ids[0]!;
    await setHidden(direct, checked.personId, true);
    await setHidden(direct, unchecked.personId, true);
    expect((await listAll(scope)).documents).toEqual([
      expect.objectContaining({ id: kept, volunteerName: "Alex Sample" }),
    ]);
    expect((await listAll(scope, { search: "alex" })).documents).toHaveLength(1);
    expect(await listOne(scope, checked.id)).toHaveLength(1);
    expect(await listOne(scope, unchecked.id)).toBeNull();
    expect(await openOne(scope, kept)).not.toBeNull();
    expect(await openOne(scope, unseen)).toBeNull();
    expect(await codeOf(removeOne(scope, kept))).toBe("contact_gone");
    expect(await codeOf(add(scope, checked.id, [await upload(scope)]))).toBe("contact_gone");
    expect(await removeOne(scope, unseen)).toBeNull();
  });
});

describe("another community", () => {
  it.each([
    ["under row level security", () => app],
    ["on a connection that bypasses it", () => direct as unknown as AppSql],
  ])("has none of these documents %s", async (_name, connection) => {
    const home = await makeScope(direct);
    const { id } = await volunteerOf(home);
    const documentId = (await add(home, id, [await upload(home)])).ids[0]!;
    for (const other of [await makeScope(direct, home.orgId), await makeScope(direct)]) {
      await volunteerOf(other);
      const there = <T>(work: (tx: AppTransaction) => Promise<T>) =>
        inScope(connection(), other, work);
      expect((await there((tx) => listDocumentsIn(tx, deps, {}))).documents).toEqual([]);
      expect(
        await there((tx) => listVolunteerDocumentsIn(tx, deps, { volunteerId: id })),
      ).toBeNull();
      expect(
        await there((tx) => openDocumentIn(tx, deps, { actorUserId: ACTOR, id: documentId })),
      ).toBeNull();
      expect(
        await there((tx) =>
          removeDocumentIn(tx, files, other, { actorUserId: ACTOR, id: documentId }),
        ),
      ).toBeNull();
      const file = await upload(other);
      expect(
        await codeOf(
          there((tx) =>
            addDocumentsIn(tx, deps, other, {
              actorUserId: ACTOR,
              volunteerId: id,
              documents: [file],
              noChildDetails: true,
              now: NOW,
            }),
          ),
        ),
      ).toBe("not_found");
    }
    expect(await listOne(home, id)).toHaveLength(1);
  });
});
