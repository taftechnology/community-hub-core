import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

const { armed } = vi.hoisted(() => ({ armed: { value: false } }));

vi.mock("@community-hub/db", async (importActual) => {
  const actual = await importActual<typeof import("@community-hub/db")>();
  return {
    ...actual,
    appendAuditEvent: async (...args: Parameters<typeof actual.appendAuditEvent>) => {
      const [, event] = args;
      if (armed.value && event.action === "people.minor.guardian_viewed") {
        throw new Error("injected guardian_viewed audit failure");
      }
      return actual.appendAuditEvent(...args);
    },
  };
});

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  addFamilyMemberIn,
  createHousehold,
  createLifeEvent,
  createPerson,
  linkGuardian,
  listOwnChildrenIn,
  removeOwnChildIn,
  restoreMinor,
  updateMinor,
} from "../public/index.js";

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-22T10:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function hideFamilyDespiteTriggers(householdId: string): Promise<void> {
  const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await direct.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update app.households set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = ${householdId}::uuid
      `;
    });
  } finally {
    await direct.end({ timeout: 1 });
  }
}

type Kms = ReturnType<typeof createLocalKmsPort>;
type InTx = <T>(fn: (tx: AppTransaction) => Promise<T>) => Promise<T>;

// One organisation with two communities. Every id and name is made up.
async function withTenants(
  run: (ctx: { kms: Kms; inTx: InTx; inOther: InTx }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const orgId = newId();
  const first = newId();
  const second = newId();
  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`own-org-${orgId}`}, 'au', 'implicit')
      `;
      for (const id of [first, second]) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${id}, ${orgId}, ${`own-comm-${id}`}, 'au')
        `;
      }
    });
    const scoped =
      (communityId: string): InTx =>
      (fn) =>
        withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, { orgId, communityId }, fn),
        );
    await run({ kms: createLocalKmsPort(), inTx: scoped(first), inOther: scoped(second) });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

type Who = { callerId: string; accountId: string; householdId: string };

async function makeFamily(tx: AppTransaction, kms: Kms): Promise<Who> {
  const householdId = (
    await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: "Quillfeather Family",
      actorUserId: null,
    })
  ).householdId;
  return { ...(await makeAdult(tx, kms, householdId, "Mary")), householdId };
}

async function makeAdult(
  tx: AppTransaction,
  kms: Kms,
  householdId: string,
  givenName: string,
): Promise<{ callerId: string; accountId: string }> {
  const caller = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId,
    dateOfBirth: null,
    givenName,
    familyName: "Quillfeather",
    email: `${givenName.toLowerCase()}.${newId().slice(-12)}@example.test`,
    phone: null,
    actorUserId: null,
    source: "mobile_app",
  });
  return { callerId: caller.personId, accountId: newId() };
}

// A child the caller adds in the app: they become its guardian with `view`.
async function appChild(
  tx: AppTransaction,
  kms: Kms,
  who: { callerId: string; accountId: string },
  fields: {
    givenName: string;
    dateOfBirth?: string;
    birthYear?: number;
    relationship?: string;
    gender?: string;
    now?: Date;
  },
): Promise<string> {
  const added = await addFamilyMemberIn(tx, kms, KEY_ARN, {
    now: fields.now ?? NOW,
    actorUserId: who.accountId,
    callerPersonId: who.callerId,
    familyName: "Quillfeather",
    relationship: fields.relationship ?? "Son",
    givenName: fields.givenName,
    dateOfBirth: fields.dateOfBirth ?? null,
    birthYear: fields.birthYear ?? null,
    gender: fields.gender ?? null,
  });
  return added.personId;
}

// A child staff added, with no relationship stored and no guardian yet.
async function staffChild(
  tx: AppTransaction,
  kms: Kms,
  householdId: string,
  fields: { givenName: string; dateOfBirth?: string | null; now?: Date },
): Promise<string> {
  const made = await createPerson(tx, kms, KEY_ARN, {
    now: fields.now ?? NOW,
    declaredAdult: false,
    householdId,
    dateOfBirth: fields.dateOfBirth === undefined ? "2016-05-05" : fields.dateOfBirth,
    givenName: fields.givenName,
    familyName: "Quillfeather",
    email: null,
    phone: null,
    actorUserId: null,
    source: "family_records",
  });
  return made.personId;
}

async function link(
  tx: AppTransaction,
  who: { callerId: string; householdId: string },
  childId: string,
  view = true,
): Promise<void> {
  await linkGuardian(tx, {
    now: NOW,
    householdId: who.householdId,
    guardianPersonId: who.callerId,
    childPersonId: childId,
    consent: true,
    pickup: false,
    view,
    manage: false,
    actorUserId: null,
  });
}

function list(
  tx: AppTransaction,
  kms: Kms,
  who: Who | { callerId: string; accountId: string },
  now = NOW,
) {
  return listOwnChildrenIn(tx, kms, KEY_ARN, {
    now,
    actorUserId: who.accountId,
    callerPersonId: who.callerId,
  });
}

function remove(
  tx: AppTransaction,
  kms: Kms,
  who: { callerId: string; accountId: string },
  childPersonId: string,
  now = NOW,
) {
  return removeOwnChildIn(tx, kms, KEY_ARN, {
    now,
    actorUserId: who.accountId,
    callerPersonId: who.callerId,
    childPersonId,
  });
}

async function audits(tx: AppTransaction, where: { action: string }) {
  return tx<{ purpose: string; actor_id: string; target_ids: string[] }[]>`
    select purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events
    where action = ${where.action}
      and org_id = current_setting('app.org_id')::uuid
    order by seq asc
  `;
}

const viewed = (tx: AppTransaction) => audits(tx, { action: "people.minor.guardian_viewed" });
const deleted = (tx: AppTransaction) => audits(tx, { action: "people.minor.deleted" });
async function denials(tx: AppTransaction) {
  const rows = await audits(tx, { action: "people.permission.denied" });
  return rows.filter((row) => row.purpose === "people.minor.guardian_removed");
}

const names = (children: { name: string }[]) => children.map((child) => child.name);

describe("a guardian's children: the list", () => {
  it("lists a child added by date, by year, by staff and linked by another person, oldest first, with six fields", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const tom = {
          ...(await makeAdult(tx, kms, mary.householdId, "Tom")),
          householdId: mary.householdId,
        };
        const byDate = await appChild(tx, kms, mary, {
          givenName: "Pip",
          dateOfBirth: "2015-04-03",
          relationship: "Son",
          gender: "male",
          now: new Date(NOW.getTime() - 4000),
        });
        const byYear = await appChild(tx, kms, mary, {
          givenName: "Posy",
          birthYear: 2017,
          relationship: "Daughter",
          now: new Date(NOW.getTime() - 3000),
        });
        const byStaff = await staffChild(tx, kms, mary.householdId, {
          givenName: "Jo",
          dateOfBirth: "2014-03-04",
          now: new Date(NOW.getTime() - 2000),
        });
        await link(tx, mary, byStaff);
        await updateMinor(tx, kms, KEY_ARN, {
          personId: byStaff,
          version: 1,
          fields: {
            gender: "other",
            address: "9 Canary Causeway, Testtown",
            email: "canary.child@example.test",
            phone: "+61400556199",
          },
          clear: [],
          actorUserId: null,
          now: NOW,
        });
        await createLifeEvent(tx, kms, KEY_ARN, {
          title: "Parish record",
          personId: byStaff,
          type: "baptism",
          date: "2019-03-03",
          place: "Canary Chapel",
          notes: "canary notes",
          actorUserId: null,
          now: NOW,
        });
        const byTom = await appChild(tx, kms, tom, {
          givenName: "Wren",
          birthYear: 2019,
          relationship: "Sibling",
          now: new Date(NOW.getTime() - 1000),
        });
        await link(tx, mary, byTom);

        const result = await list(tx, kms, mary);
        expect(result).toEqual({
          children: [
            {
              id: byDate,
              name: "Pip Quillfeather",
              relationship: "Son",
              dateOfBirth: "2015-04-03",
              birthYear: null,
              gender: "male",
            },
            {
              id: byYear,
              name: "Posy Quillfeather",
              relationship: "Daughter",
              dateOfBirth: null,
              birthYear: 2017,
              gender: null,
            },
            {
              id: byStaff,
              name: "Jo Quillfeather",
              relationship: "Child",
              dateOfBirth: "2014-03-04",
              birthYear: null,
              gender: "other",
            },
            {
              id: byTom,
              name: "Wren Quillfeather",
              relationship: "Sibling",
              dateOfBirth: null,
              birthYear: 2019,
              gender: null,
            },
          ],
        });
        for (const child of result.children) {
          expect(Object.keys(child).sort()).toEqual(
            ["birthYear", "dateOfBirth", "gender", "id", "name", "relationship"].sort(),
          );
        }
        const text = JSON.stringify(result);
        for (const canary of ["canary", "Canary", "+61400556199", "2019-03-03"]) {
          expect(text).not.toContain(canary);
        }
        expect(await viewed(tx)).toEqual([
          {
            purpose: "people.minor.guardian_viewed",
            actor_id: mary.accountId,
            target_ids: [byDate, byYear, byStaff, byTom],
          },
        ]);
      });
    });
  });

  it("lists a child with neither a date nor a year, with both null", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const id = await staffChild(tx, kms, mary.householdId, {
          givenName: "Ash",
          dateOfBirth: null,
        });
        await link(tx, mary, id);
        expect((await list(tx, kms, mary)).children).toEqual([
          {
            id,
            name: "Ash Quillfeather",
            relationship: "Child",
            dateOfBirth: null,
            birthYear: null,
            gender: null,
          },
        ]);
      });
    });
  });

  it("leaves the placeholder family name out of the name", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const added = await addFamilyMemberIn(tx, kms, KEY_ARN, {
          now: NOW,
          actorUserId: mary.accountId,
          callerPersonId: mary.callerId,
          givenName: "Solo",
          familyName: "-",
          relationship: "Son",
          birthYear: 2018,
        });
        expect((await list(tx, kms, mary)).children).toMatchObject([
          { id: added.personId, name: "Solo" },
        ]);
      });
    });
  });

  it("lists no child without a view link, hidden, of another family's link, of another community or in a hidden family", async () => {
    await withTenants(async ({ kms, inTx, inOther }) => {
      const elsewhere = await inOther(async (tx) => {
        const other = await makeFamily(tx, kms);
        const child = await appChild(tx, kms, other, { givenName: "Far", birthYear: 2018 });
        return { householdId: other.householdId, childId: child };
      });
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const noLink = await staffChild(tx, kms, mary.householdId, { givenName: "Nolink" });
        const noView = await staffChild(tx, kms, mary.householdId, { givenName: "Noview" });
        await link(tx, mary, noView, false);
        const hidden = await appChild(tx, kms, mary, { givenName: "Hidden", birthYear: 2018 });
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid where id = ${hidden}::uuid`;
        // A link whose family is not the child's family. No foreign key stops it.
        const strangers = await makeFamily(tx, kms);
        const theirs = await staffChild(tx, kms, strangers.householdId, { givenName: "Theirs" });
        for (const [householdId, childId] of [
          [mary.householdId, theirs],
          [strangers.householdId, noLink],
        ] as const) {
          await tx`
            insert into app.guardian_links (
              id, org_id, community_id, household_id, guardian_person_id, child_person_id,
              consent, pickup, view, manage
            ) values (
              ${newId()}::uuid, current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid, ${householdId}::uuid,
              ${mary.callerId}::uuid, ${childId}::uuid, false, false, true, false
            )
          `;
        }
        // An adult of the family, linked by hand: not a child, so never listed.
        const adult = await makeAdult(tx, kms, mary.householdId, "Grown");
        await tx`
          insert into app.guardian_links (
            id, org_id, community_id, household_id, guardian_person_id, child_person_id,
            consent, pickup, view, manage
          ) values (
            ${newId()}::uuid, current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid, ${mary.householdId}::uuid,
            ${mary.callerId}::uuid, ${adult.callerId}::uuid, false, false, true, false
          )
        `;

        expect(await list(tx, kms, mary)).toEqual({ children: [] });
        expect(await viewed(tx)).toEqual([]);
      });
      // A link in the other community that names a caller of this one. No foreign key stops it
      // either; the caller's community does.
      const mary = await inTx((tx) => makeFamily(tx, kms));
      await inOther(async (tx) => {
        await tx`
          insert into app.guardian_links (
            id, org_id, community_id, household_id, guardian_person_id, child_person_id,
            consent, pickup, view, manage
          ) values (
            ${newId()}::uuid, current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid, ${elsewhere.householdId}::uuid,
            ${mary.callerId}::uuid, ${elsewhere.childId}::uuid, false, false, true, false
          )
        `;
      });
      const own = await inTx(async (tx) => {
        expect(await list(tx, kms, mary)).toEqual({ children: [] });
        const own = await appChild(tx, kms, mary, { givenName: "Own", birthYear: 2018 });
        expect(names((await list(tx, kms, mary)).children)).toEqual(["Own Quillfeather"]);
        return own;
      });
      // The database will not hide a family that still has a child, so the state is made with
      // triggers off: a child in a hidden family is not shown, whatever wrote it.
      await hideFamilyDespiteTriggers(mary.householdId);
      await inTx(async (tx) => {
        expect(await list(tx, kms, mary)).toEqual({ children: [] });
        expect(await remove(tx, kms, mary, own)).toEqual({ kind: "refused", code: "not_found" });
      });
    });
  });

  it("refuses a caller who is not a visible adult contact", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        await expect(
          list(tx, kms, { callerId: newId(), accountId: mary.accountId }),
        ).rejects.toMatchObject({ code: "not_found" });
        await expect(
          list(tx, kms, { callerId: "no", accountId: mary.accountId }),
        ).rejects.toMatchObject({ code: "invalid_input" });
      });
    });
  });

  it("leaves a child out from the day they turn 18 in Sydney", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const id = await appChild(tx, kms, mary, { givenName: "Pip", dateOfBirth: "2010-06-15" });
        // 23:59 on 14 June 2028 in Sydney: 18 tomorrow. A minute later it is 15 June there, and
        // still 14 June in UTC.
        const dayBefore = new Date("2028-06-14T13:59:00Z");
        const birthday = new Date("2028-06-14T14:00:00Z");
        expect((await list(tx, kms, mary, dayBefore)).children.map((c) => c.id)).toEqual([id]);
        expect((await list(tx, kms, mary, birthday)).children).toEqual([]);
        expect(await viewed(tx)).toHaveLength(1);
        expect(await remove(tx, kms, mary, id, birthday)).toEqual({
          kind: "refused",
          code: "not_found",
        });
      });
    });
  });

  it("leaves a child known by year out from 1 January after the year they turn 18", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const id = await appChild(tx, kms, mary, { givenName: "Posy", birthYear: 2015 });
        // 31 December 2033 and 1 January 2034 in Sydney, both still 31 December in UTC.
        const lastDay = new Date("2033-12-31T12:59:00Z");
        const newYear = new Date("2033-12-31T13:00:00Z");
        expect((await list(tx, kms, mary, lastDay)).children.map((c) => c.id)).toEqual([id]);
        expect((await list(tx, kms, mary, newYear)).children).toEqual([]);
        expect(await remove(tx, kms, mary, id, newYear)).toEqual({
          kind: "refused",
          code: "not_found",
        });
        expect(await remove(tx, kms, mary, id, lastDay)).toEqual({
          kind: "removed",
          personId: id,
        });
      });
    });
  });

  it("lists at most 50, oldest record first, and a child of 18 or over takes none of the 50", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const at = (n: number) => new Date(NOW.getTime() - 100_000 + n * 1000);
        // The oldest record is 18 or over at the time of the list; 51 younger ones follow it.
        const grown = await staffChild(tx, kms, mary.householdId, {
          givenName: "Grown",
          dateOfBirth: "2009-01-01",
          now: new Date("2026-01-01T10:00:00+11:00"),
        });
        await link(tx, mary, grown);
        const young: string[] = [];
        for (let n = 0; n < 51; n += 1) {
          const id = await staffChild(tx, kms, mary.householdId, {
            givenName: "Kit",
            now: at(n),
          });
          await link(tx, mary, id);
          young.push(id);
        }
        const later = new Date("2027-02-01T10:00:00+11:00");
        const ids = (await list(tx, kms, mary, later)).children.map((child) => child.id);
        expect(ids).toEqual(young.slice(0, 50));
        expect((await viewed(tx))[0]?.target_ids).toEqual(young.slice(0, 50));
      });
    });
  });

  it("shows no list if the audit write fails", async () => {
    await withTenants(async ({ kms, inTx }) => {
      const mary = await inTx(async (tx) => {
        const who = await makeFamily(tx, kms);
        await appChild(tx, kms, who, { givenName: "Pip", birthYear: 2018 });
        return who;
      });
      armed.value = true;
      try {
        await expect(inTx((tx) => list(tx, kms, mary))).rejects.toThrow(
          "injected guardian_viewed audit failure",
        );
      } finally {
        armed.value = false;
      }
    });
  });
});

describe("a guardian's children: remove", () => {
  it("hides the child for 720 hours, though a second guardian holds them, and a restore brings them back", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const tom = {
          ...(await makeAdult(tx, kms, mary.householdId, "Tom")),
          householdId: mary.householdId,
        };
        const id = await appChild(tx, kms, mary, { givenName: "Pip", birthYear: 2018 });
        await link(tx, tom, id);
        expect(await remove(tx, kms, mary, id)).toEqual({ kind: "removed", personId: id });
        const rows = await tx<{ deleted_by: string; version: number }[]>`
          select deleted_by::text as deleted_by, version from app.persons
          where id = ${id}::uuid and deleted_at is not null
        `;
        expect(rows).toEqual([{ deleted_by: mary.accountId, version: 2 }]);
        expect(await deleted(tx)).toEqual([
          { purpose: "people.minor.deleted", actor_id: mary.accountId, target_ids: [id] },
        ]);
        expect((await list(tx, kms, tom)).children).toEqual([]);
        await restoreMinor(tx, { personId: id, version: 2, actorUserId: newId() });
        expect((await list(tx, kms, mary)).children.map((c) => c.id)).toEqual([id]);
        expect(await denials(tx)).toEqual([]);
      });
    });
  });

  it("removes a child with the version it holds now, after a staff edit", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const id = await appChild(tx, kms, mary, { givenName: "Pip", birthYear: 2018 });
        await updateMinor(tx, kms, KEY_ARN, {
          personId: id,
          version: 1,
          fields: { familyName: "Later" },
          clear: [],
          actorUserId: null,
          now: NOW,
        });
        expect(await remove(tx, kms, mary, id)).toEqual({ kind: "removed", personId: id });
      });
    });
  });

  it("answers every other id not_found, with one ids-only denial row each", async () => {
    await withTenants(async ({ kms, inTx, inOther }) => {
      const elsewhere = await inOther(async (tx) => {
        const other = await makeFamily(tx, kms);
        return appChild(tx, kms, other, { givenName: "Far", birthYear: 2018 });
      });
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        const tom = await makeAdult(tx, kms, mary.householdId, "Tom");
        const strangers = await makeFamily(tx, kms);
        const theirs = await appChild(tx, kms, strangers, { givenName: "Theirs", birthYear: 2018 });
        const noLink = await staffChild(tx, kms, mary.householdId, { givenName: "Nolink" });
        const noView = await staffChild(tx, kms, mary.householdId, { givenName: "Noview" });
        await link(tx, mary, noView, false);
        const gone = await appChild(tx, kms, mary, { givenName: "Gone", birthYear: 2018 });
        expect(await remove(tx, kms, mary, gone)).toEqual({ kind: "removed", personId: gone });

        const targets = [
          newId(),
          theirs,
          elsewhere,
          tom.callerId,
          mary.callerId,
          noLink,
          noView,
          gone,
        ];
        for (const target of targets) {
          expect(await remove(tx, kms, mary, target)).toEqual({
            kind: "refused",
            code: "not_found",
          });
        }
        const rows = await denials(tx);
        expect(rows.map((row) => row.target_ids)).toEqual(targets.map((t) => [t]));
        expect(rows.every((row) => row.actor_id === mary.accountId)).toBe(true);
        const untouched = await tx<{ count: number }[]>`
          select count(*)::int as count from app.persons
          where id = any(${[theirs, noLink, noView, tom.callerId]}::uuid[]) and deleted_at is null
        `;
        expect(untouched[0]?.count).toBe(4);
        expect(await deleted(tx)).toHaveLength(1);
      });
    });
  });

  it("throws for an id that is not an id and for a caller who is not an adult contact", async () => {
    await withTenants(async ({ kms, inTx }) => {
      await inTx(async (tx) => {
        const mary = await makeFamily(tx, kms);
        await expect(remove(tx, kms, mary, "no")).rejects.toMatchObject({ code: "invalid_input" });
        await expect(
          remove(tx, kms, { callerId: newId(), accountId: mary.accountId }, newId()),
        ).rejects.toMatchObject({ code: "not_found" });
        expect(await denials(tx)).toEqual([]);
      });
    });
  });

  it("lets two removals at once succeed once and answer not_found once", async () => {
    await withTenants(async ({ kms, inTx }) => {
      const { mary, tom, id } = await inTx(async (tx) => {
        const maryWho = await makeFamily(tx, kms);
        const tomWho = {
          ...(await makeAdult(tx, kms, maryWho.householdId, "Tom")),
          householdId: maryWho.householdId,
        };
        const child = await appChild(tx, kms, maryWho, { givenName: "Pip", birthYear: 2018 });
        await link(tx, tomWho, child);
        return { mary: maryWho, tom: tomWho, id: child };
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstRemoved!: () => void;
      const removed = new Promise<void>((resolve) => {
        firstRemoved = resolve;
      });
      let first: unknown;
      let second: unknown;
      const one = inTx(async (tx) => {
        first = await remove(tx, kms, mary, id);
        firstRemoved();
        await gate;
      });
      await removed;
      let secondDone = false;
      const two = inTx(async (tx) => {
        second = await remove(tx, kms, tom, id);
        secondDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(secondDone).toBe(false);
      release();
      await Promise.all([one, two]);
      expect(first).toEqual({ kind: "removed", personId: id });
      expect(second).toEqual({ kind: "refused", code: "not_found" });
      await inTx(async (tx) => {
        expect(await deleted(tx)).toHaveLength(1);
        expect(await denials(tx)).toHaveLength(1);
      });
    });
  });
});
