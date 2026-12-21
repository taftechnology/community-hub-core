import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { createPerson } from "@community-hub/people";
import { createRequestIn } from "@community-hub/records";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { certificationsChildViewRoutes } from "./certifications-child-view-routes.js";
import { certificationsRoutes } from "./certifications-routes.js";
import { createRecordsSealer } from "./records-sealer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// Task 4 of the certifications plan: the seven staff routes over a real server, real Postgres and an
// in-memory file store. Everything here is synthetic.

const PORT = 18734;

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

const BASE = "/v1/certifications";
const CHILD_PERSON = "Childsentinel Omegaquill";
const CHILD_PURPOSE = "Childpurpose-Marzipan";
const ADULT_PURPOSE = "Adultpurpose-Walrus";
const actor: FileActor = {
  userId: "00000000-0000-4000-8000-0000000000bb",
  permissions: ["certifications.manage"],
};

function pdfBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-1.7"), 0);
  return out;
}

describe("the staff certification routes", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let bare: World;
  let slug: string;
  let bareSlug: string;
  let admin: Session;
  let manager: Session;
  let outsider: Session;
  let adult: string;
  let child: string;
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const sealer = () => createRecordsSealer({ kms: () => t.kms, keyArn: arn() });
  const filesFor = (sql: unknown) => createFilesService({ sql: sql as never, store, cdn });

  const call = (route: string, session: Session | undefined, body: Record<string, unknown>) =>
    t.post(`${BASE}${route}`, { communitySlug: slug, ...body }, session?.accessToken);
  const rows = (action: string) => t.auditRows(w.scope.orgId, action);

  async function contact(name: [string, string]): Promise<string> {
    return t.inScope(w.scope, async (tx) => {
      const made = await createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: name[0],
        familyName: name[1],
        email: `cert.${newId().slice(-8)}@example.test`,
        phone: null,
        actorUserId: null,
        source: "manual",
      });
      return made.personId;
    });
  }

  async function seedRequest(
    contactId: string,
    name: [string, string],
    person: string,
    purpose: string | null,
  ): Promise<string> {
    return t.inScope(w.scope, async (tx) => {
      void name;
      const made = await createRequestIn(
        tx,
        { sealer: sealer(), now: () => CLOCK },
        {
          documentType: "Baptismal Certificate",
          person,
          purpose,
          delivery: "EMAIL",
          contactId,
          userId: newId(),
        },
      );
      return made.id;
    });
  }

  async function readyUpload(): Promise<string> {
    const files = filesFor(t.app);
    const created = await files.createUpload(w.scope, actor, {
      purpose: "certificate_pdf",
      contentType: "application/pdf",
      size: 2048,
    });
    store.put(`uploads/${w.scope.orgId}/${w.scope.communityId}/${created.uploadId}`, pdfBytes());
    await files.completeUpload(w.scope, actor, created.uploadId);
    return created.uploadId;
  }

  async function row(id: string) {
    const found = await t.direct<{ status: string; file_id: string | null }[]>`
      select status, file_id::text as file_id from app.certificate_requests where id = ${id}::uuid
    `;
    return found[0];
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => [
      ...certificationsRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: sealer(),
        files: (sql) => filesFor(sql),
      }),
      ...certificationsChildViewRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: sealer(),
        files: (sql) => filesFor(sql),
      }),
    ]);
    await t.start();
    w = await t.h.newWorld("cert");
    bare = await t.h.newWorld("certbare");
    // The first world also holds the household records; the second does not.
    await upsertPlan(t.platform, {
      key: `synth_cert_plan_${w.scope.orgId.slice(-12)}`,
      entitlements: [
        { key: "module.forms", limit: null },
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(t.platform, {
      organisationId: w.scope.orgId,
      planKey: `synth_cert_plan_${w.scope.orgId.slice(-12)}`,
      now: CLOCK,
    });
    slug = await t.slugOf(w.scope);
    bareSlug = await t.slugOf(bare.scope);
    admin = await t.owner(w.scope);
    manager = await t.withRole(w.scope, admin, "manager", {
      permissions: ["certifications.manage"],
    });
    outsider = await t.withRole(w.scope, admin, "outsider", { permissions: ["enquiries.view"] });
    const parent = await contact(["Pat", "Parishioner"]);
    adult = await seedRequest(parent, ["Pat", "Parishioner"], "Pat Parishioner", ADULT_PURPOSE);
    child = await seedRequest(parent, ["Pat", "Parishioner"], CHILD_PERSON, CHILD_PURPOSE);
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  const bodies: [string, Record<string, unknown>][] = [
    ["/list", {}],
    ["/read", { id: newId() }],
    ["/status", { id: newId(), status: "PROCESSING", estimatedDays: 3 }],
    ["/attach", { id: newId(), fileId: newId() }],
    ["/open", { id: newId() }],
    ["/delete", { id: newId() }],
    ["/child-field/view", { id: newId(), field: "person" }],
  ];

  it("checks the people.households entitlement before the permission: no row is written for an unentitled community", async () => {
    const before = (await t.auditRows(bare.scope.orgId, "certifications.%")).length;
    for (const [route, body] of bodies) {
      const answer = await t.post(
        `${BASE}${route}`,
        { communitySlug: bareSlug, ...body },
        admin.accessToken,
      );
      expect(answer.status, route).toBe(403);
    }
    expect((await t.auditRows(bare.scope.orgId, "certifications.%")).length).toBe(before);
  });

  it("refuses a caller without certifications.manage on every route, with a denial row each", async () => {
    const before = (await rows("certifications.permission.denied")).length;
    for (const [route, body] of bodies) {
      const answer = await call(route, outsider, body);
      expect(answer.status, route).toBe(403);
      expect(answer.text).toBe("");
    }
    // Six routes check the permission first; the child View refuses on the role. One row each.
    expect((await rows("certifications.permission.denied")).length).toBe(before + 7);
    for (const [route, body] of bodies) {
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
  });

  it("lists with a custom-role holder: a child's row has no type, person or purpose, and the list is audited with ids", async () => {
    const answer = await call("/list", manager, {});
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    const data = JSON.parse(answer.text) as {
      rows: { id: string; isChild: boolean; documentType: string | null; requester: unknown }[];
      stats: { total: number; pending: number };
    };
    const adultRow = data.rows.find((r) => r.id === adult);
    const childRow = data.rows.find((r) => r.id === child);
    expect(adultRow).toMatchObject({ isChild: false, documentType: "Baptismal Certificate" });
    expect(childRow).toMatchObject({ isChild: true, documentType: null });
    expect(data.stats).toMatchObject({ total: 2, pending: 2 });
    for (const text of [CHILD_PERSON, CHILD_PURPOSE, ADULT_PURPOSE, "Childsentinel"]) {
      expect(answer.text).not.toContain(text);
    }
    expect((childRow as { requester: { name: string } }).requester.name).toBe("Pat Parishioner");
    const listed = await rows("certifications.request.listed");
    expect(listed.at(-1)?.target_ids.sort()).toEqual([adult, child].sort());
    expect(JSON.parse((await call("/list", manager, { status: "COMPLETED" })).text).rows).toEqual(
      [],
    );
  });

  it("reads an adult's person and purpose with one audit row, and answers 404 for a child's request and an unknown id", async () => {
    const before = (await rows("certifications.request.read")).length;
    const found = await call("/read", manager, { id: adult });
    expect(found.status).toBe(200);
    expect(JSON.parse(found.text)).toEqual({
      id: adult,
      documentType: "Baptismal Certificate",
      person: "Pat Parishioner",
      purpose: ADULT_PURPOSE,
    });
    expect((await rows("certifications.request.read")).length).toBe(before + 1);
    for (const id of [child, newId()]) {
      const answer = await call("/read", manager, { id });
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
    }
    expect((await rows("certifications.request.read")).length).toBe(before + 1);
  });

  it("sets the status and estimated days, and refuses Completed without a PDF", async () => {
    const ok = await call("/status", manager, {
      id: adult,
      status: "PROCESSING",
      estimatedDays: 3,
    });
    expect(ok.status).toBe(200);
    expect((await row(adult))?.status).toBe("PROCESSING");
    expect((await rows("certifications.request.status_changed")).at(-1)?.target_ids).toEqual([
      adult,
    ]);
    const needsPdf = await call("/status", manager, {
      id: adult,
      status: "COMPLETED",
      estimatedDays: 3,
    });
    expect(needsPdf.status).toBe(409);
    expect(JSON.parse(needsPdf.text)).toEqual({ code: "needs_pdf" });
    expect(
      (await call("/status", manager, { id: adult, status: "PENDING", estimatedDays: 400 })).status,
    ).toBe(400);
    expect(
      (await call("/status", manager, { id: newId(), status: "PENDING", estimatedDays: 1 })).status,
    ).toBe(404);
    expect((await row(adult))?.status).toBe("PROCESSING");
  });

  it("attaches a PDF, marks Completed, and a replacement discards and sweeps the first", async () => {
    const first = await readyUpload();
    const attached = await call("/attach", manager, { id: adult, fileId: first });
    expect(attached.status, attached.text).toBe(200);
    expect(await row(adult)).toEqual({ status: "COMPLETED", file_id: first });
    expect((await rows("certifications.request.pdf_attached")).at(-1)?.target_ids).toEqual([
      adult,
      first,
    ]);
    const second = await readyUpload();
    expect((await call("/attach", manager, { id: adult, fileId: second })).status).toBe(200);
    expect((await row(adult))?.file_id).toBe(second);
    const gone = await t.direct<
      { id: string }[]
    >`select id::text from app.files where id = ${first}::uuid`;
    expect(gone).toEqual([]);
    // A file of another purpose or an unknown file is refused.
    expect((await call("/attach", manager, { id: adult, fileId: newId() })).status).toBe(404);
  });

  it("refuses a PDF another request holds with a 409 and leaves the file ready", async () => {
    const shared = await readyUpload();
    expect((await call("/attach", manager, { id: adult, fileId: shared })).status).toBe(200);
    const refused = await call("/attach", manager, { id: child, fileId: shared });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.text)).toEqual({ code: "file_in_use" });
    expect((await row(child))?.file_id).toBeNull();
    expect((await row(adult))?.file_id).toBe(shared);
  });

  it("opens an adult's PDF for a manager, with one audit row", async () => {
    const answer = await call("/open", manager, { id: adult });
    expect(answer.status, answer.text).toBe(200);
    expect(JSON.parse(answer.text).url).toEqual(expect.stringMatching(/^https?:/));
    expect(answer.headers.get("cache-control")).toContain("no-store");
    const last = store.callsOf("presignGet").at(-1);
    expect(last?.args).toMatchObject({ disposition: "inline", expiresSeconds: 300 });
    expect((await rows("certifications.request.pdf_opened")).at(-1)?.target_ids).toEqual([adult]);
    // No PDF on the request: not found.
    expect((await call("/open", manager, { id: newId() })).status).toBe(404);
  });

  it("opens a child's PDF only for a Community Admin with a fresh second factor", async () => {
    const file = await readyUpload();
    await call("/attach", manager, { id: child, fileId: file });
    // A manager through a custom role: 403, no factor used (none was set), a denial row.
    const before = (await rows("certifications.permission.denied")).length;
    const refused = await call("/open", manager, { id: child });
    expect(refused.status).toBe(403);
    expect(refused.text).toBe("");
    expect((await rows("certifications.permission.denied")).length).toBe(before + 1);
    // A Community Admin without a fresh factor.
    await t.setFresh(admin.userId, null);
    const stale = await call("/open", admin, { id: child });
    expect(stale.status).toBe(403);
    expect(JSON.parse(stale.text)).toEqual({ code: "fresh_required" });
    // With one: the link, one audit row, and the factor is used up.
    await t.setFresh(admin.userId, t.h.now());
    const opened = await call("/open", admin, { id: child });
    expect(opened.status, opened.text).toBe(200);
    expect(JSON.parse(opened.text).url).toEqual(expect.stringMatching(/^https?:/));
    expect(await t.freshAt(admin.userId)).toBeNull();
    expect((await rows("certifications.request.child_pdf_opened")).at(-1)?.target_ids).toEqual([
      child,
    ]);
    expect((await call("/open", admin, { id: child })).status).toBe(403);
  });

  it("views a child's field only for a Community Admin with a fresh factor, one ids-only audit row each", async () => {
    // The custom-role holder gets 403 and a denial row, and the check is kept.
    await t.setFresh(manager.userId, t.h.now());
    const denied = await call("/child-field/view", manager, { id: child, field: "person" });
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain("Childsentinel");
    expect(await t.freshAt(manager.userId)).not.toBeNull();

    await t.setFresh(admin.userId, null);
    const stale = await call("/child-field/view", admin, { id: child, field: "person" });
    expect(stale.status).toBe(403);
    expect(JSON.parse(stale.text)).toEqual({ code: "fresh_required" });

    const values: [string, string][] = [
      ["person", CHILD_PERSON],
      ["purpose", CHILD_PURPOSE],
      ["documentType", "Baptismal Certificate"],
    ];
    const before = (await rows("certifications.request.child_field_viewed")).length;
    for (const [field, value] of values) {
      await t.setFresh(admin.userId, t.h.now());
      const answer = await call("/child-field/view", admin, { id: child, field });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({ value });
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await t.freshAt(admin.userId)).toBeNull();
    }
    const after = await rows("certifications.request.child_field_viewed");
    expect(after.length).toBe(before + 3);
    for (const entry of after.slice(-3)) {
      expect(entry.target_ids[0]).toBe(child);
      expect(entry.target_ids).toHaveLength(2);
      expect(entry.actor_id).toBe(admin.userId);
      for (const [, value] of values) {
        expect(entry.text).not.toContain(value);
      }
    }
    // An adult's id, an unknown id: 404, and no factor is used up.
    await t.setFresh(admin.userId, t.h.now());
    for (const id of [adult, newId()]) {
      expect((await call("/child-field/view", admin, { id, field: "person" })).status).toBe(404);
    }
    expect(await t.freshAt(admin.userId)).not.toBeNull();
  });

  it("deletes a request, its key and its PDF, and answers 404 for an unknown id", async () => {
    const file = (await row(adult))?.file_id as string;
    const removed = await call("/delete", manager, { id: adult });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.text)).toEqual({ deleted: true });
    expect(await row(adult)).toBeUndefined();
    const left = await t.direct<
      { id: string }[]
    >`select id::text from app.files where id = ${file}::uuid`;
    expect(left).toEqual([]);
    expect((await rows("certifications.request.deleted")).at(-1)?.target_ids).toEqual([adult]);
    expect((await call("/delete", manager, { id: adult })).status).toBe(404);
    // The child's request and key are still there, unaffected.
    expect((await row(child))?.status).toBe("COMPLETED");
  });

  it("writes no personal value into a log line", () => {
    const text = JSON.stringify(t.log);
    for (const value of [CHILD_PERSON, CHILD_PURPOSE, ADULT_PURPOSE, "Parishioner"]) {
      expect(text).not.toContain(value);
    }
  });
});
