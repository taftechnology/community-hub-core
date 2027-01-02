import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { type FilesService, fileKey, uploadKey } from "@community-hub/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, pdfBytes, type FileForm, type World } from "./test-support/forms-public-harness.js";

// Unused by the other integration files: each file owns its port.
const PORT = 18751;
const BASE = "/v1/enquiries";
const FORMS = "/v1/forms";

// Unusual on purpose: a substring hit anywhere is a leak. It is the file name a visitor sends.
const SENTINEL_FILE = "Sentinel-Tax-Zanzibar.pdf";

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

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe(
  "staff delete releases a submission's and a form's attachments",
  { timeout: 600_000 },
  () => {
    let t: EnquiriesHarness;
    let w: World;
    let slug: string;
    let owner: Session;
    let adultForm: FileForm;

    beforeAll(async () => {
      t = await createEnquiriesHarness(PORT, lib);
      await t.start();
      w = await t.h.newWorld("fd");
      slug = await t.slugOf(w.scope);
      owner = await t.owner(w.scope);
      adultForm = await t.h.addFileForm(w.scope, "Delete adult");
    }, 300_000);

    afterAll(async () => {
      await t?.stop();
    });

    /** The file id of a submission's one attachment (its link row). */
    async function fileOf(submissionId: string): Promise<string> {
      const rows = await t.direct<{ file_id: string }[]>`
      select file_id::text as file_id from app.form_submission_files
      where submission_id = ${submissionId}::uuid
    `;
      return rows[0]!.file_id;
    }

    /**
     * Submits one file through the public route. The browser's upload source is put back afterwards, as a
     * failed best-effort source delete (A20) would leave it, so the delete has both keys to remove.
     */
    let submits = 0;
    async function submitFile(
      form: FileForm,
      options: { child?: boolean; name?: string } = {},
    ): Promise<{ id: string; fileId: string; reference: string }> {
      const bytes = pdfBytes();
      const up = await t.h.uploadFile(w.scope, form, bytes);
      const body = t.h.fileBody(
        w.scope,
        form,
        up.token,
        options.child === true ? { under_18: true } : {},
        { [form.fileKey]: { upload: up.token, name: options.name ?? SENTINEL_FILE } },
      );
      // An address of its own, so the per-address limit never answers for a test's own submits.
      submits += 1;
      const answer = await t.h.post(body, { "x-community-hub-client-ip": `198.18.0.${submits}` });
      expect(answer.status).toBe(201);
      const reference = (JSON.parse(answer.text) as { reference: string }).reference;
      const saved = (await t.h.submissionRows(w.scope)).find((r) => r.reference === reference);
      expect(saved).toBeDefined();
      const fileId = await fileOf(saved!.id);
      t.h.store.put(uploadKey(w.scope, fileId), bytes);
      return { id: saved!.id, fileId, reference };
    }

    /** A submission of `form` with one claimed file row, written straight to the store: for many files. */
    async function seedFileSubmission(form: FileForm, index: number): Promise<string> {
      const submission = await t.seed({ ...w, formId: form.formId } as World, {
        answers: { [w.keys.name]: { first: "Bulk", last: String(index) } },
      });
      const fileId = await withAppTransaction(t.app as never, w.scope, async (tx) => {
        const id = newId();
        await tx`
        insert into app.files (
          org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
          created_by, created_at, updated_at
        ) values (
          ${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, ${id}::uuid, 'form_attachment',
          'application/pdf', 2048, 'ready', ${fileKey(w.scope, id)}, null, ${CLOCK}, ${CLOCK}
        )
      `;
        await tx`
        insert into app.form_submission_files (
          org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
          created_at, expires_at, claimed_at
        ) values (
          ${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, ${newId()}::uuid,
          ${form.formId}::uuid, ${form.versionId}::uuid, ${form.fileKey}::uuid, ${id}::uuid,
          ${submission.id}::uuid, ${CLOCK}, ${CLOCK}, ${CLOCK}
        )
      `;
        return id;
      });
      t.h.store.put(fileKey(w.scope, fileId), pdfBytes());
      return fileId;
    }

    /** Delete, then Delete now from the Deleted list: how every file of a form goes. */
    async function removeForGood(formId: string) {
      const removed = await t.post(
        `${FORMS}/delete`,
        { communitySlug: slug, formId },
        owner.accessToken,
      );
      expect(removed.status).toBe(200);
      const gone = await t.post(
        `${FORMS}/delete-now`,
        { communitySlug: slug, id: formId },
        owner.accessToken,
      );
      expect(gone.status).toBe(204);
      return removed;
    }

    const keysOf = (fileId: string) => [uploadKey(w.scope, fileId), fileKey(w.scope, fileId)];

    const liveKeys = (fileIds: readonly string[]) =>
      fileIds.flatMap(keysOf).filter((key) => t.h.store.objects.has(key));

    /** Rows of the given file ids in `app.files` (by id) or `app.form_submission_files` (by file id). */
    async function countRows(table: "app.files" | "app.form_submission_files", fileIds: string[]) {
      if (fileIds.length === 0) {
        return 0;
      }
      const rows =
        table === "app.files"
          ? await t.direct<{ n: string }[]>`
            select count(*)::text as n from app.files where id = any(${fileIds}::uuid[])`
          : await t.direct<{ n: string }[]>`
            select count(*)::text as n from app.form_submission_files
            where file_id = any(${fileIds}::uuid[])`;
      return Number(rows[0]?.n ?? 0);
    }

    /** Each store delete, and whether an app connection was idle in a transaction at that moment. */
    async function deletesAndTransactions<T>(work: () => Promise<T>) {
      const store = t.h.store;
      const original = store.delete.bind(store);
      const insideTransaction: boolean[] = [];
      store.delete = async (key: string) => {
        const rows = await t.direct<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where usename = 'app' and datname = current_database() and state = 'idle in transaction'
      `;
        insideTransaction.push(rows[0]!.n > 0);
        return original(key);
      };
      try {
        const result = await work();
        return { result, insideTransaction };
      } finally {
        store.delete = original;
      }
    }

    /** Every text a delete may leave behind: logs, the answer, audit rows, submission and link rows. */
    async function leftBehind(answerText: string) {
      const audit = await t.auditRows(w.scope.orgId);
      const submissions = await t.h.submissionRows(w.scope);
      return [
        JSON.stringify(t.log),
        JSON.stringify(t.h.logs),
        JSON.stringify(t.h.fileLogger.events),
        JSON.stringify(t.h.deferredLogs),
        answerText,
        ...audit.map((row) => row.text),
        ...submissions.map((row) => row.text),
      ];
    }

    it("FU-69 a staff delete of an adult's submission releases its file before the answer: both keys gone, file and link rows gone", async () => {
      const adult = await submitFile(adultForm);
      expect(liveKeys([adult.fileId])).toHaveLength(2);
      const { result, insideTransaction } = await deletesAndTransactions(() =>
        t.post(
          `${BASE}/delete`,
          { communitySlug: slug, submissionId: adult.id },
          owner.accessToken,
        ),
      );
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text)).toEqual({ deleted: true });
      expect(liveKeys([adult.fileId])).toEqual([]);
      expect(await countRows("app.files", [adult.fileId])).toBe(0);
      expect(await countRows("app.form_submission_files", [adult.fileId])).toBe(0);
      expect(insideTransaction).toEqual([false, false]);
    });

    it("FU-69 a staff delete of a child's submission releases its file the same way", async () => {
      const child = await submitFile(adultForm, { child: true });
      expect(liveKeys([child.fileId])).toHaveLength(2);
      const removed = await t.post(
        `${BASE}/delete`,
        { communitySlug: slug, submissionId: child.id },
        owner.accessToken,
      );
      expect(removed.status).toBe(200);
      expect(liveKeys([child.fileId])).toEqual([]);
      expect(await countRows("app.files", [child.fileId])).toBe(0);
    });

    it("FU-70 a form delete takes a child's attachment, and Delete now the rest: no live object and no orphan row", async () => {
      const form = await t.h.addFileForm(w.scope, "Delete form pair");
      const adult = await submitFile(form);
      const child = await submitFile(form, { child: true });
      const fileIds = [adult.fileId, child.fileId];
      const first = await t.post(
        `${FORMS}/delete`,
        { communitySlug: slug, formId: form.formId },
        owner.accessToken,
      );
      expect(JSON.parse(first.text)).toEqual({ submissionsDeleted: 2 });
      expect(liveKeys([child.fileId])).toEqual([]);
      expect(liveKeys([adult.fileId])).toHaveLength(2);
      const removed = await t.post(
        `${FORMS}/delete-now`,
        { communitySlug: slug, id: form.formId },
        owner.accessToken,
      );
      expect(removed.status).toBe(204);
      expect(liveKeys(fileIds)).toEqual([]);
      expect(await countRows("app.files", fileIds)).toBe(0);
      expect(await countRows("app.form_submission_files", fileIds)).toBe(0);
    });

    it("FU-70 Delete now of a form with 55 attachments releases every one of them in the one request", async () => {
      const form = await t.h.addFileForm(w.scope, "Delete form fifty five");
      const fileIds: string[] = [];
      for (let index = 0; index < 55; index += 1) {
        fileIds.push(await seedFileSubmission(form, index));
      }
      expect(liveKeys(fileIds)).toHaveLength(55);
      const removed = await removeForGood(form.formId);
      expect(JSON.parse(removed.text)).toEqual({ submissionsDeleted: 55 });
      expect(liveKeys(fileIds)).toEqual([]);
      expect(await countRows("app.files", fileIds)).toBe(0);
    });

    it("FU-71 a staff Delete now removes the live objects before the answer, with no store delete inside an open transaction", async () => {
      const form = await t.h.addFileForm(w.scope, "Delete before answer");
      const adult = await submitFile(form);
      await t.post(
        `${FORMS}/delete`,
        { communitySlug: slug, formId: form.formId },
        owner.accessToken,
      );
      const { result, insideTransaction } = await deletesAndTransactions(() =>
        t.post(`${FORMS}/delete-now`, { communitySlug: slug, id: form.formId }, owner.accessToken),
      );
      expect(result.status).toBe(204);
      expect(liveKeys([adult.fileId])).toEqual([]);
      expect(insideTransaction.length).toBeGreaterThanOrEqual(2);
      expect(insideTransaction.every((inside) => !inside)).toBe(true);
    });

    it("FU-67 the sentinel file name is in no log, error, audit row, clear column or response after a submission delete and a form delete, and no object key is logged", async () => {
      const form = await t.h.addFileForm(w.scope, "Sentinel delete");
      const adult = await submitFile(form);
      const child = await submitFile(form, { child: true });
      const one = await t.post(
        `${BASE}/delete`,
        { communitySlug: slug, submissionId: adult.id },
        owner.accessToken,
      );
      const pair = await t.post(
        `${FORMS}/delete`,
        { communitySlug: slug, formId: form.formId },
        owner.accessToken,
      );
      const forGood = await t.post(
        `${FORMS}/delete-now`,
        { communitySlug: slug, id: form.formId },
        owner.accessToken,
      );
      expect(forGood.status).toBe(204);
      const fileIds = [adult.fileId, child.fileId];
      const texts = await leftBehind(`${one.text}\n${pair.text}`);
      for (const text of texts) {
        expect(text).not.toContain(SENTINEL_FILE);
      }
      for (const key of fileIds.flatMap(keysOf)) {
        expect(JSON.stringify(t.log)).not.toContain(key);
        expect(JSON.stringify(t.h.logs)).not.toContain(key);
        expect(JSON.stringify(t.h.fileLogger.events)).not.toContain(key);
        expect((await t.auditRows(w.scope.orgId)).some((row) => row.text.includes(key))).toBe(
          false,
        );
      }
      expect(liveKeys(fileIds)).toEqual([]);
    });

    it("FU-20 a release that frees fewer files than it marked logs the class and counts only, answers 200, and the next sweep finishes it", async () => {
      const form = await t.h.addFileForm(w.scope, "Shortfall");
      const adult = await submitFile(form);
      const logsBefore = t.log.length;
      t.h.store.failOn.add("delete");
      let answer: { status: number; text: string };
      try {
        answer = await t.post(
          `${BASE}/delete`,
          { communitySlug: slug, submissionId: adult.id },
          owner.accessToken,
        );
      } finally {
        t.h.store.failOn.delete("delete");
      }
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({ deleted: true });
      const shortfall = t.log
        .slice(logsBefore)
        .filter((line) => line.message.startsWith("form_attachment_release"));
      expect(shortfall).toEqual([
        { message: "form_attachment_release_incomplete", fields: { expected: 1, purged: 0 } },
      ]);
      expect(JSON.stringify(shortfall)).not.toMatch(UUID_IN_TEXT);
      expect(JSON.stringify(shortfall)).not.toContain("files/");
      expect(JSON.stringify(shortfall)).not.toContain("uploads/");
      // The marked rows stay until the next sweep, which removes the objects and the rows.
      expect(liveKeys([adult.fileId])).toHaveLength(2);
      await t.h.deps.files!(t.app as never).sweepStale(w.scope);
      expect(liveKeys([adult.fileId])).toEqual([]);
      expect(await countRows("app.files", [adult.fileId])).toBe(0);
    });

    it("FU-70 a delete of a form with a released row (claimed, its submission gone) releases its file: both keys and both rows gone", async () => {
      const form = await t.h.addFileForm(w.scope, "Delete released row");
      const adult = await submitFile(form);
      // The submission goes without its file: the state a contact purge past its bound leaves behind.
      await t.direct`delete from app.form_submissions where id = ${adult.id}::uuid`;
      expect(await countRows("app.form_submission_files", [adult.fileId])).toBe(1);
      expect(liveKeys([adult.fileId])).toHaveLength(2);
      await removeForGood(form.formId);
      expect(liveKeys([adult.fileId])).toEqual([]);
      expect(await countRows("app.files", [adult.fileId])).toBe(0);
      expect(await countRows("app.form_submission_files", [adult.fileId])).toBe(0);
    });

    it("FU-20 a submission delete and a form delete that hold a file, with routes built without files, answer 500 and delete nothing", async () => {
      const form = await t.h.addFileForm(w.scope, "No files service");
      const adult = await submitFile(form);
      // A delete of the form takes a child's file at once, so it needs the files service too.
      const childForm = await t.h.addFileForm(w.scope, "No files service, child");
      const child = await submitFile(childForm, { child: true });
      const adultDeps = t.routes.adult;
      const formDeps = t.routes.forms;
      const savedAdult = adultDeps.files;
      const savedForm = formDeps.files;
      const answers: { status: number; text: string }[] = [];
      adultDeps.files = undefined;
      formDeps.files = undefined;
      try {
        answers.push(
          await t.post(
            `${BASE}/delete`,
            { communitySlug: slug, submissionId: adult.id },
            owner.accessToken,
          ),
        );
        answers.push(
          await t.post(
            `${FORMS}/delete`,
            { communitySlug: slug, formId: childForm.formId },
            owner.accessToken,
          ),
        );
      } finally {
        adultDeps.files = savedAdult;
        formDeps.files = savedForm;
      }
      expect(answers.map((answer) => answer.status)).toEqual([500, 500]);
      expect((await t.h.submissionRows(w.scope)).map((row) => row.id)).toContain(adult.id);
      expect(await countRows("app.form_submission_files", [adult.fileId])).toBe(1);
      expect(await countRows("app.files", [adult.fileId])).toBe(1);
      expect(liveKeys([adult.fileId])).toHaveLength(2);
      expect(liveKeys([child.fileId])).toHaveLength(2);
    });

    it("FU-20 a store failure while the purge runs still answers 200 and logs its class and count only", async () => {
      const failure = Object.assign(new Error("store unavailable"), { name: "StoreError" });
      // The purge fails with a named error after the delete has marked the file, as a broken store would.
      const failingPurge =
        <S>(real: (sql: S) => FilesService) =>
        (sql: S): FilesService => ({
          ...real(sql),
          purgeDiscarded: async () => {
            throw failure;
          },
        });
      // Seeded rather than submitted: the public submit route is rate limited across this file.
      const submittedForm = await t.h.addFileForm(w.scope, "Purge fails, submission");
      const seededFile = await seedFileSubmission(submittedForm, 900);
      const [linked] = await t.direct<{ id: string }[]>`
        select submission_id::text as id from app.form_submission_files
        where file_id = ${seededFile}::uuid
      `;
      const submitted = { id: linked!.id };
      const formWithFile = await t.h.addFileForm(w.scope, "Purge fails, form");
      await seedFileSubmission(formWithFile, 901);
      // Hidden while the purge still works; Delete now is the call that has its file to purge.
      await t.post(
        `${FORMS}/delete`,
        { communitySlug: slug, formId: formWithFile.formId },
        owner.accessToken,
      );
      const realAdult = t.routes.adult.files!;
      const realForm = t.routes.forms.files!;
      const logsBefore = t.log.length;
      const answers: { status: number; text: string }[] = [];
      t.routes.adult.files = failingPurge(realAdult);
      t.routes.forms.files = failingPurge(realForm);
      try {
        answers.push(
          await t.post(
            `${BASE}/delete`,
            { communitySlug: slug, submissionId: submitted.id },
            owner.accessToken,
          ),
        );
        answers.push(
          await t.post(
            `${FORMS}/delete-now`,
            { communitySlug: slug, id: formWithFile.formId },
            owner.accessToken,
          ),
        );
      } finally {
        t.routes.adult.files = realAdult;
        t.routes.forms.files = realForm;
      }
      expect(answers.map((answer) => answer.status)).toEqual([200, 204]);
      expect(JSON.parse(answers[0]!.text)).toEqual({ deleted: true });
      const released = t.log
        .slice(logsBefore)
        .filter((line) => line.message.startsWith("form_attachment_release"));
      const expected = {
        message: "form_attachment_release_failed",
        fields: { errorClass: "StoreError", expected: 1 },
      };
      expect(released).toEqual([expected, expected]);
      expect(JSON.stringify(released)).not.toMatch(UUID_IN_TEXT);
    });
  },
);
