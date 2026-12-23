import { addMember } from "@community-hub/access/testing";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  enquiriesGetResponse,
  enquiriesListResponse,
  enquiriesRecentResponse,
  enquiriesSummaryResponse,
} from "@community-hub/contracts/forms";
import * as forms from "@community-hub/forms";
import { newId } from "@community-hub/db";
import { allocateNewCommunity } from "@community-hub/entitlements";
import { createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEnquiriesHarness,
  kmsCalls,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import {
  CLOCK,
  arn,
  pdfBytes,
  type FileForm,
  type Scope,
  type World,
} from "./test-support/forms-public-harness.js";

const PORT = 18711;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => countingKms(createLocalKmsPort()),
};

/** Counts only the organisation's keys. */
function countingKms(base: KmsPort): KmsPort {
  return {
    generateDataKey: (keyId, context) => {
      if (context.key_kind === "org") {
        kmsCalls.generateDataKey += 1;
      }
      return base.generateDataKey(keyId, context);
    },
    decrypt: (keyId, blob, context) => {
      if (context.key_kind === "org") {
        kmsCalls.decrypt += 1;
      }
      return base.decrypt(keyId, blob, context);
    },
  };
}
const BASE = "/v1/enquiries";
// The auth host: a known hostname the gate passes to a tenant route, so the route's own check decides.
const AUTH_HOST = "auth.au.example.test";

const secondsAfter = (seconds: number) => new Date(CLOCK.getTime() + seconds * 1000);
const LAST_WEEK = new Date("2026-12-01T02:00:00Z");

// Unusual on purpose: a substring hit is never a coincidence.
const ADULT_EMAIL = "sentinel.alpha@example.org";
const RESTRICTED_VALUE = "Restrictedvalue-Zanzibar";
const CHILD_NAME = { first: "Childsentinel", last: "Omegaquill" };
const CHILD_EMAIL = "child.omegaquill@example.org";
const CHILD_NOTE = "Childnote-Marzipan";
const CHILD_SECRET = "Childsecret-Walrus";
const CHILD_VALUES = [CHILD_NAME.first, CHILD_NAME.last, CHILD_EMAIL, CHILD_NOTE, CHILD_SECRET];

type Staff = {
  admin: Session;
  viewer: Session;
  exporter: Session;
  exportOnly: Session;
  restrictedReader: Session;
  contactViewer: Session;
  none: Session;
  orgAdmin: Session;
};

describe("enquiries staff routes real-database integration", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let slug: string;
  let staff: Staff;
  const rows = {} as {
    old: { id: string; reference: string };
    alpha: { id: string; reference: string };
    beta: { id: string; reference: string };
    gamma: { id: string; reference: string };
    child: { id: string; reference: string };
  };

  async function staffFor(world: World): Promise<Staff> {
    const admin = await t.owner(world.scope);
    const role = (label: string, permissions: string[]) =>
      t.withRole(world.scope, admin, label, { permissions });
    return {
      admin,
      viewer: await role("viewer", ["enquiries.view"]),
      exporter: await role("exporter", ["enquiries.view", "enquiries.export"]),
      exportOnly: await role("exportonly", ["enquiries.export"]),
      restrictedReader: await role("restricted", ["enquiries.view", "people.restricted.read"]),
      contactViewer: await role("contact", ["enquiries.view", "people.view"]),
      none: await role("none", ["people.view"]),
      orgAdmin: await t.withRole(world.scope, admin, "orgadmin", { builtIn: "org_admin" }),
    };
  }

  function adultAnswers(world: World, first: string, last: string, note: string) {
    return {
      [world.keys.name]: { first, last },
      [world.keys.email]: `${first}.${last}@example.org`.toLowerCase(),
      [world.keys.note]: note,
    };
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib);
    await t.start();
    w = await t.h.newWorld("enq");
    slug = await t.slugOf(w.scope);
    staff = await staffFor(w);
    rows.old = await t.seed(w, {
      at: LAST_WEEK,
      answers: adultAnswers(w, "Sentinel", "Old", "Old note"),
    });
    rows.alpha = await t.seed(w, {
      at: secondsAfter(-3),
      answers: {
        [w.keys.name]: { first: "Sentinel", last: "Alpha" },
        [w.keys.email]: ADULT_EMAIL,
        [w.keys.phone]: "0491 570 101",
        [w.keys.note]: "Alpha note text",
      },
      restricted: { [w.keys.secret]: RESTRICTED_VALUE },
      email: ADULT_EMAIL,
    });
    rows.beta = await t.seed(w, {
      at: secondsAfter(-2),
      answers: adultAnswers(w, "Sentinel", "Beta", "Beta note"),
    });
    rows.gamma = await t.seed(w, {
      at: secondsAfter(-1),
      answers: adultAnswers(w, "Sentinel", "Gamma", "Gamma note"),
    });
    rows.child = await t.seed(w, {
      at: secondsAfter(0),
      child: true,
      answers: {
        [w.keys.name]: CHILD_NAME,
        [w.keys.email]: CHILD_EMAIL,
        [w.keys.note]: CHILD_NOTE,
      },
      restricted: { [w.keys.secret]: CHILD_SECRET },
      email: CHILD_EMAIL,
    });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  const call = (
    route: string,
    session: Session | undefined,
    extra: object = {},
    community = slug,
  ) => t.post(`${BASE}/${route}`, { communitySlug: community, ...extra }, session?.accessToken);

  const bodyFor = (route: string): object => {
    switch (route) {
      case "get":
      case "delete":
        return { submissionId: rows.alpha.id };
      default:
        return {};
    }
  };

  const ROUTES = ["list", "summary", "recent", "get", "export", "delete"] as const;

  const denials = async (userId: string) =>
    (await t.auditRows(w.scope.orgId, "forms.permission.denied")).filter(
      (r) => r.actor_id === userId,
    );

  // ---- permission, entitlement and isolation ------------------------------------------------

  for (const route of ROUTES) {
    it(`pin 14: ${route} needs enquiries.view: a caller without it gets 403 and one denial row`, async () => {
      const before = (await denials(staff.none.userId)).length;
      const refused = await call(route, staff.none, bodyFor(route));
      expect(refused.status).toBe(403);
      expect(refused.text).toBe("");
      const rowsAfter = await denials(staff.none.userId);
      expect(rowsAfter.length).toBe(before + 1);
      expect(rowsAfter.at(-1)?.target_ids).toEqual([w.scope.orgId, w.scope.communityId]);
      expect(await t.submissionCount(w.scope)).toBe(5);
    });
  }

  it("pin 14: a holder of enquiries.view reads list, summary, recent and get, with no-store", async () => {
    for (const route of ["list", "summary", "recent", "get"] as const) {
      const answered = await call(route, staff.viewer, bodyFor(route));
      expect(answered.status, `${route}: ${answered.text}`).toBe(200);
      expect(answered.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("pin 15: export needs enquiries.export as well as enquiries.view", async () => {
    for (const refused of [staff.viewer, staff.exportOnly]) {
      const before = (await denials(refused.userId)).length;
      const answer = await call("export", refused);
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect((await denials(refused.userId)).length).toBe(before + 1);
    }
    const allowed = await call("export", staff.exporter);
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(allowed.headers.get("content-disposition")).toContain("attachment");
  });

  it("pin 18: without module.forms every route is 403 for the owner and for a caller with no permission, and nothing is audited", async () => {
    const world = await t.h.newWorld("noent", { entitled: false });
    const owner = await t.owner(world.scope);
    const nobody = await t.withRole(world.scope, owner, "nobody", { permissions: ["people.view"] });
    const noSlug = await t.slugOf(world.scope);
    for (const route of ROUTES) {
      for (const session of [owner, nobody]) {
        const answered = await call(route, session, bodyFor(route), noSlug);
        expect(answered.status, `${route}`).toBe(403);
      }
    }
    expect(await t.auditRows(world.scope.orgId, "forms.permission.denied")).toEqual([]);
  });

  it("pin 4: another organisation's rows are never listed, counted, read, exported or deleted", async () => {
    const other = await t.h.newWorld("other");
    const otherSlug = await t.slugOf(other.scope);
    const otherOwner = await t.owner(other.scope);
    const foreign = await t.seed(other, {
      at: secondsAfter(-1),
      answers: adultAnswers(other, "Foreign", "Zeta", "Foreign note"),
    });
    // The caller of A reads A only.
    const list = enquiriesListResponse.parse(JSON.parse((await call("list", staff.viewer)).text));
    expect(list.total).toBe(5);
    expect(list.rows.map((r) => r.id)).not.toContain(foreign.id);
    const summary = enquiriesSummaryResponse.parse(
      JSON.parse((await call("summary", staff.viewer)).text),
    );
    expect(summary.total).toBe(5);
    const exported = await call("export", staff.exporter);
    expect(exported.text).not.toContain("Zeta");
    // A's id is not found in B, and B's id is not found in A.
    expect((await call("get", staff.viewer, { submissionId: foreign.id })).status).toBe(404);
    expect((await call("delete", staff.admin, { submissionId: foreign.id })).status).toBe(404);
    expect(await t.submissionCount(other.scope)).toBe(1);
    expect((await call("get", otherOwner, { submissionId: rows.alpha.id }, otherSlug)).status).toBe(
      404,
    );
    expect(
      (await call("delete", otherOwner, { submissionId: rows.alpha.id }, otherSlug)).status,
    ).toBe(404);
    expect(await t.submissionCount(w.scope)).toBe(5);
    // A caller of A has no standing in B.
    expect((await call("list", staff.admin, {}, otherSlug)).status).toBe(403);
  });

  it("answers 404 off the API hostname, 415 for a non-JSON body, 401 without a session and 400 for an unknown key", async () => {
    const bare = await fetch(`http://127.0.0.1:${PORT}${BASE}/list`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-community-hub-hostname": "elsewhere.test" },
      body: JSON.stringify({ communitySlug: slug }),
    });
    expect(bare.status).toBe(404);
    expect((await call("list", undefined)).status).toBe(401);
    expect((await call("list", staff.viewer, { surprise: true })).status).toBe(400);
    expect((await call("list", staff.viewer, { cursor: "not-a-cursor" })).status).toBe(400);
    const wrongType = await fetch(`http://127.0.0.1:${PORT}${BASE}/list`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-community-hub-hostname": "au.api.example.test",
        authorization: `Bearer ${staff.viewer.accessToken}`,
      },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);
  });

  // ---- the list, the counts and the child's row ----------------------------------------------

  it("pin 57: a child's row is withheld in the list, with no name, email, phone or answer, and counts as a row", async () => {
    const answered = await call("list", staff.viewer);
    expect(answered.status).toBe(200);
    for (const value of CHILD_VALUES) {
      expect(answered.text).not.toContain(value);
    }
    const parsed = enquiriesListResponse.parse(JSON.parse(answered.text));
    expect(parsed.total).toBe(5);
    expect(parsed.rows.map((r) => r.reference)).toEqual([
      rows.child.reference,
      rows.gamma.reference,
      rows.beta.reference,
      rows.alpha.reference,
      rows.old.reference,
    ]);
    const child = parsed.rows[0]!;
    expect(child).toMatchObject({ isMinor: true, name: null, email: null, phone: null });
    const adult = parsed.rows.find((r) => r.id === rows.alpha.id)!;
    expect(adult).toMatchObject({
      isMinor: false,
      name: "Sentinel Alpha",
      email: ADULT_EMAIL,
      phone: "0491 570 101",
    });
  });

  it("pin 58: summary and recent carry no child field, and the summary counts the child's row", async () => {
    const summary = await call("summary", staff.viewer);
    expect(enquiriesSummaryResponse.parse(JSON.parse(summary.text))).toEqual({
      total: 5,
      thisWeek: 4,
      today: 4,
    });
    const recent = await call("recent", staff.viewer);
    expect(recent.status).toBe(200);
    for (const value of CHILD_VALUES) {
      expect(summary.text).not.toContain(value);
      expect(recent.text).not.toContain(value);
    }
    const parsed = enquiriesRecentResponse.parse(JSON.parse(recent.text));
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toMatchObject({ isMinor: true, preview: [] });
    expect(parsed.rows[1]?.preview.length).toBeGreaterThan(0);
  });

  it("pin 59: a child's row is never in the export, and the response says how many were left out", async () => {
    const all = await call("export", staff.exporter);
    expect(all.status).toBe(200);
    expect(all.headers.get("x-enquiries-left-out")).toBe("1");
    expect(all.headers.get("x-enquiries-truncated")).toBe("false");
    for (const value of CHILD_VALUES) {
      expect(all.text).not.toContain(value);
    }
    expect(all.text).not.toContain(rows.child.reference);
    expect(all.text.trim().split("\n")).toHaveLength(1 + 4);
    expect(all.text).toContain(rows.alpha.reference);
    const one = await call("export", staff.exporter, { formId: w.formId });
    expect(one.status).toBe(200);
    expect(one.headers.get("x-enquiries-left-out")).toBe("1");
    expect(one.text).not.toContain(rows.child.reference);
    for (const value of CHILD_VALUES) {
      expect(one.text).not.toContain(value);
    }
  });

  it("pin 60: a non-admin's detail of a child's row carries no child field, and an admin's carries labels and no value", async () => {
    const viewer = await call("get", staff.viewer, { submissionId: rows.child.id });
    expect(viewer.status).toBe(200);
    const asViewer = enquiriesGetResponse.parse(JSON.parse(viewer.text));
    expect(asViewer.isMinor).toBe(true);
    expect(asViewer.view).toEqual({ kind: "child", fields: [] });
    const admin = await call("get", staff.admin, { submissionId: rows.child.id });
    const asAdmin = enquiriesGetResponse.parse(JSON.parse(admin.text));
    expect(asAdmin.view.kind).toBe("child");
    expect(asAdmin.view.kind === "child" && asAdmin.view.fields.length).toBeGreaterThan(0);
    for (const text of [viewer.text, admin.text]) {
      for (const value of CHILD_VALUES) {
        expect(text).not.toContain(value);
      }
    }
  });

  it("pin 63: a restricted answer is never in the list, recent, export or the print data, even with export", async () => {
    for (const route of ["list", "recent"] as const) {
      expect((await call(route, staff.exporter)).text).not.toContain(RESTRICTED_VALUE);
    }
    expect((await call("export", staff.exporter)).text).not.toContain(RESTRICTED_VALUE);
    expect((await call("export", staff.exporter, { formId: w.formId })).text).not.toContain(
      RESTRICTED_VALUE,
    );
    expect((await call("export", staff.exporter, { formId: w.formId })).text).not.toContain(
      "Private detail",
    );
  });

  it("pin 23: an adult's restricted answer needs people.restricted.read, and reading it is audited", async () => {
    const without = await call("get", staff.viewer, { submissionId: rows.alpha.id });
    expect(without.text).not.toContain(RESTRICTED_VALUE);
    const parsedWithout = enquiriesGetResponse.parse(JSON.parse(without.text));
    const restrictedItem = (r: typeof parsedWithout) =>
      r.view.kind === "adult"
        ? r.view.items.find((i) => i.kind === "answer" && i.key === w.keys.secret)
        : undefined;
    expect(restrictedItem(parsedWithout)).toMatchObject({ state: "restricted" });
    const readsBefore = (await t.auditRows(w.scope.orgId, "forms.submission.read_restricted"))
      .length;

    const withRead = await call("get", staff.restrictedReader, { submissionId: rows.alpha.id });
    expect(withRead.status).toBe(200);
    const parsedWith = enquiriesGetResponse.parse(JSON.parse(withRead.text));
    expect(restrictedItem(parsedWith)).toMatchObject({ state: "answered", text: RESTRICTED_VALUE });
    const after = await t.auditRows(w.scope.orgId, "forms.submission.read_restricted");
    expect(after.length).toBe(readsBefore + 1);
    expect(after.at(-1)).toMatchObject({
      actor_id: staff.restrictedReader.userId,
      target_ids: [rows.alpha.id],
    });
    expect(after.at(-1)?.text).not.toContain(RESTRICTED_VALUE);
  });

  it("pin 24: the linked contact is shown only with people.view", async () => {
    const contact = await t.inScope(w.scope, (tx) =>
      createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        phone: null,
        givenName: "Sentinel",
        familyName: "Alpha",
        email: `contact.${newId().slice(-8)}@example.org`,
        actorUserId: null,
      }),
    );
    await t.direct`
      update app.form_submissions set person_id = ${contact.personId}::uuid
      where id = ${rows.alpha.id}::uuid
    `;
    const hidden = enquiriesGetResponse.parse(
      JSON.parse((await call("get", staff.viewer, { submissionId: rows.alpha.id })).text),
    );
    expect(hidden.personId).toBeNull();
    const shown = enquiriesGetResponse.parse(
      JSON.parse((await call("get", staff.contactViewer, { submissionId: rows.alpha.id })).text),
    );
    expect(shown.personId).toBe(contact.personId);
    await t.direct`update app.form_submissions set person_id = null where id = ${rows.alpha.id}::uuid`;
  });

  it("shapes an adult's detail in the order of the version it answered, with the audited read", async () => {
    const before = (await t.auditRows(w.scope.orgId, "forms.submission.read")).length;
    const answered = await call("get", staff.viewer, { submissionId: rows.beta.id });
    const parsed = enquiriesGetResponse.parse(JSON.parse(answered.text));
    expect(parsed).toMatchObject({
      id: rows.beta.id,
      reference: rows.beta.reference,
      formId: w.formId,
      isMinor: false,
      versionNumber: w.version,
    });
    expect(parsed.view.kind).toBe("adult");
    const after = await t.auditRows(w.scope.orgId, "forms.submission.read");
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({
      actor_id: staff.viewer.userId,
      target_ids: [rows.beta.id],
    });
    expect((await call("get", staff.viewer, { submissionId: newId() })).status).toBe(404);
  });

  it("filters over every row on the server: form, an inclusive day range, reference prefix, exact email, and never a name or a child", async () => {
    const total = async (extra: object) =>
      enquiriesListResponse.parse(JSON.parse((await call("list", staff.viewer, extra)).text)).total;
    expect(await total({ formId: w.formId })).toBe(5);
    expect(await total({ formId: newId() })).toBe(0);
    expect(await total({ from: "2026-12-14", to: "2026-12-14" })).toBe(4);
    expect(await total({ from: "2026-12-01", to: "2026-12-01" })).toBe(1);
    expect(await total({ from: "2026-12-02", to: "2026-12-13" })).toBe(0);
    expect(await total({ search: rows.beta.reference.slice(0, 12).toLowerCase() })).toBeGreaterThan(
      0,
    );
    expect(await total({ search: rows.alpha.reference })).toBe(1);
    expect(await total({ search: ADULT_EMAIL })).toBe(1);
    expect(await total({ search: ADULT_EMAIL.toUpperCase() })).toBe(1);
    expect(await total({ search: "Sentinel Alpha" })).toBe(0);
    expect(await total({ search: CHILD_EMAIL })).toBe(0);
  });

  it("pages with a cursor and counts every row, however many pages", async () => {
    const world = await t.h.newWorld("pages");
    const pageSlug = await t.slugOf(world.scope);
    const owner = await t.owner(world.scope);
    for (let i = 0; i < 27; i += 1) {
      await t.seed(world, {
        at: secondsAfter(-100 + i),
        answers: adultAnswers(world, "Pageperson", `Number${i}`, `Note ${i}`),
      });
    }
    const first = enquiriesListResponse.parse(
      JSON.parse((await call("list", owner, {}, pageSlug)).text),
    );
    expect(first.rows).toHaveLength(25);
    expect(first.total).toBe(27);
    expect(first.nextCursor).not.toBeNull();
    const second = enquiriesListResponse.parse(
      JSON.parse((await call("list", owner, { cursor: first.nextCursor }, pageSlug)).text),
    );
    expect(second.rows).toHaveLength(2);
    expect(second.total).toBe(27);
    expect(second.nextCursor).toBeNull();
    const seen = new Set([...first.rows, ...second.rows].map((r) => r.id));
    expect(seen.size).toBe(27);
  });

  // ---- the key counts --------------------------------------------------------------------------

  it("pin 92: one organisation-key Decrypt for a list page of adult rows, a get and an export; none for summary, delete and a child-only page", async () => {
    const decrypts = async (run: () => Promise<{ status: number; text: string }>) => {
      t.resetKms();
      const answered = await run();
      expect(answered.status, answered.text).toBe(200);
      return { decrypt: kmsCalls.decrypt, generate: kmsCalls.generateDataKey };
    };
    expect(await decrypts(() => call("list", staff.viewer))).toEqual({ decrypt: 1, generate: 0 });
    expect(await decrypts(() => call("recent", staff.viewer))).toEqual({ decrypt: 1, generate: 0 });
    expect(
      await decrypts(() => call("get", staff.viewer, { submissionId: rows.alpha.id })),
    ).toEqual({
      decrypt: 1,
      generate: 0,
    });
    expect(await decrypts(() => call("export", staff.exporter))).toEqual({
      decrypt: 1,
      generate: 0,
    });
    expect(await decrypts(() => call("summary", staff.viewer))).toEqual({
      decrypt: 0,
      generate: 0,
    });
    // A child's row opens nothing for a viewer.
    expect(
      await decrypts(() => call("get", staff.viewer, { submissionId: rows.child.id })),
    ).toEqual({
      decrypt: 0,
      generate: 0,
    });

    const only = await t.h.newWorld("childonly");
    const onlySlug = await t.slugOf(only.scope);
    const onlyOwner = await t.owner(only.scope);
    await t.seed(only, {
      at: secondsAfter(-1),
      child: true,
      answers: { [only.keys.name]: CHILD_NAME },
    });
    t.resetKms();
    const page = await call("list", onlyOwner, {}, onlySlug);
    expect(page.status).toBe(200);
    expect(kmsCalls.decrypt).toBe(0);
    t.resetKms();
    const recent = await call("recent", onlyOwner, {}, onlySlug);
    expect(recent.status).toBe(200);
    expect(kmsCalls.decrypt).toBe(0);

    const doomed = await t.seed(w, {
      at: secondsAfter(-5),
      answers: adultAnswers(w, "Sentinel", "Doomed", "Doomed note"),
    });
    t.resetKms();
    const removed = await call("delete", staff.viewer, { submissionId: doomed.id });
    expect(removed.status, removed.text).toBe(200);
    expect(kmsCalls.decrypt).toBe(0);
  });

  // ---- delete and the billing guard ------------------------------------------------------------

  it("deletes a submission and its key with one ids-only audit row, and answers 404 for a missing id", async () => {
    const child = await t.seed(w, {
      at: secondsAfter(-6),
      child: true,
      answers: { [w.keys.name]: CHILD_NAME },
    });
    const keyCount = async () =>
      Number(
        (
          await t.direct<{ n: string }[]>`
            select count(*)::text as n from app.form_submission_keys
            where submission_id = ${child.id}::uuid
          `
        )[0]?.n,
      );
    expect(await keyCount()).toBe(1);
    const before = (await t.auditRows(w.scope.orgId, "forms.submission.deleted")).length;
    const removed = await call("delete", staff.viewer, { submissionId: child.id });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.text)).toEqual({ deleted: true });
    expect(await keyCount()).toBe(0);
    const after = await t.auditRows(w.scope.orgId, "forms.submission.deleted");
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({
      actor_id: staff.viewer.userId,
      target_ids: [child.id],
    });
    expect((await call("delete", staff.viewer, { submissionId: child.id })).status).toBe(404);
    expect(await t.auditRows(w.scope.orgId, "forms.submission.deleted")).toHaveLength(before + 1);
  });

  it("a read-only community still reads but cannot delete (402), and a suspended one cannot delete (423)", async () => {
    const ro = await t.h.newWorld("readonly", { billing: "read_only" });
    const roSlug = await t.slugOf(ro.scope);
    const owner = await t.owner(ro.scope);
    const made = await t.seed(ro, {
      at: secondsAfter(-1),
      answers: adultAnswers(ro, "Readonly", "Person", "Note"),
    });
    expect((await call("list", owner, {}, roSlug)).status).toBe(200);
    expect((await call("delete", owner, { submissionId: made.id }, roSlug)).status).toBe(402);
    expect(await t.submissionCount(ro.scope)).toBe(1);

    const suspended = await t.h.newWorld("suspended");
    const susSlug = await t.slugOf(suspended.scope);
    const susOwner = await t.owner(suspended.scope);
    const kept = await t.seed(suspended, {
      at: secondsAfter(-1),
      answers: adultAnswers(suspended, "Suspended", "Person", "Note"),
    });
    await t.platform`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.scope.communityId}::uuid
    `;
    expect((await call("delete", susOwner, { submissionId: kept.id }, susSlug)).status).toBe(423);
    expect(await t.submissionCount(suspended.scope)).toBe(1);
  });

  it("audit rows hold ids only: no name, address, answer or restricted value", async () => {
    const all = await t.auditRows(w.scope.orgId);
    expect(all.length).toBeGreaterThan(0);
    const text = all.map((r) => r.text).join("\n");
    for (const value of [
      ...CHILD_VALUES,
      RESTRICTED_VALUE,
      ADULT_EMAIL,
      "Sentinel",
      "Alpha note",
    ]) {
      expect(text).not.toContain(value);
    }
  });

  // ---- the export ------------------------------------------------------------------------------

  it("pin 78: the export guards formulas and writes one ids-only audit row (the 5,000 cap is pinned in domain/csv.test.ts)", async () => {
    const world = await t.h.newWorld("export");
    const exportSlug = await t.slugOf(world.scope);
    const owner = await t.owner(world.scope);
    await t.seed(world, {
      at: secondsAfter(-1),
      answers: {
        [world.keys.name]: { first: "=SUM(1+1)", last: "Formula" },
        [world.keys.email]: "+formula@example.org",
        [world.keys.note]: "@cmd",
      },
    });
    const small = await call("export", owner, { formId: world.formId }, exportSlug);
    expect(small.status).toBe(200);
    const header = small.text.split("\n")[0]!;
    expect(header).toContain('"Reference"');
    expect(small.text).toContain(`"'=SUM(1+1)"`);
    expect(small.text).toContain(`"'+formula@example.org"`);
    expect(small.text).toContain(`"'@cmd"`);
    expect(small.text).not.toMatch(/(^|,)"[=+@-]/m);
    const audited = await t.auditRows(world.scope.orgId, "forms.submissions.exported");
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ actor_id: owner.userId, target_ids: [world.formId] });
    expect(audited[0]?.text).not.toContain("Formula");
  }, 300_000);

  // ---- Task 18: the adult attachment open -----------------------------------------------------

  describe("adult attachment open (Task 18)", () => {
    const OPEN = `${BASE}/attachment/open`;
    const DENIED_ACTION = "forms.permission.denied";
    const OPENED_ACTION = "forms.attachment.opened";
    const SENTINEL_FILE = "Sentinel-Attachment-Zebra.pdf";
    // The fake store's presigned address: the one value a test must never find in a log or row.
    const SIGNED_URL = "https://download.invalid/signed";

    let aw: World;
    let aslug: string;
    let astaff: Staff;
    let adultForm: FileForm;
    let restrictedForm: FileForm;
    let other: World;
    let otherSlug: string;
    let otherStaff: Staff;
    let adult: { id: string; reference: string; fieldKey: string };
    let restricted: { id: string; reference: string; fieldKey: string };
    let child: { id: string; reference: string; fieldKey: string };
    let noFile: { id: string; fieldKey: string };
    let restrictedBare: { id: string; fieldKey: string };
    let sibling: Scope;
    let sibSlug: string;
    let sibViewer: Session;

    const open = (
      session: Session | undefined,
      submissionId: string,
      fieldKey: string,
      community = aslug,
    ) => t.post(OPEN, { communitySlug: community, submissionId, fieldKey }, session?.accessToken);

    it("FU-attachment-503-order a wrong-host request with the files service absent gets the wrong-host 404, not the 503", async () => {
      const filesBefore = t.routes.adult.files;
      t.routes.adult.files = undefined;
      try {
        const wrongHost = await t.post(
          OPEN,
          { communitySlug: aslug, submissionId: adult.id, fieldKey: adult.fieldKey },
          astaff.admin.accessToken,
          AUTH_HOST,
        );
        expect(wrongHost.status).toBe(404);
        expect(wrongHost.text).toBe("");
        // The right host, signed in, learns the service is absent: the 503, with no link.
        const rightHost = await open(astaff.admin, adult.id, adult.fieldKey);
        expect(rightHost.status).toBe(503);
        expect(rightHost.text).toBe("");
      } finally {
        t.routes.adult.files = filesBefore;
      }
    });

    /** Synthetic JPEG bytes: the start-of-image marker, padded. */
    function jpegBytes(size = 2048): Uint8Array {
      const bytes = new Uint8Array(size).fill(0x20);
      bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
      return bytes;
    }

    /** Submits one file through the public route; returns the saved row's id and reference. */
    async function submitFile(
      world: World,
      form: FileForm,
      options: { child?: boolean; name?: string; contentType?: string; bytes?: Uint8Array } = {},
    ): Promise<{ id: string; reference: string; fieldKey: string }> {
      const bytes = options.bytes ?? pdfBytes();
      const up = await t.h.uploadFile(world.scope, form, bytes, {
        contentType: options.contentType ?? "application/pdf",
      });
      const body = t.h.fileBody(
        world.scope,
        form,
        up.token,
        options.child === true ? { under_18: true } : {},
        { [form.fileKey]: { upload: up.token, name: options.name ?? SENTINEL_FILE } },
      );
      const answer = await t.h.post(body);
      expect(answer.status).toBe(201);
      const reference = (JSON.parse(answer.text) as { reference: string }).reference;
      const saved = (await t.h.submissionRows(world.scope)).find((r) => r.reference === reference);
      expect(saved).toBeDefined();
      return { id: saved!.id, reference, fieldKey: form.fileKey };
    }

    /** A submission of the same form with no file answer: a field with no attachment. */
    async function submitWithoutFile(world: World, form: FileForm) {
      const answer = await t.h.post({
        community: world.scope.communityId,
        form: form.slug,
        version: form.version,
        token: newId(),
        turnstile_token: "synthetic-token",
        under_18: false,
        answers: { [form.nameKey]: { first: "Sentinel", last: "Gamma" } },
      });
      expect(answer.status).toBe(201);
      const reference = (JSON.parse(answer.text) as { reference: string }).reference;
      const saved = (await t.h.submissionRows(world.scope)).find((r) => r.reference === reference);
      return { id: saved!.id, fieldKey: form.fileKey };
    }

    async function addRestrictedFileForm(scope: Scope, title: string): Promise<FileForm> {
      const repo = forms.createFormsRepository({ sql: t.app as never, clock: t.h.clock });
      const nameKey = newId();
      const fileKey = newId();
      const created = await repo.createForm(scope, {
        actorUserId: newId(),
        title,
        definition: {
          confirmationMessage: "Thank you. We have received your message.",
          fields: [
            { key: nameKey, type: "name", label: "Your name", required: true, width: "full" },
            {
              key: fileKey,
              type: "file",
              label: "Restricted",
              required: false,
              width: "full",
              classification: "restricted",
            },
          ] as never,
        },
        settings: { saveContacts: false, confirmationFieldKey: null },
      });
      const published = await repo.publish(scope, {
        formId: created.id,
        expectedRowVersion: created.rowVersion,
      });
      return {
        slug: created.slug,
        formId: created.id,
        versionId: published.published?.id ?? "",
        version: published.published?.number ?? 1,
        nameKey,
        fileKey,
      };
    }

    async function auditFor(scope: Scope, action: string, actorId?: string) {
      const rows = await t.auditRows(scope.orgId, action);
      return actorId === undefined ? rows : rows.filter((r) => r.actor_id === actorId);
    }

    /** Whether the app role may insert audit rows, read from the catalogue (the revoke is checked). */
    async function auditInsertGranted(): Promise<boolean> {
      const rows = await t.direct<{ ok: boolean }[]>`
        select has_table_privilege('app', 'app.audit_events', 'INSERT') as ok
      `;
      return rows[0]!.ok;
    }

    /** A second community in the same organisation: its own id, nothing else shared with the first. */
    async function siblingCommunity(orgId: string): Promise<Scope> {
      const communityId = newId();
      await t.platform`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`sib-${communityId.slice(-12)}`}, 'au')
      `;
      // The plan was assigned before this community existed: it gets the organisation's keys now.
      await allocateNewCommunity(t.platform as never, {
        organisationId: orgId,
        communityId,
        now: CLOCK,
      });
      return { orgId, communityId };
    }

    async function fileIdOf(submissionId: string): Promise<string> {
      const rows = await t.direct<{ file_id: string }[]>`
        select file_id::text as file_id from app.form_submission_files
        where submission_id = ${submissionId}::uuid
      `;
      return rows[0]!.file_id;
    }

    function resetSpies(): void {
      t.h.store.calls.length = 0;
      t.log.length = 0;
      t.h.logs.length = 0;
      t.h.deferredLogs.length = 0;
      t.h.fileLogger.events.length = 0;
    }

    /** Every place a log, error, audit row or clear column could hold the sentinel or the URL. */
    async function sweep(scope: Scope): Promise<string[]> {
      const links = await t.direct<{ text: string }[]>`
        select to_jsonb(l)::text as text from app.form_submission_files l
        where l.org_id = ${scope.orgId}::uuid
      `;
      const audit = await t.auditRows(scope.orgId, "%");
      return [
        JSON.stringify(t.log),
        JSON.stringify(t.h.logs),
        JSON.stringify(t.h.deferredLogs),
        JSON.stringify(t.h.fileLogger.events),
        ...t.h.store.calls.map((c) => JSON.stringify(c)),
        ...t.h.store.objects.keys(),
        ...(await t.h.submissionRows(scope)).map((r) => r.text),
        ...links.map((r) => r.text),
        ...audit.map((r) => r.text),
      ];
    }

    beforeAll(async () => {
      aw = await t.h.newWorld("att");
      aslug = await t.slugOf(aw.scope);
      astaff = await staffFor(aw);
      other = await t.h.newWorld("attx");
      otherSlug = await t.slugOf(other.scope);
      otherStaff = await staffFor(other);
      adultForm = await t.h.addFileForm(aw.scope, "Attachment adult");
      restrictedForm = await addRestrictedFileForm(aw.scope, "Attachment restricted");
      adult = await submitFile(aw, adultForm);
      restricted = await submitFile(aw, restrictedForm);
      child = await submitFile(aw, adultForm, { child: true });
      const bare = await submitWithoutFile(aw, adultForm);
      noFile = { id: bare.id, fieldKey: bare.fieldKey };
      const restrictedNoFile = await submitWithoutFile(aw, restrictedForm);
      restrictedBare = { id: restrictedNoFile.id, fieldKey: restrictedForm.fileKey };
      sibling = await siblingCommunity(aw.scope.orgId);
      sibSlug = await t.slugOf(sibling);
      // The organisation's owner bootstraps once, so the sibling's viewer is granted by the first admin.
      sibViewer = await t.withRole(sibling, astaff.admin, "sibling-viewer", {
        permissions: ["enquiries.view"],
      });
    }, 300_000);

    // ---- the role, the restricted field and the child (pins 62, 63, 64) ---------------------

    it("FU-62 adult open needs enquiries.view: a caller without it gets 403, one denial row and no URL", async () => {
      resetSpies();
      const before = (await auditFor(aw.scope, DENIED_ACTION, astaff.none.userId)).length;
      const refused = await open(astaff.none, adult.id, adult.fieldKey);
      expect(refused.status).toBe(403);
      expect(refused.text).toBe("");
      expect((await auditFor(aw.scope, DENIED_ACTION, astaff.none.userId)).length).toBe(before + 1);
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-63 a restricted file field also needs people.restricted.read: enquiries.view alone gets 403 and a denial row", async () => {
      resetSpies();
      const before = (await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId)).length;
      const refused = await open(astaff.viewer, restricted.id, restricted.fieldKey);
      expect(refused.status).toBe(403);
      expect((await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId)).length).toBe(
        before + 1,
      );
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      const allowed = await open(astaff.restrictedReader, restricted.id, restricted.fieldKey);
      expect(allowed.status).toBe(200);
    });

    it("FU-64 a child's submission answers 404 with no URL, even for a holder of enquiries.view", async () => {
      resetSpies();
      const answer = await open(astaff.viewer, child.id, child.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-63 a restricted field with no file gets the same 403 as one with a file, and each writes one denial row", async () => {
      resetSpies();
      const before = (await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId)).length;
      const withFile = await open(astaff.viewer, restricted.id, restricted.fieldKey);
      const withoutFile = await open(astaff.viewer, restrictedBare.id, restrictedBare.fieldKey);
      expect(withFile.status).toBe(403);
      expect(withoutFile.status).toBe(403);
      expect(withoutFile.text).toBe(withFile.text);
      expect(withoutFile.headers.get("content-type")).toBe(withFile.headers.get("content-type"));
      expect((await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId)).length).toBe(
        before + 2,
      );
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      // A holder of the restricted read sees no refusal: the field has no file, so it is a 404.
      const reader = await open(
        astaff.restrictedReader,
        restrictedBare.id,
        restrictedBare.fieldKey,
      );
      expect(reader.status).toBe(404);
    });

    // ---- the audit row and the link (pins 65, 66) -------------------------------------------

    it("FU-65 one ids-only forms.attachment.opened row per open: submission and file ids, no name, no URL", async () => {
      resetSpies();
      const before = (await auditFor(aw.scope, OPENED_ACTION, astaff.restrictedReader.userId))
        .length;
      const viewerBefore = (await auditFor(aw.scope, OPENED_ACTION, astaff.viewer.userId)).length;
      const answer = await open(astaff.restrictedReader, adult.id, adult.fieldKey);
      expect(answer.status).toBe(200);
      const after = await auditFor(aw.scope, OPENED_ACTION, astaff.restrictedReader.userId);
      expect(after).toHaveLength(before + 1);
      expect((await auditFor(aw.scope, OPENED_ACTION, astaff.viewer.userId)).length).toBe(
        viewerBefore,
      );
      const row = after.at(-1)!;
      expect(row.target_ids).toEqual([adult.id, await fileIdOf(adult.id)]);
      expect(row.text).not.toContain(SENTINEL_FILE);
      expect(row.text).not.toContain(SIGNED_URL);
    });

    it("FU-65 a failing denial write answers 500 with no URL", async () => {
      resetSpies();
      await t.direct`revoke insert on app.audit_events from app`;
      try {
        expect(await auditInsertGranted()).toBe(false);
        // No enquiries.view: the refusal's own denial row is the write that fails.
        const answer = await open(astaff.none, adult.id, adult.fieldKey);
        expect(answer.status).toBe(500);
        expect(answer.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        await t.direct`grant insert on app.audit_events to app`;
      }
      expect(await auditInsertGranted()).toBe(true);
    });

    it("FU-65 a failing forms.attachment.opened write answers 500 with no URL and no store presign", async () => {
      resetSpies();
      await t.direct`revoke insert on app.audit_events from app`;
      try {
        expect(await auditInsertGranted()).toBe(false);
        const answer = await open(astaff.restrictedReader, adult.id, adult.fieldKey);
        expect(answer.status).toBe(500);
        expect(answer.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        await t.direct`grant insert on app.audit_events to app`;
      }
      expect(await auditInsertGranted()).toBe(true);
    });

    it("A25 enquiries/get returns an adult's file name, type and size as file, with no value, key or link", async () => {
      const got = await call("get", astaff.admin, { submissionId: adult.id }, aslug);
      expect(got.status).toBe(200);
      const parsed = enquiriesGetResponse.parse(JSON.parse(got.text));
      expect(parsed.view.kind).toBe("adult");
      const items = parsed.view.kind === "adult" ? parsed.view.items : [];
      const item = items.find((entry) => entry.kind === "answer" && entry.key === adult.fieldKey);
      expect(item).toMatchObject({
        kind: "answer",
        type: "file",
        state: "answered",
        file: { name: expect.any(String), type: "application/pdf", size: expect.any(Number) },
      });
      expect(item).not.toHaveProperty("value");
      expect(got.text).not.toContain(SIGNED_URL);
    });

    it("FU-66 the link lasts 300 seconds, is inline for a PDF, is named with the reference and the verified extension, and is no-store", async () => {
      resetSpies();
      const answer = await open(astaff.restrictedReader, adult.id, adult.fieldKey);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({
        url: SIGNED_URL,
        disposition: "inline",
        expires_in: 300,
      });
      const presigned = t.h.store.callsOf("presignGet");
      expect(presigned).toHaveLength(1);
      expect(presigned[0]?.args).toMatchObject({
        expiresSeconds: 300,
        disposition: "inline",
        contentType: "application/pdf",
        // The name's number is the field's place among the answerable questions (name is 1, file 2).
        filename: `${adult.reference}-2.pdf`,
        cacheControl: "no-store",
      });
      expect(JSON.stringify(presigned[0]?.args)).not.toContain("Zebra");
    });

    it("FU-66 a JPEG is inline with a .jpg name, and a CSV is attachment only", async () => {
      resetSpies();
      const photo = await submitFile(aw, adultForm, {
        name: "photo.jpg",
        contentType: "image/jpeg",
        bytes: jpegBytes(),
      });
      const sheet = await submitFile(aw, adultForm, {
        name: "sheet.csv",
        contentType: "text/csv",
        bytes: new TextEncoder().encode("Name,Value\nA,B\n"),
      });
      expect((await open(astaff.restrictedReader, photo.id, photo.fieldKey)).status).toBe(200);
      expect((await open(astaff.restrictedReader, sheet.id, sheet.fieldKey)).status).toBe(200);
      const [jpeg, csv] = t.h.store.callsOf("presignGet");
      expect(jpeg?.args).toMatchObject({
        disposition: "inline",
        contentType: "image/jpeg",
        filename: `${photo.reference}-2.jpg`,
      });
      expect(csv?.args).toMatchObject({
        disposition: "attachment",
        contentType: "text/csv",
        filename: `${sheet.reference}-2.csv`,
      });
    });

    // ---- tenancy and the released link (pins 68, 77) ----------------------------------------

    it("FU-68 a guessed id from another community is 404: the lookup is scoped to the community in its statement, and no URL is issued", async () => {
      resetSpies();
      expect(String(forms.ATTACHMENT_LOOKUP_SQL)).toContain(
        "s.community_id = current_setting('app.community_id')::uuid",
      );
      const answer = await open(otherStaff.viewer, adult.id, adult.fieldKey, otherSlug);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-68 a submission of another community in the same organisation answers the uniform 404, with no URL and no denial row", async () => {
      resetSpies();
      const orgBefore = (await t.auditRows(aw.scope.orgId, DENIED_ACTION)).length;
      // The caller holds enquiries.view in the sibling community; the id belongs to the first one.
      const control = await t.post(
        `${BASE}/summary`,
        { communitySlug: sibSlug },
        sibViewer.accessToken,
      );
      expect(control.status).toBe(200);
      const answer = await open(sibViewer, adult.id, adult.fieldKey, sibSlug);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await t.auditRows(aw.scope.orgId, DENIED_ACTION)).length).toBe(orgBefore);
    });

    it("FU-77 a link row with no live submission (released) gets no URL: 404, and no open row", async () => {
      resetSpies();
      const released = await submitFile(aw, adultForm);
      await t.direct`
        update app.form_submission_files set submission_id = null
        where submission_id = ${released.id}::uuid
      `;
      const before = (await auditFor(aw.scope, OPENED_ACTION)).length;
      const answer = await open(astaff.restrictedReader, released.id, released.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await auditFor(aw.scope, OPENED_ACTION)).length).toBe(before);
    });

    it("FU-77 a live link whose file is not ready is refused by the service: 404 and one denial row", async () => {
      resetSpies();
      const pending = await submitFile(aw, adultForm);
      const fileId = await fileIdOf(pending.id);
      await t.direct`update app.files set status = 'checked' where id = ${fileId}::uuid`;
      const before = (await auditFor(aw.scope, DENIED_ACTION, astaff.restrictedReader.userId))
        .length;
      // FU-A27-L5: a not-ready file writes no opened row, only the denial row.
      const openedBefore = (await auditFor(aw.scope, OPENED_ACTION, astaff.restrictedReader.userId))
        .length;
      const answer = await open(astaff.restrictedReader, pending.id, pending.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await auditFor(aw.scope, DENIED_ACTION, astaff.restrictedReader.userId)).length).toBe(
        before + 1,
      );
      expect((await auditFor(aw.scope, OPENED_ACTION, astaff.restrictedReader.userId)).length).toBe(
        openedBefore,
      );
      await t.direct`update app.files set status = 'ready' where id = ${fileId}::uuid`;
    });

    // ---- the sentinel sweep (pin 67) ---------------------------------------------------------

    it("FU-67 the sentinel file name and the signed URL are in no log, error body, audit row, clear column or store key", async () => {
      resetSpies();
      const answer = await open(astaff.restrictedReader, adult.id, adult.fieldKey);
      expect(answer.status).toBe(200);
      expect(answer.text).toContain(SIGNED_URL);
      const refusal = await open(astaff.viewer, restricted.id, restricted.fieldKey);
      const childRefusal = await open(astaff.viewer, child.id, child.fieldKey);
      for (const text of [refusal.text, childRefusal.text]) {
        expect(text).not.toContain(SENTINEL_FILE);
        expect(text).not.toContain(SIGNED_URL);
      }
      for (const text of await sweep(aw.scope)) {
        expect(text).not.toContain(SENTINEL_FILE);
        expect(text).not.toContain(SIGNED_URL);
      }
    });

    // ---- A22: the denial rows of the adult route ---------------------------------------------

    it("FU-a22 a child's 404 writes exactly one denial row, with the submission id only (no name, URL or value)", async () => {
      resetSpies();
      const before = (await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId)).length;
      const answer = await open(astaff.viewer, child.id, child.fieldKey);
      expect(answer.status).toBe(404);
      const after = await auditFor(aw.scope, DENIED_ACTION, astaff.viewer.userId);
      expect(after).toHaveLength(before + 1);
      const row = after.at(-1)!;
      expect(row.target_ids).toEqual([child.id]);
      expect(row.text).not.toContain(SENTINEL_FILE);
      expect(row.text).not.toContain(SIGNED_URL);
    });

    it("FU-a22 an unknown id, a field with no attachment and another community's id write no row", async () => {
      resetSpies();
      const ownBefore = (await auditFor(aw.scope, DENIED_ACTION)).length;
      const otherBefore = (await auditFor(other.scope, DENIED_ACTION)).length;
      await open(astaff.viewer, newId(), adult.fieldKey);
      await open(astaff.viewer, noFile.id, noFile.fieldKey);
      await open(otherStaff.viewer, adult.id, adult.fieldKey, otherSlug);
      expect((await auditFor(aw.scope, DENIED_ACTION)).length).toBe(ownBefore);
      expect((await auditFor(other.scope, DENIED_ACTION)).length).toBe(otherBefore);
    });

    it("FU-a22 the four 404 answers are byte-identical: child, unknown, no attachment, another community", async () => {
      resetSpies();
      const answers = [
        await open(astaff.viewer, child.id, child.fieldKey),
        await open(astaff.viewer, newId(), adult.fieldKey),
        await open(astaff.viewer, noFile.id, noFile.fieldKey),
        await open(otherStaff.viewer, adult.id, adult.fieldKey, otherSlug),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(404);
      }
      expect(new Set(answers.map((a) => a.text)).size).toBe(1);
      expect(new Set(answers.map((a) => a.headers.get("content-type"))).size).toBe(1);
    });
  });
});
