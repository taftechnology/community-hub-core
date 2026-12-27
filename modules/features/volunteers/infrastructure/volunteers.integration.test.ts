import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";

import { VolunteersError } from "../domain/error.js";
import type { CheckKind, VolunteerStatus } from "../domain/values.js";
import { parseCheck, parseVolunteer, type RawVolunteerInput } from "../domain/volunteer.js";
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
  addCheckIn,
  createVolunteerIn,
  deleteVolunteerIn,
  listVolunteersIn,
  openCheckNumberIn,
  readVolunteerIn,
  removeCheckIn,
  setIdentityCheckedIn,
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

function checkFields(over: Record<string, unknown> = {}) {
  return parseCheck(
    {
      kind: "blue_card",
      state: "QLD",
      number: "123456/1",
      result: "cleared",
      checkedOn: "2027-03-01",
      expiresOn: "2030-03-01",
      confirmed: true,
      ...over,
    },
    TODAY,
  );
}

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof VolunteersError) {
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

const read = (scope: Scope, id: string) =>
  run(scope, (tx) => readVolunteerIn(tx, deps, { id, today: TODAY }));
const list = (scope: Scope) => run(scope, (tx) => listVolunteersIn(tx, deps, { today: TODAY }));
const update = (scope: Scope, id: string, version: number, over: Partial<RawVolunteerInput> = {}) =>
  run(scope, (tx) =>
    updateVolunteerIn(tx, deps, {
      actorUserId: ACTOR,
      id,
      version,
      fields: fields(over),
      today: TODAY,
      now: NOW,
    }),
  );
const setStatus = (scope: Scope, id: string, status: VolunteerStatus) =>
  run(scope, (tx) =>
    setVolunteerStatusIn(tx, { actorUserId: ACTOR, id, status, today: TODAY, now: NOW }),
  );
const identity = (scope: Scope, id: string, checked: boolean) =>
  run(scope, (tx) => setIdentityCheckedIn(tx, { actorUserId: ACTOR, id, checked, now: NOW }));
const addCheck = (scope: Scope, volunteerId: string, over: Record<string, unknown> = {}) =>
  run(scope, (tx) =>
    addCheckIn(tx, deps, { actorUserId: ACTOR, volunteerId, check: checkFields(over), now: NOW }),
  ).then(({ id }) => id);
const removeCheck = (scope: Scope, id: string) =>
  run(scope, (tx) => removeCheckIn(tx, { actorUserId: ACTOR, id }));
const openNumber = (scope: Scope, id: string) =>
  run(scope, (tx) => openCheckNumberIn(tx, deps, { actorUserId: ACTOR, id }));
const remove = (scope: Scope, id: string) =>
  run(scope, (tx) => deleteVolunteerIn(tx, files, scope, { actorUserId: ACTOR, id }));

async function activityOf(personId: string) {
  const rows = await direct<{ kind: string; detail: unknown }[]>`
    select kind, detail from app.person_activity where person_id = ${personId} order by occurred_at, id
  `;
  return rows.map((row) => ({ kind: row.kind, detail: row.detail }));
}

async function volunteerOf(scope: Scope, over: Partial<RawVolunteerInput> = {}) {
  const personId = await adult(direct, scope, sealer, {
    email: "alex.sample@example.com",
    phone: "0400 000 000",
  });
  const id = await create(scope, personId, over);
  return { personId, id };
}

describe("adding a volunteer", () => {
  it("is pending review, shown with the contact's name, email and phone", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    expect(await list(scope)).toEqual([
      {
        id,
        version: 1,
        name: "Alex Sample",
        email: "alex.sample@example.com",
        phone: "0400 000 000",
        contactDeleted: false,
        roleTitle: "Morning tea",
        ministryAreas: ["hospitality"],
        worksWithChildren: false,
        status: "pending_review",
        check: null,
        createdAt: NOW,
      },
    ]);
    expect(await read(scope, id)).toMatchObject({
      birthDate: "1990-05-01",
      previousNames: null,
      emergencyContact: null,
      notes: null,
      checks: [],
      identityCheckedAt: null,
    });
    expect(await activityOf(personId)).toEqual([
      { kind: "volunteer_added", detail: { volunteerId: id } },
    ]);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.created)).toEqual([
      { actor_id: ACTOR, purpose: VOLUNTEER_AUDIT.created, target_ids: [id] },
    ]);
  });

  it("leaves nothing readable in the tables or the audit log", async () => {
    const scope = await makeScope(direct);
    const secrets = [
      "SentinelPrevious",
      "SentinelRole",
      "SentinelNotes",
      "SentinelEmergency",
      "0411 222 333",
      "SentinelLink",
      "1990-05-17",
      "SENTINEL-4411",
      "Sentinelgiven",
    ];
    const personId = await adult(direct, scope, sealer, { given: "Sentinelgiven" });
    const id = await create(scope, personId, {
      birthDate: "1990-05-17",
      previousNames: "SentinelPrevious",
      roleTitle: "SentinelRole",
      notes: "SentinelNotes",
      emergencyContact: {
        name: "SentinelEmergency",
        phone: "0411 222 333",
        relationship: "SentinelLink",
      },
    });
    const checkId = await addCheck(scope, id, { number: "SENTINEL-4411" });
    await openNumber(scope, checkId);
    await update(scope, id, 1, { notes: "SentinelNotes" });
    const rows = await direct`
      select to_jsonb(v) as v, to_jsonb(c) as c
      from app.volunteers v join app.volunteer_checks c on c.volunteer_id = v.id
      where v.id = ${id}
    `;
    expect(rows).toHaveLength(1);
    const stored = JSON.stringify(rows);
    const audit = await allAuditText(direct, scope);
    for (const secret of secrets) {
      expect(leaks(stored, secret), secret).toBe(false);
      expect(leaks(audit, secret), secret).toBe(false);
    }
  });

  it("makes one contact one volunteer, and never a child or a hidden contact", async () => {
    const scope = await makeScope(direct);
    const { personId } = await volunteerOf(scope);
    expect(await codeOf(create(scope, personId))).toBe("already_volunteer");
    expect(await codeOf(create(scope, await minor(direct, scope)))).toBe("contact_gone");
    const hidden = await adult(direct, scope, sealer);
    await setHidden(direct, hidden, true);
    expect(await codeOf(create(scope, hidden))).toBe("contact_gone");
    expect(await codeOf(create(scope, newId()))).toBe("contact_gone");
  });

  it("holds 1,000, and two adds at once count each other", async () => {
    const scope = await makeScope(direct);
    await direct`
      with made as (
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        select gen_random_uuid(), ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Bulk', 'Person'
        from generate_series(1, 999)
        returning id
      )
      insert into app.volunteers (org_id, community_id, id, version, person_id, role_title, ministry_areas, works_with_children, status, created_by, created_at, updated_at)
      select ${scope.orgId}, ${scope.communityId}, gen_random_uuid(), 1, id, ${BLOB}, array['other'], false, 'pending_review', ${ACTOR}, now(), now()
      from made
    `;
    const two = [await adult(direct, scope, sealer), await adult(direct, scope, sealer)];
    const results = await Promise.all(two.map((personId) => codeOf(create(scope, personId))));
    expect(results.sort()).toEqual(["done", "limit_reached"]);
  }, 30_000);
});

describe("changing a volunteer", () => {
  it("saves over the version read and refuses a stale one", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    await update(scope, id, 1, { roleTitle: "Reader", notes: "Sundays" });
    expect(await read(scope, id)).toMatchObject({
      version: 2,
      roleTitle: "Reader",
      notes: "Sundays",
      name: "Alex Sample",
    });
    expect(await codeOf(update(scope, id, 1))).toBe("conflict");
  });

  it("changes an approved volunteer to work with children only with a current check", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    await setStatus(scope, id, "approved");
    expect(await codeOf(update(scope, id, 2, { worksWithChildren: true }))).toBe("needs_check");
    await addCheck(scope, id);
    await update(scope, id, 2, { worksWithChildren: true });
    // Once it does, a check that runs out or is refused doesn't stop other edits.
    await addCheck(scope, id, { result: "not_cleared", checkedOn: TODAY, expiresOn: null });
    await update(scope, id, 3, { worksWithChildren: true, roleTitle: "Kids church" });
    expect(await read(scope, id)).toMatchObject({
      status: "approved",
      check: { status: "not_cleared", expiresOn: null },
    });
  });

  it("moves only the ways the spec allows, with a line for the contact", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    const move = (status: VolunteerStatus) => codeOf(setStatus(scope, id, status));
    expect(await move("archived")).toBe("invalid_status");
    expect(await move("pending_review")).toBe("invalid_status");
    expect(await move("rejected")).toBe("done");
    expect(await move("approved")).toBe("invalid_status");
    expect(await move("archived")).toBe("invalid_status");
    expect(await move("pending_review")).toBe("done");
    expect(await move("approved")).toBe("done");
    expect(await move("rejected")).toBe("invalid_status");
    expect(await move("archived")).toBe("done");
    expect(await move("approved")).toBe("invalid_status");
    expect(await move("pending_review")).toBe("done");
    expect((await activityOf(personId)).map((row) => row.kind).sort()).toEqual([
      "volunteer_added",
      "volunteer_approved",
      "volunteer_archived",
      "volunteer_rejected",
    ]);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.statusChanged)).toHaveLength(5);
    expect((await read(scope, id))?.statusChangedBy).toBe(ACTOR);
  });

  it.each(["working_with_children", "blue_card", "ochre_card", "vulnerable_people"] as CheckKind[])(
    "approves work with children with a current %s",
    async (kind) => {
      const scope = await makeScope(direct);
      const { id } = await volunteerOf(scope, { worksWithChildren: true });
      expect(await codeOf(setStatus(scope, id, "approved"))).toBe("needs_check");
      await addCheck(scope, id, { kind, result: "in_progress", expiresOn: null });
      expect(await codeOf(setStatus(scope, id, "approved"))).toBe("needs_check");
      await addCheck(scope, id, { kind, checkedOn: TODAY });
      expect(await codeOf(setStatus(scope, id, "approved"))).toBe("done");
    },
  );

  it("never approves work with children on a police check or Other", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope, { worksWithChildren: true });
    await addCheck(scope, id, { kind: "police", state: null, number: null, expiresOn: null });
    await addCheck(scope, id, { kind: "other", expiresOn: "2030-01-01" });
    expect(await codeOf(setStatus(scope, id, "approved"))).toBe("needs_check");
  });

  it("keeps who ticked Identity checked, until it is unticked", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    await identity(scope, id, true);
    expect(await read(scope, id)).toMatchObject({
      identityCheckedAt: NOW,
      identityCheckedBy: ACTOR,
    });
    await identity(scope, id, false);
    expect(await read(scope, id)).toMatchObject({
      identityCheckedAt: null,
      identityCheckedBy: null,
    });
  });
});

describe("checks", () => {
  it("keeps the name and birth date it was made with, and gives its number one at a time", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope, { worksWithChildren: true });
    const checkId = await addCheck(scope, id);
    await direct`update app.persons set given_name = 'Alexandra' where id = ${personId}`;
    await update(scope, id, 1, { birthDate: "1991-01-01", worksWithChildren: true });
    const volunteer = await read(scope, id);
    expect(volunteer?.name).toBe("Alexandra Sample");
    expect(volunteer?.checks).toEqual([
      {
        id: checkId,
        kind: "blue_card",
        state: "QLD",
        hasNumber: true,
        result: "cleared",
        checkedOn: "2027-03-01",
        expiresOn: "2030-03-01",
        checkedName: "Alex Sample",
        checkedBirthDate: "1990-05-01",
        recordedBy: ACTOR,
        createdAt: NOW,
      },
    ]);
    expect(JSON.stringify([volunteer, await list(scope)])).not.toContain("123456/1");
    expect(await openNumber(scope, checkId)).toEqual({ number: "123456/1" });
    await openNumber(scope, checkId);
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.numberViewed)).toHaveLength(2);
  });

  it("answers no number, and no audit row, where there is none", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope);
    const police = await addCheck(scope, id, {
      kind: "police",
      state: null,
      number: null,
      expiresOn: null,
    });
    expect((await read(scope, id))?.checks[0]?.hasNumber).toBe(false);
    expect(await openNumber(scope, police)).toBeNull();
    expect(await openNumber(scope, newId())).toBeNull();
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.numberViewed)).toEqual([]);
  });

  it("removes a wrong entry and leaves the status", async () => {
    const scope = await makeScope(direct);
    const { id } = await volunteerOf(scope, { worksWithChildren: true });
    const checkId = await addCheck(scope, id);
    await setStatus(scope, id, "approved");
    await removeCheck(scope, checkId);
    expect(await read(scope, id)).toMatchObject({
      status: "approved",
      check: { status: "not_checked", expiresOn: null },
      checks: [],
    });
    expect(await codeOf(removeCheck(scope, checkId))).toBe("not_found");
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.checkRemoved)).toHaveLength(1);
  });
});

describe("a contact that goes", () => {
  async function prepared() {
    const scope = await makeScope(direct);
    const checked = await volunteerOf(scope, { worksWithChildren: true });
    const checkId = await addCheck(scope, checked.id);
    await setStatus(scope, checked.id, "approved");
    const unchecked = await volunteerOf(scope);
    return { scope, checked, checkId, unchecked };
  }

  it("hidden: stays under the name on the check, takes only Delete, and comes back", async () => {
    const { scope, checked, checkId, unchecked } = await prepared();
    const before = [await list(scope), await read(scope, checked.id)];
    await direct`update app.persons set given_name = 'Renamed' where id = ${checked.personId}`;
    await setHidden(direct, checked.personId, true);
    await setHidden(direct, unchecked.personId, true);
    expect(await list(scope)).toEqual([
      expect.objectContaining({
        id: checked.id,
        name: "Alex Sample",
        email: null,
        phone: null,
        contactDeleted: true,
      }),
    ]);
    expect(await read(scope, unchecked.id)).toBeNull();
    for (const refused of [
      () => update(scope, checked.id, 2, { worksWithChildren: true }),
      () => setStatus(scope, checked.id, "archived"),
      () => identity(scope, checked.id, true),
      () => addCheck(scope, checked.id),
      () => removeCheck(scope, checkId),
    ]) {
      expect(await codeOf(refused())).toBe("contact_gone");
    }
    expect(await codeOf(update(scope, unchecked.id, 1))).toBe("not_found");
    expect(await remove(scope, unchecked.id)).toBeNull();
    expect(await openNumber(scope, checkId)).toEqual({ number: "123456/1" });

    await setHidden(direct, checked.personId, false);
    await setHidden(direct, unchecked.personId, false);
    await direct`update app.persons set given_name = 'Alex' where id = ${checked.personId}`;
    expect([await list(scope), await read(scope, checked.id)]).toEqual(before);

    await setHidden(direct, checked.personId, true);
    expect(await remove(scope, checked.id)).toEqual({ fileIds: [] });
  });

  it("erased: the check record stays, archived, and only Delete works", async () => {
    const { scope, checked, checkId, unchecked } = await prepared();
    await setHidden(direct, checked.personId, true);
    await setHidden(direct, unchecked.personId, true);
    await run(scope, (tx) => tx`select app.purge_deleted_persons(50)`);
    expect(await read(scope, unchecked.id)).toBeNull();
    expect(await read(scope, checked.id)).toMatchObject({
      name: "Alex Sample",
      contactDeleted: true,
      email: null,
      status: "archived",
      roleTitle: "Morning tea",
      birthDate: null,
      notes: null,
      emergencyContact: null,
      checks: [
        expect.objectContaining({ checkedName: "Alex Sample", checkedBirthDate: "1990-05-01" }),
      ],
    });
    expect(await openNumber(scope, checkId)).toEqual({ number: "123456/1" });
    expect(await codeOf(setStatus(scope, checked.id, "pending_review"))).toBe("contact_gone");
    expect(await codeOf(addCheck(scope, checked.id))).toBe("contact_gone");
    expect(await remove(scope, checked.id)).toEqual({ fileIds: [] });
    expect(await list(scope)).toEqual([]);
  });
});

describe("deleting a volunteer", () => {
  it("removes the checks and documents, discards the files and keeps the contact", async () => {
    const scope = await makeScope(direct);
    const { id, personId } = await volunteerOf(scope);
    await addCheck(scope, id);
    const fileId = await documentFile(direct, scope);
    await direct`
      insert into app.volunteer_documents (org_id, community_id, id, volunteer_id, file_id, name, created_by, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, ${fileId}, ${BLOB}, ${ACTOR}, now())
    `;
    expect(await remove(scope, id)).toEqual({ fileIds: [fileId] });
    expect(await fileStatus(direct, fileId)).toBe("discarded");
    for (const table of ["volunteers", "volunteer_checks", "volunteer_documents"]) {
      expect(
        await direct`select 1 from app.${direct(table)} where community_id = ${scope.communityId}`,
      ).toHaveLength(0);
    }
    expect(await direct`select 1 from app.persons where id = ${personId}`).toHaveLength(1);
    expect(await remove(scope, id)).toBeNull();
    expect(await auditRows(direct, scope, VOLUNTEER_AUDIT.deleted)).toHaveLength(1);
  });
});

describe("another community", () => {
  // `direct` bypasses row level security, so only the queries' own where stands between the two.
  it.each([
    ["under row level security", () => app],
    ["on a connection that bypasses it", () => direct as unknown as AppSql],
  ])("cannot see or change a volunteer %s", async (_name, connection) => {
    const home = await makeScope(direct);
    const { id, personId } = await volunteerOf(home, { worksWithChildren: true });
    const checkId = await addCheck(home, id);
    const before = await read(home, id);
    const elsewhere = [await makeScope(direct, home.orgId), await makeScope(direct)];
    for (const other of elsewhere) {
      await volunteerOf(other);
      const there = <T>(work: (tx: AppTransaction) => Promise<T>) =>
        inScope(connection(), other, work);
      expect(await there((tx) => listVolunteersIn(tx, deps, { today: TODAY }))).toHaveLength(1);
      expect(await there((tx) => readVolunteerIn(tx, deps, { id, today: TODAY }))).toBeNull();
      expect(
        await there((tx) => openCheckNumberIn(tx, deps, { actorUserId: ACTOR, id: checkId })),
      ).toBeNull();
      expect(
        await there((tx) => deleteVolunteerIn(tx, files, other, { actorUserId: ACTOR, id })),
      ).toBeNull();
      const writes: ((tx: AppTransaction) => Promise<unknown>)[] = [
        (tx: AppTransaction) =>
          setVolunteerStatusIn(tx, {
            actorUserId: ACTOR,
            id,
            status: "rejected",
            today: TODAY,
            now: NOW,
          }),
        (tx: AppTransaction) =>
          setIdentityCheckedIn(tx, { actorUserId: ACTOR, id, checked: true, now: NOW }),
        (tx: AppTransaction) => removeCheckIn(tx, { actorUserId: ACTOR, id: checkId }),
        (tx: AppTransaction) =>
          updateVolunteerIn(tx, deps, {
            actorUserId: ACTOR,
            id,
            version: 1,
            fields: fields(),
            today: TODAY,
            now: NOW,
          }),
        (tx: AppTransaction) =>
          addCheckIn(tx, deps, {
            actorUserId: ACTOR,
            volunteerId: id,
            check: checkFields(),
            now: NOW,
          }),
      ];
      for (const write of writes) {
        expect(await codeOf(there(write))).toBe("not_found");
      }
      expect(
        await codeOf(
          there((tx) =>
            createVolunteerIn(tx, deps, {
              actorUserId: ACTOR,
              now: NOW,
              personId,
              fields: fields(),
            }),
          ),
        ),
      ).toBe("contact_gone");
    }
    expect(await read(home, id)).toEqual(before);
  });
});
