import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import {
  KEYS,
  adultInput,
  childInput,
  connect,
  createFakeSealer,
  leaks,
  makeCommunity,
  makeScope,
  manualClock,
  publishedForm,
  repositories,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createSubmissionsRepository, readSubmissionKeyIn, SEAL_LABELS } from "./submissions.js";

const NOW = new Date("2026-12-15T09:00:00Z");
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const clock = manualClock(NOW);
const sealer = createFakeSealer();

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function setup(): Promise<{
  scope: Scope;
  form: { formId: string; versionId: string; slug: string };
  subs: ReturnType<typeof repositories>["subs"];
}> {
  const scope = await makeScope(direct);
  const { forms, subs } = repositories(app, clock);
  const form = await publishedForm(forms, scope, "Contact", ACTOR);
  return { scope, form, subs };
}

describe("submissions repository", () => {
  it("pin 62: an adult's answers are sealed in two objects with no plaintext in any column", async () => {
    const { scope, form, subs } = await setup();
    const result = await submit(app, sealer, subs, scope, adultInput(form, randomUUID()));
    expect(result.replay).toBe(false);
    expect(result.reference).toMatch(/^20261215-[A-Z2-9]{6}$/);
    const rows = await direct<{ row: Record<string, unknown> }[]>`
      select to_jsonb(s) as row from app.form_submissions s where s.id = ${result.id}::uuid
    `;
    const row = rows[0]!.row;
    expect(row["is_minor"]).toBe(false);
    expect(row["answers"]).not.toBeNull();
    expect(row["answers_restricted"]).not.toBeNull();
    expect(row["child_answers"]).toBeNull();
    expect(row["submitter_email_bidx"]).not.toBeNull();
    expect(row["submitter_phone_bidx"]).not.toBeNull();
    const text = JSON.stringify(row);
    for (const sentinel of [
      "SentinelAlpha",
      "SentinelBeta",
      "sentinel.one@example.org",
      "0491 570 101",
      "SentinelDelta",
      "SentinelEpsilon",
    ]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
    // Opens with the sealer under the right labels.
    const session = await withAppTransaction(app, scope, (tx) => sealer.openExisting(tx));
    const stored = await direct<{ answers: Uint8Array; answers_restricted: Uint8Array }[]>`
      select answers, answers_restricted from app.form_submissions where id = ${result.id}::uuid
    `;
    const open = JSON.parse(
      await session!.open({
        label: SEAL_LABELS.answers,
        rowId: result.id,
        bytes: stored[0]!.answers,
      }),
    ) as Record<string, unknown>;
    expect(open[KEYS.email]).toBe("sentinel.one@example.org");
    const restricted = JSON.parse(
      await session!.open({
        label: SEAL_LABELS.restricted,
        rowId: result.id,
        bytes: stored[0]!.answers_restricted,
      }),
    ) as Record<string, unknown>;
    expect(Object.keys(restricted)).toEqual([KEYS.secret]);
  });

  it("an adult with no restricted answer stores no restricted blob, and an empty confidential one is still sealed", async () => {
    const { scope, form, subs } = await setup();
    const result = await submit(
      app,
      sealer,
      subs,
      scope,
      adultInput(form, randomUUID(), {
        confidential: {},
        restricted: {},
        email: undefined,
        phone: undefined,
      }),
    );
    const rows = await direct<
      { a: Uint8Array | null; r: Uint8Array | null; e: Uint8Array | null }[]
    >`
      select answers as a, answers_restricted as r, submitter_email_bidx as e
      from app.form_submissions where id = ${result.id}::uuid
    `;
    expect(rows[0]!.a).not.toBeNull();
    expect(rows[0]!.r).toBeNull();
    expect(rows[0]!.e).toBeNull();
  });

  it("pin 56: a child's answers are sealed under the submission key with no plaintext in any column", async () => {
    const { scope, form, subs } = await setup();
    const result = await submit(app, sealer, subs, scope, childInput(form, randomUUID()));
    const rows = await direct<{ row: Record<string, unknown>; key: Record<string, unknown> }[]>`
      select to_jsonb(s) as row, to_jsonb(k) as key
      from app.form_submissions s join app.form_submission_keys k on k.submission_id = s.id
      where s.id = ${result.id}::uuid
    `;
    const row = rows[0]!.row;
    expect(row["is_minor"]).toBe(true);
    expect(row["child_answers"]).not.toBeNull();
    for (const column of [
      "answers",
      "answers_restricted",
      "submitter_email_bidx",
      "submitter_phone_bidx",
      "person_id",
    ]) {
      expect(row[column]).toBeNull();
    }
    const text = JSON.stringify(rows[0]);
    for (const sentinel of [
      "SentinelChildAlpha",
      "SentinelChildBeta",
      "sentinel.child@example.org",
      "SentinelChildDelta",
    ]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
    // The key row opens the blob; the community key alone does not.
    const key = await withAppTransaction(app, scope, (tx) => readSubmissionKeyIn(tx, result.id));
    expect(key).not.toBeNull();
    const session = await withAppTransaction(app, scope, (tx) => sealer.openExisting(tx));
    const stored = await direct<{ c: Uint8Array }[]>`
      select child_answers as c from app.form_submissions where id = ${result.id}::uuid
    `;
    const open = JSON.parse(
      await session!.openUnderSubmissionKey({
        submissionId: result.id,
        keyId: key!.keyId,
        parentKeyId: key!.parentKeyId,
        wrapped: key!.wrapped,
        label: SEAL_LABELS.child,
        bytes: stored[0]!.c,
      }),
    ) as Record<string, unknown>;
    expect(open[KEYS.email]).toBe("sentinel.child@example.org");
    await expect(
      session!.open({ label: SEAL_LABELS.child, rowId: result.id, bytes: stored[0]!.c }),
    ).rejects.toThrow();
  });

  it("pin 51: the same token returns the first reference, writes one row and reports a replay", async () => {
    const { scope, form, subs } = await setup();
    const token = randomUUID();
    const first = await submit(app, sealer, subs, scope, adultInput(form, token));
    const second = await submit(app, sealer, subs, scope, adultInput(form, token));
    expect(first.replay).toBe(false);
    expect(second.replay).toBe(true);
    expect(second.reference).toBe(first.reference);
    expect(second.id).toBe(first.id);
    const count = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions where org_id = ${scope.orgId}::uuid
    `;
    expect(count[0]!.n).toBe("1");
    const usage = await direct<{ n: number }[]>`
      select success_count as n from app.usage_facts_daily
      where org_id = ${scope.orgId}::uuid and feature_key = 'forms.submissions'
    `;
    expect(usage[0]!.n).toBe(1);
  });

  it("pin 52: two transactions on one token create one row", async () => {
    const { scope, form, subs } = await setup();
    const token = randomUUID();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withAppTransaction(app, scope, async (tx) => {
      const session = await sealer.openOrCreate(tx);
      const result = await subs.insertIn(tx, session, adultInput(form, token));
      await gate;
      return result;
    });
    const second = withAppTransaction(app, scope, async (tx) => {
      const session = await sealer.openOrCreate(tx);
      return subs.insertIn(tx, session, adultInput(form, token));
    });
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const values = results.map((r) => (r.status === "fulfilled" ? r.value : null));
    expect(values.filter((v) => v?.replay === true)).toHaveLength(1);
    expect(values[0]?.reference).toBe(values[1]?.reference);
    const count = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions where org_id = ${scope.orgId}::uuid
    `;
    expect(count[0]!.n).toBe("1");
  });

  it("pin 53: the per-form cap answers unavailable and writes nothing", async () => {
    const scope = await makeScope(direct);
    const { forms } = repositories(app, clock);
    const form = await publishedForm(forms, scope, "Capped", ACTOR);
    const capped = createSubmissionsRepository({ sql: app, clock, maxPerForm: 2 });
    await submit(app, sealer, capped, scope, adultInput(form, randomUUID()));
    await submit(app, sealer, capped, scope, adultInput(form, randomUUID()));
    const outcome = await submit(app, sealer, capped, scope, adultInput(form, randomUUID())).then(
      () => "stored",
      (error: unknown) => (error instanceof FormsError ? error.code : "other"),
    );
    expect(outcome).toBe("unavailable");
    const count = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions where org_id = ${scope.orgId}::uuid
    `;
    expect(count[0]!.n).toBe("2");
  });

  it("pin 108: a reference collision is retried in a savepoint and the submission still commits", async () => {
    const scope = await makeScope(direct);
    const { forms } = repositories(app, clock);
    const form = await publishedForm(forms, scope, "Collide", ACTOR);
    const draws = [
      [0, 1, 2, 3, 4, 5],
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10, 11],
    ];
    let call = 0;
    const subs = createSubmissionsRepository({
      sql: app,
      clock,
      random: () => Uint8Array.from(draws[Math.min((call += 1) - 1, 2)] ?? []),
    });
    const first = await submit(app, sealer, subs, scope, adultInput(form, randomUUID()));
    expect(first.reference).toBe("20261215-ABCDEF");
    // The second submit draws the taken reference first, then a free one, in one transaction.
    const second = await submit(app, sealer, subs, scope, adultInput(form, randomUUID()));
    expect(second.reference).toBe("20261215-GHJKLM");
    expect(second.replay).toBe(false);
    const rows = await direct<{ reference: string }[]>`
      select reference from app.form_submissions where org_id = ${scope.orgId}::uuid order by reference
    `;
    expect(rows.map((r) => r.reference)).toEqual(["20261215-ABCDEF", "20261215-GHJKLM"]);
    const usage = await direct<{ n: number }[]>`
      select success_count as n from app.usage_facts_daily
      where org_id = ${scope.orgId}::uuid and feature_key = 'forms.submissions'
    `;
    expect(usage[0]!.n).toBe(2);
  });

  it("pin 11: deleting a submission destroys its key row", async () => {
    const { scope, form, subs } = await setup();
    const child = await submit(app, sealer, subs, scope, childInput(form, randomUUID()));
    const before = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submission_keys where submission_id = ${child.id}::uuid
    `;
    expect(before[0]!.n).toBe("1");
    expect(await subs.deleteSubmission(scope, child.id)).toBe(true);
    const after = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submission_keys where submission_id = ${child.id}::uuid
    `;
    expect(after[0]!.n).toBe("0");
    expect(await subs.readSubmissionKey(scope, child.id)).toBeNull();
    expect(await subs.deleteSubmission(scope, child.id)).toBe(false);
  });

  it("pin 79: deleting a submission removes it and its key, and no other submission", async () => {
    const { scope, form, subs } = await setup();
    const keep = await submit(app, sealer, subs, scope, adultInput(form, randomUUID()));
    const keepChild = await submit(app, sealer, subs, scope, childInput(form, randomUUID()));
    const drop = await submit(app, sealer, subs, scope, childInput(form, randomUUID()));
    await subs.deleteSubmission(scope, drop.id);
    const left = await direct<{ id: string }[]>`
      select id::text as id from app.form_submissions where org_id = ${scope.orgId}::uuid
    `;
    expect(left.map((r) => r.id).sort()).toEqual([keep.id, keepChild.id].sort());
    const keys = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submission_keys where org_id = ${scope.orgId}::uuid
    `;
    expect(keys[0]!.n).toBe("1");
  });

  it("pin 102: linkContact links only an adult person of the same community", async () => {
    const { scope, form, subs } = await setup();
    const other = await makeCommunity(direct, scope.orgId);
    const submission = await submit(app, sealer, subs, scope, adultInput(form, randomUUID()));
    const own = await insertPerson(scope, false);
    const foreign = await insertPerson(other, false);
    const minor = await insertPerson(scope, true);
    expect(await subs.linkContact(scope, submission.id, foreign)).toBe(false);
    expect(await personOf(submission.id)).toBeNull();
    expect(await subs.linkContact(scope, submission.id, minor)).toBe(false);
    expect(await personOf(submission.id)).toBeNull();
    expect(await subs.linkContact(scope, submission.id, own)).toBe(true);
    expect(await personOf(submission.id)).toBe(own);
    // Already linked: a second link changes nothing.
    const later = await insertPerson(scope, false);
    expect(await subs.linkContact(scope, submission.id, later)).toBe(false);
    expect(await personOf(submission.id)).toBe(own);
  });

  it("linkContact never links a child's submission", async () => {
    const { scope, form, subs } = await setup();
    const child = await submit(app, sealer, subs, scope, childInput(form, randomUUID()));
    const person = await insertPerson(scope, false);
    expect(await subs.linkContact(scope, child.id, person)).toBe(false);
  });

  async function personOf(submissionId: string): Promise<string | null> {
    const rows = await direct<{ person_id: string | null }[]>`
      select person_id::text as person_id from app.form_submissions where id = ${submissionId}::uuid
    `;
    return rows[0]!.person_id;
  }

  async function insertPerson(scope: Scope, isMinor: boolean): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, scope, async (tx) => {
      if (isMinor) {
        const household = newId();
        await tx`
          insert into app.households (id, org_id, community_id) values (${household}, ${scope.orgId}, ${scope.communityId})
        `;
        await tx`
          insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, household_id, given_name_restricted, family_name_restricted)
          values (${id}, ${scope.orgId}, ${scope.communityId}, 1, true, 'unknown', ${household}, ${Buffer.from("x")}, ${Buffer.from("y")})
        `;
      } else {
        await tx`
          insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
          values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sentinel', 'Alpha')
        `;
      }
    });
    return id;
  }
});
