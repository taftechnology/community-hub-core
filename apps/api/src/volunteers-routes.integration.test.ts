import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  volunteersChecksNumberResponse,
  volunteersDocumentsListResponse,
  volunteersListResponse,
  volunteersReadResponse,
} from "@community-hub/contracts/volunteers";
import { deletedItemsListResponse } from "@community-hub/contracts/deleted-items";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { volunteersRoutes } from "./volunteers-routes.js";
import { createVolunteersSealer } from "./volunteers-sealer.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// Task 5 of the volunteers plan: the seventeen staff routes over a real server, real Postgres and an
// in-memory file store. Everything here is synthetic.

const PORT = 18797;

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

const BASE = "/v1/volunteers";
const NUMBER = "Numbersentinel-4411";
const FILE_NAME = "Namesentinel-card.pdf";
const actor: FileActor = {
  userId: "00000000-0000-4000-8000-0000000000cc",
  permissions: ["volunteers.manage"],
};

const WRITES = [
  "/create",
  "/update",
  "/status",
  "/delete",
  "/restore",
  "/delete-now",
  "/identity-checked",
  "/checks/add",
  "/checks/remove",
  "/documents/add",
  "/documents/remove",
];
const ROUTES = [
  ...WRITES,
  "/list",
  "/read",
  "/deleted/list",
  "/checks/number",
  "/documents/list",
  "/documents/open",
];

const volunteer = {
  birthDate: "1990-05-01",
  ministryAreas: ["hospitality"],
  roleTitle: "Rolesentinel",
  worksWithChildren: false,
};
const check = {
  kind: "blue_card",
  state: "QLD",
  number: NUMBER,
  result: "cleared",
  checkedOn: "2026-12-01",
  expiresOn: "2029-12-01",
  confirmed: true,
};

function bodies(): [string, Record<string, unknown>][] {
  return [
    ["/list", {}],
    ["/read", { id: newId() }],
    ["/create", { ...volunteer, fullName: "Alex Sample", email: "alex@example.com" }],
    ["/update", { ...volunteer, id: newId(), version: 1 }],
    ["/status", { id: newId(), status: "rejected" }],
    ["/delete", { id: newId() }],
    ["/deleted/list", {}],
    ["/restore", { id: newId() }],
    ["/delete-now", { id: newId() }],
    ["/identity-checked", { id: newId(), checked: true }],
    ["/checks/add", { ...check, volunteerId: newId() }],
    ["/checks/remove", { id: newId() }],
    ["/checks/number", { id: newId() }],
    ["/documents/list", {}],
    [
      "/documents/add",
      { volunteerId: newId(), files: [{ fileId: newId(), name: "a.pdf" }], noChildDetails: true },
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

describe("the volunteers routes", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let bare: World;
  let slug: string;
  let bareSlug: string;
  let admin: Session;
  let manager: Session;
  let outsider: Session;
  let seq = 0;
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const filesFor = (sql: unknown) => createFilesService({ sql: sql as never, store, cdn });

  const call = (route: string, session: Session | undefined, body: Record<string, unknown>) =>
    t.post(`${BASE}${route}`, { communitySlug: slug, ...body }, session?.accessToken);
  const rows = (action: string) => t.auditRows(w.scope.orgId, action);
  const json = (answer: { text: string }) => JSON.parse(answer.text);

  async function readyUpload(): Promise<string> {
    const files = filesFor(t.app);
    const created = await files.createUpload(w.scope, actor, {
      purpose: "volunteer_document",
      contentType: "application/pdf",
      size: 2048,
    });
    store.put(`uploads/${w.scope.orgId}/${w.scope.communityId}/${created.uploadId}`, pdfBytes());
    await files.completeUpload(w.scope, actor, created.uploadId);
    return created.uploadId;
  }

  function somebody() {
    seq += 1;
    return {
      fullName: `Alex Person${seq}`,
      email: `alex.person${seq}@example.com`,
      phone: `04000000${String(seq).padStart(2, "0")}`,
    };
  }

  async function add(over: Record<string, unknown> = {}, who = somebody()) {
    return call("/create", manager, { ...volunteer, ...who, ...over });
  }

  async function newVolunteer(over: Record<string, unknown> = {}, who = somebody()) {
    const made = await add(over, who);
    expect(made.status, made.text).toBe(200);
    return json(made).id as string;
  }

  const personOf = async (volunteerId: string) =>
    (
      await t.direct<
        { id: string; source: string; phone: Uint8Array | null; address: Uint8Array | null }[]
      >`
        select p.id::text as id, p.source, p.phone, p.address
        from app.volunteers v join app.persons p on p.org_id = v.org_id and p.id = v.person_id
        where v.id = ${volunteerId}::uuid
      `
    )[0]!;

  const contacts = async () =>
    (await t.direct`select 1 from app.persons where community_id = ${w.scope.communityId}::uuid`)
      .length;

  async function hide(personId: string): Promise<void> {
    await t.direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid where id = ${personId}::uuid`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      volunteersRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: createVolunteersSealer({ kms: () => t.kms, keyArn: arn() }),
        files: (sql) => filesFor(sql),
      }),
    );
    await t.start();
    w = await t.h.newWorld("vol");
    bare = await t.h.newWorld("volbare");
    // The first world has Volunteers in its plan; the second does not.
    const planKey = `synth_vol_plan_${w.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.volunteers", limit: null },
        { key: "module.forms", limit: null },
      ],
    });
    await assignPlan(t.platform, { organisationId: w.scope.orgId, planKey, now: CLOCK });
    slug = await t.slugOf(w.scope);
    bareSlug = await t.slugOf(bare.scope);
    admin = await t.owner(w.scope);
    manager = await t.withRole(w.scope, admin, "manager", {
      permissions: ["volunteers.manage"],
    });
    outsider = await t.withRole(w.scope, admin, "outsider", { permissions: ["records.manage"] });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  it("checks module.volunteers before the permission: no row is written for an unentitled community", async () => {
    const before = (await t.auditRows(bare.scope.orgId, "volunteers.%")).length;
    for (const [route, body] of bodies()) {
      const answer = await t.post(
        `${BASE}${route}`,
        { communitySlug: bareSlug, ...body },
        admin.accessToken,
      );
      expect(answer.status, route).toBe(403);
    }
    expect((await t.auditRows(bare.scope.orgId, "volunteers.%")).length).toBe(before);
  });

  it("refuses a caller without volunteers.manage on every route with a denial row, and no session", async () => {
    const before = (await rows("volunteers.permission.denied")).length;
    for (const [route, body] of bodies()) {
      const answer = await call(route, outsider, body);
      expect(answer.status, route).toBe(403);
      expect(answer.text).toBe("");
      expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
    expect((await rows("volunteers.permission.denied")).length).toBe(before + ROUTES.length);
  });

  it("refuses a staff member of another community", async () => {
    const other = await t.h.newWorld("volother");
    const stranger = await t.owner(other.scope);
    for (const [route, body] of bodies()) {
      expect((await call(route, stranger, body)).status, route).toBe(403);
    }
  });

  it("is on no support session route list", () => {
    expect(ROUTES).toHaveLength(17);
    for (const route of ROUTES) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("adds a contact for an email nobody has, and keeps the number out of every answer but one", async () => {
    const who = somebody();
    const id = await newVolunteer({ worksWithChildren: true, address: "1 Sample Street" }, who);
    const person = await personOf(id);
    expect(person.source).toBe("volunteer_application");
    expect(person.address).not.toBeNull();

    const refused = await call("/status", manager, { id, status: "approved" });
    expect([refused.status, json(refused)]).toEqual([409, { code: "needs_check" }]);
    const added = await call("/checks/add", manager, { ...check, volunteerId: id });
    expect(added.status, added.text).toBe(200);
    const checkId = json(added).id as string;
    expect((await call("/status", manager, { id, status: "approved" })).status).toBe(200);
    expect(json(await call("/status", manager, { id, status: "rejected" }))).toEqual({
      code: "invalid_status",
    });

    const list = await call("/list", manager, {});
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    const listed = volunteersListResponse.parse(json(list));
    expect(listed.timeZone).toBe("Australia/Sydney");
    expect(listed.volunteers.find((v) => v.id === id)).toMatchObject({
      name: who.fullName,
      email: who.email,
      phone: who.phone,
      status: "approved",
      check: { status: "current", expiresOn: "2029-12-01" },
    });
    const read = await call("/read", manager, { id });
    expect(volunteersReadResponse.parse(json(read)).volunteer.checks).toMatchObject([
      { id: checkId, hasNumber: true, checkedName: who.fullName },
    ]);
    expect(list.text + read.text).not.toContain(NUMBER);

    const viewed = await call("/checks/number", manager, { id: checkId });
    expect(viewed.headers.get("cache-control")).toBe("private, no-store");
    expect(volunteersChecksNumberResponse.parse(json(viewed))).toEqual({ number: NUMBER });
    expect(
      (await rows("volunteers.check.number_viewed")).filter((r) => r.target_ids.includes(checkId)),
    ).toHaveLength(1);
    expect((await call("/checks/number", manager, { id: newId() })).status).toBe(404);

    expect((await call("/identity-checked", manager, { id, checked: true })).status).toBe(200);
    expect(json(await call("/read", manager, { id })).volunteer.identityCheckedBy).toBe(
      manager.userId,
    );
    expect((await call("/checks/remove", manager, { id: checkId })).status).toBe(200);
    expect((await call("/checks/remove", manager, { id: checkId })).status).toBe(404);
  });

  it("links a contact of the same name whatever its capitals and spaces, and changes nothing", async () => {
    const who = somebody();
    const first = await newVolunteer({}, who);
    const person = await personOf(first);
    expect((await call("/delete", manager, { id: first })).status).toBe(200);
    const before = await contacts();
    const [family, number] = who.fullName.split(" ") as [string, string];
    const id = await newVolunteer(
      { address: "2 Other Street" },
      {
        fullName: `  ${family.toUpperCase()}   ${number.toLowerCase()} `,
        email: who.email.toUpperCase(),
        phone: "0499999999",
      },
    );
    expect(await contacts()).toBe(before);
    const linked = await personOf(id);
    expect(linked).toEqual(person);
    const read = json(await call("/read", manager, { id }));
    expect(read.volunteer).toMatchObject({ name: who.fullName, phone: who.phone });
    const again = await add({}, who);
    expect([again.status, json(again)]).toEqual([409, { code: "already_volunteer" }]);
  });

  it("gives one answer, and one audit row, for every person it will not add", async () => {
    const kept = somebody();
    await newVolunteer({}, kept);
    const second = somebody();
    await newVolunteer({}, second);
    const gone = somebody();
    await hide((await personOf(await newVolunteer({}, gone))).id);
    const fresh = somebody();
    const causes: [string, Record<string, unknown>][] = [
      ["an email of another name", { ...kept, fullName: "Jamie Sample" }],
      ["a deleted contact", gone],
      ["an email and phone of two people", { ...kept, phone: second.phone }],
      ["a new email with another's phone", { ...fresh, phone: kept.phone }],
      ["a name that can't make a contact", { ...fresh, fullName: "Alex", phone: undefined }],
    ];
    const before = await contacts();
    for (const [cause, who] of causes) {
      const audited = (await rows("volunteers.volunteer.add_refused")).length;
      const answer = await add({}, who as ReturnType<typeof somebody>);
      expect([answer.status, answer.text], cause).toEqual([409, '{"code":"cannot_add"}']);
      expect((await rows("volunteers.volunteer.add_refused")).length, cause).toBe(audited + 1);
    }
    expect(await contacts()).toBe(before);
  });

  /** A child's contact holding the email, with the community-wide index an adult's would have. */
  async function childWith(email: string, givenName: string, familyName: string) {
    return t.inScope(w.scope, async (tx) => {
      const session = await t.h.sealer.openOrCreate(tx);
      const { emailBidx } = await session.contactIndexes({ email, phone: null });
      const household = await createHousehold(tx, t.kms, arn(), {
        now: CLOCK,
        label: null,
        actorUserId: null,
      });
      const child = await createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: "2014-03-02",
        givenName,
        familyName,
        email,
        phone: null,
        actorUserId: null,
      });
      await tx`
        update app.persons set email_bidx = ${emailBidx as Uint8Array}
        where id = ${child.personId}::uuid
      `;
      return child.personId;
    });
  }

  const contactText = async (id: string) =>
    (
      await t.direct<{ text: string }[]>`
        select to_jsonb(p)::text as text from app.persons p where p.id = ${id}::uuid
      `
    )[0]!.text;

  it("never matches a child's contact that holds the email: a separate adult is made", async () => {
    const who = somebody();
    const [givenName, familyName] = who.fullName.split(" ") as [string, string];
    const childId = await childWith(who.email, givenName, familyName);
    const row = await contactText(childId);
    const before = await contacts();

    // The child's own name and email: the answer is that of any add, and names nobody.
    const answer = await add({}, who);
    expect(answer.status, answer.text).toBe(200);
    expect(Object.keys(json(answer))).toEqual(["id"]);
    const person = await personOf(json(answer).id as string);
    expect(person.id).not.toBe(childId);
    expect(person.source).toBe("volunteer_application");
    expect(await contacts()).toBe(before + 1);
    expect(await contactText(childId)).toBe(row);
    const linked = await t.direct`
      select 1 from app.volunteers where person_id = ${childId}::uuid
    `;
    expect(linked).toHaveLength(0);
  });

  it("refuses someone under 18 before looking them up, and fields that can't be a contact's", async () => {
    const before = await contacts();
    const young = await add({ birthDate: "2010-01-01" });
    expect([young.status, json(young)]).toEqual([409, { code: "under_age" }]);
    expect((await add({ roleTitle: "  " })).status).toBe(400);
    expect((await add({}, { ...somebody(), email: "not-an-email" })).status).toBe(400);
    expect((await add({}, { ...somebody(), phone: "call me" })).status).toBe(400);
    expect(await contacts()).toBe(before);
  });

  it("saves over the version read", async () => {
    const id = await newVolunteer();
    const body = { ...volunteer, id, version: 1, notes: "Sundays" };
    expect((await call("/update", manager, body)).status).toBe(200);
    const stale = await call("/update", manager, body);
    expect([stale.status, json(stale)]).toEqual([409, { code: "conflict" }]);
    expect((await call("/update", manager, { ...body, id: newId() })).status).toBe(404);
  });

  it("answers a write on a hidden contact's volunteer with contact_gone, and still deletes", async () => {
    const id = await newVolunteer();
    await call("/checks/add", manager, { ...check, volunteerId: id });
    await hide((await personOf(id)).id);
    const answer = await call("/status", manager, { id, status: "rejected" });
    expect([answer.status, json(answer)]).toEqual([409, { code: "contact_gone" }]);
    expect((await call("/delete", manager, { id })).status).toBe(200);
    expect((await call("/delete", manager, { id })).status).toBe(404);
  });

  it("adds documents only with the tick, opens one by a five minute link, and removes it", async () => {
    const who = somebody();
    const id = await newVolunteer({}, who);
    const fileId = await readyUpload();
    const files = [{ fileId, name: FILE_NAME }];
    const unticked = await call("/documents/add", manager, { volunteerId: id, files });
    expect(unticked.status).toBe(400);
    const added = await call("/documents/add", manager, {
      volunteerId: id,
      files,
      noChildDetails: true,
    });
    expect(added.status, added.text).toBe(200);
    const documentId = json(added).ids[0] as string;
    const list = volunteersDocumentsListResponse.parse(
      json(await call("/documents/list", manager, { search: who.fullName })),
    );
    expect(list.documents).toMatchObject([
      { id: documentId, name: FILE_NAME, volunteerName: who.fullName, sizeBytes: 2048 },
    ]);
    expect(json(await call("/read", manager, { id })).documents).toHaveLength(1);

    const opened = await call("/documents/open", manager, { id: documentId });
    expect(opened.status, opened.text).toBe(200);
    expect(opened.headers.get("cache-control")).toBe("private, no-store");
    expect(store.callsOf("presignGet").at(-1)?.args).toMatchObject({
      filename: "document.pdf",
      expiresSeconds: 300,
    });
    expect((await call("/documents/remove", manager, { id: documentId })).status).toBe(200);
    expect(await t.direct`select 1 from app.files where id = ${fileId}::uuid`).toHaveLength(0);
    expect((await call("/documents/remove", manager, { id: documentId })).status).toBe(404);
  });

  it("answers an upload that has gone with an empty 409, and keeps objects until Delete now", async () => {
    const id = await newVolunteer();
    const gone = await readyUpload();
    await store.delete(`uploads/${w.scope.orgId}/${w.scope.communityId}/${gone}`);
    const answer = await call("/documents/add", manager, {
      volunteerId: id,
      files: [{ fileId: gone, name: "a.pdf" }],
      noChildDetails: true,
    });
    expect([answer.status, answer.text]).toEqual([409, ""]);
    expect(answer.headers.get("cache-control")).toBe("private, no-store");
    const fileId = await readyUpload();
    await call("/documents/add", manager, {
      volunteerId: id,
      files: [{ fileId, name: "a.pdf" }],
      noChildDetails: true,
    });
    expect((await call("/delete", manager, { id })).status).toBe(200);
    expect(await t.direct`select 1 from app.files where id = ${fileId}::uuid`).toHaveLength(1);
    const gone2 = await call("/delete-now", manager, { id });
    expect([gone2.status, gone2.text]).toEqual([204, ""]);
    expect(await t.direct`select 1 from app.files where id = ${fileId}::uuid`).toHaveLength(0);
  });

  it("opens a document again after a restore, and not while the volunteer is deleted", async () => {
    const id = await newVolunteer();
    const fileId = await readyUpload();
    const added = await call("/documents/add", manager, {
      volunteerId: id,
      files: [{ fileId, name: "a.pdf" }],
      noChildDetails: true,
    });
    const documentId = json(added).ids[0] as string;
    expect((await call("/delete", manager, { id })).status).toBe(200);
    const links = store.callsOf("presignGet").length;
    expect((await call("/documents/open", manager, { id: documentId })).status).toBe(404);
    expect(store.callsOf("presignGet")).toHaveLength(links);

    expect((await call("/restore", manager, { id })).status).toBe(204);
    await filesFor(t.app).sweepStale(w.scope);
    const opened = await call("/documents/open", manager, { id: documentId });
    expect(opened.status, opened.text).toBe(200);
    expect(json(opened).url).toEqual(expect.stringMatching(/^https?:/));
    expect(store.objects.has(`files/${w.scope.orgId}/${w.scope.communityId}/${fileId}`)).toBe(true);
  });

  it("lists deleted volunteers, and restores one unless the contact stands in the way", async () => {
    const titleFor = async (session: Session, id: string) =>
      deletedItemsListResponse
        .parse(json(await call("/deleted/list", session, {})))
        .items.find((item) => item.id === id)?.title;
    const who = somebody();
    const id = await newVolunteer({}, who);
    const personId = (await personOf(id)).id;
    expect((await call("/delete", manager, { id })).status).toBe(200);

    const listed = await call("/deleted/list", manager, {});
    expect(listed.headers.get("cache-control")).toBe("private, no-store");
    expect(await titleFor(manager, id)).toBe(who.fullName);
    expect(
      (await rows("volunteers.volunteer.listed_deleted")).some((r) => r.target_ids.includes(id)),
    ).toBe(true);

    await hide(personId);
    // Only somebody who sees the contacts' Deleted list is told the name.
    expect(await titleFor(manager, id)).toBe("Deleted contact");
    expect(await titleFor(admin, id)).toBe(who.fullName);
    const blocked = await call("/restore", manager, { id });
    expect([blocked.status, json(blocked)]).toEqual([409, { error: "contact_deleted" }]);

    await t.direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = null, deleted_by = null where id = ${personId}::uuid`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    const second = await newVolunteer({}, who);
    const taken = await call("/restore", manager, { id });
    expect([taken.status, json(taken)]).toEqual([409, { error: "already_volunteer" }]);
    await call("/delete", manager, { id: second });
    const restored = await call("/restore", manager, { id });
    expect([restored.status, restored.text]).toEqual([204, ""]);
    expect((await call("/read", manager, { id })).status).toBe(200);
    const again = await call("/restore", manager, { id });
    expect([again.status, json(again)]).toEqual([409, { error: "not_restorable" }]);
  });

  it("writes no name, number, role or file name into a log line or an audit row", async () => {
    const audited = JSON.stringify(await t.auditRows(w.scope.orgId, "volunteers.%"));
    for (const value of [NUMBER, "Rolesentinel", "Namesentinel", "example.com", "Alex"]) {
      expect(JSON.stringify(t.log), value).not.toContain(value);
      expect(audited, value).not.toContain(value);
    }
  });
});
