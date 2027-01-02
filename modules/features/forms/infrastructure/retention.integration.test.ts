import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";

import { purgeOldSubmissions } from "../public/index.js";
import {
  adultInput,
  childInput,
  connect,
  createFakeSealer,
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

const NOW = new Date("2026-12-15T09:00:00Z");
const ACTOR = randomUUID();
// The two sides of the edge: one hour younger than 24 months, and one hour older.
const NOT_YET = "now() - interval '24 months' + interval '1 hour'";
const DUE = "now() - interval '24 months' - interval '1 hour'";
const OLDER = "now() - interval '3 years'";

let direct: Direct;
let app: AppSql;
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

/** Does what the files service does to the row, with no object store. */
const files = {
  async discard(tx: AppTransaction, _scope: Scope, fileId: string): Promise<void> {
    await tx`update app.files set status = 'discarded' where id = ${fileId}::uuid`;
  },
};

function purge(scope: Scope, limit = 50, port: typeof files = files, sql: AppSql = app) {
  return withRequest({ requestId: newId() }, () => purgeOldSubmissions(sql, port, scope, limit));
}

async function enquiry(scope: Scope, age: string, child = false): Promise<string> {
  const { forms, subs } = repositories(app, manualClock(NOW));
  const form = await publishedForm(forms, scope, `Synthetic ${newId().slice(-12)}`, ACTOR);
  const input = child ? childInput(form, randomUUID()) : adultInput(form, randomUUID());
  const { id } = await submit(app, sealer, subs, scope, input);
  await direct.unsafe(`update app.form_submissions set submitted_at = ${age} where id = '${id}'`);
  return id;
}

async function attach(scope: Scope, submissionId: string): Promise<string> {
  const fileId = newId();
  await direct`
    insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_at, updated_at)
    values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10,
      'ready', ${`k/${fileId}`}, now(), now())
  `;
  await direct`
    insert into app.form_submission_files
      (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
    select org_id, community_id, ${newId()}, form_id, version_id, ${newId()}, ${fileId}, id, now(), now(), now()
    from app.form_submissions where id = ${submissionId}
  `;
  return fileId;
}

const left = async (scope: Scope) =>
  (
    await direct<{ id: string }[]>`
      select id::text as id from app.form_submissions where community_id = ${scope.communityId}
    `
  )
    .map((r) => r.id)
    .sort();

const fileStatus = async (id: string) =>
  (await direct<{ status: string }[]>`select status from app.files where id = ${id}`)[0]?.status;

const audited = (scope: Scope) =>
  direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
    select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
    where org_id = ${scope.orgId}
      and action = 'forms.submission.purged'
    order by seq
  `;

describe("purgeOldSubmissions", () => {
  it("deletes what arrived 24 months ago or more, and keeps what is an hour younger", async () => {
    const scope = await makeScope(direct);
    const old = await enquiry(scope, DUE);
    const young = await enquiry(scope, NOT_YET);
    expect(await purge(scope)).toEqual({ submissionIds: [old], fileIds: [] });
    expect(await left(scope)).toEqual([young]);
    expect(await audited(scope)).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [old] },
    ]);
  });

  it("takes an old enquiry of a deleted form, and keeps a young one and the form", async () => {
    const scope = await makeScope(direct);
    const old = await enquiry(scope, DUE);
    const young = await enquiry(scope, NOT_YET);
    const fileId = await attach(scope, old);
    const [row] = await direct<{ form_id: string }[]>`
      select form_id::text as form_id from app.form_submissions where id = ${old}
    `;
    await direct`
      update app.forms set deleted_at = now(), deleted_by = ${ACTOR}
      where community_id = ${scope.communityId}
    `;
    expect(await purge(scope)).toEqual({ submissionIds: [old], fileIds: [fileId] });
    expect(await left(scope)).toEqual([young]);
    expect(await direct`select 1 from app.forms where id = ${row!.form_id}`).toHaveLength(1);
  });

  it("writes no audit row when there is nothing to delete", async () => {
    const scope = await makeScope(direct);
    await enquiry(scope, NOT_YET);
    expect(await purge(scope)).toEqual({ submissionIds: [], fileIds: [] });
    expect(await audited(scope)).toEqual([]);
  });

  it("takes a child's key with the enquiry", async () => {
    const scope = await makeScope(direct);
    const id = await enquiry(scope, DUE, true);
    const keys = () => direct`select id from app.form_submission_keys where submission_id = ${id}`;
    expect(await keys()).toHaveLength(1);
    await purge(scope);
    expect(await left(scope)).toEqual([]);
    expect(await keys()).toHaveLength(0);
  });

  it("discards the attachments of what it deletes, and no others", async () => {
    const scope = await makeScope(direct);
    const old = await enquiry(scope, DUE);
    const young = await enquiry(scope, NOT_YET);
    const gone = await attach(scope, old);
    const kept = await attach(scope, young);
    expect(await purge(scope)).toEqual({ submissionIds: [old], fileIds: [gone] });
    expect(await fileStatus(gone)).toBe("discarded");
    expect(await fileStatus(kept)).toBe("ready");
  });

  it("keeps the enquiry and its attachment when the discard fails", async () => {
    const scope = await makeScope(direct);
    const old = await enquiry(scope, DUE);
    const fileId = await attach(scope, old);
    const failing = {
      async discard(tx: AppTransaction, s: Scope, id: string): Promise<void> {
        await files.discard(tx, s, id);
        throw new Error("synthetic");
      },
    };
    await expect(purge(scope, 50, failing)).rejects.toThrow("synthetic");
    expect(await left(scope)).toEqual([old]);
    expect(await fileStatus(fileId)).toBe("ready");
    expect(await audited(scope)).toEqual([]);
  });

  it("keeps the enquiry when the audit row cannot be written", async () => {
    const scope = await makeScope(direct);
    const old = await enquiry(scope, DUE);
    // No request context, so the audit writer refuses.
    await expect(purgeOldSubmissions(app, files, scope, 50)).rejects.toThrow();
    expect(await left(scope)).toEqual([old]);
  });

  it("takes at most the limit, the oldest first, and refuses a limit outside 1 to 50", async () => {
    const scope = await makeScope(direct);
    const newer = await enquiry(scope, DUE);
    const older = await enquiry(scope, OLDER);
    expect((await purge(scope, 1)).submissionIds).toEqual([older]);
    expect(await left(scope)).toEqual([newer]);
    for (const limit of [0, 51, 1.5]) {
      await expect(purge(scope, limit)).rejects.toThrow(RangeError);
    }
  });

  it("deletes and audits each enquiry once when two run at once", async () => {
    const scope = await makeScope(direct);
    const older = await enquiry(scope, OLDER);
    const newer = await enquiry(scope, DUE);
    await attach(scope, older);
    let second: readonly string[] = [];
    // The first holds its row while the second runs from start to end.
    const first = await purge(scope, 1, {
      async discard(tx, s, id) {
        second = (await purge(scope, 1)).submissionIds;
        await files.discard(tx, s, id);
      },
    });
    expect(first.submissionIds).toEqual([older]);
    expect(second).toEqual([newer]);
    expect((await audited(scope)).flatMap((r) => r.target_ids).sort()).toEqual(
      [older, newer].sort(),
    );
  });

  it("leaves another community's rows, also where row level security does not apply", async () => {
    const scope = await makeScope(direct);
    const sibling = await makeCommunity(direct, scope.orgId);
    const stranger = await makeScope(direct);
    await enquiry(scope, DUE);
    const theirs = await enquiry(sibling, DUE);
    const other = await enquiry(stranger, DUE);
    // The superuser runs past RLS, so only the statements' own conditions hold.
    expect((await purge(scope, 50, files, direct)).submissionIds).toHaveLength(1);
    expect(await left(sibling)).toEqual([theirs]);
    expect(await left(stranger)).toEqual([other]);
  });
});
