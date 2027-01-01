import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";

import { CERTIFICATE_AUDIT, purgeOldRequests } from "../public/index.js";
import {
  adult,
  connect,
  createFakeFiles,
  fileStatus,
  inScope,
  makeScope,
  pdfFile,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";

const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
// The two sides of the edge: one hour younger than 24 months, and one hour older.
const NOT_YET = "now() - interval '24 months' + interval '1 hour'";
const DUE = "now() - interval '24 months' - interval '1 hour'";
const OLDER = "now() - interval '3 years'";
type Status = "PENDING" | "PROCESSING" | "COMPLETED" | "CANCELLED" | "REJECTED";

let direct: Direct;
let app: AppSql;
const files = createFakeFiles();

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

const purge = (
  scope: Scope,
  limit = 50,
  port: Parameters<typeof purgeOldRequests>[1] = files,
  sql: AppSql = app,
) => inScope(sql, scope, (tx) => purgeOldRequests(tx, port, scope, limit));

async function request(scope: Scope, status: Status, updatedAt: string) {
  const id = newId();
  const contact = await adult(direct, scope, { given: "Casey", family: "Synthetic" });
  const fileId = status === "COMPLETED" ? await pdfFile(direct, scope) : null;
  const reference = `REQ-${id.replaceAll("-", "").slice(-6).toUpperCase()}`;
  await direct`
    insert into app.certificate_requests
      (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type,
       details, delivery_method, status, estimated_days, file_id, created_at, updated_at)
    values (${scope.orgId}, ${scope.communityId}, ${id}, ${reference}, ${contact}, ${newId()},
      false, 'Baptismal Certificate', ${BLOB}, 'EMAIL', ${status}, 5, ${fileId},
      now() - interval '5 years', ${direct.unsafe(updatedAt)})
  `;
  await direct`
    insert into app.certificate_request_keys
      (org_id, community_id, id, request_id, wrapped, key_version, parent_key_id)
    values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, ${BLOB}, '1', ${newId()})
  `;
  return { id, fileId };
}

const left = async (scope: Scope) =>
  (
    await direct<{ id: string }[]>`
      select id::text as id from app.certificate_requests where community_id = ${scope.communityId}
    `
  )
    .map((r) => r.id)
    .sort();

const audited = (scope: Scope) =>
  direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
    select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
    where org_id = ${scope.orgId}
      and action = ${CERTIFICATE_AUDIT.purged}
    order by seq
  `;

describe("purgeOldRequests", () => {
  it.each(["COMPLETED", "CANCELLED", "REJECTED"] as const)(
    "deletes a %s request after 24 months, and keeps one an hour younger",
    async (status) => {
      const scope = await makeScope(direct);
      const old = await request(scope, status, DUE);
      const young = await request(scope, status, NOT_YET);
      const fileIds = old.fileId === null ? [] : [old.fileId];
      expect(await purge(scope)).toEqual({ requestIds: [old.id], fileIds });
      expect(await left(scope)).toEqual([young.id]);
      expect(await audited(scope)).toEqual([
        { actor_kind: "system", actor_id: null, target_ids: [old.id] },
      ]);
    },
  );

  it("keeps a request that is not closed, however old", async () => {
    const scope = await makeScope(direct);
    const pending = await request(scope, "PENDING", OLDER);
    const processing = await request(scope, "PROCESSING", OLDER);
    expect(await purge(scope)).toEqual({ requestIds: [], fileIds: [] });
    expect(await left(scope)).toEqual([pending.id, processing.id].sort());
    expect(await audited(scope)).toEqual([]);
  });

  it("takes the key with the request and discards the PDF", async () => {
    const scope = await makeScope(direct);
    const old = await request(scope, "COMPLETED", DUE);
    const keys = () =>
      direct`select id from app.certificate_request_keys where request_id = ${old.id}`;
    expect(await keys()).toHaveLength(1);
    await purge(scope);
    expect(await keys()).toHaveLength(0);
    expect(await fileStatus(direct, old.fileId!)).toBe("discarded");
  });

  it("keeps the request and its PDF when the discard fails", async () => {
    const scope = await makeScope(direct);
    const old = await request(scope, "COMPLETED", DUE);
    const failing = {
      async discard(tx: AppTransaction, s: Scope, id: string): Promise<void> {
        await files.discard(tx, s, id);
        throw new Error("synthetic");
      },
    };
    await expect(purge(scope, 50, failing)).rejects.toThrow("synthetic");
    expect(await left(scope)).toEqual([old.id]);
    expect(await fileStatus(direct, old.fileId!)).toBe("ready");
    expect(await audited(scope)).toEqual([]);
  });

  it("keeps the request when the audit row cannot be written", async () => {
    const scope = await makeScope(direct);
    const old = await request(scope, "CANCELLED", DUE);
    // No request context, so the audit writer refuses.
    await expect(
      withAppTransaction(app, scope, (tx) => purgeOldRequests(tx, files, scope, 50)),
    ).rejects.toThrow();
    expect(await left(scope)).toEqual([old.id]);
  });

  it("takes at most the limit, the oldest first, and refuses a limit outside 1 to 50", async () => {
    const scope = await makeScope(direct);
    const newer = await request(scope, "REJECTED", DUE);
    const older = await request(scope, "REJECTED", OLDER);
    expect((await purge(scope, 1)).requestIds).toEqual([older.id]);
    expect(await left(scope)).toEqual([newer.id]);
    for (const limit of [0, 51, 1.5]) {
      await expect(purge(scope, limit)).rejects.toThrow(RangeError);
    }
  });

  it("deletes and audits each request once when two run at once", async () => {
    const scope = await makeScope(direct);
    const older = await request(scope, "COMPLETED", OLDER);
    const newer = await request(scope, "CANCELLED", DUE);
    let second: readonly string[] = [];
    // The first holds its row while the second runs from start to end.
    const first = await purge(scope, 1, {
      async discard(tx, s, id) {
        second = (await purge(scope, 1)).requestIds;
        await files.discard(tx, s, id);
      },
    });
    expect(first.requestIds).toEqual([older.id]);
    expect(second).toEqual([newer.id]);
    expect((await audited(scope)).flatMap((r) => r.target_ids).sort()).toEqual(
      [older.id, newer.id].sort(),
    );
  });

  it("leaves another community's rows, also where row level security does not apply", async () => {
    const scope = await makeScope(direct);
    const sibling = await makeScope(direct, scope.orgId);
    await request(scope, "CANCELLED", DUE);
    const theirs = await request(sibling, "CANCELLED", DUE);
    // The superuser runs past RLS, so only the statements' own conditions hold.
    expect((await purge(scope, 50, files, direct)).requestIds).toHaveLength(1);
    expect(await left(sibling)).toEqual([theirs.id]);
  });
});
