import { randomBytes } from "node:crypto";

import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { fileKey, uploadKey } from "@community-hub/files";
import { createSubmissionsRepository } from "@community-hub/forms";
import { createLogger } from "@community-hub/observability";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assertCommunityWritable } from "./billing-guard.js";
import { createFormFilesFor } from "./forms-files-port.js";
import { runRetention, type RetentionDeps } from "./retention-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
} from "./test-support/enquiries-harness.js";
import { pdfBytes, type Scope, type World } from "./test-support/forms-public-harness.js";

// Task 3 of the automatic deletion plan: the pass over real Postgres through the roles, with a fake
// store. Everything here is synthetic.

const PORT = 18813;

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

const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
const HIDDEN_DUE = "now() - interval '721 hours'";
const HIDDEN_NOT_YET = "now() - interval '719 hours'";
const YEARS_DUE = "now() - interval '24 months' - interval '1 hour'";
const YEARS_NOT_YET = "now() - interval '24 months' + interval '1 hour'";

type Line = Record<string, unknown>;

describe("the retention pass", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: RetentionDeps["checkout"];
  let logged: Line[];
  const emails: Buffer[] = [];

  const logger = createLogger({ write: (line) => logged.push(JSON.parse(line) as Line) });

  function deps(overrides: Partial<RetentionDeps> = {}): RetentionDeps {
    return {
      checkout,
      now: () => new Date(),
      files: (sql) => t.h.deps.files!(sql as never),
      releaseFiles: (sql) =>
        createFormFilesFor(sql as never, t.h.deps.files!(sql as never), { now: () => new Date() }),
      log: (message, fields) => logger.info(message, fields),
      ...overrides,
    };
  }

  const pass = (overrides: Partial<RetentionDeps> = {}, stopping?: () => boolean) =>
    runRetention(deps(overrides), stopping);

  const failures = () => logged.filter((line) => String(line.message).endsWith("_failed"));

  async function world(label: string, options: Parameters<typeof t.h.newWorld>[1] = {}) {
    return t.h.newWorld(label, options);
  }

  async function setTime(table: string, id: string, column: string, when: string) {
    await t.direct.begin(async (tx) => {
      await tx.unsafe(`alter table app.${table} disable trigger user`);
      await tx.unsafe(`update app.${table} set ${column} = ${when} where id = '${id}'`);
      await tx.unsafe(`alter table app.${table} enable trigger user`);
    });
  }

  async function adult(scope: Scope, hidden: string | null = null): Promise<string> {
    const id = newId();
    await t.direct`
      insert into app.persons
        (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
        'Synthetic', 'Adult')
    `;
    if (hidden !== null) {
      await setTime("persons", id, "deleted_at", hidden);
    }
    return id;
  }

  async function household(scope: Scope, hidden: string): Promise<string> {
    const id = newId();
    await t.direct`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
    await setTime("households", id, "deleted_at", hidden);
    return id;
  }

  async function lifeEvent(scope: Scope, hidden: string): Promise<string> {
    const personId = await adult(scope);
    const id = newId();
    await t.direct`
      insert into app.life_events (id, org_id, community_id, person_id, event_type, event_date)
      values (${id}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${BLOB}, ${BLOB})
    `;
    await setTime("life_events", id, "deleted_at", hidden);
    return id;
  }

  /** An enquiry to the world's form, through the real save. */
  async function enquiry(made: World, submittedAt: string | null): Promise<string> {
    const { id } = await t.seed(made, {
      answers: { [made.keys.name]: { first: "Synthetic", last: "Enquirer" } },
    });
    if (submittedAt !== null) {
      await setTime("form_submissions", id, "submitted_at", submittedAt);
    }
    return id;
  }

  /** Gives a submission one claimed, ready file, with both its objects in the store. */
  async function attach(
    made: World,
    form: { formId: string; versionId: string; fileKey: string },
    submissionId: string,
  ) {
    const { scope } = made;
    const fileId = newId();
    await t.direct`
      insert into app.files
        (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
         created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf',
        2048, 'ready', ${fileKey(scope, fileId)}, null, now(), now())
    `;
    await t.direct`
      insert into app.form_submission_files
        (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
         created_at, expires_at, claimed_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${form.formId}, ${form.versionId},
        ${form.fileKey}, ${fileId}, ${submissionId}, now(), now() + interval '1 day', now())
    `;
    t.h.store.put(fileKey(scope, fileId), pdfBytes());
    t.h.store.put(uploadKey(scope, fileId), pdfBytes());
    return fileId;
  }

  /** A world with a form that takes a file, and an enquiry to it holding one. */
  async function enquiryWithFile(made: World, submittedAt: string | null) {
    const form = await t.h.addFileForm(made.scope, `Files ${newId().slice(-8)}`);
    const submissionId = await enquiry({ ...made, formId: form.formId }, submittedAt);
    const fileId = await attach(made, form, submissionId);
    return { submissionId, fileId };
  }

  async function supportRequest(scope: Scope, closed: string): Promise<string> {
    const id = newId();
    const tag = [...id.replaceAll("-", "").slice(-12)]
      .map((c) => "0123456789ABCDEF"[Number.parseInt(c, 16)])
      .join("");
    await t.direct`
      insert into app.support_requests
        (org_id, community_id, id, reference, created_by_user_id, category, status, subject,
         created_at, updated_at, closed_at)
      values (${scope.orgId}, ${scope.communityId}, ${id},
        ${`SR-${tag.slice(0, 4)}-${tag.slice(4, 8)}-${tag.slice(8, 12)}`}, ${newId()}, 'question',
        'closed', ${BLOB}, ${t.direct.unsafe(closed)}, ${t.direct.unsafe(closed)},
        ${t.direct.unsafe(closed)})
    `;
    return id;
  }

  async function certificate(scope: Scope, updatedAt: string): Promise<string> {
    const id = newId();
    const contact = await adult(scope);
    const reference = `REQ-${id.replaceAll("-", "").slice(-6).toUpperCase()}`;
    await t.direct`
      insert into app.certificate_requests
        (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type,
         details, delivery_method, status, estimated_days, file_id, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${reference}, ${contact},
        ${newId()}, false, 'Baptismal Certificate', ${BLOB}, 'EMAIL', 'CANCELLED', 5, null,
        ${t.direct.unsafe(updatedAt)}, ${t.direct.unsafe(updatedAt)})
    `;
    return id;
  }

  /** One of each kind past its time, and one of each not yet. */
  async function everyKind(made: World) {
    const { scope } = made;
    return {
      due: {
        persons: await adult(scope, HIDDEN_DUE),
        households: await household(scope, HIDDEN_DUE),
        life_events: await lifeEvent(scope, HIDDEN_DUE),
        form_submissions: await enquiry(made, YEARS_DUE),
        support_requests: await supportRequest(scope, YEARS_DUE),
        certificate_requests: await certificate(scope, YEARS_DUE),
      },
      kept: {
        persons: await adult(scope, HIDDEN_NOT_YET),
        households: await household(scope, HIDDEN_NOT_YET),
        life_events: await lifeEvent(scope, HIDDEN_NOT_YET),
        form_submissions: await enquiry(made, YEARS_NOT_YET),
        support_requests: await supportRequest(scope, YEARS_NOT_YET),
        certificate_requests: await certificate(scope, YEARS_NOT_YET),
      },
    };
  }

  async function held(table: string, ids: readonly string[]): Promise<number> {
    const rows = await t.direct.unsafe<{ n: number }[]>(
      `select count(*)::int as n from app.${table} where id = any($1::uuid[])`,
      [[...ids]],
    );
    return rows[0]!.n;
  }

  async function expectGoneAndKept(made: Awaited<ReturnType<typeof everyKind>>) {
    for (const [table, id] of Object.entries(made.due)) {
      expect(await held(table, [id]), `due ${table}`).toBe(0);
    }
    for (const [table, id] of Object.entries(made.kept)) {
      expect(await held(table, [id]), `kept ${table}`).toBe(1);
    }
  }

  // The six things of the Deleted lists (ADR 0056), with what goes with each.

  const ITEM_TABLES = ["notices", "bulletins", "events", "records", "volunteers", "forms"] as const;
  type ItemTable = (typeof ITEM_TABLES)[number];
  const PURGE_ACTIONS: Record<ItemTable, string> = {
    notices: "engagement.notice.purged",
    bulletins: "engagement.bulletin.purged",
    events: "engagement.event.purged",
    records: "records.record.purged",
    volunteers: "volunteers.volunteer.purged",
    forms: "forms.form.purged",
  };

  /** A ready file of `purpose`, with its object in the store. */
  async function storedFile(scope: Scope, purpose: string, contentType: string): Promise<string> {
    const id = newId();
    await t.direct`
      insert into app.files
        (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
         created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${purpose}, ${contentType}, 2048,
        'ready', ${fileKey(scope, id)}, ${newId()}, now(), now())
    `;
    t.h.store.put(fileKey(scope, id), pdfBytes());
    return id;
  }

  /** Deleted `ago`: only the migrator can write a time that is not now. */
  async function deletedAgo(table: ItemTable, id: string, ago: string): Promise<void> {
    await t.direct.begin(async (tx) => {
      await tx.unsafe(`alter table app.${table} disable trigger user`);
      await tx.unsafe(
        `update app.${table} set deleted_at = now() - interval '${ago}', deleted_by = '${newId()}' where id = '${id}'`,
      );
      await tx.unsafe(`alter table app.${table} enable trigger user`);
    });
  }

  type Items = { ids: Record<ItemTable, string>; files: string[]; person: string };

  /** One of each of the six, deleted `ago`, or live when `ago` is null. */
  async function sixItems(made: World, ago: string | null): Promise<Items> {
    const { scope } = made;
    const { orgId: o, communityId: c } = scope;
    const ids = Object.fromEntries(ITEM_TABLES.map((table) => [table, newId()])) as Items["ids"];
    const files: string[] = [];
    const file = async (purpose: string, contentType = "application/pdf") => {
      const id = await storedFile(scope, purpose, contentType);
      files.push(id);
      return id;
    };
    const person = await adult(scope);
    await t.direct`
      insert into app.notices (org_id, community_id, id, title, body_html, category, priority,
        publish_date, is_active, approval_status, author_user_id, created_at, updated_at)
      values (${o}, ${c}, ${ids.notices}, 'Synthetic', '<p>x</p>', 'general', 'low', current_date,
        true, 'pending', ${newId()}, now(), now())
    `;
    await t.direct`
      insert into app.bulletins (org_id, community_id, id, title, kind, file_id, status,
        publish_date, author_user_id, created_at, updated_at)
      values (${o}, ${c}, ${ids.bulletins}, 'Synthetic', 'pdf', ${await file("bulletin_pdf")},
        'draft', current_date, ${newId()}, now(), now())
    `;
    await t.direct`
      insert into app.events (org_id, community_id, id, title, status, author_user_id,
        created_at, updated_at)
      values (${o}, ${c}, ${ids.events}, 'Synthetic', 'draft', ${newId()}, now(), now())
    `;
    await t.direct`
      insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source,
        created_at)
      values (${o}, ${c}, ${newId()}, ${ids.events}, ${person}, 'attending', 'public', now())
    `;
    await t.direct`
      insert into app.event_pictures (org_id, community_id, id, event_id, role, position, file_id,
        created_at)
      values (${o}, ${c}, ${newId()}, ${ids.events}, 'gallery', 1,
        ${await file("event_picture", "image/jpeg")}, now())
    `;
    await t.direct`
      insert into app.records (org_id, community_id, id, version, title, due_date,
        notify_before_days, auto_renewal, created_by, created_at, updated_at)
      values (${o}, ${c}, ${ids.records}, 1, 'Synthetic', current_date + 400, 7, false, ${newId()},
        now(), now())
    `;
    await t.direct`
      insert into app.record_documents (org_id, community_id, id, record_id, file_id, name,
        created_by, created_at)
      values (${o}, ${c}, ${newId()}, ${ids.records}, ${await file("record_document")}, ${BLOB},
        ${newId()}, now())
    `;
    await t.direct`
      insert into app.volunteers (org_id, community_id, id, version, person_id, role_title,
        ministry_areas, works_with_children, status, created_by, created_at, updated_at)
      values (${o}, ${c}, ${ids.volunteers}, 1, ${person}, ${BLOB}, array['other'], false,
        'pending_review', ${newId()}, now(), now())
    `;
    await t.direct`
      insert into app.volunteer_checks (org_id, community_id, id, volunteer_id, kind,
        checked_person, result, checked_on, recorded_by, created_at)
      values (${o}, ${c}, ${newId()}, ${ids.volunteers}, 'police', ${BLOB}, 'cleared',
        current_date, ${newId()}, now())
    `;
    await t.direct`
      insert into app.volunteer_documents (org_id, community_id, id, volunteer_id, file_id, name,
        created_by, created_at)
      values (${o}, ${c}, ${newId()}, ${ids.volunteers}, ${await file("volunteer_document")},
        ${BLOB}, ${newId()}, now())
    `;
    const form = await t.h.addFileForm(scope, `Deleted ${newId().slice(-8)}`);
    const submissionId = await enquiry({ ...made, formId: form.formId }, null);
    files.push(await attach(made, form, submissionId));
    ids.forms = form.formId;
    if (ago !== null) {
      for (const table of ITEM_TABLES) {
        await deletedAgo(table, ids[table], ago);
      }
    }
    return { ids, files, person };
  }

  const DUE_AGO = "720 hours 1 second";
  const YOUNG_AGO = "719 hours 59 minutes";

  async function expectPurged(scope: Scope, items: Items, except: readonly ItemTable[] = []) {
    for (const table of ITEM_TABLES) {
      expect(await held(table, [items.ids[table]]), table).toBe(except.includes(table) ? 1 : 0);
    }
    if (except.length === 0) {
      expect(await held("files", items.files)).toBe(0);
      for (const fileId of items.files) {
        expect(liveKeys(scope, fileId)).toEqual([]);
      }
    }
    expect(await held("persons", [items.person])).toBe(1);
  }

  async function expectKept(scope: Scope, items: Items) {
    for (const table of ITEM_TABLES) {
      expect(await held(table, [items.ids[table]]), table).toBe(1);
    }
    expect(await held("files", items.files)).toBe(items.files.length);
    for (const fileId of items.files) {
      expect(liveKeys(scope, fileId).length).toBeGreaterThan(0);
    }
  }

  /** The ids each purge action named, in this community's organisation. */
  async function purgeRows(scope: Scope, table: ItemTable) {
    return t.direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
      select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
      where org_id = ${scope.orgId} and action = ${PURGE_ACTIONS[table]}
    `;
  }

  const liveKeys = (scope: Scope, fileId: string) =>
    [uploadKey(scope, fileId), fileKey(scope, fileId)].filter((key) => t.h.store.objects.has(key));

  beforeAll(async () => {
    logged = [];
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
  }, 300_000);

  // What other files of this database left past its time goes first, so the counts below are ours.
  beforeEach(async () => {
    await pass();
    await pass();
    t.h.store.failOn.clear();
    logged = [];
  });

  afterAll(async () => {
    if (emails.length > 0) {
      await t.direct`delete from identity.otp_challenges where email_bidx in ${t.direct(emails)}`;
    }
    await t?.stop();
  });

  it("deletes every kind past its time in every community, and logs the counts once", async () => {
    const one = await world("ret-one");
    const two = await world("ret-two");
    const a = await everyKind(one);
    const b = await everyKind(two);
    const { fileId } = await enquiryWithFile(one, YEARS_DUE);
    const email = randomBytes(32);
    emails.push(email);
    await t.direct`
      insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at)
      values (${newId()}, ${email}, ${randomBytes(32)}, 0, now() - interval '31 days')
    `;
    await t.direct`
      insert into app.newsletter_sign_ups
        (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
         wording_version, created_at)
      values (${one.scope.orgId}, ${one.scope.communityId}, ${newId()}, ${BLOB}, ${BLOB}, ${BLOB},
        ${BLOB}, ${Buffer.from(newId())}, 1, now() - interval '8 days')
    `;

    await pass({ pageSize: 1 });

    await expectGoneAndKept(a);
    await expectGoneAndKept(b);
    expect(liveKeys(one.scope, fileId)).toEqual([]);
    expect(await held("files", [fileId])).toBe(0);
    expect(logged).toEqual([
      {
        level: "info",
        message: "retention_pass",
        contacts: 2,
        families: 2,
        lifeEvents: 2,
        enquiries: 3,
        supportRequests: 2,
        certificateRequests: 2,
        releasedFiles: 1,
        sweptFiles: 0,
        invitationEmails: 0,
        signInCodes: 1,
        emailChanges: 0,
        broadcastRecipients: 0,
        newsletterSignUps: 1,
        pushRows: 0,
        notices: 0,
        bulletins: 0,
        events: 0,
        records: 0,
        volunteers: 0,
        forms: 0,
      },
    ]);

    logged = [];
    await pass();
    expect(logged).toEqual([]);
  });

  it("works in a suspended community, a read-only one and one without the module", async () => {
    const suspended = await world("ret-susp");
    const readOnly = await world("ret-ro", { billing: "read_only" });
    const bare = await world("ret-bare", { entitled: false, directory: false });
    await t.direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.scope.communityId}
    `;
    const writable = (scope: Scope) =>
      assertCommunityWritable({ checkout, now: () => new Date() }, scope);
    await expect(writable(suspended.scope)).rejects.toThrow("suspended");
    await expect(writable(readOnly.scope)).rejects.toThrow();
    const made = [await everyKind(suspended), await everyKind(readOnly), await everyKind(bare)];

    await pass();

    for (const one of made) {
      await expectGoneAndKept(one);
    }
    expect(failures()).toEqual([]);
  });

  it("deletes what has been in a Deleted list for 720 hours, with what goes with it", async () => {
    const made = await world("ret-lists");
    const due = await sixItems(made, DUE_AGO);
    const young = await sixItems(made, YOUNG_AGO);
    const live = await sixItems(made, null);

    await pass();

    await expectPurged(made.scope, due);
    await expectKept(made.scope, young);
    await expectKept(made.scope, live);
    for (const table of ITEM_TABLES) {
      expect([...(await purgeRows(made.scope, table))], table).toEqual([
        { actor_kind: "system", actor_id: null, target_ids: [due.ids[table]] },
      ]);
    }
    expect(logged).toMatchObject([
      {
        message: "retention_pass",
        notices: 1,
        bulletins: 1,
        events: 1,
        records: 1,
        volunteers: 1,
        forms: 1,
        enquiries: 1,
      },
    ]);
    expect(failures()).toEqual([]);
  });

  it("cleans the Deleted lists of a suspended community, a read-only one and one without the module", async () => {
    const suspended = await world("ret-lsusp");
    const readOnly = await world("ret-lro", { billing: "read_only" });
    const bare = await world("ret-lbare", { directory: false });
    await t.direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.scope.communityId}
    `;
    const made = [];
    for (const one of [suspended, readOnly, bare]) {
      made.push([one.scope, await sixItems(one, DUE_AGO)] as const);
    }

    await pass();

    for (const [scope, items] of made) {
      await expectPurged(scope, items);
    }
    expect(failures()).toEqual([]);
  });

  it("takes an old enquiry of a deleted form, and keeps a young one and the form", async () => {
    const made = await world("ret-delform");
    const old = await enquiryWithFile(made, YEARS_DUE);
    const [row] = await t.direct<{ form_id: string }[]>`
      select form_id::text as form_id from app.form_submissions where id = ${old.submissionId}
    `;
    const young = await enquiry({ ...made, formId: row!.form_id }, YEARS_NOT_YET);
    await deletedAgo("forms", row!.form_id, "1 hour");

    await pass();

    expect(await held("form_submissions", [old.submissionId])).toBe(0);
    expect(await held("files", [old.fileId])).toBe(0);
    expect(liveKeys(made.scope, old.fileId)).toEqual([]);
    expect(await held("form_submissions", [young])).toBe(1);
    expect(await held("forms", [row!.form_id])).toBe(1);
    expect(failures()).toEqual([]);
  });

  it("ends well when the contact and their deleted volunteer are due in one pass", async () => {
    const made = await world("ret-order");
    const items = await sixItems(made, DUE_AGO);
    await t.direct`delete from app.event_rsvps where person_id = ${items.person}`;
    await setTime("persons", items.person, "deleted_at", HIDDEN_DUE);

    await pass();

    expect(await held("persons", [items.person])).toBe(0);
    expect(await held("volunteers", [items.ids.volunteers])).toBe(0);
    expect(await held("files", items.files)).toBe(0);
    expect(failures()).toEqual([]);
  });

  it("goes on past a Deleted list that fails, and takes it at the next pass", async () => {
    const made = await world("ret-lfail");
    const due = await sixItems(made, DUE_AGO);
    const [document] = await t.direct<{ file_id: string }[]>`
      select file_id::text as file_id from app.record_documents where record_id = ${due.ids.records}
    `;
    // The record's file cannot be discarded this time.
    await pass({
      files: (sql) => {
        const service = t.h.deps.files!(sql as never);
        return {
          ...service,
          discard: async (tx, scope, fileId) => {
            if (fileId === document!.file_id) {
              throw new TypeError("synthetic");
            }
            await service.discard(tx, scope, fileId);
          },
        };
      },
    });

    await expectPurged(made.scope, due, ["records"]);
    expect(failures()).toEqual([
      { level: "info", message: "retention_records_failed", errorClass: "TypeError" },
    ]);

    await pass();
    await expectPurged(made.scope, due);
  });

  it("takes each item once when two copies of the service run at once", async () => {
    const made = await world("ret-ltwice");
    const items = [];
    for (let i = 0; i < 3; i += 1) {
      items.push(await sixItems(made, DUE_AGO));
    }

    await Promise.all([pass(), pass()]);

    for (const one of items) {
      await expectPurged(made.scope, one);
    }
    for (const table of ITEM_TABLES) {
      const named = (await purgeRows(made.scope, table)).flatMap((row) => row.target_ids);
      expect(named.sort(), table).toEqual(items.map((one) => one.ids[table]).sort());
    }
    expect(failures()).toEqual([]);
  });

  it("removes the enquiry attachments of an erased contact", async () => {
    const made = await world("ret-erased");
    const contact = await adult(made.scope);
    const { submissionId, fileId } = await enquiryWithFile(made, null);
    const repo = createSubmissionsRepository({
      sql: t.app as never,
      clock: { now: () => new Date() },
    });
    expect(await repo.linkContact(made.scope, submissionId, contact)).toBe(true);
    await setTime("persons", contact, "deleted_at", HIDDEN_DUE);
    expect(liveKeys(made.scope, fileId)).toHaveLength(2);

    await pass();

    expect(await held("persons", [contact])).toBe(0);
    expect(liveKeys(made.scope, fileId)).toEqual([]);
    expect(await held("files", [fileId])).toBe(0);
    expect(failures()).toEqual([]);
  });

  it("tries a file's object again at the next pass, when nothing else is due there", async () => {
    const made = await world("ret-retry");
    const { submissionId, fileId } = await enquiryWithFile(made, YEARS_DUE);
    t.h.store.failOn.add("delete");

    await pass();

    expect(await held("form_submissions", [submissionId])).toBe(0);
    expect(await held("files", [fileId])).toBe(1);
    expect(liveKeys(made.scope, fileId)).toHaveLength(2);

    t.h.store.failOn.clear();
    await pass();

    expect(await held("files", [fileId])).toBe(0);
    expect(liveKeys(made.scope, fileId)).toEqual([]);
  });

  it("goes on past a kind that fails, and past a community that fails", async () => {
    const one = await world("ret-fail-one");
    const two = await world("ret-fail-two");
    const a = await everyKind(one);
    const b = await everyKind(two);
    // No files service: an enquiry with a file cannot be deleted, so only that kind fails, there.
    const stuck = await enquiryWithFile(one, YEARS_DUE);

    await pass({ files: undefined, releaseFiles: undefined });

    expect(await held("form_submissions", [stuck.submissionId, a.due.form_submissions])).toBe(2);
    expect(await held("files", [stuck.fileId])).toBe(1);
    expect(liveKeys(one.scope, stuck.fileId)).toHaveLength(2);
    for (const table of [
      "persons",
      "households",
      "life_events",
      "support_requests",
      "certificate_requests",
    ] as const) {
      expect(await held(table, [a.due[table]]), table).toBe(0);
    }
    await expectGoneAndKept(b);
    expect(failures()).toEqual([
      { level: "info", message: "retention_enquiries_failed", errorClass: "Error" },
    ]);

    // The row does not stay in the way once there is a files service again.
    await pass();
    await expectGoneAndKept(a);
    expect(await held("form_submissions", [stuck.submissionId])).toBe(0);
  });

  it("writes one audit row for each record when two passes run at once", async () => {
    const made = await world("ret-twice");
    const ids: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      ids.push(await supportRequest(made.scope, YEARS_DUE));
    }
    await Promise.all([pass(), pass()]);

    expect(await held("support_requests", ids)).toBe(0);
    const rows = await t.direct<{ target_ids: string[] }[]>`
      select target_ids::text[] as target_ids from app.audit_events
      where org_id = ${made.scope.orgId} and action = 'support.request.purged'
    `;
    expect(rows.flatMap((row) => row.target_ids).sort()).toEqual([...ids].sort());
    expect(failures()).toEqual([]);
  });

  it("takes 500 of a kind from a community in a pass, and leaves the rest", async () => {
    const made = await world("ret-cap");
    const ids: string[] = [];
    for (let i = 0; i < 501; i += 1) {
      ids.push(await supportRequest(made.scope, YEARS_DUE));
    }
    await pass();
    expect(await held("support_requests", ids)).toBe(1);
    await pass();
    expect(await held("support_requests", ids)).toBe(0);
  });

  it("stops between batches", async () => {
    const made = await world("ret-stop");
    const ids: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      ids.push(await supportRequest(made.scope, YEARS_DUE));
    }
    // Says stop once the first batch of these has been committed.
    let stop = false;
    await pass(
      {
        checkout: (async (role: "app", run: (sql: unknown) => Promise<unknown>) => {
          const answer = await checkout(role, run);
          stop ||= (await held("support_requests", ids)) < 60;
          return answer;
        }) as RetentionDeps["checkout"],
      },
      () => stop,
    );
    expect(await held("support_requests", ids)).toBe(10);
    expect(logged).toMatchObject([{ message: "retention_pass", supportRequests: 50 }]);
  });
});
