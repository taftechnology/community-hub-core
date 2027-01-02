import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyProductMigrations,
  DeletedItemsError,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";

import { withRequest } from "@community-hub/kernel";

import { FormsError } from "../domain/error.js";
import {
  adultInput,
  childInput,
  connect,
  createFakeSealer,
  makeScope,
  manualClock,
  publishedForm,
  sampleDefinition,
  SETTINGS,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createFormFiles } from "./form-files.js";
import { purgeDeletedForms } from "../public/index.js";
import { createFormsRepository, ensureSystemFormIn, type FormDeleteHooks } from "./forms.js";
import { createRecipientsRepository } from "./recipients.js";
import { createSubmissionsRepository } from "./submissions.js";

const NOW = new Date("2027-01-10T01:00:00Z");
const ACTOR = randomUUID();
const OTHER = randomUUID();

let direct: Direct;
// A second owner connection: it watches for a lock wait while `direct` holds one.
let watcher: Direct;
let app: AppSql;
const clock = manualClock(NOW);
const sealer = createFakeSealer();

const forms = (maxForms?: number) =>
  createFormsRepository({ sql: app, clock, ...(maxForms === undefined ? {} : { maxForms }) });
const subs = () => createSubmissionsRepository({ sql: app, clock });

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  const second = connect();
  watcher = second.direct;
  await second.app.end({ timeout: 1 });
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
  await watcher.end({ timeout: 1 });
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const outcome = await promise.then(
    () => "no error",
    (error: unknown) =>
      error instanceof FormsError || error instanceof DeletedItemsError
        ? error.code
        : `other: ${String(error)}`,
  );
  expect(outcome).toBe(code);
}

type Made = { formId: string; versionId: string; slug: string };

const made = (scope: Scope, title: string): Promise<Made> =>
  publishedForm(forms(), scope, title, ACTOR);

async function enquiry(scope: Scope, form: Made, isChild = false): Promise<string> {
  const input = isChild ? childInput(form, newId()) : adultInput(form, newId());
  return (await submit(app, sealer, subs(), scope, input)).id;
}

/** A ready file and its link row: claimed by an enquiry, or an unclaimed upload. */
async function file(scope: Scope, form: Made, submissionId: string | null): Promise<string> {
  const fileId = newId();
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.files (
        org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
        created_by, created_at, updated_at
      ) values (
        current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
        ${fileId}::uuid, 'form_attachment', 'application/pdf', 10,
        ${submissionId === null ? "checked" : "ready"}, ${`files/${fileId}`}, null, ${NOW}, ${NOW}
      )
    `;
    await tx`
      insert into app.form_submission_files (
        org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
        created_at, expires_at, claimed_at
      ) values (
        current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
        ${newId()}::uuid, ${form.formId}::uuid, ${form.versionId}::uuid, ${newId()}::uuid,
        ${fileId}::uuid, ${submissionId}::uuid, ${NOW},
        ${new Date(NOW.getTime() + 3_600_000)}, ${submissionId === null ? null : NOW}
      )
    `;
  });
  return fileId;
}

/** The files port's discard, as the route's hook does it, in the delete's transaction. */
const discards = (seen: string[]): FormDeleteHooks => ({
  onDeleting: async (tx: AppTransaction, fileIds: readonly string[]) => {
    seen.push(...fileIds);
    await tx`update app.files set status = 'discarded' where id = any(${[...fileIds]}::uuid[])`;
  },
});

const remove = (scope: Scope, formId: string, hooks?: FormDeleteHooks) =>
  forms().deleteForm(scope, { formId, actorUserId: ACTOR }, hooks);
const restore = (scope: Scope, formId: string, hooks?: FormDeleteHooks, maxForms?: number) =>
  forms(maxForms).restoreForm(scope, { formId, actorUserId: OTHER }, hooks);
const all = { canViewEnquiries: async () => true };
const listed = async (scope: Scope) =>
  (await forms().listDeletedForms(scope, {}, all)).items.map((item) => item.id);

async function count(table: string, formId: string): Promise<number> {
  const column = table === "forms" ? "id" : "form_id";
  const rows = await direct.unsafe<{ n: string }[]>(
    `select count(*)::text as n from app.${table} where ${column} = $1`,
    [formId],
  );
  return Number(rows[0]?.n);
}

async function statusOf(fileId: string): Promise<string | undefined> {
  const rows = await direct<{ status: string }[]>`
    select status from app.files where id = ${fileId}::uuid
  `;
  return rows[0]?.status;
}

async function linkOf(fileId: string) {
  const rows = await direct<{ submission_id: string | null; claimed: boolean }[]>`
    select submission_id::text as submission_id, claimed_at is not null as claimed
    from app.form_submission_files where file_id = ${fileId}::uuid
  `;
  return rows[0];
}

/** Moves a deleted form past its 720 hours. The guard only lets deleted_at be now(). */
async function expire(formId: string): Promise<void> {
  await direct.begin(async (tx) => {
    await tx`alter table app.forms disable trigger user`;
    await tx`update app.forms set deleted_at = now() - interval '721 hours' where id = ${formId}::uuid`;
    await tx`alter table app.forms enable trigger user`;
  });
}

describe("delete hides a form with everything in it", () => {
  it("hides the form and its rows from every ordinary read, and keeps them", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Hidden form");
    await createRecipientsRepository({ sql: app }).save(scope, form.formId, [ACTOR], NOW);
    const id = await enquiry(scope, form);
    const child = await enquiry(scope, form, true);

    const result = await remove(scope, form.formId);
    expect(result).toEqual({ submissionsDeleted: 2, refused: false, fileIds: [] });

    await expectCode(forms().getForm(scope, form.formId), "not_found");
    expect((await forms().listForms(scope)).forms).toEqual([]);
    expect((await forms().listForms(scope)).stats.totalSubmissions).toBe(0);
    await withAppTransaction(app, scope, async (tx) => {
      for (const table of [
        "forms",
        "form_versions",
        "form_submissions",
        "form_recipients",
        "form_submission_keys",
      ]) {
        const rows = await tx.unsafe<{ n: number }[]>(
          `select count(*)::int as n from app.${table}`,
        );
        expect(rows[0]?.n, table).toBe(0);
      }
    });
    expect(await count("forms", form.formId)).toBe(1);
    expect(await count("form_versions", form.formId)).toBeGreaterThan(0);
    expect(await count("form_submissions", form.formId)).toBe(2);
    expect(await count("form_recipients", form.formId)).toBe(1);
    const keys = await direct`
      select 1 from app.form_submission_keys where submission_id = ${child}::uuid
    `;
    expect(keys).toHaveLength(1);
    const [row] = await direct`
      select status, deleted_by::text as by, deleted_at is not null as gone
      from app.forms where id = ${form.formId}::uuid
    `;
    expect(row).toEqual({ status: "active", by: ACTOR, gone: true });
    expect(id).not.toBe(child);
    await expectCode(remove(scope, form.formId), "not_found");
  });

  it("refuses a system form and an unknown id", async () => {
    const scope = await makeScope(direct);
    const system = await withAppTransaction(app, scope, (tx) =>
      ensureSystemFormIn(tx, scope, "event_rsvp", { now: NOW }),
    );
    await expectCode(remove(scope, system.formId), "not_found");
    await expectCode(remove(scope, randomUUID()), "not_found");
  });

  it("D2: discards every child's attachment and unused upload at once, and leaves an adult's", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Attachments");
    const adult = await enquiry(scope, form);
    const child = await enquiry(scope, form, true);
    const adultFile = await file(scope, form, adult);
    const childFile = await file(scope, form, child);
    const unused = await file(scope, form, null);
    const seen: string[] = [];

    const result = await remove(scope, form.formId, discards(seen));

    expect([...seen].sort()).toEqual([childFile, unused].sort());
    expect([...result.fileIds].sort()).toEqual([childFile, unused].sort());
    expect(await statusOf(childFile)).toBe("discarded");
    expect(await statusOf(unused)).toBe("discarded");
    // Released rows: no enquiry names them, and the release would take them if the sweep failed.
    expect(await linkOf(childFile)).toEqual({ submission_id: null, claimed: true });
    expect(await linkOf(unused)).toEqual({ submission_id: null, claimed: true });
    expect(await statusOf(adultFile)).toBe("ready");
    expect(await linkOf(adultFile)).toEqual({ submission_id: adult, claimed: true });
  });

  it("asks before it changes anything, and a refusal changes nothing", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Refused");
    const child = await enquiry(scope, form, true);
    const childFile = await file(scope, form, child);
    let counted = -1;
    const result = await remove(scope, form.formId, {
      onLocked: async (_tx, facts) => {
        counted = facts.submissionCount;
        return false;
      },
    });
    expect(result).toEqual({ submissionsDeleted: 0, refused: true, fileIds: [] });
    expect(counted).toBe(1);
    expect(await statusOf(childFile)).toBe("ready");
    expect((await forms().getForm(scope, form.formId)).submissionCount).toBe(1);
  });
});

describe("the Deleted list", () => {
  it("lists newest first with who and until when, and pages past forms with enquiries", async () => {
    const scope = await makeScope(direct);
    const empty1 = await made(scope, "Empty one");
    const full = await made(scope, "With enquiries");
    await enquiry(scope, full);
    const empty2 = await made(scope, "Empty two");
    const live = await made(scope, "Live");
    for (const form of [empty1, full, empty2]) {
      await remove(scope, form.formId);
    }

    const page = await forms().listDeletedForms(scope, {}, all);
    expect(page.items.map((item) => item.title)).toEqual([
      "Empty two",
      "With enquiries",
      "Empty one",
    ]);
    const first = page.items[0]!;
    expect(first.deletedByUserId).toBe(ACTOR);
    expect(first.purgeAfter.getTime() - first.deletedAt.getTime()).toBe(720 * 3_600_000);
    expect(page.items.map((item) => item.id)).not.toContain(live.formId);

    const without = { canViewEnquiries: async () => false };
    const one = await forms().listDeletedForms(scope, { limit: 1 }, without);
    expect(one.items.map((item) => item.title)).toEqual(["Empty two"]);
    const two = await forms().listDeletedForms(
      scope,
      { limit: 1, cursor: one.nextCursor },
      without,
    );
    expect(two.items.map((item) => item.title)).toEqual(["Empty one"]);
    expect(two.nextCursor).toBeNull();
    expect(Object.keys(two).sort()).toEqual(["items", "nextCursor"]);

    await expire(empty1.formId);
    expect(await listed(scope)).toEqual([empty2.formId, full.formId]);
    expect(await listed(await makeScope(direct))).toEqual([]);
  });
});

describe("restore", () => {
  it("brings a form back inactive with its versions, recipients, enquiries and a child's key", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Comes back");
    await createRecipientsRepository({ sql: app }).save(scope, form.formId, [ACTOR], NOW);
    await enquiry(scope, form);
    const child = await enquiry(scope, form, true);
    const childFile = await file(scope, form, child);
    const before = await forms().getForm(scope, form.formId);
    await remove(scope, form.formId, discards([]));

    await expect(restore(scope, form.formId)).resolves.toEqual({ refused: false });

    const after = await forms().getForm(scope, form.formId);
    expect(after.status).toBe("inactive");
    expect(after.published?.number).toBe(before.published?.number);
    expect(after.published?.state).toBe("published");
    expect(after.submissionCount).toBe(2);
    expect(after.rowVersion).toBe(before.rowVersion + 1);
    expect(await createRecipientsRepository({ sql: app }).read(scope, form.formId)).toEqual([
      ACTOR,
    ]);
    await withAppTransaction(app, scope, async (tx) => {
      const keys = await tx`
        select 1 from app.form_submission_keys where submission_id = ${child}::uuid
      `;
      expect(keys).toHaveLength(1);
    });
    expect(await linkOf(childFile)).toEqual({ submission_id: null, claimed: true });
    expect(await listed(scope)).toEqual([]);
  });

  it.each([undefined, "archive", "deactivate"] as const)(
    "brings back inactive a published form, whatever it was (%s)",
    async (action) => {
      const scope = await makeScope(direct);
      const form = await made(scope, "Was something");
      if (action !== undefined) {
        const { rowVersion } = await forms().getForm(scope, form.formId);
        await forms().setStatus(scope, {
          formId: form.formId,
          action,
          expectedRowVersion: rowVersion,
        });
      }
      await remove(scope, form.formId);
      await restore(scope, form.formId);
      expect((await forms().getForm(scope, form.formId)).status).toBe("inactive");
    },
  );

  it("brings back a form never published as the draft it was, which publishing makes active", async () => {
    const scope = await makeScope(direct);
    const draft = await forms().createForm(scope, {
      actorUserId: ACTOR,
      title: "Still a draft",
      definition: sampleDefinition(),
      settings: SETTINGS,
    });
    await remove(scope, draft.id);
    await restore(scope, draft.id);
    const back = await forms().getForm(scope, draft.id);
    expect(back.status).toBe("draft");
    const published = await forms().publish(scope, {
      formId: draft.id,
      expectedRowVersion: back.rowVersion,
    });
    expect(published.status).toBe("active");
  });

  it("is not_restorable for a live, an unknown, an expired or another community's form", async () => {
    const scope = await makeScope(direct);
    const live = await made(scope, "Live");
    const old = await made(scope, "Old");
    const theirs = await made(scope, "Theirs");
    await remove(scope, old.formId);
    await remove(scope, theirs.formId);
    await expire(old.formId);
    for (const id of [live.formId, randomUUID(), old.formId]) {
      await expectCode(restore(scope, id), "not_restorable");
    }
    await expectCode(restore(await makeScope(direct), theirs.formId), "not_restorable");
    await expectCode(forms().deleteFormNow(scope, { formId: old.formId }), "not_restorable");
  });

  it("refuses slug_taken before limit_reached, and the limit counts live forms only", async () => {
    const scope = await makeScope(direct);
    const first = await made(scope, "Same name");
    await remove(scope, first.formId);
    const second = await made(scope, "Same name");
    expect(second.slug).toBe(first.slug);
    await expectCode(restore(scope, first.formId, undefined, 1), "slug_taken");
    await remove(scope, second.formId);
    await made(scope, "Another");
    await expectCode(restore(scope, first.formId, undefined, 1), "limit_reached");
    // Two deleted forms hold no place.
    await restore(scope, first.formId, undefined, 2);
    await expectCode(restore(scope, second.formId, undefined, 3), "slug_taken");
  });

  it("answers slug_taken when another form takes the address while it restores", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Raced");
    await remove(scope, form.formId);
    const { held, release } = gate();
    const taking = direct.begin(async (tx) => {
      await tx`
        insert into app.forms (
          org_id, community_id, id, slug, title, status, created_by, created_at, updated_at,
          row_version
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid, ${form.slug},
          'Taker', 'draft', ${ACTOR}::uuid, now(), now(), 1
        )
      `;
      await held;
    });
    const restoring = restore(scope, form.formId);
    const outcome = expectCode(restoring, "slug_taken");
    await waitingOnLock();
    release();
    await taking;
    await outcome;
  });

  it("two restores at once end in one restore", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Twice");
    await remove(scope, form.formId);
    const settled = await Promise.allSettled([
      restore(scope, form.formId),
      restore(scope, form.formId),
    ]);
    expect(settled.filter((one) => one.status === "fulfilled")).toHaveLength(1);
  });

  it("asks before it changes anything", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Not yours");
    await enquiry(scope, form);
    await remove(scope, form.formId);
    await expect(restore(scope, form.formId, { onLocked: async () => false })).resolves.toEqual({
      refused: true,
    });
    expect(await listed(scope)).toEqual([form.formId]);
  });
});

describe("adding takes the lock a restore takes", () => {
  it.each(["createForm", "duplicateForm"] as const)(
    "a restore waits for %s and counts it",
    async (how) => {
      const scope = await makeScope(direct);
      const source = await made(scope, "Source");
      const gone = await made(scope, "Gone");
      await remove(scope, gone.formId);
      const { held, release } = gate();
      let reached!: () => void;
      const inside = new Promise<void>((resolve) => (reached = resolve));
      const hooks = {
        onCommitting: async () => {
          reached();
          await held;
        },
      };
      const adding =
        how === "createForm"
          ? forms(2).createForm(
              scope,
              {
                actorUserId: ACTOR,
                title: "New",
                definition: sampleDefinition(),
                settings: SETTINGS,
              },
              hooks,
            )
          : forms(2).duplicateForm(scope, { formId: source.formId, actorUserId: ACTOR }, hooks);
      await inside;
      const outcome = expectCode(restore(scope, gone.formId, undefined, 2), "limit_reached");
      await waitingOnLock();
      release();
      await adding;
      await outcome;
    },
  );
});

describe("delete now", () => {
  it("removes the form with its rows, its files and a child's key, from the Deleted list only", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "For good");
    const adult = await enquiry(scope, form);
    const child = await enquiry(scope, form, true);
    const adultFile = await file(scope, form, adult);
    await expectCode(forms().deleteFormNow(scope, { formId: form.formId }), "not_restorable");
    await remove(scope, form.formId);

    await expect(
      forms().deleteFormNow(scope, { formId: form.formId }, { onLocked: async () => false }),
    ).resolves.toEqual({ submissionsDeleted: 0, refused: true, fileIds: [] });
    const seen: string[] = [];
    const result = await forms().deleteFormNow(scope, { formId: form.formId }, discards(seen));

    expect(result).toEqual({ submissionsDeleted: 2, refused: false, fileIds: [adultFile] });
    expect(seen).toEqual([adultFile]);
    for (const table of [
      "forms",
      "form_versions",
      "form_submissions",
      "form_recipients",
      "form_submission_files",
    ]) {
      expect(await count(table, form.formId), table).toBe(0);
    }
    const keys = await direct`
      select 1 from app.form_submission_keys where submission_id = ${child}::uuid
    `;
    expect(keys).toHaveLength(0);
    await expectCode(forms().deleteFormNow(scope, { formId: form.formId }), "not_restorable");
  });
});

describe("the release of attachments", () => {
  it("takes what lost its enquiry on a deleted form, and nothing a restore needs", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Released");
    const kept = await enquiry(scope, form);
    const erased = await enquiry(scope, form);
    const keptFile = await file(scope, form, kept);
    const erasedFile = await file(scope, form, erased);
    await remove(scope, form.formId);
    await direct`delete from app.form_submissions where id = ${erased}::uuid`;

    const discarded: string[] = [];
    const port = {
      discard: async (_tx: unknown, _scope: unknown, fileId: string) => {
        discarded.push(fileId);
      },
      sweepStale: async () => 0,
    };
    const released = await createFormFiles({
      sql: app,
      port: port as never,
      clock,
    }).releaseFiles(scope, { limit: 10 });

    expect(released).toBe(1);
    expect(discarded).toEqual([erasedFile]);
    expect(await statusOf(keptFile)).toBe("ready");
  });
});

function gate(): { held: Promise<void>; release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  return { held, release };
}

/** Resolves once another connection of this database is waiting on a lock. */
async function waitingOnLock(): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const rows = await watcher`
      select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `;
    if (rows.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("nothing is waiting on a lock");
}

describe("a delete against the public form, with two connections", () => {
  /** Deletes the form and holds the delete's transaction open until released. */
  async function deleting(scope: Scope, formId: string) {
    const { held, release } = gate();
    let reached!: () => void;
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const done = remove(scope, formId, {
      onCommitting: async () => {
        reached();
        await held;
      },
    });
    await inside;
    return { release, done };
  }

  it("a delete waits for one enquiry's delete, so neither holds a file the other wants", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "One enquiry going");
    const id = await enquiry(scope, form, true);
    const fileId = await file(scope, form, id);
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    let reached!: () => void;
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const one = subs().deleteSubmission(scope, id, {
      onDeleting: async (tx, fileIds) => {
        await tx`update app.files set status = 'discarded' where id = any(${[...fileIds]}::uuid[])`;
        reached();
        await held;
      },
    });
    await inside;
    const seen: string[] = [];
    const whole = remove(scope, form.formId, discards(seen));
    try {
      await waitingOnLock();
    } finally {
      proceed();
    }
    await one;
    expect(await whole).toMatchObject({ submissionsDeleted: 0, refused: false });
    // The row that lost its enquiry is a released one by then, which the delete takes again.
    expect(seen).toEqual([fileId]);
    expect(await statusOf(fileId)).toBe("discarded");
  });

  it("a submit that races the delete waits, and finds no form", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Submit race");
    const race = await deleting(scope, form.formId);
    const outcome = expectCode(enquiry(scope, form), "not_found");
    await waitingOnLock();
    race.release();
    await race.done;
    await outcome;
    expect(await count("form_submissions", form.formId)).toBe(0);
  });

  it("a delete that races a submit waits, and hides what it saved", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Submit first");
    const { held, release } = gate();
    let reached!: () => void;
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const saving = withAppTransaction(app, scope, async (tx) => {
      const session = await sealer.openOrCreate(tx);
      await subs().insertIn(tx, session, adultInput(form, newId()));
      reached();
      await held;
    });
    await inside;
    const removing = remove(scope, form.formId);
    await waitingOnLock();
    release();
    await saving;
    await expect(removing).resolves.toMatchObject({ submissionsDeleted: 1 });
  });

  it("an upload that races the delete waits, and finds no form", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Upload race");
    const fileId = newId();
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.files (
          org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
          created_by, created_at, updated_at
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${fileId}::uuid, 'form_attachment', 'application/pdf', 10, 'pending',
          ${`uploads/${fileId}`}, null, ${NOW}, ${NOW}
        )
      `;
    });
    const race = await deleting(scope, form.formId);
    const insert = createFormFiles({ sql: app, port: {} as never, clock }).insertToken(scope, {
      formId: form.formId,
      versionId: form.versionId,
      fieldKey: newId(),
      fileId,
    });
    const outcome = expectCode(insert, "not_found");
    await waitingOnLock();
    race.release();
    await race.done;
    await outcome;
    expect(await count("form_submission_files", form.formId)).toBe(0);
  });

  it.each([
    [
      "a save of the draft",
      (scope: Scope, form: Made) =>
        forms().saveDraft(scope, {
          formId: form.formId,
          expectedRowVersion: 2,
          title: "Edited",
          definition: sampleDefinition(),
          settings: SETTINGS,
        }),
    ],
    [
      "a publish",
      (scope: Scope, form: Made) =>
        forms().publish(scope, { formId: form.formId, expectedRowVersion: 2 }),
    ],
    [
      "a change of recipients",
      (scope: Scope, form: Made) =>
        createRecipientsRepository({ sql: app }).save(scope, form.formId, [ACTOR], NOW),
    ],
  ] as const)("%s that races the delete finds no form", async (_name, work) => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Edit race");
    const race = await deleting(scope, form.formId);
    const outcome = expectCode(work(scope, form), "not_found");
    await waitingOnLock();
    race.release();
    await race.done;
    await outcome;
  });
});

describe("the timer deletes a form that has been in the Deleted list for 720 hours", () => {
  const port = {
    discard: async (tx: AppTransaction, _scope: Scope, fileId: string) => {
      await tx`update app.files set status = 'discarded' where id = ${fileId}::uuid`;
    },
  };
  const purge = (scope: Scope, budget = 500, files: typeof port | null = port) =>
    withRequest({ requestId: newId() }, () =>
      purgeDeletedForms(app, files ?? undefined, scope, budget),
    );

  /** As old as `ago`, which only the migrator can make it. */
  async function age(formId: string, ago: string): Promise<void> {
    await direct.begin(async (tx) => {
      await tx`alter table app.forms disable trigger user`;
      await tx`update app.forms set deleted_at = now() - ${ago}::interval where id = ${formId}::uuid`;
      await tx`alter table app.forms enable trigger user`;
    });
  }

  const audited = async (scope: Scope, action: string) => [
    ...(await direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
      select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
      where org_id = ${scope.orgId} and action = ${action} order by seq
    `),
  ];

  const PARTS = ["form_versions", "form_submissions", "form_recipients", "form_submission_files"];

  it("takes the form with everything in it, and nothing else", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const due = await made(scope, "Due");
    const young = await made(scope, "Young");
    const live = await made(scope, "Live");
    const theirs = await made(other, "Theirs");
    await createRecipientsRepository({ sql: app }).save(scope, due.formId, [ACTOR], NOW);
    const adult = await enquiry(scope, due);
    const child = await enquiry(scope, due, true);
    const adultFile = await file(scope, due, adult);
    const unused = await file(scope, due, null);
    const youngFile = await file(scope, young, await enquiry(scope, young));
    await enquiry(scope, live);
    await remove(scope, due.formId, discards([]));
    await remove(scope, young.formId);
    await remove(other, theirs.formId);
    await age(due.formId, "720 hours 1 second");
    await age(young.formId, "719 hours 59 minutes");
    await age(theirs.formId, "721 hours");

    const result = await purge(scope);
    expect(result.formIds).toEqual([due.formId]);
    expect([...result.submissionIds].sort()).toEqual([adult, child].sort());
    expect(result.more).toBe(false);
    expect(await count("forms", due.formId)).toBe(0);
    for (const table of PARTS) {
      expect(await count(table, due.formId), table).toBe(0);
    }
    expect(
      await direct`select 1 from app.form_submission_keys where submission_id = ${child}::uuid`,
    ).toHaveLength(0);
    expect(await statusOf(adultFile)).toBe("discarded");
    expect(await statusOf(unused)).toBe("discarded");
    expect(await statusOf(youngFile)).toBe("ready");
    for (const id of [young.formId, live.formId, theirs.formId]) {
      expect(await count("forms", id)).toBe(1);
    }
    expect(await count("form_submissions", young.formId)).toBe(1);
    expect(await audited(scope, "forms.form.purged")).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [due.formId] },
    ]);
    const enquiries = await audited(scope, "forms.submission.purged");
    expect(enquiries.flatMap((row) => row.target_ids).sort()).toEqual([adult, child].sort());
    expect(enquiries.every((row) => row.actor_kind === "system" && row.actor_id === null)).toBe(
      true,
    );
    expect(await purge(scope)).toEqual({
      formIds: [],
      submissionIds: [],
      fileIds: [],
      more: false,
    });
  });

  it("takes a large form in parts, and never more than the budget in one transaction", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Large");
    const empty = await made(scope, "Empty");
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await enquiry(scope, form));
    }
    await file(scope, form, ids[0]!);
    await file(scope, form, ids[4]!);
    await remove(scope, form.formId);
    await remove(scope, empty.formId);
    await age(form.formId, "900 hours");
    await age(empty.formId, "721 hours");

    const first = await purge(scope, 2);
    expect(first).toMatchObject({ formIds: [], more: true });
    expect(first.submissionIds).toHaveLength(2);
    expect(await count("form_submissions", form.formId)).toBe(3);
    expect(await count("form_submission_files", form.formId)).toBe(2);
    await expectCode(restore(scope, form.formId), "not_restorable");
    const second = await purge(scope, 2);
    expect(second.submissionIds).toHaveLength(2);
    expect(second.more).toBe(true);
    const third = await purge(scope, 2);
    // The last enquiry leaves room in this transaction, so the next form goes with it.
    expect(third).toMatchObject({ formIds: [form.formId, empty.formId], more: false });
    expect(third.submissionIds).toHaveLength(1);
    expect(await count("forms", form.formId)).toBe(0);
  });

  it("without a files service takes a form without files and leaves one with", async () => {
    const scope = await makeScope(direct);
    const filed = await made(scope, "Filed");
    const plain = await made(scope, "Plain");
    const fileId = await file(scope, filed, await enquiry(scope, filed));
    await enquiry(scope, plain);
    await remove(scope, filed.formId);
    await remove(scope, plain.formId);
    await age(filed.formId, "900 hours");
    await age(plain.formId, "721 hours");
    expect((await purge(scope, 500, null)).formIds).toEqual([plain.formId]);
    expect(await count("forms", filed.formId)).toBe(1);
    expect(await statusOf(fileId)).toBe("ready");
  });

  it("two at once: the second passes over the form the first holds", async () => {
    const scope = await makeScope(direct);
    const held = await made(scope, "Held");
    const free = await made(scope, "Free");
    await file(scope, held, await enquiry(scope, held));
    await remove(scope, held.formId);
    await remove(scope, free.formId);
    await age(held.formId, "900 hours");
    await age(free.formId, "721 hours");
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const slow = {
      discard: async (...args: Parameters<typeof port.discard>) => {
        reached();
        await open;
        await port.discard(...args);
      },
    };
    // A budget of one: the first transaction takes the older form only.
    const first = purge(scope, 1, slow);
    await inside;
    const second = purge(scope);
    const early = await Promise.race([
      second,
      new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 3000)),
    ]);
    release();
    await first;
    await second;
    expect(early).toMatchObject({ formIds: [free.formId] });
    expect((await count("forms", held.formId)) + (await count("forms", free.formId))).toBe(0);
  });

  it("and a restore that began before the time was up end in one of the two", async () => {
    const scope = await makeScope(direct);
    const form = await made(scope, "Edge");
    await remove(scope, form.formId);
    await age(form.formId, "719 hours 59 minutes 59 seconds");
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const holder = direct.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`forms:${scope.communityId}`}, 0))`;
      reached();
      await open;
    });
    await inside;
    const restoring = expectCode(restore(scope, form.formId), "not_restorable");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await purge(scope)).formIds).toEqual([form.formId]);
    release();
    await holder;
    await restoring;
  });
});
