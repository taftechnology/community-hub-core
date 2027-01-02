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

import { VolunteersError } from "../domain/error.js";
import {
  VOLUNTEER_LIMIT,
  parseCheck,
  parseVolunteer,
  type RawVolunteerInput,
} from "../domain/volunteer.js";
import {
  adult,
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
  minor,
  setHidden,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { VOLUNTEER_AUDIT } from "./audit.js";
import {
  deleteVolunteer,
  deleteVolunteerNow,
  listDeletedVolunteers,
  purgeDeletedVolunteers,
  restoreVolunteer,
} from "./deleted-volunteers.js";
import { addDocumentsIn, listDocumentsIn, listVolunteerDocumentsIn } from "./documents.js";
import { claimRemindersIn } from "./reminders.js";
import {
  addCheckIn,
  createVolunteerIn,
  listVolunteersIn,
  openCheckNumberIn,
  readVolunteerIn,
  setVolunteerStatusIn,
  updateVolunteerIn,
} from "./volunteers.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

let direct: Direct;
let app: AppSql;
const sealer = createFakeSealer();
const files = createFakeFiles();
const deps = { sealer };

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

function fields(over: Partial<RawVolunteerInput> = {}) {
  return parseVolunteer(
    {
      birthDate: "1990-05-01",
      ministryAreas: ["hospitality"],
      roleTitle: "Morning tea",
      worksWithChildren: false,
      ...over,
    },
    TODAY,
  );
}

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);
const asked = <T>(work: () => Promise<T>) => withRequest({ requestId: newId() }, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DeletedItemsError || error instanceof VolunteersError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

const create = (scope: Scope, personId: string, over: Partial<RawVolunteerInput> = {}) =>
  run(scope, (tx) =>
    createVolunteerIn(tx, deps, { actorUserId: ACTOR, now: NOW, personId, fields: fields(over) }),
  ).then(({ id }) => id);
const list = (scope: Scope) => run(scope, (tx) => listVolunteersIn(tx, deps, { today: TODAY }));
const read = (scope: Scope, id: string) =>
  run(scope, (tx) => readVolunteerIn(tx, deps, { id, today: TODAY }));
const addCheck = (scope: Scope, volunteerId: string) =>
  run(scope, (tx) =>
    addCheckIn(tx, deps, {
      actorUserId: ACTOR,
      volunteerId,
      check: parseCheck(
        {
          kind: "blue_card",
          state: "QLD",
          number: "123456/1",
          result: "cleared",
          checkedOn: "2027-03-01",
          expiresOn: "2027-03-20",
          confirmed: true,
        },
        TODAY,
      ),
      now: NOW,
    }),
  ).then(({ id }) => id);
const remove = (scope: Scope, id: string) =>
  asked(() => deleteVolunteer(app, scope, { actorUserId: ACTOR, id }));
const restore = (scope: Scope, id: string) =>
  asked(() => restoreVolunteer(app, scope, { actorUserId: ACTOR, id }));
const removeNow = (scope: Scope, id: string) =>
  asked(() => deleteVolunteerNow(app, files, scope, { actorUserId: ACTOR, id }));
const deletedList = (
  scope: Scope,
  options: { cursor?: string; limit?: number; mayName?: boolean } = {},
) =>
  asked(() =>
    listDeletedVolunteers(app, deps, scope, {
      actorUserId: ACTOR,
      mayNameDeletedContacts: options.mayName ?? false,
      cursor: options.cursor,
      limit: options.limit,
    }),
  );
const claim = (scope: Scope) =>
  run(scope, (tx) =>
    claimRemindersIn(tx, { now: NOW, today: TODAY, timeZone: "Australia/Sydney" }),
  );

async function volunteerOf(scope: Scope, over: Partial<RawVolunteerInput> = {}) {
  const personId = await adult(direct, scope, sealer, { email: "alex.sample@example.com" });
  const id = await create(scope, personId, over);
  return { personId, id };
}

/** An approved volunteer who works with children, with one check that expires soon. */
async function checked(scope: Scope) {
  const made = await volunteerOf(scope, { worksWithChildren: true });
  const checkId = await addCheck(scope, made.id);
  await run(scope, (tx) =>
    setVolunteerStatusIn(tx, {
      actorUserId: ACTOR,
      id: made.id,
      status: "approved",
      today: TODAY,
      now: NOW,
    }),
  );
  return { ...made, checkId };
}

async function attach(scope: Scope, volunteerId: string): Promise<string> {
  const fileId = await documentFile(direct, scope);
  await run(scope, (tx) =>
    addDocumentsIn(tx, { sealer, files }, scope, {
      actorUserId: ACTOR,
      volunteerId,
      documents: [{ fileId, name: "form.pdf" }],
      noChildDetails: true,
      now: NOW,
    }),
  );
  return fileId;
}

const documentsOf = (scope: Scope, volunteerId: string) =>
  run(scope, (tx) => listVolunteerDocumentsIn(tx, deps, { volunteerId }));

async function stored(id: string) {
  const [row] = await direct`select * from app.volunteers where id = ${id}`;
  return row;
}

async function partsOf(id: string) {
  const checks = await direct`select 1 from app.volunteer_checks where volunteer_id = ${id}`;
  const documents = await direct`select 1 from app.volunteer_documents where volunteer_id = ${id}`;
  return { checks: checks.length, documents: documents.length };
}

/** A contact deleted an hour ago: still in the contacts' Deleted list. */
async function justDeleted(id: string): Promise<void> {
  await setHidden(direct, id, true);
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`update app.persons set deleted_at = now() - interval '1 hour' where id = ${id}`;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
}

/** Writes rows the insert guard refuses: only the migrator can turn it off. */
async function byHand(work: (tx: Direct) => Promise<unknown>) {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.volunteers DISABLE TRIGGER USER");
    await work(tx as unknown as Direct);
    await tx.unsafe("ALTER TABLE app.volunteers ENABLE TRIGGER USER");
  });
}

/** Volunteers whose contact was erased: they count like any other. */
async function fill(scope: Scope, count: number): Promise<void> {
  await byHand(
    (tx) => tx`
      insert into app.volunteers (org_id, community_id, id, version, role_title, ministry_areas, works_with_children, status, created_by, created_at, updated_at)
      select ${scope.orgId}, ${scope.communityId}, gen_random_uuid(), 1, ${BLOB}, array['hospitality'], false, 'archived', ${ACTOR}, now(), now()
      from generate_series(1, ${count})
    `,
  );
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
  it("hides the volunteer and keeps the checks, documents and files", async () => {
    const scope = await makeScope(direct);
    const { id, checkId } = await checked(scope);
    const fileId = await attach(scope, id);
    expect(await remove(scope, id)).toBe(true);

    expect(await list(scope)).toEqual([]);
    expect(await read(scope, id)).toBeNull();
    expect(await documentsOf(scope, id)).toBeNull();
    expect(await run(scope, (tx) => listDocumentsIn(tx, deps, {}))).toMatchObject({
      documents: [],
    });
    expect(
      await run(scope, (tx) => openCheckNumberIn(tx, deps, { actorUserId: ACTOR, id: checkId })),
    ).toBeNull();
    expect(await codeOf(addCheck(scope, id))).toBe("not_found");
    expect(await partsOf(id)).toEqual({ checks: 1, documents: 1 });
    expect(await fileStatus(direct, fileId)).toBe("ready");
    expect((await stored(id))?.deleted_by).toBe(ACTOR);
    expect(await remove(scope, id)).toBe(false);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.deleted)).toEqual([
      { actor_id: ACTOR, purpose: VOLUNTEER_AUDIT.deleted, target_ids: [id] },
    ]);
  });

  it("takes only a volunteer that is shown, of this community", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const unchecked = await volunteerOf(scope);
    expect(await remove(other, unchecked.id)).toBe(false);
    await setHidden(direct, unchecked.personId, true);
    expect(await remove(scope, unchecked.id)).toBe(false);
    const named = await checked(scope);
    await setHidden(direct, named.personId, true);
    expect(await remove(scope, named.id)).toBe(true);
  });
});

describe("the Deleted list", () => {
  it("names each volunteer as the list does, and audits who was listed", async () => {
    const scope = await makeScope(direct);
    expect(await deletedList(scope)).toEqual({ items: [], nextCursor: null });
    const visible = await volunteerOf(scope);
    const named = await checked(scope);
    const unnamed = await volunteerOf(scope);
    await volunteerOf(scope);
    for (const { id } of [visible, named, unnamed]) {
      await remove(scope, id);
    }
    await direct`update app.persons set given_name = 'Renamed' where id in ${direct([visible.personId, named.personId, unnamed.personId])}`;
    await justDeleted(named.personId);
    await justDeleted(unnamed.personId);

    const page = await deletedList(scope);
    expect(page.items.map((item) => [item.id, item.title])).toEqual([
      [unnamed.id, "Deleted contact"],
      [named.id, "Alex Sample"],
      [visible.id, "Renamed Sample"],
    ]);
    expect(page.items[0]).toMatchObject({ deletedByUserId: ACTOR });
    expect((await deletedList(scope, { mayName: true })).items.map((item) => item.title)).toEqual([
      "Renamed Sample",
      "Alex Sample",
      "Renamed Sample",
    ]);
    // Past the 720 hours the contact is in no Deleted list, so no one is told the name.
    await setHidden(direct, unnamed.personId, true);
    expect((await deletedList(scope, { mayName: true })).items[0]?.title).toBe("Deleted contact");

    const rows = await auditRows(direct, scope, VOLUNTEER_AUDIT.listedDeleted);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.target_ids).toEqual([unnamed.id, named.id, visible.id]);
    expect(leaks(await allAuditText(direct, scope), "Renamed")).toBe(false);
  });

  it("pages", async () => {
    const scope = await makeScope(direct);
    const one = await volunteerOf(scope);
    const two = await volunteerOf(scope);
    await remove(scope, one.id);
    await remove(scope, two.id);
    const head = await deletedList(scope, { limit: 1 });
    const tail = await deletedList(scope, { limit: 1, cursor: head.nextCursor! });
    expect([...head.items, ...tail.items].map((item) => item.id)).toEqual([two.id, one.id]);
    expect(tail.nextCursor).toBeNull();
  });
});

describe("restore", () => {
  it("brings the volunteer back as they were, with checks and documents", async () => {
    const scope = await makeScope(direct);
    const { id, checkId } = await checked(scope);
    await attach(scope, id);
    const before = [await read(scope, id), await documentsOf(scope, id), await stored(id)];
    await remove(scope, id);
    await restore(scope, id);
    expect([await read(scope, id), await documentsOf(scope, id), await stored(id)]).toEqual(before);
    expect(
      await run(scope, (tx) => openCheckNumberIn(tx, deps, { actorUserId: ACTOR, id: checkId })),
    ).toEqual({ number: "123456/1" });
    expect(await codeOf(restore(scope, id))).toBe("not_restorable");
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.restored)).toEqual([
      { actor_id: ACTOR, purpose: VOLUNTEER_AUDIT.restored, target_ids: [id] },
    ]);
  });

  it("is refused while the contact is deleted, and when they were added again", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    await remove(scope, id);
    const again = await create(scope, personId);
    expect(await codeOf(restore(scope, id))).toBe("already_volunteer");
    await justDeleted(personId);
    expect(await codeOf(restore(scope, id))).toBe("contact_deleted");
    await setHidden(direct, personId, false);
    await remove(scope, again);
    expect(await codeOf(restore(scope, id))).toBe("done");
    expect(await codeOf(restore(scope, again))).toBe("already_volunteer");
  });

  it("is no way to make a child a volunteer", async () => {
    // No write the app role has turns a contact into a child; the row is made by hand.
    const scope = await makeScope(direct);
    const personId = await minor(direct, scope);
    const id = newId();
    await byHand(
      (tx) => tx`
        insert into app.volunteers (org_id, community_id, id, version, person_id, role_title, ministry_areas, works_with_children, status, created_by, created_at, updated_at, deleted_at, deleted_by)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${personId}, ${BLOB}, array['hospitality'], false, 'pending_review', ${ACTOR}, now(), now(), now(), ${ACTOR})
      `,
    );
    expect(await codeOf(create(scope, personId))).toBe("contact_gone");
    expect(await codeOf(restore(scope, id))).toBe("contact_deleted");
  });

  it("is refused when the list is full, after the other refusals", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    const twice = await volunteerOf(scope);
    await remove(scope, id);
    await remove(scope, twice.id);
    await create(scope, twice.personId);
    await fill(scope, VOLUNTEER_LIMIT - 2);
    const last = await volunteerOf(scope);
    expect(await codeOf(restore(scope, id))).toBe("limit_reached");
    expect(await codeOf(restore(scope, twice.id))).toBe("already_volunteer");
    await justDeleted(personId);
    expect(await codeOf(restore(scope, id))).toBe("contact_deleted");
    expect(await codeOf(restore(scope, randomUUID()))).toBe("not_restorable");
    await setHidden(direct, personId, false);
    await remove(scope, last.id);
    expect(await codeOf(restore(scope, id))).toBe("done");
  });

  it("waits for the lock that adding takes, and counts what was added", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    await remove(scope, id);
    await fill(scope, VOLUNTEER_LIMIT - 1);
    const personId = await adult(direct, scope, sealer);
    const code = await overlap(
      (gate) =>
        run(scope, async (tx) => {
          await createVolunteerIn(tx, deps, {
            actorUserId: ACTOR,
            now: NOW,
            personId,
            fields: fields(),
          });
          await gate();
        }),
      () => codeOf(restore(scope, id)),
    );
    expect(code).toBe("limit_reached");
  });

  it("lets only one of two restores take the last place", async () => {
    const scope = await makeScope(direct);
    const one = await volunteerOf(scope);
    const two = await volunteerOf(scope);
    await remove(scope, one.id);
    await remove(scope, two.id);
    await fill(scope, VOLUNTEER_LIMIT - 1);
    const codes = await Promise.all([
      codeOf(restore(scope, one.id)),
      codeOf(restore(scope, two.id)),
    ]);
    expect(codes.sort()).toEqual(["done", "limit_reached"]);
  });
});

describe("a contact erased for good while the volunteer is deleted", () => {
  const purge = (scope: Scope) => run(scope, (tx) => tx`select app.purge_deleted_persons(50)`);

  it("without a check takes the volunteer and the files with it", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    const fileId = await attach(scope, id);
    await remove(scope, id);
    await setHidden(direct, personId, true);
    await purge(scope);
    expect(await stored(id)).toBeUndefined();
    expect(await fileStatus(direct, fileId)).toBe("discarded");
    expect((await deletedList(scope)).items).toEqual([]);
    expect(await codeOf(restore(scope, id))).toBe("not_restorable");
  });

  it("with a check leaves it archived, which can still be restored or deleted now", async () => {
    const scope = await makeScope(direct);
    const one = await checked(scope);
    const two = await checked(scope);
    await remove(scope, one.id);
    await remove(scope, two.id);
    await setHidden(direct, one.personId, true);
    await setHidden(direct, two.personId, true);
    await purge(scope);
    for (const { id } of [one, two]) {
      const row = await stored(id);
      expect(row).toMatchObject({ person_id: null, status: "archived", deleted_by: ACTOR });
    }
    expect((await deletedList(scope)).items.map((item) => item.title)).toEqual([
      "Alex Sample",
      "Alex Sample",
    ]);
    await restore(scope, one.id);
    expect(await read(scope, one.id)).toMatchObject({
      name: "Alex Sample",
      contactDeleted: true,
      status: "archived",
    });
    await removeNow(scope, two.id);
    expect(await stored(two.id)).toBeUndefined();
    expect(await partsOf(two.id)).toEqual({ checks: 0, documents: 0 });
  });
});

describe("delete now", () => {
  it("removes the checks and documents, discards the files and keeps the contact", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await checked(scope);
    const fileId = await attach(scope, id);
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
    await remove(scope, id);
    expect(await removeNow(scope, id)).toEqual({ fileIds: [fileId] });
    expect(await fileStatus(direct, fileId)).toBe("discarded");
    expect(await stored(id)).toBeUndefined();
    expect(await partsOf(id)).toEqual({ checks: 0, documents: 0 });
    expect(await direct`select 1 from app.persons where id = ${personId}`).toHaveLength(1);
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.deletedNow)).toEqual([
      { actor_id: ACTOR, purpose: VOLUNTEER_AUDIT.deletedNow, target_ids: [id] },
    ]);
  });

  it("is refused after its time, and for another community", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    await remove(scope, id);
    expect(await codeOf(removeNow(other, id))).toBe("not_restorable");
    expect(await codeOf(restore(other, id))).toBe("not_restorable");
    expect((await deletedList(other)).items).toEqual([]);
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.volunteers DISABLE TRIGGER USER");
      await tx`update app.volunteers set deleted_at = now() - interval '721 hours' where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.volunteers ENABLE TRIGGER USER");
    });
    expect((await deletedList(scope)).items).toEqual([]);
    expect(await codeOf(restore(scope, id))).toBe("not_restorable");
    expect(await codeOf(removeNow(scope, id))).toBe("not_restorable");
  });

  it("and Restore at the same moment end in one of the two", async () => {
    const scope = await makeScope(direct);
    for (let i = 0; i < 5; i += 1) {
      const { id } = await volunteerOf(scope);
      await remove(scope, id);
      const codes = await Promise.all([codeOf(restore(scope, id)), codeOf(removeNow(scope, id))]);
      expect(codes.sort()).toEqual(["done", "not_restorable"]);
    }
  });
});

describe("a delete that is under way", () => {
  const deleting = (scope: Scope, id: string) => (gate: () => Promise<void>) =>
    withDeletedItemsTransaction(app, scope, async (tx) => {
      await tx`update app.volunteers set deleted_at = now(), deleted_by = ${ACTOR} where id = ${id}`;
      await gate();
    });

  it.each([
    [
      "an edit",
      (scope: Scope, id: string) =>
        run(scope, (tx) =>
          updateVolunteerIn(tx, deps, {
            actorUserId: ACTOR,
            id,
            version: 1,
            fields: fields(),
            today: TODAY,
            now: NOW,
          }),
        ),
    ],
    ["a check", (scope: Scope, id: string) => addCheck(scope, id)],
    ["an upload", (scope: Scope, id: string) => attach(scope, id)],
  ])("leaves %s with not_found", async (_name, write) => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const code = await overlap(deleting(scope, id), () => codeOf(write(scope, id)));
    expect(code).toBe("not_found");
    expect(await partsOf(id)).toEqual({ checks: 0, documents: 0 });
  });
});

/**
 * `app` with its next transaction held open on a second connection: just after it began, so the
 * database's `now()` is already fixed, or with its work done and not yet committed.
 */
function gatedSql(at: "begun" | "worked") {
  let release!: () => void;
  let reached!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (reached = resolve));
  const hold = async () => {
    reached();
    await open;
  };
  const sql = {
    begin: (work: (tx: unknown) => Promise<unknown>) =>
      app.begin(async (tx) => {
        if (at === "begun") {
          await hold();
        }
        const result = await work(tx);
        if (at === "worked") {
          await hold();
        }
        return result;
      }),
  } as unknown as typeof app;
  return { sql, inside, release };
}

/** Three seconds from now the item's 720 hours are over. */
const NEARLY_OVER = "719 hours 59 minutes 57 seconds";
const untilOver = () => pause(3500);
const unlessItWaits = <T>(work: Promise<T>) =>
  Promise.race([work, pause(3000).then(() => "waited" as const)]);

describe("a restore of a volunteer that meets the timer", () => {
  const purge = (scope: Scope) => asked(() => purgeDeletedVolunteers(app, files, scope, 50));
  const restoreThrough = (sql: AppSql, scope: Scope, id: string) =>
    asked(() => restoreVolunteer(sql, scope, { actorUserId: ACTOR, id }));

  async function nearlyOver() {
    const scope = await makeScope(direct);
    const { id } = await checked(scope);
    const fileId = await attach(scope, id);
    await remove(scope, id);
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.volunteers DISABLE TRIGGER USER");
      await tx`update app.volunteers set deleted_at = now() - ${NEARLY_OVER}::interval where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.volunteers ENABLE TRIGGER USER");
    });
    return { scope, id, fileId };
  }

  it(
    "is passed over by the timer while the restore holds it, and stays whole",
    { timeout: 30_000 },
    async () => {
      const { scope, id, fileId } = await nearlyOver();
      const gate = gatedSql("worked");
      const restoring = codeOf(restoreThrough(gate.sql, scope, id));
      await gate.inside;
      await untilOver();
      const taking = purge(scope);
      const early = await unlessItWaits(taking);
      gate.release();
      expect(await restoring).toBe("done");
      await taking;
      expect(early).toEqual({ ids: [], fileIds: [] });
      expect((await stored(id))?.deleted_at).toBeNull();
      expect(await partsOf(id)).toEqual({ checks: 1, documents: 1 });
      expect(await fileStatus(direct, fileId)).toBe("ready");
    },
  );

  it(
    "is refused when the timer takes it first, and nothing of it is left",
    { timeout: 30_000 },
    async () => {
      const { scope, id, fileId } = await nearlyOver();
      const gate = gatedSql("begun");
      const restoring = codeOf(restoreThrough(gate.sql, scope, id));
      await gate.inside;
      await untilOver();
      expect((await purge(scope)).ids).toEqual([id]);
      gate.release();
      expect(await restoring).toBe("not_restorable");
      expect(await stored(id)).toBeUndefined();
      expect(await partsOf(id)).toEqual({ checks: 0, documents: 0 });
      expect(await fileStatus(direct, fileId)).toBe("discarded");
    },
  );
});

describe("reminders", () => {
  it("leave a deleted volunteer's check out, and take it after a restore", async () => {
    const scope = await makeScope(direct);
    const gone = await checked(scope);
    const live = await checked(scope);
    await remove(scope, gone.id);
    expect((await claim(scope)).map((row) => row.checkId)).toEqual([live.checkId]);
    await restore(scope, gone.id);
    expect((await claim(scope)).map((row) => row.checkId)).toEqual([gone.checkId]);
  });
});

describe("the timer deletes a volunteer that has been in the Deleted list for 720 hours", () => {
  const purge = (scope: Scope, service: typeof files | null = files, limit = 50) =>
    asked(() => purgeDeletedVolunteers(app, service ?? undefined, scope, limit));
  const erase = (scope: Scope) => run(scope, (tx) => tx`select app.purge_deleted_persons(50)`);

  async function age(id: string, ago: string): Promise<void> {
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.volunteers DISABLE TRIGGER USER");
      await tx`update app.volunteers set deleted_at = now() - ${ago}::interval where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.volunteers ENABLE TRIGGER USER");
    });
  }

  it("takes the checks, documents and files, and keeps the contact and the others", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct);
    const due = await checked(scope);
    const young = await checked(scope);
    const live = await checked(scope);
    const theirs = await volunteerOf(other);
    const gone = await attach(scope, due.id);
    const kept = await attach(scope, young.id);
    await remove(scope, due.id);
    await remove(scope, young.id);
    await remove(other, theirs.id);
    await age(due.id, "720 hours 1 second");
    await age(young.id, "719 hours 59 minutes");
    await age(theirs.id, "721 hours");

    expect(await purge(scope)).toEqual({ ids: [due.id], fileIds: [gone] });
    expect(await stored(due.id)).toBeUndefined();
    expect(await partsOf(due.id)).toEqual({ checks: 0, documents: 0 });
    expect(await fileStatus(direct, gone)).toBe("discarded");
    expect(await direct`select 1 from app.persons where id = ${due.personId}`).toHaveLength(1);
    expect(await partsOf(young.id)).toEqual({ checks: 1, documents: 1 });
    expect(await fileStatus(direct, kept)).toBe("ready");
    expect(await stored(live.id)).toBeDefined();
    expect(await stored(theirs.id)).toBeDefined();
    const audited = await direct`
      select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
      where org_id = ${scope.orgId} and action = ${VOLUNTEER_AUDIT.purged}
    `;
    expect([...audited]).toEqual([{ actor_kind: "system", actor_id: null, target_ids: [due.id] }]);
    expect(await purge(scope)).toEqual({ ids: [], fileIds: [] });
  });

  it("without a files service takes one without documents and leaves one with", async () => {
    const scope = await makeScope(direct);
    const filed = await volunteerOf(scope);
    const plain = await checked(scope);
    await attach(scope, filed.id);
    await remove(scope, filed.id);
    await remove(scope, plain.id);
    await age(filed.id, "900 hours");
    await age(plain.id, "721 hours");
    expect((await purge(scope, null, 1)).ids).toEqual([plain.id]);
    expect(await stored(filed.id)).toBeDefined();
  });

  it.each(["before", "after"] as const)(
    "ends well when the contact is erased %s it, with a check or without",
    async (when) => {
      const scope = await makeScope(direct);
      const named = await checked(scope);
      const unnamed = await volunteerOf(scope);
      const fileIds = [await attach(scope, named.id), await attach(scope, unnamed.id)];
      for (const { id, personId } of [named, unnamed]) {
        await remove(scope, id);
        await age(id, "721 hours");
        await setHidden(direct, personId, true);
      }
      if (when === "before") {
        await erase(scope);
        await purge(scope);
      } else {
        await purge(scope);
        await erase(scope);
      }
      for (const { id, personId } of [named, unnamed]) {
        expect(await stored(id)).toBeUndefined();
        expect(await partsOf(id)).toEqual({ checks: 0, documents: 0 });
        expect(await direct`select 1 from app.persons where id = ${personId}`).toHaveLength(0);
      }
      for (const fileId of fileIds) {
        expect(await fileStatus(direct, fileId)).toBe("discarded");
      }
    },
  );
});
