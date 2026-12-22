import { revokeRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { allocateNewCommunity } from "@community-hub/entitlements";
import { createFormsRepository } from "@community-hub/forms";
import { CHILD_ATTACHMENT_SQL, openChildField } from "@community-hub/forms/child-view";
import { newId } from "@community-hub/db";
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
  pdfBytes,
  type FileForm,
  type Scope,
  type World,
} from "./test-support/forms-public-harness.js";

const PORT = 18712;
// The auth host: a known hostname the gate passes to a tenant route, so the route's own check decides.
const AUTH_HOST = "auth.au.example.test";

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
const VIEW = "/v1/enquiries/child-field/view";

// Unusual on purpose: a substring hit is never a coincidence.
const CHILD_NAME = { first: "Childsentinel", last: "Omegaquill" };
const CHILD_NOTE = "Childnote-Marzipan";
const CHILD_SECRET = "Childsecret-Walrus";

describe("the Community Admin's View of a child's form field", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let slug: string;
  let admin: Session;
  let orgAdmin: Session;
  let viewer: Session;
  let child: { id: string; reference: string };
  let adult: { id: string; reference: string };

  const fresh = (userId: string) => t.setFresh(userId, t.h.now());

  const view = (
    session: Session | undefined,
    body: { submissionId: string; fieldKey: string },
    community = slug,
  ) => t.post(VIEW, { communitySlug: community, ...body }, session?.accessToken);

  const rowsOf = (action: string) => t.auditRows(w.scope.orgId, action);

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib);
    await t.start();
    w = await t.h.newWorld("childview");
    slug = await t.slugOf(w.scope);
    admin = await t.owner(w.scope);
    orgAdmin = await t.withRole(w.scope, admin, "orgadmin", { builtIn: "org_admin" });
    viewer = await t.withRole(w.scope, admin, "viewer", { permissions: ["enquiries.view"] });
    child = await t.seed(w, {
      at: CLOCK,
      child: true,
      answers: { [w.keys.name]: CHILD_NAME, [w.keys.note]: CHILD_NOTE },
      restricted: { [w.keys.secret]: CHILD_SECRET },
    });
    adult = await t.seed(w, {
      at: CLOCK,
      answers: { [w.keys.name]: { first: "Adult", last: "Person" } },
    });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  it("opens one field for a Community Admin: the value, no-store, one ids-only audit row and one KMS Decrypt (pins 26, 92)", async () => {
    await fresh(admin.userId);
    const before = (await rowsOf("forms.child_field.viewed")).length;
    t.resetKms();
    const answered = await view(admin, { submissionId: child.id, fieldKey: w.keys.note });
    expect(answered.status, answered.text).toBe(200);
    expect(JSON.parse(answered.text)).toEqual({ value: CHILD_NOTE });
    expect(answered.headers.get("cache-control")).toBe("no-store");
    expect(kmsCalls.decrypt).toBe(1);
    expect(kmsCalls.generateDataKey).toBe(0);

    const after = await rowsOf("forms.child_field.viewed");
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({
      actor_id: admin.userId,
      purpose: "forms.child_view.field",
      target_ids: [child.id, w.keys.note],
    });
    for (const value of [CHILD_NOTE, CHILD_SECRET, CHILD_NAME.first]) {
      expect(after.at(-1)?.text).not.toContain(value);
    }
  });

  it("returns a structured value as it was answered, and a restricted one too (the Admin is the only reader)", async () => {
    await fresh(admin.userId);
    const name = await view(admin, { submissionId: child.id, fieldKey: w.keys.name });
    expect(JSON.parse(name.text)).toEqual({ value: CHILD_NAME });
    await fresh(admin.userId);
    const secret = await view(admin, { submissionId: child.id, fieldKey: w.keys.secret });
    expect(JSON.parse(secret.text)).toEqual({ value: CHILD_SECRET });
    await fresh(admin.userId);
    // A question the child left unanswered has no value.
    const blank = await view(admin, { submissionId: child.id, fieldKey: w.keys.email });
    expect(blank.status).toBe(200);
    expect(JSON.parse(blank.text)).toEqual({ value: null });
  });

  it("pin 20: an organisation admin without the Community Admin role here is refused, with a denial row, and the check is kept", async () => {
    await fresh(orgAdmin.userId);
    const before = (await rowsOf("forms.permission.denied")).length;
    const viewedBefore = (await rowsOf("forms.child_field.viewed")).length;
    const refused = await view(orgAdmin, { submissionId: child.id, fieldKey: w.keys.note });
    expect(refused.status).toBe(403);
    expect(refused.text).toBe("");
    expect(refused.headers.get("cache-control")).toBe("no-store");
    const denied = await rowsOf("forms.permission.denied");
    expect(denied.length).toBe(before + 1);
    expect(denied.at(-1)).toMatchObject({
      actor_id: orgAdmin.userId,
      purpose: "forms.child_view.field",
      target_ids: [child.id],
    });
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewedBefore);
    expect(await t.freshAt(orgAdmin.userId)).not.toBeNull();

    await fresh(viewer.userId);
    const holder = await view(viewer, { submissionId: child.id, fieldKey: w.keys.note });
    expect(holder.status).toBe(403);
    expect(holder.text).not.toContain(CHILD_NOTE);
  });

  it("pin 21: each field needs its own fresh second factor: a second View asks again", async () => {
    await fresh(admin.userId);
    const first = await view(admin, { submissionId: child.id, fieldKey: w.keys.note });
    expect(first.status).toBe(200);
    expect(await t.freshAt(admin.userId)).toBeNull();
    const second = await view(admin, { submissionId: child.id, fieldKey: w.keys.name });
    expect(second.status).toBe(403);
    expect(JSON.parse(second.text)).toEqual({ code: "fresh_required" });
    expect(second.text).not.toContain(CHILD_NAME.first);
    await fresh(admin.userId);
    expect((await view(admin, { submissionId: child.id, fieldKey: w.keys.name })).status).toBe(200);
    expect(await t.freshAt(admin.userId)).toBeNull();
  });

  it("ADR 0017: a View refused for want of a fresh factor writes one ids-only denial row and no value", async () => {
    const recovering = await t.withRole(w.scope, admin, "norecover", {
      builtIn: "community_admin",
    });
    await t.setFresh(recovering.userId, null);
    const viewedBefore = (await rowsOf("forms.child_field.viewed")).length;
    const before = (await rowsOf("forms.permission.denied")).length;
    const notFresh = await view(recovering, { submissionId: child.id, fieldKey: w.keys.note });
    expect(notFresh.status).toBe(403);
    expect(JSON.parse(notFresh.text)).toEqual({ code: "fresh_required" });
    await fresh(recovering.userId);
    await t.setRecovery(recovering.userId);
    const recovery = await view(recovering, { submissionId: child.id, fieldKey: w.keys.note });
    expect(recovery.status).toBe(403);
    expect(JSON.parse(recovery.text)).toEqual({ code: "recovery_session" });
    const denied = await rowsOf("forms.permission.denied");
    expect(denied.length).toBe(before + 2);
    for (const row of denied.slice(-2)) {
      expect(row).toMatchObject({
        actor_id: recovering.userId,
        purpose: "forms.child_view.field",
        target_ids: [child.id],
      });
      for (const value of [CHILD_NOTE, CHILD_SECRET, CHILD_NAME.first, w.keys.note]) {
        expect(row.text).not.toContain(value);
      }
    }
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewedBefore);
  });

  it("pin 21: a recovery session is refused with its own code and opens nothing", async () => {
    const recovering = await t.withRole(w.scope, admin, "recovery", { builtIn: "community_admin" });
    await fresh(recovering.userId);
    await t.setRecovery(recovering.userId);
    const viewedBefore = (await rowsOf("forms.child_field.viewed")).length;
    const refused = await view(recovering, { submissionId: child.id, fieldKey: w.keys.note });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text)).toEqual({ code: "recovery_session" });
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewedBefore);
  });

  it("pin 22: a refusal before the check never uses it up: a missing id, an adult's id, a wrong community and a wrong key", async () => {
    await fresh(admin.userId);
    const stamp = await t.freshAt(admin.userId);
    expect(stamp).not.toBeNull();
    const refusals = [
      await view(admin, { submissionId: newId(), fieldKey: w.keys.note }),
      await view(admin, { submissionId: adult.id, fieldKey: w.keys.name }),
      await view(admin, { submissionId: child.id, fieldKey: newId() }),
    ];
    for (const refused of refusals) {
      expect(refused.status).toBe(404);
      expect(refused.text).toBe("");
    }
    expect(await t.freshAt(admin.userId)).toEqual(stamp);

    // The same Community Admin in another community of another organisation has no standing here.
    const other = await t.h.newWorld("childother");
    const otherSlug = await t.slugOf(other.scope);
    const otherAdmin = await t.owner(other.scope);
    await fresh(otherAdmin.userId);
    const crossed = await view(
      otherAdmin,
      { submissionId: child.id, fieldKey: w.keys.note },
      otherSlug,
    );
    expect(crossed.status).toBe(404);
    expect(await t.freshAt(otherAdmin.userId)).not.toBeNull();
    const intruder = await view(
      otherAdmin,
      { submissionId: child.id, fieldKey: w.keys.note },
      slug,
    );
    expect(intruder.status).toBe(403);
    expect(await t.freshAt(otherAdmin.userId)).not.toBeNull();

    // No session, a bad body and an unknown community never reach the check either.
    expect((await view(undefined, { submissionId: child.id, fieldKey: w.keys.note })).status).toBe(
      401,
    );
    expect((await t.post(VIEW, { communitySlug: slug }, admin.accessToken)).status).toBe(400);
    expect(
      (await view(admin, { submissionId: child.id, fieldKey: w.keys.note }, "no-such-community"))
        .status,
    ).toBe(403);
    expect(await t.freshAt(admin.userId)).toEqual(stamp);
  });

  it("pin 25: a field key that is not in the submission's own version is 404, though the current version has it", async () => {
    const forms = createFormsRepository({ sql: t.app, clock: t.h.clock });
    const detail = await forms.getForm(w.scope, w.formId);
    const added = newId();
    const draft = await forms.saveDraft(w.scope, {
      formId: w.formId,
      expectedRowVersion: detail.rowVersion,
      title: detail.title,
      definition: {
        ...(detail.published!.definition as object),
        fields: [
          ...(detail.published!.definition.fields as unknown[]),
          { key: added, type: "text", label: "Added later", required: false, width: "full" },
        ],
      } as never,
      settings: detail.published!.settings,
    });
    await forms.publish(w.scope, { formId: w.formId, expectedRowVersion: draft.rowVersion });
    await fresh(admin.userId);
    const refused = await view(admin, { submissionId: child.id, fieldKey: added });
    expect(refused.status).toBe(404);
    expect(await t.freshAt(admin.userId)).not.toBeNull();
    // A question of the version the child answered still opens.
    const opened = await view(admin, { submissionId: child.id, fieldKey: w.keys.note });
    expect(opened.status).toBe(200);
  });

  it("review fix: a refusal for an adult's submission or a field not in the version writes one ids-only denial row and no value", async () => {
    await fresh(admin.userId);
    const viewedBefore = (await rowsOf("forms.child_field.viewed")).length;
    const before = (await rowsOf("forms.permission.denied")).length;
    const strangeField = newId();
    const notChild = await view(admin, { submissionId: adult.id, fieldKey: w.keys.name });
    const notInVersion = await view(admin, { submissionId: child.id, fieldKey: strangeField });
    expect(notChild.status).toBe(404);
    expect(notInVersion.status).toBe(404);
    const denied = await rowsOf("forms.permission.denied");
    expect(denied.length).toBe(before + 2);
    const [first, second] = denied.slice(-2);
    expect(first).toMatchObject({
      actor_id: admin.userId,
      purpose: "forms.child_view.field",
      target_ids: [adult.id],
    });
    expect(second).toMatchObject({
      actor_id: admin.userId,
      purpose: "forms.child_view.field",
      target_ids: [child.id],
    });
    for (const row of [first, second]) {
      for (const value of [CHILD_NOTE, CHILD_SECRET, CHILD_NAME.first, strangeField]) {
        expect(row?.text).not.toContain(value);
      }
    }
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewedBefore);
  });

  it("review fix: a child's submission gone by the second step writes one ids-only denial row and no value", async () => {
    const gone = await t.seed(w, {
      at: CLOCK,
      child: true,
      answers: { [w.keys.note]: CHILD_NOTE },
    });
    const input = { actorUserId: admin.userId, submissionId: gone.id, fieldKey: w.keys.note };
    const deps = { access: { allowed: async () => true }, sealer: t.h.sealer };
    const before = (await rowsOf("forms.permission.denied")).length;
    const viewedBefore = (await rowsOf("forms.child_field.viewed")).length;
    // Transaction A found it; it is deleted before transaction B runs.
    await t.direct`delete from app.form_submissions where id = ${gone.id}::uuid`;
    const result = await t.inScope(w.scope, (tx) => openChildField(tx, deps, input));
    expect(result).toEqual({ ok: false, refusal: "not_found" });
    const denied = await rowsOf("forms.permission.denied");
    expect(denied.length).toBe(before + 1);
    expect(denied.at(-1)).toMatchObject({
      actor_id: admin.userId,
      purpose: "forms.child_view.field",
      target_ids: [gone.id],
    });
    expect(denied.at(-1)?.text).not.toContain(CHILD_NOTE);
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewedBefore);
  });

  it("pin 26: one viewed row per View and one denial row per refusal, and a refusal at the check writes no viewed row", async () => {
    await fresh(admin.userId);
    const viewed = (await rowsOf("forms.child_field.viewed")).length;
    const denied = (await rowsOf("forms.permission.denied")).length;
    await view(admin, { submissionId: child.id, fieldKey: w.keys.note });
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewed + 1);
    const notFresh = await view(admin, { submissionId: child.id, fieldKey: w.keys.note });
    expect(notFresh.status).toBe(403);
    expect((await rowsOf("forms.child_field.viewed")).length).toBe(viewed + 1);
    await fresh(viewer.userId);
    await view(viewer, { submissionId: child.id, fieldKey: w.keys.note });
    await view(viewer, { submissionId: child.id, fieldKey: w.keys.name });
    // The viewer's two role refusals and the admin's refusal at the check: one row each.
    expect((await rowsOf("forms.permission.denied")).length).toBe(denied + 3);
  });

  it("is 403 when the community has no module.forms, and writes no denial row", async () => {
    const bare = await t.h.newWorld("childnoent", { entitled: false });
    const bareSlug = await t.slugOf(bare.scope);
    const owner = await t.owner(bare.scope);
    const refused = await view(owner, { submissionId: child.id, fieldKey: w.keys.note }, bareSlug);
    expect(refused.status).toBe(403);
    expect(await t.auditRows(bare.scope.orgId, "forms.permission.denied")).toEqual([]);
    expect(await t.freshAt(owner.userId)).not.toBeNull();
  });

  // ---- Task 19: a child's attachment open, and child-field/view on a file field ----------------

  describe("child attachment open (Task 19)", () => {
    const OPEN = "/v1/enquiries/child-attachment/open";
    const DENIED = "forms.permission.denied";
    const OPENED = "forms.child_attachment.opened";
    const PURPOSE = "forms.child_view.attachment";
    // Unusual on purpose: a substring hit is never a coincidence.
    const FILE_NAME = "Sentinel-Child-Zebra.pdf";
    // The fake store's presigned address: the one value a test must never find in a log or row.
    const SIGNED_URL = "https://download.invalid/signed";

    type Filed = { id: string; reference: string; fieldKey: string };

    let fw: FileForm;
    let childFile: Filed;
    let adultFile: Filed;
    let childNoFile: Filed;
    let sib: Scope;
    let sibSlug: string;
    let sibAdmin: Session;
    let other: World;
    let otherSlug: string;
    let otherAdmin: Session;

    const open = (
      session: Session | undefined,
      submissionId: string,
      fieldKey: string,
      community = slug,
    ) => t.post(OPEN, { communitySlug: community, submissionId, fieldKey }, session?.accessToken);

    const attachRows = (action: string, orgId = w.scope.orgId) => t.auditRows(orgId, action);

    /** Synthetic JPEG bytes: the start-of-image marker, padded. */
    function jpegBytes(size = 2048): Uint8Array {
      const bytes = new Uint8Array(size).fill(0x20);
      bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
      return bytes;
    }

    /**
     * Submits one form of the file form through the public route. `file: false` sends no file
     * answer (a field with no attachment). `child` sets under_18, which makes the submission a child's.
     */
    async function submit(
      form: FileForm,
      options: {
        child: boolean;
        file?: boolean;
        contentType?: string;
        name?: string;
        bytes?: Uint8Array;
      },
    ): Promise<Filed> {
      let body: Record<string, unknown>;
      if (options.file === false) {
        body = {
          community: w.scope.communityId,
          form: form.slug,
          version: form.version,
          token: newId(),
          turnstile_token: "synthetic-token",
          under_18: options.child,
          answers: { [form.nameKey]: { first: "Sentinel", last: "Alpha" } },
        };
      } else {
        const contentType = options.contentType ?? "application/pdf";
        const up = await t.h.uploadFile(w.scope, form, options.bytes ?? pdfBytes(), {
          contentType,
        });
        body = t.h.fileBody(w.scope, form, up.token, options.child ? { under_18: true } : {}, {
          [form.fileKey]: { upload: up.token, name: options.name ?? FILE_NAME },
        });
      }
      const answer = await t.h.post(body);
      expect(answer.status).toBe(201);
      const reference = (JSON.parse(answer.text) as { reference: string }).reference;
      const saved = (await t.h.submissionRows(w.scope)).find((r) => r.reference === reference);
      expect(saved).toBeDefined();
      return { id: saved!.id, reference, fieldKey: form.fileKey };
    }

    async function fileIdOf(submissionId: string): Promise<string> {
      const rows = await t.direct<{ file_id: string }[]>`
        select file_id::text as file_id from app.form_submission_files
        where submission_id = ${submissionId}::uuid
      `;
      return rows[0]!.file_id;
    }

    async function release(submissionId: string): Promise<void> {
      await t.direct`
        update app.form_submission_files set submission_id = null
        where submission_id = ${submissionId}::uuid
      `;
    }

    async function setFileStatus(submissionId: string, status: string): Promise<void> {
      const fileId = await fileIdOf(submissionId);
      await t.direct`update app.files set status = ${status} where id = ${fileId}::uuid`;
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
      await allocateNewCommunity(t.platform as never, {
        organisationId: orgId,
        communityId,
        now: CLOCK,
      });
      return { orgId, communityId };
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
      fw = await t.h.addFileForm(w.scope, "Child attachment");
      childFile = await submit(fw, { child: true });
      adultFile = await submit(fw, { child: false });
      childNoFile = await submit(fw, { child: true, file: false });
      other = await t.h.newWorld("childattach-x");
      otherSlug = await t.slugOf(other.scope);
      otherAdmin = await t.owner(other.scope);
      sib = await siblingCommunity(w.scope.orgId);
      sibSlug = await t.slugOf(sib);
      sibAdmin = await t.withRole(sib, admin, "sibling-admin", { builtIn: "community_admin" });
    }, 300_000);

    // ---- the role and the fresh factor (pins 51, 51a) -----------------------------------------

    it("FU-51-role a Community Admin only: an org admin and a holder of enquiries.view get the same 403, one denial row each and no URL", async () => {
      resetSpies();
      await fresh(viewer.userId);
      const before = (await attachRows(DENIED)).length;
      const org = await open(orgAdmin, childFile.id, childFile.fieldKey);
      const holder = await open(viewer, childFile.id, childFile.fieldKey);
      expect(org.status).toBe(403);
      expect(holder.status).toBe(403);
      expect(org.text).toBe("");
      expect(holder.text).toBe("");
      const denied = await attachRows(DENIED);
      expect(denied.length).toBe(before + 2);
      expect(denied.slice(-2).map((r) => r.actor_id)).toEqual([orgAdmin.userId, viewer.userId]);
      for (const row of denied.slice(-2)) {
        expect(row).toMatchObject({ purpose: PURPOSE, target_ids: [childFile.id] });
      }
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-51-order the role refusal is decided before the lookup: a file, no file and a missing id answer the same 403", async () => {
      resetSpies();
      const withFile = await open(orgAdmin, childFile.id, childFile.fieldKey);
      const withoutFile = await open(orgAdmin, childNoFile.id, childNoFile.fieldKey);
      const missing = await open(orgAdmin, newId(), childFile.fieldKey);
      for (const answer of [withFile, withoutFile, missing]) {
        expect(answer.status).toBe(403);
        expect(answer.text).toBe("");
      }
      expect(withoutFile.headers.get("content-type")).toBe(withFile.headers.get("content-type"));
    });

    it("FU-51a-skip-factor each open asks for its own fresh factor, and a recovery session is refused with its own code", async () => {
      const recovering = await t.withRole(w.scope, admin, "attach-recovery", {
        builtIn: "community_admin",
      });
      await fresh(recovering.userId);
      await fresh(admin.userId);
      const first = await open(admin, childFile.id, childFile.fieldKey);
      expect(first.status).toBe(200);
      expect(await t.freshAt(admin.userId)).toBeNull();
      const second = await open(admin, childFile.id, childFile.fieldKey);
      expect(second.status).toBe(403);
      expect(JSON.parse(second.text)).toEqual({ code: "fresh_required" });
      expect(second.text).not.toContain(FILE_NAME);
      await t.setRecovery(recovering.userId);
      const recovery = await open(recovering, childFile.id, childFile.fieldKey);
      expect(recovery.status).toBe(403);
      expect(JSON.parse(recovery.text)).toEqual({ code: "recovery_session" });
    });

    it("FU-51a-consume-early a refusal before the check uses nothing up: a role refusal and a missing id keep the factor", async () => {
      await fresh(admin.userId);
      await fresh(viewer.userId);
      const stamp = await t.freshAt(admin.userId);
      const viewerStamp = await t.freshAt(viewer.userId);
      expect(stamp).not.toBeNull();
      expect(viewerStamp).not.toBeNull();
      const role = await open(viewer, childFile.id, childFile.fieldKey);
      expect(role.status).toBe(403);
      expect(await t.freshAt(viewer.userId)).toEqual(viewerStamp);
      const missing = await open(admin, newId(), childFile.fieldKey);
      expect(missing.status).toBe(404);
      expect(await t.freshAt(admin.userId)).toEqual(stamp);
    });

    // ---- the uniform 404 and the tenancy (pins 51b) -------------------------------------------

    it("FU-51b-adult an adult's file submission answers 404 with no URL and one denial row", async () => {
      resetSpies();
      await fresh(admin.userId);
      const before = (await attachRows(DENIED)).length;
      const answer = await open(admin, adultFile.id, adultFile.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await attachRows(DENIED)).length).toBe(before + 1);
      expect(await t.freshAt(admin.userId)).not.toBeNull();
    });

    it("FU-51b-community the lookup is scoped to the community in its statement, and a sibling community or another organisation gets 404 with no URL", async () => {
      resetSpies();
      expect(String(CHILD_ATTACHMENT_SQL)).toContain(
        "s.community_id = current_setting('app.community_id')::uuid",
      );
      const sibling = await open(sibAdmin, childFile.id, childFile.fieldKey, sibSlug);
      const foreign = await open(otherAdmin, childFile.id, childFile.fieldKey, otherSlug);
      for (const answer of [sibling, foreign]) {
        expect(answer.status).toBe(404);
        expect(answer.text).toBe("");
      }
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-51b-uniform the missing, adult's, no-attachment, text-field, sibling and other-organisation answers are byte-identical 404s", async () => {
      resetSpies();
      await fresh(admin.userId);
      const answers = [
        await open(admin, newId(), childFile.fieldKey),
        await open(admin, adultFile.id, adultFile.fieldKey),
        await open(admin, childNoFile.id, childNoFile.fieldKey),
        await open(admin, child.id, w.keys.note),
        await open(sibAdmin, childFile.id, childFile.fieldKey, sibSlug),
        await open(otherAdmin, childFile.id, childFile.fieldKey, otherSlug),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(404);
      }
      expect(new Set(answers.map((a) => a.text)).size).toBe(1);
      expect(new Set(answers.map((a) => a.headers.get("content-type"))).size).toBe(1);
    });

    // ---- the audit row and the link (pins 51c) ------------------------------------------------

    it("FU-51c-audit-ids one ids-only forms.child_attachment.opened row per open, with the child purpose, and no name or URL", async () => {
      resetSpies();
      await fresh(admin.userId);
      const before = (await attachRows(OPENED)).length;
      const answer = await open(admin, childFile.id, childFile.fieldKey);
      expect(answer.status).toBe(200);
      const rows = await attachRows(OPENED);
      expect(rows.length).toBe(before + 1);
      const fileId = await fileIdOf(childFile.id);
      expect(rows.at(-1)).toMatchObject({
        actor_id: admin.userId,
        purpose: PURPOSE,
        target_ids: [childFile.id, fileId],
      });
      expect(rows.at(-1)?.text).not.toContain(FILE_NAME);
      expect(rows.at(-1)?.text).not.toContain(SIGNED_URL);
    });

    it("FU-51c-expiry the link lasts 60 seconds, is attachment only, named <reference>-<field number>.pdf from the verified type, and no-store", async () => {
      resetSpies();
      await fresh(admin.userId);
      const answer = await open(admin, childFile.id, childFile.fieldKey);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({
        url: SIGNED_URL,
        disposition: "attachment",
        expires_in: 60,
      });
      const presigned = t.h.store.callsOf("presignGet");
      expect(presigned).toHaveLength(1);
      expect(presigned[0]?.args).toMatchObject({
        expiresSeconds: 60,
        disposition: "attachment",
        contentType: "application/pdf",
        // The number is the field's place among the answerable questions (name is 1, file is 2).
        filename: `${childFile.reference}-2.pdf`,
        cacheControl: "no-store",
      });
      expect(JSON.stringify(presigned[0]?.args)).not.toContain("Zebra");
    });

    it("FU-51c-inline a child's PDF and a child's JPEG are attachment, never inline", async () => {
      resetSpies();
      await fresh(admin.userId);
      const pdf = await open(admin, childFile.id, childFile.fieldKey);
      expect(pdf.status).toBe(200);
      const photo = await submit(fw, {
        child: true,
        contentType: "image/jpeg",
        name: "photo.jpg",
        bytes: jpegBytes(),
      });
      await fresh(admin.userId);
      const jpeg = await open(admin, photo.id, photo.fieldKey);
      expect(jpeg.status).toBe(200);
      expect(JSON.parse(jpeg.text).disposition).toBe("attachment");
      const [first, second] = t.h.store.callsOf("presignGet");
      expect(first?.args).toMatchObject({
        disposition: "attachment",
        contentType: "application/pdf",
      });
      expect(second?.args).toMatchObject({
        disposition: "attachment",
        contentType: "image/jpeg",
        filename: `${photo.reference}-2.jpg`,
      });
    });

    it("FU-51c-name the download name is the reference and the field number, never the visitor's name", async () => {
      resetSpies();
      await fresh(admin.userId);
      expect((await open(admin, childFile.id, childFile.fieldKey)).status).toBe(200);
      const [call] = t.h.store.callsOf("presignGet");
      expect(call?.args).toMatchObject({ filename: `${childFile.reference}-2.pdf` });
      expect(JSON.stringify(call?.args)).not.toContain(FILE_NAME);
    });

    // ---- the readiness of the file (pins 51d) -------------------------------------------------

    it("FU-51d-released a released link (no live submission) gets no URL, no opened row and no presign", async () => {
      resetSpies();
      const released = await submit(fw, { child: true });
      await release(released.id);
      await fresh(admin.userId);
      const before = (await attachRows(OPENED)).length;
      const answer = await open(admin, released.id, released.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await attachRows(OPENED)).length).toBe(before);
    });

    it("FU-51d-not-ready a file that is not ready gets no opened row, no URL and one denial row", async () => {
      resetSpies();
      const pending = await submit(fw, { child: true });
      await setFileStatus(pending.id, "checked");
      await fresh(admin.userId);
      const openedBefore = (await attachRows(OPENED)).length;
      const deniedBefore = (await attachRows(DENIED)).length;
      const answer = await open(admin, pending.id, pending.fieldKey);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await attachRows(OPENED)).length).toBe(openedBefore);
      expect((await attachRows(DENIED)).length).toBe(deniedBefore + 1);
    });

    // ---- denial rows for every refusal (amendment A5) -----------------------------------------

    it("FU-a5-404-row each 404 case writes one ids-only denial row: missing, adult's, no attachment, text field, sibling, other organisation, released and not ready", async () => {
      resetSpies();
      const released = await submit(fw, { child: true });
      await release(released.id);
      const notReady = await submit(fw, { child: true });
      await setFileStatus(notReady.id, "checked");
      const cases = [
        {
          label: "missing",
          session: admin,
          id: newId(),
          field: childFile.fieldKey,
          community: slug,
          orgId: w.scope.orgId,
        },
        {
          label: "adult",
          session: admin,
          id: adultFile.id,
          field: adultFile.fieldKey,
          community: slug,
          orgId: w.scope.orgId,
        },
        {
          label: "no attachment",
          session: admin,
          id: childNoFile.id,
          field: childNoFile.fieldKey,
          community: slug,
          orgId: w.scope.orgId,
        },
        {
          label: "text field",
          session: admin,
          id: child.id,
          field: w.keys.note,
          community: slug,
          orgId: w.scope.orgId,
        },
        {
          label: "sibling",
          session: sibAdmin,
          id: childFile.id,
          field: childFile.fieldKey,
          community: sibSlug,
          orgId: w.scope.orgId,
        },
        {
          label: "other organisation",
          session: otherAdmin,
          id: childFile.id,
          field: childFile.fieldKey,
          community: otherSlug,
          orgId: other.scope.orgId,
        },
        {
          label: "released",
          session: admin,
          id: released.id,
          field: released.fieldKey,
          community: slug,
          orgId: w.scope.orgId,
        },
        {
          label: "not ready",
          session: admin,
          id: notReady.id,
          field: notReady.fieldKey,
          community: slug,
          orgId: w.scope.orgId,
        },
      ];
      for (const c of cases) {
        const before = (await attachRows(DENIED, c.orgId)).length;
        const answer = await open(c.session, c.id, c.field, c.community);
        expect(answer.status, c.label).toBe(404);
        const after = await attachRows(DENIED, c.orgId);
        expect(after.length, c.label).toBe(before + 1);
        expect(after.at(-1)?.target_ids, c.label).toEqual([c.id]);
        expect(after.at(-1)?.text, c.label).not.toContain(FILE_NAME);
      }
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    it("FU-a5-factor-row a fresh-factor refusal writes one denial row in its own transaction, and the answer keeps its code", async () => {
      resetSpies();
      const stale = await t.withRole(w.scope, admin, "attach-stale", {
        builtIn: "community_admin",
      });
      await t.setFresh(stale.userId, null);
      const before = (await attachRows(DENIED)).length;
      const notFresh = await open(stale, childFile.id, childFile.fieldKey);
      expect(notFresh.status).toBe(403);
      expect(JSON.parse(notFresh.text)).toEqual({ code: "fresh_required" });
      const denied = await attachRows(DENIED);
      expect(denied.length).toBe(before + 1);
      expect(denied.at(-1)).toMatchObject({
        actor_id: stale.userId,
        purpose: PURPOSE,
        target_ids: [childFile.id],
      });
      expect(denied.at(-1)?.text).not.toContain(FILE_NAME);
      await fresh(stale.userId);
      await t.setRecovery(stale.userId);
      const recovery = await open(stale, childFile.id, childFile.fieldKey);
      expect(JSON.parse(recovery.text)).toEqual({ code: "recovery_session" });
      expect((await attachRows(DENIED)).length).toBe(before + 2);
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
    });

    // ---- transaction B and the link (amendment A5: each refusal writes its one denial row) -----

    it("FU-a5-b-404-row the submission or link gone between the factor and transaction B answers 404 with one denial row and no URL", async () => {
      resetSpies();
      const gone = await submit(fw, { child: true });
      await fresh(admin.userId);
      const openedBefore = (await attachRows(OPENED)).length;
      const deniedBefore = (await attachRows(DENIED)).length;
      t.routes.child.afterFactorConsumed = () => release(gone.id);
      const answer = await open(admin, gone.id, gone.fieldKey).finally(() => {
        t.routes.child.afterFactorConsumed = undefined;
      });
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await attachRows(OPENED)).length).toBe(openedBefore);
      const denied = await attachRows(DENIED);
      expect(denied.length).toBe(deniedBefore + 1);
      expect(denied.at(-1)).toMatchObject({ purpose: PURPOSE, target_ids: [gone.id] });
      expect(denied.at(-1)?.text).not.toContain(FILE_NAME);
    });

    it("FU-a5-b-role-row a role revoked between the factor and transaction B answers 403 with one denial row and no URL", async () => {
      resetSpies();
      const holder = await t.withRole(w.scope, admin, "attach-b-role", {
        builtIn: "community_admin",
      });
      await fresh(holder.userId);
      const openedBefore = (await attachRows(OPENED)).length;
      const deniedBefore = (await attachRows(DENIED)).length;
      t.routes.child.afterFactorConsumed = async () => {
        const grants = await t.direct<{ id: string }[]>`
          select id::text as id from app.community_role_grants
          where user_id = ${holder.userId}::uuid
        `;
        await t.inScope(w.scope, (tx) =>
          revokeRole(tx, {
            now: CLOCK,
            grantId: grants[0]!.id,
            scope: "community",
            actorUserId: admin.userId,
          }),
        );
      };
      const answer = await open(holder, childFile.id, childFile.fieldKey).finally(() => {
        t.routes.child.afterFactorConsumed = undefined;
      });
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      expect((await attachRows(OPENED)).length).toBe(openedBefore);
      const denied = await attachRows(DENIED);
      expect(denied.length).toBe(deniedBefore + 1);
      expect(denied.at(-1)).toMatchObject({
        actor_id: holder.userId,
        purpose: PURPOSE,
        target_ids: [childFile.id],
      });
      expect(denied.at(-1)?.text).not.toContain(FILE_NAME);
    });

    it("FU-a5-not-ready-row a file that stops being ready after the audit row gets 404, one denial row and no URL; the opened row stays (accepted over-report)", async () => {
      resetSpies();
      const flipped = await submit(fw, { child: true });
      await fresh(admin.userId);
      const openedBefore = (await attachRows(OPENED)).length;
      const deniedBefore = (await attachRows(DENIED)).length;
      t.routes.child.afterAuditRow = () => setFileStatus(flipped.id, "checked");
      const answer = await open(admin, flipped.id, flipped.fieldKey).finally(() => {
        t.routes.child.afterAuditRow = undefined;
      });
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      // Accepted over-report (the brief's A5 decision): the audit row written before signing stays.
      expect((await attachRows(OPENED)).length).toBe(openedBefore + 1);
      const denied = await attachRows(DENIED);
      expect(denied.length).toBe(deniedBefore + 1);
      expect(denied.at(-1)).toMatchObject({ purpose: PURPOSE, target_ids: [flipped.id] });
      expect(denied.at(-1)?.text).not.toContain(FILE_NAME);
    });

    // ---- fail closed (Task 18's review, applied from the start) -------------------------------

    it("FU-51-deny-fail-closed a failing denial write answers 500 with no URL", async () => {
      resetSpies();
      await t.direct`revoke insert on app.audit_events from app`;
      try {
        expect(await auditInsertGranted()).toBe(false);
        const answer = await open(orgAdmin, childFile.id, childFile.fieldKey);
        expect(answer.status).toBe(500);
        expect(answer.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        await t.direct`grant insert on app.audit_events to app`;
      }
      expect(await auditInsertGranted()).toBe(true);
    });

    it("FU-51-open-fail-closed a failing forms.child_attachment.opened write answers 500 with no URL and no presign", async () => {
      resetSpies();
      await fresh(admin.userId);
      await t.direct`revoke insert on app.audit_events from app`;
      try {
        expect(await auditInsertGranted()).toBe(false);
        const answer = await open(admin, childFile.id, childFile.fieldKey);
        expect(answer.status).toBe(500);
        expect(answer.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        await t.direct`grant insert on app.audit_events to app`;
      }
      expect(await auditInsertGranted()).toBe(true);
    });

    it("FU-a5-factor-fail-closed a failing fresh-factor denial write answers 500 with no URL", async () => {
      resetSpies();
      const stale = await t.withRole(w.scope, admin, "attach-factor-fail", {
        builtIn: "community_admin",
      });
      await t.setFresh(stale.userId, null);
      await t.direct`revoke insert on app.audit_events from app`;
      try {
        expect(await auditInsertGranted()).toBe(false);
        const answer = await open(stale, childFile.id, childFile.fieldKey);
        expect(answer.status).toBe(500);
        expect(answer.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        await t.direct`grant insert on app.audit_events to app`;
      }
      expect(await auditInsertGranted()).toBe(true);
    });

    // ---- the sentinel sweep (pin 67) ----------------------------------------------------------

    it("FU-67-child-url-log the sentinel file name and the signed URL are in no log, error body, audit row, clear column or store key", async () => {
      resetSpies();
      await fresh(admin.userId);
      const answer = await open(admin, childFile.id, childFile.fieldKey);
      expect(answer.status).toBe(200);
      expect(answer.text).toContain(SIGNED_URL);
      const refusal = await open(orgAdmin, childFile.id, childFile.fieldKey);
      const stale = await open(admin, childFile.id, childFile.fieldKey);
      for (const text of [refusal.text, stale.text]) {
        expect(text).not.toContain(FILE_NAME);
        expect(text).not.toContain(SIGNED_URL);
      }
      for (const text of await sweep(w.scope)) {
        expect(text).not.toContain(FILE_NAME);
        expect(text).not.toContain(SIGNED_URL);
      }
    });

    it("FU-files-503-order a wrong-host request with the files service absent gets the wrong-host 404, not the 503", async () => {
      resetSpies();
      const filesBefore = t.routes.child.files;
      t.routes.child.files = undefined;
      try {
        const wrongHost = await t.post(
          OPEN,
          { communitySlug: slug, submissionId: childFile.id, fieldKey: childFile.fieldKey },
          admin.accessToken,
          AUTH_HOST,
        );
        expect(wrongHost.status).toBe(404);
        expect(wrongHost.text).toBe("");
        // Anonymous on the right host: the session step still answers 401 before the 503.
        const anonymous = await open(undefined, childFile.id, childFile.fieldKey);
        expect(anonymous.status).toBe(401);
        // The right host, signed in, learns the service is absent: the 503, with no link.
        const rightHost = await open(admin, childFile.id, childFile.fieldKey);
        expect(rightHost.status).toBe(503);
        expect(rightHost.text).toBe("");
        expect(t.h.store.callsOf("presignGet")).toHaveLength(0);
      } finally {
        t.routes.child.files = filesBefore;
      }
    });

    // ---- child-field/view on a file field (Task 19) -------------------------------------------

    it("FU-view-file-shape child-field/view on a file field returns exactly name, type and size, and uses one fresh factor", async () => {
      const fileWorld = { scope: w.scope, formId: fw.formId } as unknown as World;
      const stored = await t.seed(fileWorld, {
        at: CLOCK,
        child: true,
        answers: {
          [fw.fileKey]: {
            name: FILE_NAME,
            type: "application/pdf",
            size: 2048,
            key: "uploads/Sentinel-Key-Zebra",
          },
        },
      });
      await fresh(admin.userId);
      const answer = await view(admin, { submissionId: stored.id, fieldKey: fw.fileKey });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({
        value: { name: FILE_NAME, type: "application/pdf", size: 2048 },
      });
      expect(answer.text).not.toContain("Sentinel-Key-Zebra");
      expect(await t.freshAt(admin.userId)).toBeNull();
    });
  });
});
