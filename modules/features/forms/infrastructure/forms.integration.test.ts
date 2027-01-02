import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import { validateDefinition, validateSettings } from "../domain/definition.js";
import { FormsError } from "../domain/error.js";
import { definition, field } from "../domain/fixtures.js";
import {
  KEYS,
  SETTINGS,
  adultInput,
  childInput,
  connect,
  createFakeSealer,
  makeScope,
  manualClock,
  publishedForm,
  sampleDefinition,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import {
  EVENT_RSVP_DEFINITION,
  EVENT_RSVP_FIELD_KEYS,
  EVENT_RSVP_SETTINGS,
  countSystemSubmissionsIn,
  createFormsRepository,
  ensureSystemFormIn,
  findActiveFormIn,
  listPublishedFormsIn,
  remapKeys,
} from "./forms.js";
import { createFormFiles } from "./form-files.js";
import { createOriginsRepository } from "./origins.js";
import { createRecipientsRepository } from "./recipients.js";
import type { FormFilesPort } from "./ports.js";
import { createSubmissionsRepository } from "./submissions.js";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

const NOW = new Date("2026-12-15T09:00:00Z");
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
let scope: Scope;
const clock = manualClock(NOW);
const forms = () => createFormsRepository({ sql: app, clock });

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
  scope = await makeScope(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const outcome = await promise.then(
    () => "no error",
    (error: unknown) => (error instanceof FormsError ? error.code : `other: ${String(error)}`),
  );
  expect(outcome).toBe(code);
}

describe("forms repository", () => {
  it("creates a draft form with a slug from the title and one draft version", async () => {
    const created = await forms().createForm(scope, {
      actorUserId: ACTOR,
      title: "Parish Contact Form",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(created.status).toBe("draft");
    expect(created.slug).toBe("parish-contact-form");
    expect(created.draft?.number).toBe(1);
    expect(created.published).toBeNull();
    const again = await forms().createForm(scope, {
      actorUserId: ACTOR,
      title: "Parish Contact Form",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(again.slug).toBe("parish-contact-form-2");
  });

  it("refuses a stale save with stale and an invalid definition with its code", async () => {
    const created = await forms().createForm(scope, {
      actorUserId: ACTOR,
      title: "Stale check",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    const saved = await forms().saveDraft(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
      title: "Stale check",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(saved.rowVersion).toBe(created.rowVersion + 1);
    await expectCode(
      forms().saveDraft(scope, {
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: "Stale check",
        definition: sampleDefinition(),
        settings: SETTINGS,
      }),
      "stale",
    );
    await expectCode(
      forms().saveDraft(scope, {
        formId: created.id,
        expectedRowVersion: saved.rowVersion,
        title: "Stale check",
        definition: definition([field("date", 9)]),
        settings: {},
      }),
      "date_kind_required",
    );
  });

  it("pin 82: saving never changes the Active switch", async () => {
    const made = await publishedForm(forms(), scope, "Switch stays", ACTOR);
    const active = await forms().getForm(scope, made.formId);
    expect(active.status).toBe("active");
    const off = await forms().setStatus(scope, { formId: made.formId, action: "deactivate" });
    expect(off.status).toBe("inactive");
    const saved = await forms().saveDraft(scope, {
      formId: made.formId,
      expectedRowVersion: off.rowVersion,
      title: "Switch stays",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(saved.status).toBe("inactive");
    const second = await forms().saveDraft(scope, {
      formId: made.formId,
      expectedRowVersion: saved.rowVersion,
      title: "Switch stays",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(second.status).toBe("inactive");
    const on = await forms().setStatus(scope, { formId: made.formId, action: "activate" });
    expect(on.status).toBe("active");
    const savedActive = await forms().saveDraft(scope, {
      formId: made.formId,
      expectedRowVersion: on.rowVersion,
      title: "Switch stays",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(savedActive.status).toBe("active");
  });

  it("pin 83: one published and one draft version; publish retires the previous", async () => {
    const created = await forms().createForm(scope, {
      actorUserId: ACTOR,
      title: "Versions",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    const first = await forms().publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    expect(first.published?.number).toBe(1);
    expect(first.draft).toBeNull();
    const draft = await forms().saveDraft(scope, {
      formId: created.id,
      expectedRowVersion: first.rowVersion,
      title: "Versions",
      definition: definition([field("name", 1), field("email", 2, { mapping: "email" })]),
      settings: { saveContacts: true, confirmationFieldKey: KEYS.email },
    });
    expect(draft.draft?.number).toBe(2);
    expect(draft.published?.number).toBe(1);
    const second = await forms().publish(scope, {
      formId: created.id,
      expectedRowVersion: draft.rowVersion,
    });
    expect(second.published?.number).toBe(2);
    const states = await direct<{ number: number; state: string }[]>`
      select number, state from app.form_versions
      where org_id = ${scope.orgId}::uuid and form_id = ${created.id}::uuid order by number
    `;
    expect(states.map((row) => `${row.number}:${row.state}`)).toEqual(["1:retired", "2:published"]);
    // The partial unique index refuses a second draft or second published version.
    await expect(
      direct`
        insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
        select org_id, community_id, ${randomUUID()}::uuid, form_id, 9, 'published', definition, settings, created_at
        from app.form_versions where org_id = ${scope.orgId}::uuid and form_id = ${created.id}::uuid and number = 2
      `,
    ).rejects.toThrow();
  });

  it("pin 81: a duplicate is a draft, never public, with new keys", async () => {
    const made = await publishedForm(forms(), scope, "Original form", ACTOR);
    const copy = await forms().duplicateForm(scope, { formId: made.formId, actorUserId: ACTOR });
    expect(copy.status).toBe("draft");
    expect(copy.title).toBe("Original form (Copy)");
    expect(copy.published).toBeNull();
    const oldKeys = new Set(Object.values(KEYS));
    const newKeys = (copy.draft?.definition.fields ?? []).map((f) => f.key);
    expect(newKeys.length).toBe(5);
    for (const key of newKeys) {
      expect(oldKeys.has(key)).toBe(false);
    }
    expect(copy.draft?.settings.saveContacts).toBe(true);
    expect(newKeys).toContain(copy.draft?.settings.confirmationFieldKey);
    const second = await forms().duplicateForm(scope, { formId: made.formId, actorUserId: ACTOR });
    expect(second.title).toBe("Original form (Copy 2)");
    const active = await withAppTransaction(app, scope, (tx) => findActiveFormIn(tx, copy.slug));
    expect(active).toBeNull();
  });

  it("remaps every key of a section and a repeater column, and the confirmation field", () => {
    const def = definition([
      field("section", 10, { fields: [field("email", 11, { mapping: "email" })] }),
      field("repeater", 12, {
        columns: [{ key: field("text", 13).key, type: "text", label: "Column" }],
      }),
    ]);
    let n = 0;
    const copy = remapKeys(
      def,
      { saveContacts: true, confirmationFieldKey: field("email", 11).key },
      () => `00000000-0000-4000-8000-${String(900 + (n += 1)).padStart(12, "0")}`,
    );
    const keys = JSON.stringify(copy.definition);
    for (const old of [10, 11, 12, 13]) {
      expect(keys).not.toContain(field("text", old).key);
    }
    expect(copy.settings.confirmationFieldKey).toBe(
      copy.definition.fields[0]?.fields?.[0]?.key ?? "missing",
    );
  });

  it("walks the status transitions and refuses the others", async () => {
    const made = await publishedForm(forms(), scope, "Transitions", ACTOR);
    await expectCode(
      forms().setStatus(scope, { formId: made.formId, action: "activate" }),
      "invalid_input",
    );
    const archived = await forms().setStatus(scope, { formId: made.formId, action: "archive" });
    expect(archived.status).toBe("archived");
    await expectCode(
      forms().publish(scope, { formId: made.formId, expectedRowVersion: archived.rowVersion }),
      "invalid_input",
    );
    const restored = await forms().setStatus(scope, { formId: made.formId, action: "restore" });
    expect(restored.status).toBe("inactive");
  });

  it("lists with search, status and counts over every form, with real submission counts", async () => {
    const own = await makeScope(direct);
    const a = await publishedForm(forms(), own, "Alpha list", ACTOR);
    await publishedForm(forms(), own, "Beta list", ACTOR);
    await forms().setStatus(own, { formId: a.formId, action: "deactivate" });
    await forms().createForm(own, {
      actorUserId: ACTOR,
      title: "Gamma draft",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    const all = await forms().listForms(own);
    expect(all.forms.map((f) => f.title).sort()).toEqual([
      "Alpha list",
      "Beta list",
      "Gamma draft",
    ]);
    expect(all.stats).toEqual({ total: 3, active: 1, inactiveAndDraft: 2, totalSubmissions: 0 });
    const searched = await forms().listForms(own, { search: "ALPHA" });
    expect(searched.forms.map((f) => f.title)).toEqual(["Alpha list"]);
    expect(searched.stats.total).toBe(3);
    const filtered = await forms().listForms(own, { status: "inactive" });
    expect(filtered.forms.map((f) => f.title)).toEqual(["Alpha list"]);
  });

  it("enforces the per-community form limit", async () => {
    const own = await makeScope(direct);
    const small = createFormsRepository({ sql: app, clock, maxForms: 2 });
    for (const title of ["One", "Two"]) {
      await small.createForm(own, {
        actorUserId: ACTOR,
        title,
        definition: sampleDefinition(),
        settings: SETTINGS,
      });
    }
    await expectCode(
      small.createForm(own, {
        actorUserId: ACTOR,
        title: "Three",
        definition: sampleDefinition(),
        settings: SETTINGS,
      }),
      "form_limit",
    );
  });

  it("installs the two ready-made forms inactive with a published version, and again changes nothing", async () => {
    const own = await makeScope(direct);
    const first = await forms().installReadyMade(own, { actorUserId: ACTOR });
    expect(first.created.sort()).toEqual(["contact", "prayer-mass-request"]);
    const listed = await forms().listForms(own);
    expect(listed.forms.map((f) => `${f.slug}:${f.status}`).sort()).toEqual([
      "contact:inactive",
      "prayer-mass-request:inactive",
    ]);
    const contact = await forms().getForm(own, listed.forms.find((f) => f.slug === "contact")!.id);
    expect(contact.published?.number).toBe(1);
    expect(contact.published?.settings.confirmationFieldKey).not.toBeNull();
    const second = await forms().installReadyMade(own, { actorUserId: ACTOR });
    expect(second.created).toEqual([]);
    expect((await forms().listForms(own)).forms).toHaveLength(2);
  });

  it("deletes a form with its submissions, versions and recipients in one go", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "To delete", ACTOR);
    const result = await forms().deleteForm(own, { formId: made.formId, actorUserId: ACTOR });
    expect(result.submissionsDeleted).toBe(0);
    await expectCode(forms().getForm(own, made.formId), "not_found");
    await expectCode(
      forms().deleteForm(own, { formId: made.formId, actorUserId: ACTOR }),
      "not_found",
    );
  });

  it("records a usage fact for each form created", async () => {
    const own = await makeScope(direct);
    await forms().createForm(own, {
      actorUserId: ACTOR,
      title: "Counted",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    const rows = await direct<{ n: number }[]>`
      select success_count as n from app.usage_facts_daily
      where org_id = ${own.orgId}::uuid and feature_key = 'forms.forms'
    `;
    expect(rows[0]?.n).toBe(1);
  });
});

describe("forms repository hooks and the delete lock", () => {
  const BOOM = new Error("the audit append failed");
  const fail = async (): Promise<void> => {
    throw BOOM;
  };

  async function rawSubmission(own: Scope, formId: string, versionId: string): Promise<string> {
    const id = newId();
    await withAppTransaction(app, own, async (tx) => {
      await tx`set local lock_timeout = '1ms'`;
      await tx`
        insert into app.form_submissions (
          org_id, community_id, id, form_id, version_id, reference, token, is_minor,
          submitted_at, answers
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${id}::uuid, ${formId}::uuid, ${versionId}::uuid,
          ${`20261215-${newId()
            .slice(-6)
            .toUpperCase()
            .replace(/[01OI]/g, "2")}`},
          ${newId()}::uuid, false, ${NOW}, ${Buffer.from([1, 2, 3])}
        )
      `;
    });
    return id;
  }

  /**
   * A ready file and its link row. A submission id makes the link claimed (the submission's file);
   * null makes an unclaimed token, which a form delete does not collect.
   */
  async function attachedFile(
    own: Scope,
    formId: string,
    versionId: string,
    submissionId: string | null,
  ): Promise<string> {
    const fileId = newId();
    await withAppTransaction(app, own, async (tx) => {
      await tx`
        insert into app.files (
          org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
          created_by, created_at, updated_at
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${fileId}::uuid, 'form_attachment', 'application/pdf', 10, 'ready',
          ${`files/${fileId}`}, null, ${NOW}, ${NOW}
        )
      `;
      await tx`
        insert into app.form_submission_files (
          org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
          created_at, expires_at, claimed_at
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${newId()}::uuid, ${formId}::uuid, ${versionId}::uuid, ${newId()}::uuid,
          ${fileId}::uuid, ${submissionId}::uuid, ${NOW}, ${NOW},
          ${submissionId === null ? null : NOW}
        )
      `;
    });
    return fileId;
  }

  async function formRows(own: Scope, formId: string): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${own.orgId}::uuid and id = ${formId}::uuid
    `;
    return Number(rows[0]?.n);
  }

  /** 1 when the form is in the Deleted list: hidden, its row kept. */
  async function hiddenRows(own: Scope, formId: string): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${own.orgId}::uuid and id = ${formId}::uuid and deleted_at is not null
    `;
    return Number(rows[0]?.n);
  }

  it("pin 8-audit: a hook that throws rolls back create, save, publish, set-status and delete", async () => {
    const own = await makeScope(direct);
    await expect(
      forms().createForm(
        own,
        {
          actorUserId: ACTOR,
          title: "Rolled back",
          definition: sampleDefinition(),
          settings: SETTINGS,
        },
        { onCommitting: fail },
      ),
    ).rejects.toBe(BOOM);
    expect((await forms().listForms(own)).forms).toHaveLength(0);

    const made = await forms().createForm(own, {
      actorUserId: ACTOR,
      title: "Stays as it was",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    await expect(
      forms().saveDraft(
        own,
        {
          formId: made.id,
          expectedRowVersion: made.rowVersion,
          title: "Changed",
          definition: sampleDefinition(),
          settings: SETTINGS,
        },
        { onCommitting: fail },
      ),
    ).rejects.toBe(BOOM);
    await expect(
      forms().publish(
        own,
        { formId: made.id, expectedRowVersion: made.rowVersion },
        { onCommitting: fail },
      ),
    ).rejects.toBe(BOOM);
    await expect(
      forms().setStatus(own, { formId: made.id, action: "archive" }, { onCommitting: fail }),
    ).rejects.toBe(BOOM);
    await expect(
      forms().duplicateForm(own, { formId: made.id, actorUserId: ACTOR }, { onCommitting: fail }),
    ).rejects.toBe(BOOM);
    const same = await forms().getForm(own, made.id);
    expect(same.title).toBe("Stays as it was");
    expect(same.rowVersion).toBe(made.rowVersion);
    expect(same.status).toBe("draft");
    expect(same.published).toBeNull();
    expect((await forms().listForms(own)).forms).toHaveLength(1);

    const other = await makeScope(direct);
    await expect(
      forms().installReadyMade(other, { actorUserId: ACTOR }, { onCommitting: fail }),
    ).rejects.toBe(BOOM);
    expect((await forms().listForms(other)).forms).toHaveLength(0);

    const published = await publishedForm(forms(), own, "Delete rolled back", ACTOR);
    await expect(
      forms().deleteForm(
        own,
        { formId: published.formId, actorUserId: ACTOR },
        { onCommitting: fail },
      ),
    ).rejects.toBe(BOOM);
    expect(await formRows(own, published.formId)).toBe(1);
    expect((await forms().getForm(own, published.formId)).published).not.toBeNull();
  });

  it("pin 8-audit: a hook that throws rolls back an origins save", async () => {
    const own = await makeScope(direct);
    const origins = createOriginsRepository({ sql: app });
    await origins.save(own, ["https://one.example.org"], NOW);
    await expect(
      origins.save(own, ["https://two.example.org"], NOW, { onCommitting: fail }),
    ).rejects.toBe(BOOM);
    expect(await origins.read(own)).toEqual(["https://one.example.org"]);
  });

  it("pin 19b: a submission cannot land between the delete's lock and its count", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Lock first", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let counted = -1;
    const deleting = forms().deleteForm(
      own,
      { formId: made.formId, actorUserId: ACTOR },
      {
        onLocked: async (_tx, info) => {
          counted = info.submissionCount;
          reached();
          await gate;
          return true;
        },
      },
    );
    await locked;
    // The form row is locked FOR UPDATE here: the foreign key's key-share lock cannot be taken.
    await expect(rawSubmission(own, made.formId, versionId)).rejects.toMatchObject({
      code: "55P03",
    });
    release();
    const result = await deleting;
    expect(counted).toBe(0);
    expect(result).toEqual({ submissionsDeleted: 0, refused: false, fileIds: [] });
    expect(await hiddenRows(own, made.formId)).toBe(1);
  });

  it("pin 19b: a submission made before the lock is counted and the refusal leaves every row", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Counted first", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    await rawSubmission(own, made.formId, versionId);
    let refusals = 0;
    let committed = 0;
    const result = await forms().deleteForm(
      own,
      { formId: made.formId, actorUserId: ACTOR },
      {
        onLocked: async (_tx, info) => info.submissionCount === 0,
        onRefused: async () => {
          refusals += 1;
        },
        onCommitting: async () => {
          committed += 1;
        },
      },
    );
    expect(result).toEqual({ submissionsDeleted: 0, refused: true, fileIds: [] });
    expect(refusals).toBe(1);
    expect(committed).toBe(0);
    expect(await formRows(own, made.formId)).toBe(1);
    expect((await forms().getForm(own, made.formId)).submissionCount).toBe(1);
  });

  it("FU-70 Delete now calls onDeleting after onLocked and before the first delete, with the claimed file ids of every submission", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Files first", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    const first = await rawSubmission(own, made.formId, versionId);
    const second = await rawSubmission(own, made.formId, versionId);
    const fileA = await attachedFile(own, made.formId, versionId, first);
    const fileB = await attachedFile(own, made.formId, versionId, second);
    await forms().deleteForm(own, { formId: made.formId, actorUserId: ACTOR });
    const order: string[] = [];
    let seen: string[] = [];
    let submissionsAtHook = -1;
    const result = await forms().deleteFormNow(
      own,
      { formId: made.formId },
      {
        onLocked: async () => {
          order.push("locked");
          return true;
        },
        onDeleting: async (tx, fileIds) => {
          order.push("deleting");
          seen = [...fileIds];
          const rows = await tx<{ n: string }[]>`
          select count(*)::text as n from app.form_submissions
          where form_id = ${made.formId}::uuid
        `;
          submissionsAtHook = Number(rows[0]!.n);
        },
        onCommitting: async () => {
          order.push("committed");
        },
      },
    );
    expect(order).toEqual(["locked", "deleting", "committed"]);
    expect(submissionsAtHook).toBe(2);
    expect([...seen].sort()).toEqual([fileA, fileB].sort());
    expect(result.submissionsDeleted).toBe(2);
    expect([...result.fileIds].sort()).toEqual([fileA, fileB].sort());
    expect(await formRows(own, made.formId)).toBe(0);
  });

  it("FU-70 a refused form delete collects no file and calls no onDeleting", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Refused files", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    const kept = await rawSubmission(own, made.formId, versionId);
    await attachedFile(own, made.formId, versionId, kept);
    let deleting = 0;
    const result = await forms().deleteForm(
      own,
      { formId: made.formId, actorUserId: ACTOR },
      {
        onLocked: async () => false,
        onDeleting: async () => {
          deleting += 1;
        },
      },
    );
    expect(result).toEqual({ submissionsDeleted: 0, refused: true, fileIds: [] });
    expect(deleting).toBe(0);
    expect(await formRows(own, made.formId)).toBe(1);
  });

  it("FU-70 a delete collects an unused upload and keeps an adult's file; Delete now collects what is left", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Unclaimed token", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    const claimed = await rawSubmission(own, made.formId, versionId);
    const claimedFile = await attachedFile(own, made.formId, versionId, claimed);
    const unclaimed = await attachedFile(own, made.formId, versionId, null);
    const result = await forms().deleteForm(own, { formId: made.formId, actorUserId: ACTOR });
    expect(result.fileIds).toEqual([unclaimed]);
    const now = await forms().deleteFormNow(own, { formId: made.formId });
    expect([...now.fileIds].sort()).toEqual([claimedFile, unclaimed].sort());
  });

  it("FU-70 a released row (claimed, no submission) is collected by a form delete, and the delete holds it: a release run inside the delete frees none", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Released and locked", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    const released = await attachedFile(own, made.formId, versionId, null);
    await direct`update app.form_submission_files set claimed_at = ${NOW.toISOString()}::timestamptz where file_id = ${released}::uuid`;
    // A release on its own connection, with a port that only records what it would have marked.
    const marked: string[] = [];
    const recordingPort = {
      discard: async (_tx: unknown, _scope: unknown, fileId: string) => {
        marked.push(fileId);
      },
      sweepStale: async () => 0,
      purgeDiscarded: async () => 0,
      prepareAttach: async () => {
        throw new Error("not used");
      },
      deleteUploadSource: async () => {
        throw new Error("not used");
      },
    } as unknown as FormFilesPort;
    const release = createFormFiles({ sql: app, port: recordingPort, clock });
    let freedInside = -1;
    const result = await forms().deleteForm(
      own,
      { formId: made.formId, actorUserId: ACTOR },
      {
        onDeleting: async () => {
          freedInside = await release.releaseFiles(own, { limit: 50 });
        },
      },
    );
    expect(result.fileIds).toEqual([released]);
    // The delete locked the released row, so the concurrent release skips it (skip locked).
    expect(freedInside).toBe(0);
    expect(marked).toEqual([]);
    expect(await hiddenRows(own, made.formId)).toBe(1);
  });
});

describe("the hidden system form (public event RSVP)", () => {
  const SYSTEM_SLUG = "system-event-rsvp";
  const sealer = createFakeSealer();

  function ensure(
    own: Scope,
    hooks: { beforeInsert?: (tx: AppTransaction) => Promise<void> } = {},
  ) {
    return withAppTransaction(app, own, (tx) =>
      ensureSystemFormIn(tx, own, "event_rsvp", { now: NOW, ...hooks }),
    );
  }

  async function systemRows(own: Scope): Promise<{ forms: number; versions: number }> {
    const f = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${own.orgId}::uuid and community_id = ${own.communityId}::uuid
        and system_key = 'event_rsvp'
    `;
    const v = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_versions v
      where v.org_id = ${own.orgId}::uuid and v.community_id = ${own.communityId}::uuid
        and v.form_id in (
          select id from app.forms
          where org_id = ${own.orgId}::uuid and community_id = ${own.communityId}::uuid
            and system_key = 'event_rsvp'
        )
    `;
    return { forms: Number(f[0]?.n), versions: Number(v[0]?.n) };
  }

  async function addSubmission(
    own: Scope,
    form: { formId: string; versionId: string },
    options: { child?: boolean; exempt?: boolean; at?: Date; maxPerForm?: number } = {},
  ): Promise<void> {
    const local = manualClock(options.at ?? NOW);
    const subs = createSubmissionsRepository({
      sql: app,
      clock: local,
      ...(options.maxPerForm === undefined ? {} : { maxPerForm: options.maxPerForm }),
    });
    const input =
      options.child === true
        ? childInput(form, randomUUID())
        : adultInput(form, randomUUID(), options.exempt === true ? { exemptFromCap: true } : {});
    await submit(app, sealer, subs, own, {
      ...input,
      ...(options.exempt === true ? { exemptFromCap: true } : {}),
    });
  }

  it("creates the form on first use: inactive, no creator, one published version of the fixed definition", async () => {
    const own = await makeScope(direct);
    const made = await ensure(own);
    expect(made.slug).toBe(SYSTEM_SLUG);
    expect(made.title).toBe("Event RSVP");
    expect(made.version.number).toBe(1);
    expect(made.version.definition).toEqual(EVENT_RSVP_DEFINITION);
    expect(made.version.settings).toEqual(EVENT_RSVP_SETTINGS);
    const rows = await direct<
      { status: string; created_by: string | null; system_key: string; row_version: number }[]
    >`
      select status, created_by::text as created_by, system_key, row_version from app.forms
      where org_id = ${own.orgId}::uuid and id = ${made.formId}::uuid
    `;
    expect(rows[0]).toEqual({
      status: "inactive",
      created_by: null,
      system_key: "event_rsvp",
      row_version: 1,
    });
    const versions = await direct<{ state: string; published_at: string | null }[]>`
      select state, published_at::text as published_at from app.form_versions
      where org_id = ${own.orgId}::uuid and form_id = ${made.formId}::uuid
    `;
    expect(
      versions.map((v) => `${v.state}:${new Date(v.published_at ?? "").toISOString()}`),
    ).toEqual([`published:${NOW.toISOString()}`]);
    // A second call, and a call inside the caller's own savepoint, find the same form.
    const again = await withAppTransaction(app, own, (tx) =>
      tx.savepoint("caller", () => ensureSystemFormIn(tx, own, "event_rsvp", { now: NOW })),
    );
    expect(again.formId).toBe(made.formId);
    expect(await systemRows(own)).toEqual({ forms: 1, versions: 1 });
  });

  it("the fixed definition is valid, publishable, and uses distinct field keys", () => {
    const checked = validateDefinition(EVENT_RSVP_DEFINITION, { forPublish: true });
    expect(checked.fields).toHaveLength(7);
    validateSettings(EVENT_RSVP_SETTINGS, checked);
    const keys = Object.values(EVENT_RSVP_FIELD_KEYS);
    expect(new Set(keys).size).toBe(keys.length);
    expect(checked.fields.map((f) => f.key)).toEqual(keys);
    const name = checked.fields.find((f) => f.key === EVENT_RSVP_FIELD_KEYS.name);
    expect(name).toMatchObject({ type: "text", mapping: "full_name" });
    const date = checked.fields.find((f) => f.key === EVENT_RSVP_FIELD_KEYS.eventDate);
    expect(date).toMatchObject({ type: "date", dateKind: "other" });
    expect(EVENT_RSVP_SETTINGS).toEqual({ saveContacts: false, confirmationFieldKey: null });
  });

  it("pin 28: when a rival creates the form first, the conflict path adds no second form or version and no error", async () => {
    const own = await makeScope(direct);
    let rivalId = "";
    const made = await ensure(own, {
      beforeInsert: async () => {
        // The rival commits on its own connection before our insert runs.
        rivalId = (await ensure(own)).formId;
      },
    });
    expect(rivalId).not.toBe("");
    expect(made.formId).toBe(rivalId);
    expect(await systemRows(own)).toEqual({ forms: 1, versions: 1 });
  });

  it("two first uses at once end with one form and one version", async () => {
    const own = await makeScope(direct);
    const [one, two] = await Promise.all([ensure(own), ensure(own)]);
    expect(one.formId).toBe(two.formId);
    expect(await systemRows(own)).toEqual({ forms: 1, versions: 1 });
  });

  it("a forms_slug_unique violation is an error, never a wrong form", async () => {
    const own = await makeScope(direct);
    // Only a direct insert can put a staff form on the system slug: the staff paths refuse it.
    await direct`
      insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at, row_version)
      values (${own.orgId}::uuid, ${own.communityId}::uuid, ${randomUUID()}::uuid, ${SYSTEM_SLUG},
              'Squatter', 'draft', ${ACTOR}::uuid, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz, 1)
    `;
    await expect(ensure(own)).rejects.toMatchObject({
      code: "23505",
      constraint_name: "forms_slug_unique",
    });
    expect(await systemRows(own)).toEqual({ forms: 0, versions: 0 });
  });

  it("pin 27: a staff form titled System event RSVP gets another slug, and the first RSVP still succeeds", async () => {
    const own = await makeScope(direct);
    const staff = await forms().createForm(own, {
      actorUserId: ACTOR,
      title: "System event RSVP",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(staff.slug.startsWith("system-")).toBe(false);
    expect(staff.slug).toBe("event-rsvp");
    const made = await ensure(own);
    expect(made.slug).toBe(SYSTEM_SLUG);
    // The other way round: the system form exists first.
    const second = await makeScope(direct);
    await ensure(second);
    const later = await forms().createForm(second, {
      actorUserId: ACTOR,
      title: "System-Event RSVP",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    expect(later.slug.startsWith("system-")).toBe(false);
    // A copy of a form whose title starts that way gets a safe slug too.
    const copy = await forms().duplicateForm(own, { formId: staff.id, actorUserId: ACTOR });
    expect(copy.slug.startsWith("system-")).toBe(false);
  });

  it("pin 27: the prefix is stripped repeatedly, and no suffixed candidate starts with system-", async () => {
    const own = await makeScope(direct);
    const make = async (title: string) =>
      (
        await forms().createForm(own, {
          actorUserId: ACTOR,
          title,
          definition: sampleDefinition(),
          settings: SETTINGS,
        })
      ).slug;
    // Repeated prefix: every copy of it goes.
    expect(await make("System system event RSVP")).toBe("event-rsvp");
    // A title that is only the word keeps it once, then falls back, never system-2.
    expect(await make("System")).toBe("system");
    const slugs = [await make("System"), await make("SYSTEM!"), await make("System-")];
    // Accented and full-width spellings.
    slugs.push(await make("Syst\u00e9m"), await make("\uff33\uff59\uff53\uff54\uff45\uff4d"));
    slugs.push(await make("\uff33\uff59\uff53\uff54\uff45\uff4d event"));
    for (const slug of slugs) {
      expect(slug.startsWith("system-")).toBe(false);
    }
    const all = ["system", ...slugs];
    expect(new Set(all).size).toBe(all.length);
    // Many clashes still end in a free slug.
    for (let i = 0; i < 12; i += 1) {
      const slug = await make("System");
      expect(slug.startsWith("system-")).toBe(false);
      expect(all).not.toContain(slug);
      all.push(slug);
    }
  });

  it("pin 27: an exact slug that starts with system- is refused as invalid", async () => {
    const own = await makeScope(direct);
    const exact = createFormsRepository({
      sql: app,
      clock,
      readyMade: (newKey) => [
        {
          slug: "system-contact",
          title: "Typed system slug",
          description: "x",
          definition: {
            fields: [{ key: newKey(), type: "text", label: "Anything", required: true }],
            confirmationMessage: "Thanks",
          },
          settings: { saveContacts: false, confirmationFieldKey: null },
        },
      ],
    });
    await expectCode(exact.installReadyMade(own, { actorUserId: ACTOR }), "invalid_input");
    expect((await forms().listForms(own)).forms).toHaveLength(0);
    // Positive control: the same ready-made under a plain slug installs.
    const plain = createFormsRepository({
      sql: app,
      clock,
      readyMade: (newKey) => [
        {
          slug: "plain-contact",
          title: "Plain slug",
          description: "x",
          definition: {
            fields: [{ key: newKey(), type: "text", label: "Anything", required: true }],
            confirmationMessage: "Thanks",
          },
          settings: { saveContacts: false, confirmationFieldKey: null },
        },
      ],
    });
    expect((await plain.installReadyMade(own, { actorUserId: ACTOR })).created).toEqual([
      "plain-contact",
    ]);
  });

  it("lists only active, non-system forms with a published version, for the caller's community", async () => {
    const own = await makeScope(direct);
    const other = await makeScope(direct);
    const live = await publishedForm(forms(), own, "Zeta enquiry", ACTOR);
    const alpha = await publishedForm(forms(), own, "alpha sign-up", ACTOR);
    await publishedForm(forms(), other, "Other community", ACTOR);
    const draft = await forms().createForm(own, {
      actorUserId: ACTOR,
      title: "Unfinished",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    await ensure(own);
    const listed = await withAppTransaction(app, own, (tx) => listPublishedFormsIn(tx));
    expect(listed.map((form) => form.title)).toEqual(["alpha sign-up", "Zeta enquiry"]);
    expect(listed.map((form) => form.id)).toEqual([alpha.formId, live.formId]);
    expect(listed.map((form) => form.id)).not.toContain(draft.id);
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual(["id", "slug", "title"]);
  });

  it("FU-24 the app's form list leaves out a form whose published version has a file field", async () => {
    const own = await makeScope(direct);
    const other = await makeScope(direct);
    const plain = { saveContacts: false, confirmationFieldKey: null };
    const publish = async (
      scopeOf: Scope,
      title: string,
      fields: Parameters<typeof definition>[0],
    ) => {
      const created = await forms().createForm(scopeOf, {
        actorUserId: ACTOR,
        title,
        definition: definition(fields),
        settings: plain,
      });
      return forms().publish(scopeOf, {
        formId: created.id,
        expectedRowVersion: created.rowVersion,
      });
    };
    // Own community: a top-level file field, a file field inside a section, a draft-only file field
    // on a form whose published version has none, and a field whose label and help say "file".
    await publish(own, "Plain own", [field("text", 1)]);
    await publish(own, "Top file", [field("text", 1), field("file", 2)]);
    await publish(own, "Section file", [field("section", 3, { fields: [field("file", 4)] })]);
    const draft = await publish(own, "Draft file", [field("text", 5)]);
    const detail = await forms().getForm(own, draft.id);
    await forms().saveDraft(own, {
      formId: draft.id,
      expectedRowVersion: detail.rowVersion,
      title: "Draft file",
      definition: definition([field("text", 5), field("file", 6)]),
      settings: plain,
    });
    await publish(own, "Label file", [
      field("text", 7, { label: "Your file reference", help: "Not an upload: a file number" }),
    ]);
    // Another organisation: its plain form is listed, its file form is not.
    await publish(other, "Other plain", [field("text", 1)]);
    await publish(other, "Other file", [field("file", 2)]);

    const listedOwn = await withAppTransaction(app, own, (tx) => listPublishedFormsIn(tx));
    expect(listedOwn.map((form) => form.title)).toEqual(["Draft file", "Label file", "Plain own"]);
    const listedOther = await withAppTransaction(app, other, (tx) => listPublishedFormsIn(tx));
    expect(listedOther.map((form) => form.title)).toEqual(["Other plain"]);
  });

  it("pin 24: the system form is never served publicly, even when its status is active", async () => {
    const own = await makeScope(direct);
    const made = await ensure(own);
    await direct`
      update app.forms set status = 'active'
      where org_id = ${own.orgId}::uuid and id = ${made.formId}::uuid
    `;
    expect(
      await withAppTransaction(app, own, (tx) => findActiveFormIn(tx, SYSTEM_SLUG)),
    ).toBeNull();
    // Positive control: an ordinary active form is served by its slug.
    const staff = await publishedForm(forms(), own, "Served form", ACTOR);
    const served = await withAppTransaction(app, own, (tx) => findActiveFormIn(tx, staff.slug));
    expect(served?.formId).toBe(staff.formId);
  });

  it("pin 25: every staff function refuses a system form id as not_found and changes nothing", async () => {
    const own = await makeScope(direct);
    const made = await ensure(own);
    const id = made.formId;
    const before = await direct<{ status: string; row_version: number; title: string }[]>`
      select status, row_version, title from app.forms
      where org_id = ${own.orgId}::uuid and id = ${id}::uuid
    `;
    const calls: Record<string, () => Promise<unknown>> = {
      getForm: () => forms().getForm(own, id),
      saveDraft: () =>
        forms().saveDraft(own, {
          formId: id,
          expectedRowVersion: 1,
          title: "Hijacked",
          definition: sampleDefinition(),
          settings: SETTINGS,
        }),
      publish: () => forms().publish(own, { formId: id, expectedRowVersion: 1 }),
      activate: () => forms().setStatus(own, { formId: id, action: "activate" }),
      deactivate: () => forms().setStatus(own, { formId: id, action: "deactivate" }),
      archive: () => forms().setStatus(own, { formId: id, action: "archive" }),
      restore: () => forms().setStatus(own, { formId: id, action: "restore" }),
      duplicateForm: () => forms().duplicateForm(own, { formId: id, actorUserId: ACTOR }),
      deleteForm: () => forms().deleteForm(own, { formId: id, actorUserId: ACTOR }),
    };
    for (const [name, call] of Object.entries(calls)) {
      await expectCode(call(), "not_found");
      expect(name).not.toBe("");
    }
    const after = await direct<{ status: string; row_version: number; title: string }[]>`
      select status, row_version, title from app.forms
      where org_id = ${own.orgId}::uuid and id = ${id}::uuid
    `;
    expect(after).toEqual(before);
    expect(await systemRows(own)).toEqual({ forms: 1, versions: 1 });
    const copies = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${own.orgId}::uuid and community_id = ${own.communityId}::uuid
    `;
    expect(copies[0]?.n).toBe("1");
    // The recipients save, which takes a form id too, refuses it as well.
    await expectCode(
      createRecipientsRepository({ sql: app }).save(own, id, [randomUUID()], NOW),
      "not_found",
    );
    // Positive control: an ordinary form answers the same calls.
    const staff = await publishedForm(forms(), own, "Ordinary", ACTOR);
    expect((await forms().getForm(own, staff.formId)).id).toBe(staff.formId);
  });

  it("pin 26: the list, both status counts and the submission count leave the system form out unless asked", async () => {
    const own = await makeScope(direct);
    const system = await ensure(own);
    const staff = await publishedForm(forms(), own, "Counted ordinary", ACTOR);
    await addSubmission(own, staff);
    await addSubmission(
      own,
      { formId: system.formId, versionId: system.version.id },
      { exempt: true },
    );
    await addSubmission(
      own,
      { formId: system.formId, versionId: system.version.id },
      { exempt: true },
    );
    await direct`
      update app.forms set status = 'active'
      where org_id = ${own.orgId}::uuid and id = ${system.formId}::uuid
    `;

    const plain = await forms().listForms(own);
    expect(plain.forms.map((f) => f.id)).toEqual([staff.formId]);
    expect(plain.stats).toEqual({ total: 1, active: 1, inactiveAndDraft: 0, totalSubmissions: 1 });
    const searched = await forms().listForms(own, { search: "event rsvp" });
    expect(searched.forms).toEqual([]);

    const withSystem = await forms().listForms(own, { includeSystem: true });
    expect(withSystem.forms.map((f) => f.id).sort()).toEqual([staff.formId, system.formId].sort());
    expect(withSystem.forms.find((f) => f.id === system.formId)?.submissionCount).toBe(2);
    expect(withSystem.stats).toEqual({
      total: 2,
      active: 2,
      inactiveAndDraft: 0,
      totalSubmissions: 3,
    });
  });

  it("the form limit counts ordinary forms only", async () => {
    const own = await makeScope(direct);
    await ensure(own);
    const small = createFormsRepository({ sql: app, clock, maxForms: 1 });
    await small.createForm(own, {
      actorUserId: ACTOR,
      title: "Only one",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    await expectCode(
      small.createForm(own, {
        actorUserId: ACTOR,
        title: "Too many",
        definition: sampleDefinition(),
        settings: SETTINGS,
      }),
      "form_limit",
    );
  });

  it("pin 29: system submissions are exempt from the per-form cap, an ordinary form is not, and the option is refused elsewhere", async () => {
    const own = await makeScope(direct);
    const system = await ensure(own);
    const target = { formId: system.formId, versionId: system.version.id };
    await addSubmission(own, target, { exempt: true, maxPerForm: 1 });
    await addSubmission(own, target, { exempt: true, maxPerForm: 1 });
    await addSubmission(own, target, { exempt: true, maxPerForm: 1, child: false });
    expect(await countSystemSubmissionsIn2(own, new Date(0))).toBe(3);

    const staff = await publishedForm(forms(), own, "Capped", ACTOR);
    await addSubmission(own, staff, { maxPerForm: 1 });
    await expect(addSubmission(own, staff, { maxPerForm: 1 })).rejects.toMatchObject({
      code: "unavailable",
    });
    // The option cannot lift the cap of an ordinary form.
    await expect(addSubmission(own, staff, { exempt: true, maxPerForm: 1 })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  async function countSystemSubmissionsIn2(own: Scope, since: Date): Promise<number> {
    return withAppTransaction(app, own, (tx) =>
      countSystemSubmissionsIn(tx, own, "event_rsvp", since),
    );
  }

  it("counts the system form's submissions since an instant, children included, and no other form's", async () => {
    const own = await makeScope(direct);
    const system = await ensure(own);
    const target = { formId: system.formId, versionId: system.version.id };
    const staff = await publishedForm(forms(), own, "Not counted", ACTOR);
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await addSubmission(own, target, { exempt: true, at: at(-30) });
    await addSubmission(own, target, { exempt: true, at: at(-10) });
    await addSubmission(own, target, { child: true, exempt: true, at: at(-5) });
    await addSubmission(own, staff, { at: at(-5) });
    expect(await countSystemSubmissionsIn2(own, at(-60))).toBe(3);
    // The instant itself is inside the window.
    expect(await countSystemSubmissionsIn2(own, at(-10))).toBe(2);
    expect(await countSystemSubmissionsIn2(own, at(-9))).toBe(1);
    expect(await countSystemSubmissionsIn2(own, at(0))).toBe(0);
    const empty = await makeScope(direct);
    expect(await countSystemSubmissionsIn2(empty, at(-60))).toBe(0);
  });
});
