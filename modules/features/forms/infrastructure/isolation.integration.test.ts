import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, withAppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import {
  adultInput,
  childInput,
  connect,
  createFakeSealer,
  fixedRandom,
  makeCommunity,
  makeScope,
  manualClock,
  publishedForm,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createEnquiriesRepository } from "./enquiries.js";
import { countSystemSubmissionsIn, createFormsRepository, ensureSystemFormIn } from "./forms.js";
import { createOriginsRepository } from "./origins.js";
import { createFormsRateLimiter, FORMS_LIMITS } from "./rate-limit.js";
import { createRecipientsRepository } from "./recipients.js";
import { createSubmissionsRepository, readSubmissionFormTitlesIn } from "./submissions.js";

const NOW = new Date("2026-12-15T09:00:00Z");
const ACTOR = randomUUID();
const TOKEN = randomUUID();
const CHILD_TOKEN = randomUUID();
const USER = randomUUID();
const SHARED_ORIGIN = "https://parish.example.org";
const KEY_HASH = new Uint8Array(32).fill(5);

type Seeded = {
  scope: Scope;
  formId: string;
  versionId: string;
  adultId: string;
  childId: string;
  reference: string;
};

let direct: Direct;
let app: AppSql;
const clock = manualClock(NOW);
const sealer = createFakeSealer();
// The same random bytes in every scope, so every scope draws the same reference.
const adultRandom = fixedRandom([1, 2, 3, 4, 5, 6]);
const childRandom = fixedRandom([9, 8, 7, 6, 5, 4]);

let o1c1: Seeded;
let o1c2: Seeded;
let o2c1: Seeded;
let all: Seeded[];

const forms = () => createFormsRepository({ sql: app, clock });
const subsFor = (random: (length: number) => Uint8Array) =>
  createSubmissionsRepository({ sql: app, clock, random });
const enquiries = () => createEnquiriesRepository({ sql: app, clock, sealer });
const recipients = () => createRecipientsRepository({ sql: app });
const origins = () => createOriginsRepository({ sql: app });

async function seed(scope: Scope): Promise<Seeded> {
  const form = await publishedForm(forms(), scope, "Contact", ACTOR);
  const adult = await submit(app, sealer, subsFor(adultRandom), scope, adultInput(form, TOKEN));
  const child = await submit(
    app,
    sealer,
    subsFor(childRandom),
    scope,
    childInput(form, CHILD_TOKEN),
  );
  await recipients().save(scope, form.formId, [USER], NOW);
  await origins().save(scope, [SHARED_ORIGIN], NOW);
  return {
    scope,
    formId: form.formId,
    versionId: form.versionId,
    adultId: adult.id,
    childId: child.id,
    reference: adult.reference,
  };
}

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
  const first = await makeScope(direct);
  const second = await makeCommunity(direct, first.orgId);
  const third = await makeScope(direct);
  o1c1 = await seed(first);
  o1c2 = await seed(second);
  o2c1 = await seed(third);
  all = [o1c1, o1c2, o2c1];
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function code(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "no error",
    (error: unknown) => (error instanceof FormsError ? error.code : `other: ${String(error)}`),
  );
}

describe("isolation across two organisations and two communities of one", () => {
  it("every scope holds the same slug, reference and token", () => {
    expect(new Set(all.map((s) => s.reference)).size).toBe(1);
    expect(all.every((s) => s.reference === all[0]!.reference)).toBe(true);
  });

  it("pin 2: listing forms returns only the caller's organisation and community", async () => {
    for (const s of all) {
      const listed = await forms().listForms(s.scope);
      expect(listed.forms.map((f) => f.id)).toEqual([s.formId]);
      expect(listed.stats.total).toBe(1);
      expect(listed.stats.totalSubmissions).toBe(2);
    }
  });

  it("pin 3: a form of another community of the same organisation, or another organisation, is not found", async () => {
    for (const s of all) {
      for (const other of all.filter((o) => o !== s)) {
        expect(await code(forms().getForm(s.scope, other.formId))).toBe("not_found");
        expect(
          await code(forms().deleteForm(s.scope, { formId: other.formId, actorUserId: ACTOR })),
        ).toBe("not_found");
        expect(
          await code(forms().setStatus(s.scope, { formId: other.formId, action: "archive" })),
        ).toBe("not_found");
        expect(
          await code(forms().duplicateForm(s.scope, { formId: other.formId, actorUserId: ACTOR })),
        ).toBe("not_found");
        expect(
          await code(forms().publish(s.scope, { formId: other.formId, expectedRowVersion: 1 })),
        ).toBe("not_found");
      }
      expect((await forms().getForm(s.scope, s.formId)).id).toBe(s.formId);
    }
    const rows = await direct<
      { n: string }[]
    >`select count(*)::text as n from app.forms where id = any(${all.map((s) => s.formId)}::uuid[])`;
    expect(rows[0]!.n).toBe("3");
  });

  it("pin 4: the inbox lists, counts, reads and exports only the caller's rows", async () => {
    for (const s of all) {
      const list = await enquiries().list(s.scope, {});
      expect(list.total).toBe(2);
      expect(list.rows.map((r) => r.id).sort()).toEqual([s.adultId, s.childId].sort());
      const summary = await enquiries().summary(s.scope);
      expect(summary.total).toBe(2);
      const recent = await enquiries().recent(s.scope, 10);
      expect(recent.map((r) => r.id).sort()).toEqual([s.adultId, s.childId].sort());
      const exported = await enquiries().export(s.scope, {});
      expect(exported.rows.map((r) => r.id)).toEqual([s.adultId]);
      expect(exported.leftOut).toBe(1);
      for (const other of all.filter((o) => o !== s)) {
        expect(await code(enquiries().get(s.scope, other.adultId))).toBe("not_found");
      }
      const byReference = await enquiries().list(s.scope, {
        filters: { search: s.reference.toLowerCase() },
      });
      expect(byReference.rows.map((r) => r.id)).toEqual([s.adultId]);
    }
  });

  it("pin 5: a delete by id in another scope removes nothing, with the same reference and token in both", async () => {
    for (const s of all) {
      for (const other of all.filter((o) => o !== s)) {
        expect((await subsFor(adultRandom).deleteSubmission(s.scope, other.adultId)).deleted).toBe(
          false,
        );
        expect((await subsFor(adultRandom).deleteSubmission(s.scope, other.childId)).deleted).toBe(
          false,
        );
      }
    }
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions
      where id = any(${all.flatMap((s) => [s.adultId, s.childId])}::uuid[])
    `;
    expect(rows[0]!.n).toBe("6");
  });

  it("form titles by submission id are this scope's adult submissions only, in the query itself", async () => {
    const ids = [...all.flatMap((s) => [s.adultId, s.childId]), randomUUID(), "not-an-id"];
    // The owner connection is not held to the tenant policies, so only the statement's own `where`
    // can leave another scope's and a child's submission out.
    for (const connection of [direct, app]) {
      for (const s of all) {
        const titles = await withAppTransaction(connection, s.scope, (tx) =>
          readSubmissionFormTitlesIn(tx, s.scope, ids),
        );
        expect([...titles]).toEqual([[s.adultId, "Contact"]]);
      }
    }
    const none = await withAppTransaction(direct, o1c1.scope, (tx) =>
      readSubmissionFormTitlesIn(tx, o1c1.scope, []),
    );
    expect([...none]).toEqual([]);
  });

  it("pin 5: linking a contact across scopes links nothing", async () => {
    const link = subsFor(adultRandom);
    for (const s of all) {
      for (const other of all.filter((o) => o !== s)) {
        expect(await link.linkContact(s.scope, other.adultId, randomUUID())).toBe(false);
      }
    }
  });

  it("pin 6: a child's key row is unreadable from any other community or organisation", async () => {
    const reader = subsFor(childRandom);
    for (const s of all) {
      const own = await reader.readSubmissionKey(s.scope, s.childId);
      expect(own).not.toBeNull();
      for (const other of all.filter((o) => o !== s)) {
        expect(await reader.readSubmissionKey(s.scope, other.childId)).toBeNull();
      }
    }
  });

  it("pin 7: the limiter, recipients and origins of one community are invisible and untouched from another", async () => {
    const limiter = createFormsRateLimiter({ sql: app, now: clock.now });
    // Same key hash in every scope: each counts on its own.
    clock.set(NOW);
    for (let i = 0; i < 10; i += 1) {
      expect(await limiter.hit(o1c1.scope, FORMS_LIMITS.submit, KEY_HASH)).toBe(true);
    }
    expect(await limiter.hit(o1c1.scope, FORMS_LIMITS.submit, KEY_HASH)).toBe(false);
    expect(await limiter.hit(o1c2.scope, FORMS_LIMITS.submit, KEY_HASH)).toBe(true);
    expect(await limiter.hit(o2c1.scope, FORMS_LIMITS.submit, KEY_HASH)).toBe(true);

    // A stale row of one community survives a later hit by another community of the same organisation.
    clock.set(new Date(NOW.getTime() - 10 * 60_000));
    const stale = new Uint8Array(32).fill(6);
    expect(await limiter.hit(o1c2.scope, FORMS_LIMITS.submit, stale)).toBe(true);
    clock.set(NOW);
    expect(await limiter.hit(o1c1.scope, FORMS_LIMITS.submit, stale)).toBe(true);
    const staleRows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.public_rate_limits
      where community_id = ${o1c2.scope.communityId}::uuid and key_hash = ${Buffer.from(stale)}
    `;
    expect(staleRows[0]!.n).toBe("1");

    // Recipients: each form keeps its own list, and another community's form id is refused.
    const other = randomUUID();
    await recipients().save(o1c2.scope, o1c2.formId, [other], NOW);
    expect(await recipients().read(o1c1.scope, o1c1.formId)).toEqual([USER]);
    expect(await recipients().read(o1c2.scope, o1c2.formId)).toEqual([other]);
    expect(await recipients().read(o1c1.scope, o1c2.formId)).toEqual([]);
    expect(await code(recipients().save(o1c1.scope, o1c2.formId, [USER], NOW))).toBe("not_found");
    expect(await recipients().read(o1c2.scope, o1c2.formId)).toEqual([other]);

    // Origins: the same address in every community, saved and checked separately.
    await origins().save(o1c1.scope, [SHARED_ORIGIN, "https://only-one.example.org"], NOW);
    expect(await origins().read(o1c1.scope)).toEqual([
      "https://only-one.example.org",
      SHARED_ORIGIN,
    ]);
    expect(await origins().read(o1c2.scope)).toEqual([SHARED_ORIGIN]);
    expect(await origins().read(o2c1.scope)).toEqual([SHARED_ORIGIN]);
    expect(await origins().isAllowed(o1c2.scope, "https://only-one.example.org")).toBe(false);
    expect(await origins().isAllowed(o1c1.scope, "https://only-one.example.org")).toBe(true);
    await origins().save(o1c1.scope, [SHARED_ORIGIN], NOW);
    expect(await origins().read(o1c2.scope)).toEqual([SHARED_ORIGIN]);
  });

  it("pin 41: system forms are isolated per organisation and community, on a connection that bypasses RLS", async () => {
    const made: { s: Seeded; formId: string; versionId: string; count: number }[] = [];
    let count = 0;
    for (const s of all) {
      count += 1;
      const system = await withAppTransaction(app, s.scope, (tx) =>
        ensureSystemFormIn(tx, s.scope, "event_rsvp", { now: NOW }),
      );
      for (let i = 0; i < count; i += 1) {
        await submit(app, sealer, createSubmissionsRepository({ sql: app, clock }), s.scope, {
          ...adultInput({ formId: system.formId, versionId: system.version.id }, randomUUID()),
          exemptFromCap: true,
        });
      }
      made.push({ s, formId: system.formId, versionId: system.version.id, count });
    }
    // Three scopes, one slug, three forms.
    expect(new Set(made.map((m) => m.formId)).size).toBe(3);
    const slugs = await direct<{ slug: string }[]>`
      select slug from app.forms where id = any(${made.map((m) => m.formId)}::uuid[])
    `;
    expect(new Set(slugs.map((r) => r.slug))).toEqual(new Set(["system-event-rsvp"]));

    // The RLS-bypassing connection: only the statement itself keeps each scope apart.
    for (const m of made) {
      const again = await withAppTransaction(direct, m.s.scope, (tx) =>
        ensureSystemFormIn(tx, m.s.scope, "event_rsvp", { now: NOW }),
      );
      expect(again.formId).toBe(m.formId);
      const counted = await withAppTransaction(direct, m.s.scope, (tx) =>
        countSystemSubmissionsIn(tx, m.s.scope, "event_rsvp", new Date(0)),
      );
      expect(counted).toBe(m.count);
    }
    // A mismatched pair (organisation of one, community of another) counts nothing, and a first
    // use there finds no other scope's form: it fails or creates its own, never returns theirs.
    const mismatched = { orgId: o1c1.scope.orgId, communityId: o2c1.scope.communityId };
    const known = new Set(made.map((m) => m.formId));
    const outcome = await withAppTransaction(direct, mismatched, (tx) =>
      ensureSystemFormIn(tx, mismatched, "event_rsvp", { now: NOW }).then(
        (form) => form.formId,
        () => "refused",
      ),
    ).catch(() => "refused");
    expect(known.has(outcome)).toBe(false);
    expect(
      await withAppTransaction(direct, mismatched, (tx) =>
        countSystemSubmissionsIn(tx, mismatched, "event_rsvp", new Date(0)),
      ),
    ).toBe(0);

    // Through the app connection each scope lists only its own system form.
    for (const m of made) {
      const listed = await forms().listForms(m.s.scope, { includeSystem: true });
      expect(listed.forms.map((f) => f.id).sort()).toEqual([m.s.formId, m.formId].sort());
    }
  });

  it("the ready-made install in one scope creates nothing in another", async () => {
    const own = await makeScope(direct);
    const before = await forms().listForms(o1c1.scope);
    await forms().installReadyMade(own, { actorUserId: ACTOR });
    expect(await forms().listForms(o1c1.scope)).toEqual(before);
    expect((await forms().listForms(own)).forms).toHaveLength(2);
  });
});

describe("pin 59: the upload link table is invisible across organisations and communities", () => {
  it("FU-59 org B and a sibling community see, change and delete none of org A's link rows", async () => {
    const fileId = randomUUID();
    const linkId = randomUUID();
    const scope = o1c1.scope;
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10, 'pending', ${`k-${fileId}`}, null, ${NOW}, ${NOW})
      `;
      await tx`
        insert into app.form_submission_files
          (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
        values
          (${scope.orgId}, ${scope.communityId}, ${linkId}, ${o1c1.formId}, ${o1c1.versionId}, ${randomUUID()},
           ${fileId}, ${o1c1.adultId}, ${NOW}, ${new Date(NOW.getTime() + 3_600_000)}, ${NOW})
      `;
    });
    const own = await withAppTransaction(
      app,
      scope,
      (tx) => tx`select id from app.form_submission_files where id = ${linkId}`,
    );
    expect(own).toHaveLength(1);

    for (const other of [o1c2, o2c1]) {
      await withAppTransaction(app, other.scope, async (tx) => {
        expect(await tx`select id from app.form_submission_files`).toHaveLength(0);
        expect(await tx`select id from app.files where id = ${fileId}`).toHaveLength(0);
        expect(
          await tx`update app.form_submission_files set claimed_at = null where id = ${linkId} returning id`,
        ).toHaveLength(0);
        expect(
          await tx`delete from app.form_submission_files where id = ${linkId} returning id`,
        ).toHaveLength(0);
      });
    }
    await expect(
      withAppTransaction(app, o2c1.scope, async (tx) => {
        await tx`
          insert into app.form_submission_files
            (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
          values (${scope.orgId}, ${scope.communityId}, ${randomUUID()}, ${o1c1.formId}, ${o1c1.versionId}, ${randomUUID()},
                  ${fileId}, null, ${NOW}, ${NOW}, null)
        `;
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("pin 20: a submission delete collects only the caller's files", () => {
  // The delete's collect select is scoped like its delete. A form delete is refused earlier by
  // lockForm, which runs on the caller's own form row, so only the submission delete is pinned here.
  it("FU-20 a submission delete in another organisation or a sibling community collects none of the owner's files", async () => {
    const attacker = o1c1.scope;
    const victims = [o2c1, o1c2];
    const victimFiles: string[] = [];
    for (const victim of victims) {
      const fileId = randomUUID();
      victimFiles.push(fileId);
      await withAppTransaction(direct, victim.scope, async (tx) => {
        await tx`
          insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
          values (${victim.scope.orgId}, ${victim.scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10, 'ready', ${`files/${fileId}`}, null, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
        `;
        await tx`
          insert into app.form_submission_files
            (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
          values
            (${victim.scope.orgId}, ${victim.scope.communityId}, ${randomUUID()}, ${victim.formId}, ${victim.versionId}, ${randomUUID()},
             ${fileId}, ${victim.adultId}, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
        `;
      });
    }
    const seen: (readonly string[])[] = [];
    for (const [index, victim] of victims.entries()) {
      const repo = createSubmissionsRepository({ sql: direct, clock });
      const result = await repo.deleteSubmission(attacker, victim.adultId, {
        onDeleting: async (_tx, fileIds) => {
          seen.push(fileIds);
        },
      });
      expect(result).toEqual({ deleted: false, fileIds: [] });
      expect(seen[index]).toEqual([]);
      const rows = await direct<{ status: string; n: string }[]>`
        select f.status, count(l.id)::text as n
        from app.files f
        join app.form_submission_files l on l.file_id = f.id and l.org_id = f.org_id
        where f.id = ${victimFiles[index]!}::uuid and f.org_id = ${victim.scope.orgId}::uuid
        group by f.status
      `;
      expect(rows).toEqual([{ status: "ready", n: "1" }]);
    }
  });
});
