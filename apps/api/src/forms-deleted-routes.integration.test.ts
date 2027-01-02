import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { fileKey, uploadKey } from "@community-hub/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { pdfBytes, type FileForm, type World } from "./test-support/forms-public-harness.js";

// Unused by the other integration files: each file owns its port.
const PORT = 18815;
const FORMS = "/v1/forms";
const ENQUIRIES = "/v1/enquiries";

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

type Listed = {
  items: { id: string; title: string; deletedBy: string; deletedAt: string; purgeAfter: string }[];
  nextCursor: string | null;
};

describe("the Deleted list of forms (ADR 0056)", { timeout: 600_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let slug: string;
  let owner: Session;

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib);
    await t.start();
    w = await t.h.newWorld("fx");
    slug = await t.slugOf(w.scope);
    owner = await t.owner(w.scope);
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  const call = (path: string, body: Record<string, unknown>, session: Session = owner) =>
    t.post(path, { communitySlug: slug, ...body }, session.accessToken);

  async function listed(session: Session = owner): Promise<Listed["items"]> {
    const answer = await call(`${FORMS}/deleted/list`, {}, session);
    expect(answer.status, answer.text).toBe(200);
    return (JSON.parse(answer.text) as Listed).items;
  }

  async function linked(submissionId: string): Promise<string> {
    const rows = await t.direct<{ file_id: string }[]>`
      select file_id::text as file_id from app.form_submission_files
      where submission_id = ${submissionId}::uuid
    `;
    return rows[0]!.file_id;
  }

  let submits = 0;
  async function submitFile(form: FileForm, child = false) {
    const bytes = pdfBytes();
    const up = await t.h.uploadFile(w.scope, form, bytes);
    submits += 1;
    const answer = await t.h.post(
      t.h.fileBody(w.scope, form, up.token, child ? { under_18: true } : {}),
      { "x-community-hub-client-ip": `198.18.1.${submits}` },
    );
    expect(answer.status, answer.text).toBe(201);
    const reference = (JSON.parse(answer.text) as { reference: string }).reference;
    const saved = (await t.h.submissionRows(w.scope)).find((r) => r.reference === reference)!;
    const fileId = await linked(saved.id);
    t.h.store.put(uploadKey(w.scope, fileId), bytes);
    return { id: saved.id, fileId };
  }

  const live = (fileId: string) =>
    [uploadKey(w.scope, fileId), fileKey(w.scope, fileId)].filter((key) =>
      t.h.store.objects.has(key),
    ).length;

  async function inbox(): Promise<string[]> {
    const answer = await call(`${ENQUIRIES}/list`, {});
    expect(answer.status, answer.text).toBe(200);
    return (JSON.parse(answer.text) as { rows: { id: string }[] }).rows.map((row) => row.id);
  }

  async function audits(formId: string) {
    return (await t.auditRows(w.scope.orgId, "forms.form.%")).filter((row) =>
      row.target_ids.includes(formId),
    );
  }

  it("hides a form with its enquiries, takes a child's file at once, and gives the rest back", async () => {
    const form = await t.h.addFileForm(w.scope, "Restore me");
    const adult = await submitFile(form);
    const child = await submitFile(form, true);
    expect(await inbox()).toEqual(expect.arrayContaining([adult.id, child.id]));

    const removed = await call(`${FORMS}/delete`, { formId: form.formId });
    expect(removed.status, removed.text).toBe(200);
    expect(JSON.parse(removed.text)).toEqual({ submissionsDeleted: 2 });
    expect(live(child.fileId)).toBe(0);
    expect(live(adult.fileId)).toBe(2);

    // Nothing of it anywhere.
    const hidden = [
      await call(`${FORMS}/get`, { formId: form.formId }),
      await call(`${ENQUIRIES}/get`, { submissionId: adult.id }),
      await call(`${ENQUIRIES}/attachment/open`, {
        submissionId: adult.id,
        fieldKey: form.fileKey,
      }),
      await call(`${ENQUIRIES}/child-field/view`, {
        submissionId: child.id,
        fieldKey: form.nameKey,
      }),
      await call(`${ENQUIRIES}/child-attachment/open`, {
        submissionId: child.id,
        fieldKey: form.fileKey,
      }),
      await t.h.post(t.h.fileBody(w.scope, form, crypto.randomUUID())),
      await t.h.get(w.scope.communityId, form.slug),
    ];
    expect(hidden.map((answer) => answer.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    expect(await inbox()).not.toContain(adult.id);
    expect((await call(`${ENQUIRIES}/recent`, {})).text).not.toContain(adult.id);
    expect((await call(`${ENQUIRIES}/export`, {})).text).not.toContain("Restore me");
    expect((await call(`${FORMS}/list`, {})).text).not.toContain(form.formId);

    const answer = await call(`${FORMS}/deleted/list`, {});
    expect(answer.headers.get("cache-control")).toBe("private, no-store");
    const row = (JSON.parse(answer.text) as Listed).items.find((item) => item.id === form.formId)!;
    expect(row.title).toBe("Restore me");
    expect(Date.parse(row.purgeAfter) - Date.parse(row.deletedAt)).toBe(720 * 3_600_000);

    await t.h.settle();
    const mailed = t.h.calls.mail.length;
    const restored = await call(`${FORMS}/restore`, { id: form.formId });
    expect(restored.status, restored.text).toBe(204);
    // A restore sends nothing again, and nothing late.
    await t.h.settle();
    expect(t.h.calls.mail).toHaveLength(mailed);
    const detail = await call(`${FORMS}/get`, { formId: form.formId });
    expect(JSON.parse(detail.text)).toMatchObject({ status: "inactive" });
    // Still closed to the public until staff switch it on.
    expect((await t.h.get(w.scope.communityId, form.slug)).status).toBe(404);
    expect(await inbox()).toEqual(expect.arrayContaining([adult.id, child.id]));
    for (const id of [adult.id, child.id]) {
      expect((await call(`${ENQUIRIES}/get`, { submissionId: id })).status).toBe(200);
    }
    const opened = await call(`${ENQUIRIES}/attachment/open`, {
      submissionId: adult.id,
      fieldKey: form.fileKey,
    });
    expect(opened.status, opened.text).toBe(200);
    // The link is to an object that is still there.
    const link = t.h.store.callsOf("presignGet").at(-1)!.args as { key: string };
    expect(link.key).toBe(fileKey(w.scope, adult.fileId));
    expect(t.h.store.objects.has(link.key)).toBe(true);
    // The child's attachment is gone, as after any removed attachment.
    const gone = await call(`${ENQUIRIES}/child-attachment/open`, {
      submissionId: child.id,
      fieldKey: form.fileKey,
    });
    expect(gone.status, gone.text).toBe(404);

    const rows = await audits(form.formId);
    expect(rows.map((r) => [r.action, r.actor_id, r.target_ids])).toEqual([
      ["forms.form.deleted", owner.userId, [form.formId]],
      ["forms.form.restored", owner.userId, [form.formId]],
    ]);
  });

  it("Delete now removes the form, its files and a child's key, and only from the Deleted list", async () => {
    const form = await t.h.addFileForm(w.scope, "Gone for good");
    const adult = await submitFile(form);
    const child = await submitFile(form, true);
    expect((await call(`${FORMS}/delete-now`, { id: form.formId })).status).toBe(409);
    expect((await call(`${FORMS}/delete`, { formId: form.formId })).status).toBe(200);

    const removed = await call(`${FORMS}/delete-now`, { id: form.formId });
    expect(removed.status, removed.text).toBe(204);
    expect(live(adult.fileId) + live(child.fileId)).toBe(0);
    const left = await t.direct<{ n: number }[]>`
      select (
        (select count(*) from app.forms where id = ${form.formId}::uuid) +
        (select count(*) from app.form_submissions where form_id = ${form.formId}::uuid) +
        (select count(*) from app.form_submission_keys where submission_id = ${child.id}::uuid) +
        (select count(*) from app.files where id = any(${[adult.fileId, child.fileId]}::uuid[]))
      )::int as n
    `;
    expect(left[0]?.n).toBe(0);
    for (const path of ["restore", "delete-now"]) {
      const again = await call(`${FORMS}/${path}`, { id: form.formId });
      expect(again.status).toBe(409);
      expect(JSON.parse(again.text)).toEqual({ error: "not_restorable" });
    }
    expect((await audits(form.formId)).map((r) => r.action)).toEqual([
      "forms.form.deleted",
      "forms.form.deleted_now",
    ]);
  });

  it("needs enquiries.view as well for a form with enquiries, to see, restore or delete it now", async () => {
    const manager = await t.withRole(w.scope, owner, "manage-only", {
      permissions: ["forms.manage"],
    });
    const full = await t.h.addFileForm(w.scope, "Has enquiries");
    await submitFile(full);
    const empty = await t.h.addFileForm(w.scope, "Has none");
    for (const form of [full, empty]) {
      expect((await call(`${FORMS}/delete`, { formId: form.formId })).status).toBe(200);
    }

    const theirs = (await listed(manager)).map((item) => item.id);
    expect(theirs).toContain(empty.formId);
    expect(theirs).not.toContain(full.formId);
    expect((await listed()).map((item) => item.id)).toContain(full.formId);

    const denials = async () =>
      (await t.auditRows(w.scope.orgId, "forms.permission.denied")).filter(
        (row) => row.actor_id === manager.userId,
      ).length;
    const before = await denials();
    for (const path of ["restore", "delete-now"]) {
      expect((await call(`${FORMS}/${path}`, { id: full.formId }, manager)).status, path).toBe(403);
    }
    expect(await denials()).toBe(before + 2);
    expect((await listed()).map((item) => item.id)).toContain(full.formId);
    expect((await call(`${FORMS}/restore`, { id: empty.formId }, manager)).status).toBe(204);
  });

  it("writes a refusal in the transaction that holds the form, needing no second connection", async () => {
    const manager = await t.withRole(w.scope, owner, "manage-one-connection", {
      permissions: ["forms.manage"],
    });
    const form = await t.h.addFileForm(w.scope, "One connection");
    await submitFile(form);
    const denials = async () =>
      (await t.auditRows(w.scope.orgId, "forms.permission.denied")).filter(
        (row) => row.actor_id === manager.userId,
      ).length;

    /** The call with all but one connection of the app pool (four) taken by somebody else. */
    async function refusedWithOne(path: string, body: Record<string, unknown>) {
      const before = await denials();
      const taken = [await t.app.reserve(), await t.app.reserve(), await t.app.reserve()];
      const release = () => {
        for (const connection of taken.splice(0)) {
          connection.release();
        }
      };
      const answering = call(path, body, manager);
      let timer: NodeJS.Timeout | undefined;
      const first = await Promise.race([
        answering.then((answer) => answer.status),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("hung"), 3_000);
        }),
      ]);
      clearTimeout(timer);
      release();
      await answering;
      expect(first, path).toBe(403);
      expect(await denials(), path).toBe(before + 1);
    }

    await refusedWithOne(`${FORMS}/delete`, { formId: form.formId });
    expect((await call(`${FORMS}/delete`, { formId: form.formId })).status).toBe(200);
    await refusedWithOne(`${FORMS}/restore`, { id: form.formId });
    await refusedWithOne(`${FORMS}/delete-now`, { id: form.formId });
  });

  it("refuses a restore whose address another form now uses", async () => {
    const first = await t.h.addFileForm(w.scope, "Same address");
    expect((await call(`${FORMS}/delete`, { formId: first.formId })).status).toBe(200);
    await t.h.addFileForm(w.scope, "Same address");
    const refused = await call(`${FORMS}/restore`, { id: first.formId });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.text)).toEqual({ error: "slug_taken" });
  });

  it("refuses a restore into a full list of 200 forms", async () => {
    const form = await t.h.addFileForm(w.scope, "One too many");
    expect((await call(`${FORMS}/delete`, { formId: form.formId })).status).toBe(200);
    await t.direct`
      insert into app.forms (
        org_id, community_id, id, title, slug, status, row_version, created_by, created_at, updated_at
      )
      select ${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, gen_random_uuid(),
        'Filler', 'filler-' || n, 'inactive', 1, ${owner.userId}::uuid, now(), now()
      from generate_series(
        1,
        200 - (select count(*)::int from app.forms
               where community_id = ${w.scope.communityId}::uuid
                 and deleted_at is null and system_key is null)
      ) as n
    `;
    const refused = await call(`${FORMS}/restore`, { id: form.formId });
    expect(refused.status, refused.text).toBe(409);
    expect(JSON.parse(refused.text)).toEqual({ error: "limit_reached" });
    await t.direct`
      delete from app.forms
      where community_id = ${w.scope.communityId}::uuid and title = 'Filler'
    `;
    expect((await call(`${FORMS}/restore`, { id: form.formId })).status).toBe(204);
  });

  it("ends a Restore and a Delete now at the same moment in one clean result", async () => {
    for (let round = 0; round < 5; round += 1) {
      const form = await t.h.addFileForm(w.scope, `Both at once ${round}`);
      expect((await call(`${FORMS}/delete`, { formId: form.formId })).status).toBe(200);
      const answers = await Promise.all([
        call(`${FORMS}/restore`, { id: form.formId }),
        call(`${FORMS}/delete-now`, { id: form.formId }),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([204, 409]);
    }
  });

  it("ends a form delete and one enquiry's delete at the same moment without a 500", async () => {
    for (let round = 0; round < 5; round += 1) {
      const form = await t.h.addFileForm(w.scope, `Enquiry and form ${round}`);
      const child = await submitFile(form, true);
      const [one, whole] = await Promise.all([
        call(`${ENQUIRIES}/delete`, { submissionId: child.id }),
        call(`${FORMS}/delete`, { formId: form.formId }),
      ]);
      expect([200, 404]).toContain(one.status);
      expect(whole.status, whole.text).toBe(200);
      expect(live(child.fileId)).toBe(0);
    }
  });
});
