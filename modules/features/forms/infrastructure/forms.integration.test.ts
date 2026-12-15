import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { definition, field } from "../domain/fixtures.js";
import {
  KEYS,
  SETTINGS,
  connect,
  makeScope,
  manualClock,
  publishedForm,
  sampleDefinition,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createFormsRepository, findActiveFormIn, remapKeys } from "./forms.js";
import { createOriginsRepository } from "./origins.js";
import { newId, withAppTransaction } from "@community-hub/db";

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
    const result = await forms().deleteForm(own, made.formId);
    expect(result.submissionsDeleted).toBe(0);
    await expectCode(forms().getForm(own, made.formId), "not_found");
    await expectCode(forms().deleteForm(own, made.formId), "not_found");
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

  async function rawSubmission(own: Scope, formId: string, versionId: string): Promise<void> {
    await withAppTransaction(app, own, async (tx) => {
      await tx`set local lock_timeout = '1ms'`;
      await tx`
        insert into app.form_submissions (
          org_id, community_id, id, form_id, version_id, reference, token, is_minor,
          submitted_at, answers
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${newId()}::uuid, ${formId}::uuid, ${versionId}::uuid,
          ${`20261215-${newId()
            .slice(-6)
            .toUpperCase()
            .replace(/[01OI]/g, "2")}`},
          ${newId()}::uuid, false, ${NOW}, ${Buffer.from([1, 2, 3])}
        )
      `;
    });
  }

  async function formRows(own: Scope, formId: string): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${own.orgId}::uuid and id = ${formId}::uuid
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
    await expect(forms().deleteForm(own, published.formId, { onCommitting: fail })).rejects.toBe(
      BOOM,
    );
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
    const deleting = forms().deleteForm(own, made.formId, {
      onLocked: async (_tx, info) => {
        counted = info.submissionCount;
        reached();
        await gate;
        return true;
      },
    });
    await locked;
    // The form row is locked FOR UPDATE here: the foreign key's key-share lock cannot be taken.
    await expect(rawSubmission(own, made.formId, versionId)).rejects.toMatchObject({
      code: "55P03",
    });
    release();
    const result = await deleting;
    expect(counted).toBe(0);
    expect(result).toEqual({ submissionsDeleted: 0, refused: false });
    expect(await formRows(own, made.formId)).toBe(0);
  });

  it("pin 19b: a submission made before the lock is counted and the refusal leaves every row", async () => {
    const own = await makeScope(direct);
    const made = await publishedForm(forms(), own, "Counted first", ACTOR);
    const versionId = (await forms().getForm(own, made.formId)).published!.id;
    await rawSubmission(own, made.formId, versionId);
    let refusals = 0;
    let committed = 0;
    const result = await forms().deleteForm(own, made.formId, {
      onLocked: async (_tx, info) => info.submissionCount === 0,
      onRefused: async () => {
        refusals += 1;
      },
      onCommitting: async () => {
        committed += 1;
      },
    });
    expect(result).toEqual({ submissionsDeleted: 0, refused: true });
    expect(refusals).toBe(1);
    expect(committed).toBe(0);
    expect(await formRows(own, made.formId)).toBe(1);
    expect((await forms().getForm(own, made.formId)).submissionCount).toBe(1);
  });
});
