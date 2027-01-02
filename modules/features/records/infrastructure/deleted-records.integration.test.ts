import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyProductMigrations,
  DeletedItemsError,
  newId,
  withDeletedItemsTransaction,
  type AppTransaction,
} from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";

import { RecordsError } from "../domain/error.js";
import { RECORD_LIMIT, type RecordInput } from "../domain/record.js";
import {
  allAuditText,
  auditRows,
  connect,
  createFakeFiles,
  createFakeSealer,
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
  deleteRecord,
  deleteRecordNow,
  listDeletedRecords,
  purgeDeletedRecords,
  restoreRecord,
} from "./deleted-records.js";
import {
  addDocumentsIn,
  listDocumentsIn,
  listRecordDocumentsIn,
  openDocumentIn,
} from "./documents.js";
import { createRecordIn, listRecordsIn, readRecordIn, updateRecordIn } from "./records.js";
import { claimReminderIn, finishReminderIn } from "./reminders.js";

const NOW = new Date("2027-01-10T01:00:00Z");
const TODAY = "2027-01-10";
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const files = createFakeFiles();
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

function fields(over: Partial<RecordInput> = {}): RecordInput {
  return {
    title: "Building insurance",
    dueDate: "2027-01-12",
    notifyBeforeDays: 5,
    autoRenewal: false,
    state: "open",
    ...over,
  };
}

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);
/** The functions that open their own transaction still need a request, for the audit row. */
const asked = <T>(work: () => Promise<T>) => withRequest({ requestId: newId() }, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DeletedItemsError || error instanceof RecordsError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

const create = (scope: Scope, over: Partial<RecordInput> = {}) =>
  run(scope, (tx) =>
    createRecordIn(tx, { actorUserId: ACTOR, now: NOW, fields: fields(over) }),
  ).then(({ id }) => id);
const list = (scope: Scope) => run(scope, (tx) => listRecordsIn(tx, { today: TODAY }));
const read = (scope: Scope, id: string) =>
  run(scope, (tx) => readRecordIn(tx, { id, today: TODAY }));
const remove = (scope: Scope, id: string) =>
  asked(() => deleteRecord(app, scope, { actorUserId: ACTOR, id }));
const restore = (scope: Scope, id: string) =>
  asked(() => restoreRecord(app, scope, { actorUserId: ACTOR, id }));
const removeNow = (scope: Scope, id: string) =>
  asked(() => deleteRecordNow(app, files, scope, { actorUserId: ACTOR, id }));
const deletedList = (scope: Scope, query: { cursor?: string; limit?: number } = {}) =>
  asked(() => listDeletedRecords(app, scope, query));
const claim = (scope: Scope, now = NOW, today = TODAY) =>
  run(scope, (tx) => claimReminderIn(tx, { now, today }));

async function attach(scope: Scope, recordId: string): Promise<string> {
  const fileId = await documentFile(direct, scope);
  await run(scope, (tx) =>
    addDocumentsIn(tx, { sealer, files }, scope, {
      actorUserId: ACTOR,
      recordId,
      documents: [{ fileId, name: "policy.pdf" }],
      now: NOW,
    }),
  );
  return fileId;
}

async function documentsOf(scope: Scope, recordId: string) {
  return run(scope, (tx) => listRecordDocumentsIn(tx, { sealer }, { recordId }));
}

async function stored(id: string) {
  const [row] = await direct`select * from app.records where id = ${id}`;
  return row;
}

/** Makes a deleted record as old as `hours`, which only the migrator can. */
async function age(id: string, hours: number): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.records DISABLE TRIGGER USER");
    await tx`update app.records set deleted_at = now() - make_interval(hours => ${hours}) where id = ${id}`;
    await tx.unsafe("ALTER TABLE app.records ENABLE TRIGGER USER");
  });
}

async function fill(scope: Scope, count: number): Promise<void> {
  await direct`
    insert into app.records (org_id, community_id, id, version, title, due_date, notify_before_days, auto_renewal, created_by, created_at, updated_at)
    select ${scope.orgId}, ${scope.communityId}, gen_random_uuid(), 1, 'Filler', '2027-06-01', 5, false, ${ACTOR}, now(), now()
    from generate_series(1, ${count})
  `;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `first` to just before its commit, starts `second`, checks it waits, then lets both end. */
async function overlap<T>(
  first: (gate: () => Promise<void>) => Promise<unknown>,
  second: () => Promise<T>,
): Promise<T> {
  let arrived!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (arrived = resolve));
  const open = new Promise<void>((resolve) => (release = resolve));
  const one = first(async () => {
    arrived();
    await open;
  });
  await held;
  let done = false;
  const two = second().finally(() => (done = true));
  two.catch(() => undefined);
  await pause(300);
  expect(done).toBe(false);
  release();
  await one;
  return two;
}

describe("delete", () => {
  it("hides the record and keeps its documents and files", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const fileId = await attach(scope, id);
    const [document] = (await documentsOf(scope, id))!;
    expect(await remove(scope, id)).toBe(true);

    expect(await list(scope)).toEqual([]);
    expect(await read(scope, id)).toBeNull();
    expect(
      await run(scope, (tx) =>
        listDocumentsIn(tx, { sealer }, { timeZone: "Australia/Sydney", today: TODAY }),
      ),
    ).toMatchObject({ documents: [] });
    expect(
      await run(scope, (tx) => openDocumentIn(tx, { actorUserId: ACTOR, id: document!.id })),
    ).toBeNull();
    expect(await fileStatus(direct, fileId)).toBe("ready");
    expect(await direct`select 1 from app.record_documents where record_id = ${id}`).toHaveLength(
      1,
    );
    expect((await stored(id))?.deleted_by).toBe(ACTOR);

    expect(await remove(scope, id)).toBe(false);
    expect(await auditRows(direct, scope, RECORD_AUDIT.deleted)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.deleted, target_ids: [id] },
    ]);
  });

  it("answers false for another community's record or no record", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct);
    const id = await create(other);
    expect(await remove(mine, id)).toBe(false);
    expect(await remove(mine, "not-an-id")).toBe(false);
    expect(await read(other, id)).not.toBeNull();
  });
});

describe("the Deleted list", () => {
  it("is newest first, with the title, who and when, and 30 days to restore", async () => {
    const scope = await makeScope(direct);
    const first = await create(scope, { title: "Lease" });
    const second = await create(scope, { title: "Insurance" });
    await create(scope, { title: "Kept" });
    await remove(scope, first);
    await remove(scope, second);
    const page = await deletedList(scope);
    expect(page.items.map((item) => item.title)).toEqual(["Insurance", "Lease"]);
    const [item] = page.items;
    expect(item).toMatchObject({ id: second, deletedByUserId: ACTOR });
    expect(item!.purgeAfter.getTime() - item!.deletedAt.getTime()).toBe(720 * 3_600_000);

    const head = await deletedList(scope, { limit: 1 });
    const tail = await deletedList(scope, { limit: 1, cursor: head.nextCursor! });
    expect([...head.items, ...tail.items].map((row) => row.id)).toEqual([second, first]);
    expect(tail.nextCursor).toBeNull();
  });

  it("leaves out a record whose time is up, which takes neither Restore nor Delete now", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const fileId = await attach(scope, id);
    await remove(scope, id);
    await age(id, 721);
    expect((await deletedList(scope)).items).toEqual([]);
    expect(await codeOf(restore(scope, id))).toBe("not_restorable");
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
    expect(await fileStatus(direct, fileId)).toBe("ready");
    await age(id, 719);
    expect(await codeOf(restore(scope, id))).toBe("done");
  });
});

describe("restore", () => {
  it("brings the record back as it was, with its documents", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await attach(scope, id);
    const before = [await read(scope, id), await documentsOf(scope, id), await stored(id)];
    await remove(scope, id);
    await restore(scope, id);
    expect([await read(scope, id), await documentsOf(scope, id), await stored(id)]).toEqual(before);
    const [document] = (await documentsOf(scope, id))!;
    expect(
      await run(scope, (tx) => openDocumentIn(tx, { actorUserId: ACTOR, id: document!.id })),
    ).not.toBeNull();
    expect(await codeOf(restore(scope, id))).toBe("not_restorable");
    expect(await auditRows(direct, scope, RECORD_AUDIT.restored)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.restored, target_ids: [id] },
    ]);
  });

  it("is refused for another community's record", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct);
    const id = await create(other);
    await remove(other, id);
    expect(await codeOf(restore(mine, id))).toBe("not_restorable");
    expect(await codeOf(removeNow(mine, id))).toBe("not_restorable");
    expect((await deletedList(mine)).items).toEqual([]);
    expect((await deletedList(other)).items).toHaveLength(1);
  });

  it("is refused when the list is full, and deleted records don't count", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remove(scope, id);
    await fill(scope, RECORD_LIMIT - 1);
    const last = await create(scope);
    expect(await codeOf(restore(scope, id))).toBe("limit_reached");
    expect(await codeOf(restore(scope, randomUUID()))).toBe("not_restorable");
    await remove(scope, last);
    expect(await codeOf(restore(scope, id))).toBe("done");
    expect(await codeOf(create(scope))).toBe("limit_reached");
  });

  it("waits for the lock that adding takes, and counts what was added", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remove(scope, id);
    await fill(scope, RECORD_LIMIT - 1);
    const code = await overlap(
      (gate) =>
        run(scope, async (tx) => {
          await createRecordIn(tx, { actorUserId: ACTOR, now: NOW, fields: fields() });
          await gate();
        }),
      () => codeOf(restore(scope, id)),
    );
    expect(code).toBe("limit_reached");
  });

  it("lets only one of two restores take the last place", async () => {
    const scope = await makeScope(direct);
    const one = await create(scope);
    const two = await create(scope);
    await remove(scope, one);
    await remove(scope, two);
    await fill(scope, RECORD_LIMIT - 1);
    const codes = await Promise.all([codeOf(restore(scope, one)), codeOf(restore(scope, two))]);
    expect(codes.sort()).toEqual(["done", "limit_reached"]);
  });
});

describe("delete now", () => {
  it("removes the record and its documents and discards every file", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const kept = await create(scope);
    const gone = [await attach(scope, id), await attach(scope, id)];
    const stays = await attach(scope, kept);
    await remove(scope, id);
    const out = await removeNow(scope, id);
    expect([...out.fileIds].sort()).toEqual([...gone].sort());
    for (const fileId of gone) {
      expect(await fileStatus(direct, fileId)).toBe("discarded");
    }
    expect(await fileStatus(direct, stays)).toBe("ready");
    expect(await stored(id)).toBeUndefined();
    expect(await direct`select 1 from app.record_documents where record_id = ${id}`).toHaveLength(
      0,
    );
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
    expect(await auditRows(direct, scope, RECORD_AUDIT.deletedNow)).toEqual([
      { actor_id: ACTOR, purpose: RECORD_AUDIT.deletedNow, target_ids: [id] },
    ]);
  });

  it("is only for a record in the Deleted list", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const fileId = await attach(scope, id);
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
    expect(await fileStatus(direct, fileId)).toBe("ready");
    expect(await read(scope, id)).not.toBeNull();
  });

  it("and Restore at the same moment end in one of the two", async () => {
    const scope = await makeScope(direct);
    for (let i = 0; i < 5; i += 1) {
      const id = await create(scope);
      const fileId = await attach(scope, id);
      await remove(scope, id);
      const [restored, removed] = await Promise.all([
        codeOf(restore(scope, id)),
        codeOf(removeNow(scope, id)),
      ]);
      expect([restored, removed].sort()).toEqual(["done", "not_restorable"]);
      expect(await fileStatus(direct, fileId)).toBe(restored === "done" ? "ready" : "discarded");
    }
  });
});

describe("a delete that is under way", () => {
  const deleting = (scope: Scope, id: string) => (gate: () => Promise<void>) =>
    withDeletedItemsTransaction(app, scope, async (tx) => {
      await tx`update app.records set deleted_at = now(), deleted_by = ${ACTOR} where id = ${id}`;
      await gate();
    });

  it("leaves an edit with not_found", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const code = await overlap(deleting(scope, id), () =>
      codeOf(
        run(scope, (tx) =>
          updateRecordIn(tx, {
            actorUserId: ACTOR,
            id,
            version: 1,
            fields: fields({ title: "Renamed" }),
            now: NOW,
          }),
        ),
      ),
    );
    expect(code).toBe("not_found");
    expect((await stored(id))?.title).toBe("Building insurance");
  });

  it("leaves an upload with not_found", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const code = await overlap(deleting(scope, id), () => codeOf(attach(scope, id)));
    expect(code).toBe("not_found");
  });
});

describe("reminders", () => {
  it("leave a deleted record out, and take it again after a restore", async () => {
    const scope = await makeScope(direct);
    const gone = await create(scope, { title: "Gone" });
    const live = await create(scope, { title: "Live" });
    await remove(scope, gone);
    expect((await claim(scope))?.id).toBe(live);
    expect(await claim(scope)).toBeNull();
    await restore(scope, gone);
    expect((await claim(scope))?.id).toBe(gone);
  });

  it("send nothing twice: one already sent stays sent", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const taken = (await claim(scope))!;
    await run(scope, (tx) => finishReminderIn(tx, { claim: taken, now: NOW }));
    await remove(scope, id);
    await restore(scope, id);
    expect(await claim(scope, new Date(NOW.getTime() + 3_600_000))).toBeNull();
  });

  it("send nothing for a date that passed while the record was deleted", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remove(scope, id);
    await restore(scope, id);
    expect(await claim(scope, new Date("2027-01-13T01:00:00Z"), "2027-01-13")).toBeNull();
    expect((await claim(scope))?.id).toBe(id);
  });
});

describe("the audit log", () => {
  it("holds ids only", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope, { title: "Sentinel title" });
    await remove(scope, id);
    await restore(scope, id);
    await remove(scope, id);
    await removeNow(scope, id);
    expect(leaks(await allAuditText(direct, scope), "Sentinel")).toBe(false);
  });
});

describe("the timer deletes a record that has been in the Deleted list for 720 hours", () => {
  const purge = (scope: Scope, service: typeof files | null = files, limit = 50) =>
    asked(() => purgeDeletedRecords(app, service ?? undefined, scope, limit));

  it("takes the record with its documents and files, and nothing else", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const [due, young, live] = [await create(scope), await create(scope), await create(scope)];
    const theirs = await create(other);
    const gone = await attach(scope, due);
    const kept = [await attach(scope, young), await attach(scope, live)];
    await remove(scope, due);
    await remove(scope, young);
    await remove(other, theirs);
    await age(due, 721);
    await age(young, 719);
    await age(theirs, 721);
    await direct`update app.records set created_at = now() - interval '5 years' where id = ${live}`;

    expect(await purge(scope)).toEqual({ ids: [due], fileIds: [gone] });
    expect(await stored(due)).toBeUndefined();
    expect(await direct`select 1 from app.record_documents where record_id = ${due}`).toHaveLength(
      0,
    );
    expect(await fileStatus(direct, gone)).toBe("discarded");
    for (const id of [young, live, theirs]) {
      expect(await stored(id)).toBeDefined();
    }
    for (const fileId of kept) {
      expect(await fileStatus(direct, fileId)).toBe("ready");
    }
    const audited = await direct`
      select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
      where org_id = ${scope.orgId} and action = ${RECORD_AUDIT.purged}
    `;
    expect([...audited]).toEqual([{ actor_kind: "system", actor_id: null, target_ids: [due] }]);
    expect(await purge(scope)).toEqual({ ids: [], fileIds: [] });
  });

  it("without a files service takes a record without documents and leaves one with", async () => {
    const scope = await makeScope(direct);
    const filed = await create(scope);
    const plain = await create(scope);
    const fileId = await attach(scope, filed);
    await remove(scope, filed);
    await remove(scope, plain);
    await age(filed, 900);
    await age(plain, 721);
    expect((await purge(scope, null, 1)).ids).toEqual([plain]);
    expect(await stored(filed)).toBeDefined();
    expect(await fileStatus(direct, fileId)).toBe("ready");
  });

  it("two at once take each record once, without waiting for each other", async () => {
    const scope = await makeScope(direct);
    const [one, two] = [await create(scope), await create(scope)];
    await attach(scope, one);
    await remove(scope, one);
    await remove(scope, two);
    await age(one, 900);
    await age(two, 721);
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const slow = {
      ...files,
      discard: async (...args: Parameters<typeof files.discard>) => {
        reached();
        await open;
        return files.discard(...args);
      },
    };
    const first = purge(scope, slow, 1);
    await inside;
    const second = purge(scope);
    const early = await Promise.race([second, pause(3000).then(() => "waited" as const)]);
    release();
    expect((await first).ids).toEqual([one]);
    await second;
    expect(early).toEqual({ ids: [two], fileIds: [] });
  });

  it("and a restore that began before the time was up end in one of the two", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remove(scope, id);
    await age(id, 720);
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.records DISABLE TRIGGER USER");
      await tx`update app.records set deleted_at = now() - interval '720 hours' + interval '1 second' where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.records ENABLE TRIGGER USER");
    });
    // The restore's transaction starts now, inside its time, and then waits for the count's lock.
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (reached = resolve));
    const holder = direct.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`records:${scope.communityId}`}, 0))`;
      reached();
      await open;
    });
    await inside;
    const restoring = codeOf(restore(scope, id));
    await pause(1500);
    expect((await purge(scope)).ids).toEqual([id]);
    release();
    await holder;
    expect(await restoring).toBe("not_restorable");
    expect(await stored(id)).toBeUndefined();
  });

  it("passes over a record that a restore holds", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    await remove(scope, id);
    await age(id, 721);
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (reached = resolve));
    // What a restore does once it holds the row.
    const restoring = withDeletedItemsTransaction(app, scope, async (tx) => {
      await tx`update app.records set deleted_at = null, deleted_by = null where id = ${id}`;
      reached();
      await open;
    });
    await inside;
    const taken = purge(scope);
    const early = await Promise.race([taken, pause(3000).then(() => "waited" as const)]);
    release();
    await restoring;
    await taken;
    expect(early).toEqual({ ids: [], fileIds: [] });
    expect((await stored(id))?.deleted_at).toBeNull();
  });
});
