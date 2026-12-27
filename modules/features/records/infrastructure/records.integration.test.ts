import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";

import { RecordsError } from "../domain/error.js";
import type { RecordInput } from "../domain/record.js";
import {
  allAuditText,
  auditRows,
  connect,
  createFakeFiles,
  documentFile,
  fileStatus,
  inScope,
  leaks,
  makeScope,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { RECORD_AUDIT } from "./audit.js";
import {
  createRecordIn,
  deleteRecordIn,
  listRecordsIn,
  readRecordIn,
  updateRecordIn,
} from "./records.js";

const NOW = new Date("2027-01-10T01:00:00Z");
const TODAY = "2027-01-10";
const ACTOR = randomUUID();
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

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

function fields(over: Partial<RecordInput> = {}): RecordInput {
  return {
    title: "Building insurance",
    dueDate: "2027-03-10",
    notifyBeforeDays: 5,
    autoRenewal: false,
    state: "open",
    ...over,
  };
}

async function create(scope: Scope, over: Partial<RecordInput> = {}, now = NOW): Promise<string> {
  const { id } = await inScope(app, scope, (tx) =>
    createRecordIn(tx, { actorUserId: ACTOR, now, fields: fields(over) }),
  );
  return id;
}

function read(scope: Scope, id: string) {
  return inScope(app, scope, (tx) => readRecordIn(tx, { id, today: TODAY }));
}

function update(scope: Scope, id: string, version: number, over: Partial<RecordInput>) {
  return inScope(app, scope, (tx) =>
    updateRecordIn(tx, { actorUserId: ACTOR, id, version, fields: fields(over), now: NOW }),
  );
}

async function remind(id: string): Promise<void> {
  await direct`update app.records set reminded_at = now(), reminder_next_at = now(), reminder_attempts = 3 where id = ${id}`;
}

async function reminderOf(id: string) {
  const [row] = await direct<{ sent: boolean; next: boolean; attempts: number }[]>`
    select reminded_at is not null as sent, reminder_next_at is not null as next,
      reminder_attempts as attempts
    from app.records where id = ${id}
  `;
  return row;
}

async function attach(scope: Scope, recordId: string): Promise<string> {
  const fileId = await documentFile(direct, scope);
  await direct`
    insert into app.record_documents (org_id, community_id, id, record_id, file_id, name, created_by, created_at)
    values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${recordId}, ${fileId}, ${BLOB}, ${ACTOR}, now())
  `;
  return fileId;
}

describe("create, list and read", () => {
  it("lists newest first with the status of the day given", async () => {
    const scope = await makeScope(direct);
    const older = await create(scope, { dueDate: "2027-01-09" }, new Date("2027-01-01T00:00:00Z"));
    const newer = await create(scope, { dueDate: "2027-01-12", title: "Licence" });
    const list = await inScope(app, scope, (tx) => listRecordsIn(tx, { today: TODAY }));
    expect(list.map((r) => [r.id, r.status])).toEqual([
      [newer, "due"],
      [older, "overdue"],
    ]);
    expect(list[0]).toEqual({
      id: newer,
      version: 1,
      title: "Licence",
      dueDate: "2027-01-12",
      notifyBeforeDays: 5,
      autoRenewal: false,
      state: "open",
      status: "due",
      createdAt: NOW,
    });
    expect(await read(scope, newer)).toEqual(list[0]);
  });

  it("refuses the 501st record, also when two are added at once", async () => {
    const scope = await makeScope(direct);
    await direct`
      insert into app.records (org_id, community_id, id, version, title, due_date, notify_before_days, auto_renewal, created_by, created_at, updated_at)
      select ${scope.orgId}, ${scope.communityId}, gen_random_uuid(), 1, 'Paper', date '2027-03-01', 5, false, ${ACTOR}, now(), now()
      from generate_series(1, 499)
    `;
    const outcomes = await Promise.allSettled([create(scope), create(scope)]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect((refused.reason as RecordsError).code).toBe("limit_reached");
    const [count] = await direct<{ n: number }[]>`
      select count(*)::int as n from app.records where community_id = ${scope.communityId}
    `;
    expect(count?.n).toBe(500);
  });

  it("names the community in its queries, not only in the row policy", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct, mine.orgId);
    const id = await create(other);
    // The direct connection is past row level security.
    await direct.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${mine.orgId}, true), set_config('app.community_id', ${mine.communityId}, true)`;
      const past = tx as unknown as AppTransaction;
      expect(await readRecordIn(past, { id, today: TODAY })).toBeNull();
      expect(await listRecordsIn(past, { today: TODAY })).toEqual([]);
    });
  });

  it("answers null for another community's record and for something that is not an id", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct);
    const id = await create(other);
    expect(await read(mine, id)).toBeNull();
    expect(await read(mine, "nope")).toBeNull();
  });
});

describe("update", () => {
  it("adds one to the version and refuses a stale one", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await update(scope, id, 1, { title: "Contents insurance" });
    await expect(update(scope, id, 1, { title: "Mine" })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await read(scope, id)).toMatchObject({ version: 2, title: "Contents insurance" });
    await expect(update(scope, randomUUID(), 1, {})).rejects.toMatchObject({ code: "not_found" });
  });

  it.each([
    ["the date", { dueDate: "2027-04-10" }],
    ["the notify days", { notifyBeforeDays: 6 }],
    ["the status", { state: "completed" as const }],
  ])("allows a new reminder after a change to %s", async (_name, over) => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remind(id);
    await update(scope, id, 1, over);
    expect(await reminderOf(id)).toEqual({ sent: false, next: false, attempts: 0 });
  });

  it("keeps the reminder's state when only the title or auto renewal changes", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remind(id);
    await update(scope, id, 1, { title: "Renamed", autoRenewal: true });
    expect(await reminderOf(id)).toEqual({ sent: true, next: true, attempts: 3 });
  });
});

describe("delete", () => {
  it("removes the record and its documents and discards every file", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const kept = await create(scope);
    const gone = [await attach(scope, id), await attach(scope, id)];
    const stays = await attach(scope, kept);
    const out = await inScope(app, scope, (tx) =>
      deleteRecordIn(tx, files, scope, { actorUserId: ACTOR, id }),
    );
    expect(out?.fileIds.sort()).toEqual([...gone].sort());
    for (const fileId of gone) {
      expect(await fileStatus(direct, fileId)).toBe("discarded");
    }
    expect(await fileStatus(direct, stays)).toBe("ready");
    expect(await read(scope, id)).toBeNull();
    const [left] = await direct<{ n: number }[]>`
      select count(*)::int as n from app.record_documents where community_id = ${scope.communityId}
    `;
    expect(left?.n).toBe(1);
  });

  it("answers null for another community's record and leaves it", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct);
    const id = await create(other);
    const out = await inScope(app, mine, (tx) =>
      deleteRecordIn(tx, files, mine, { actorUserId: ACTOR, id }),
    );
    expect(out).toBeNull();
    expect(await read(other, id)).not.toBeNull();
  });
});

describe("audit", () => {
  it("writes one row for each change, holding ids only", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope, { title: "Sentinel title" });
    await update(scope, id, 1, { title: "Sentinel renamed" });
    await inScope(app, scope, (tx) => deleteRecordIn(tx, files, scope, { actorUserId: ACTOR, id }));
    for (const action of [RECORD_AUDIT.created, RECORD_AUDIT.updated, RECORD_AUDIT.deleted]) {
      expect(await auditRows(direct, scope, action), action).toEqual([
        { actor_id: ACTOR, purpose: action, target_ids: [id] },
      ]);
    }
    expect(leaks(await allAuditText(direct, scope), "Sentinel")).toBe(false);
  });
});
