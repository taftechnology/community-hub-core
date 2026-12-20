import { addMember } from "@community-hub/access/testing";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFormsRepository } from "@community-hub/forms";
import { openChildField } from "@community-hub/forms/child-view";
import { newId } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEnquiriesHarness,
  kmsCalls,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, type World } from "./test-support/forms-public-harness.js";

const PORT = 18712;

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
});
