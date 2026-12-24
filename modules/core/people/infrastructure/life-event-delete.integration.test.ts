import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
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
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  createHousehold,
  createLifeEvent,
  createPerson,
  hideLifeEvent,
  listDeletedLifeEvents,
  listFamilyLifeEvents,
  listLifeEvents,
  PeopleError,
  restoreLifeEvent,
  updateLifeEvent,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-01T00:00:00+11:00");
const FIELDS = { type: "other", actorUserId: null, now: NOW } as const;

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

type Scope = { orgId: string; communityId: string };
type Subject = { personId: string } | { householdId: string };
type ChildView = "presence" | "admin";

type World = {
  kms: KmsPort;
  home: Scope;
  // Another community of the same organisation, and another organisation.
  sibling: Scope;
  otherOrg: Scope;
  actor: string;
  direct: ReturnType<typeof createPlaintextDirectSql>;
  run: <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) => Promise<T>;
  household: (scope?: Scope) => Promise<string>;
  adult: (householdId: string | null) => Promise<string>;
  child: (householdId: string) => Promise<string>;
  event: (subject: Subject, title?: string, date?: string) => Promise<string>;
  hide: (eventId: string, version?: number, view?: ChildView, scope?: Scope) => Promise<unknown>;
  restore: (eventId: string, version: number, view?: ChildView, scope?: Scope) => Promise<unknown>;
  deleted: (
    subject: Subject,
    view?: ChildView,
    scope?: Scope,
  ) => ReturnType<typeof listDeletedLifeEvents>;
  // Sets when a row was hidden, with the table's user triggers off, as the plan preamble says.
  age: (
    table: "households" | "persons" | "life_events",
    id: string,
    hours: number,
  ) => Promise<void>;
  row: (eventId: string) => Promise<{
    version: number;
    deleted_by: string | null;
    hidden: boolean;
    just_now: boolean;
  }>;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  const home = { orgId: newId(), communityId: newId() };
  const sibling = { orgId: home.orgId, communityId: newId() };
  const otherOrg = { orgId: newId(), communityId: newId() };
  const actor = newId();
  const inScope = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>): Promise<T> =>
    withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, work));

  const person = (householdId: string | null, dateOfBirth: string | null) =>
    inScope(home, async (tx) => {
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId,
        dateOfBirth,
        givenName: "Delete",
        familyName: "Subject",
        email: null,
        phone: null,
        actorUserId: null,
      });
      return created.personId;
    });

  try {
    await platform.begin(async (tx) => {
      for (const orgId of [home.orgId, otherOrg.orgId]) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`event-delete-${orgId.slice(-12)}`}, 'au', 'implicit')
        `;
      }
      for (const scope of [home, sibling, otherOrg]) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${scope.communityId}, ${scope.orgId},
                  ${`event-delete-${scope.communityId.slice(-12)}`}, 'au')
        `;
      }
    });
    await run({
      kms,
      home,
      sibling,
      otherOrg,
      actor,
      direct,
      run: inScope,
      household: async (scope = home) => {
        const created = await inScope(scope, (tx) =>
          createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }),
        );
        return created.householdId;
      },
      adult: (householdId) => person(householdId, "1990-05-15"),
      child: (householdId) => person(householdId, null),
      event: async (subject, title = "Parish record", date = "2020-02-02") => {
        const created = await inScope(home, (tx) =>
          createLifeEvent(tx, kms, KEY_ARN, { ...FIELDS, ...subject, title, date }),
        );
        return created.eventId;
      },
      hide: (eventId, version = 1, view = "presence", scope = home) =>
        inScope(scope, (tx) =>
          hideLifeEvent(tx, {
            eventId,
            version,
            actorUserId: actor,
            childView: view,
            now: NOW,
          }),
        ),
      restore: (eventId, version, view = "presence", scope = home) =>
        inScope(scope, (tx) =>
          restoreLifeEvent(tx, {
            eventId,
            version,
            actorUserId: actor,
            childView: view,
            now: NOW,
          }),
        ),
      deleted: (subject, view = "presence", scope = home) =>
        inScope(scope, (tx) =>
          listDeletedLifeEvents(tx, kms, KEY_ARN, {
            ...subject,
            childView: view,
            actorUserId: actor,
          }),
        ),
      age: async (table, id, hours) => {
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(direct, home, async (tx) => {
            await tx.unsafe(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
            const rows = await tx`
              update ${tx(`app.${table}`)}
              set deleted_at = now() - (${hours} * interval '1 hour'), deleted_by = ${actor}::uuid
              where id = ${id}::uuid
              returning id
            `;
            expect(rows).toHaveLength(1);
            await tx.unsafe(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
          }),
        );
      },
      row: async (eventId) => {
        const rows = await direct<
          { version: number; deleted_by: string | null; hidden: boolean; just_now: boolean }[]
        >`
          select version, deleted_by::text as deleted_by, deleted_at is not null as hidden,
                 coalesce(deleted_at > now() - interval '1 minute', false) as just_now
          from app.life_events where id = ${eventId}::uuid
        `;
        return rows[0]!;
      },
    });
  } finally {
    await direct.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

const MISSING = new PeopleError("life_event_not_found");
const idsOf = (result: { items: { eventId: string }[] }) => result.items.map((i) => i.eventId);

async function audits(world: World, action: string) {
  return world.direct<{ actor_id: string | null; target_ids: string[]; whole: string }[]>`
    select actor_id::text as actor_id, target_ids::text[] as target_ids, to_jsonb(a)::text as whole
    from app.audit_events a
    where org_id = ${world.home.orgId}::uuid and action = ${action}
    order by seq
  `;
}

async function activity(world: World) {
  return world.direct<{ kind: string; person_id: string; detail: unknown }[]>`
    select kind, person_id::text as person_id, detail
    from app.person_activity
    where org_id = ${world.home.orgId}::uuid and kind in ('life_event_deleted', 'life_event_restored')
    order by id
  `;
}

// The statement another backend is running while it waits on a lock that `pid`'s transaction holds,
// or null if the caller's work ends first. The deadline only stops a hung run.
async function statementWaitingOn(
  world: World,
  pid: number,
  ended: () => boolean,
): Promise<string | null> {
  const deadline = Date.now() + 30_000;
  while (!ended() && Date.now() < deadline) {
    const rows = await world.direct<{ query: string }[]>`
      select query from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))
    `;
    if (rows[0] !== undefined) {
      return rows[0].query;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("delete a life event", () => {
  it("registers the delete and restore audit actions and purposes", () => {
    for (const name of ["people.life_event.deleted", "people.life_event.restored"]) {
      expect(isAuditAction(name)).toBe(true);
      expect(isAuditPurpose(name)).toBe(true);
    }
  });

  it("hides an adult's and a family event with now() and the actor, and a stale version conflicts", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const eventId = await world.event(subject);
        await expect(world.hide(eventId, 2)).rejects.toEqual(new PeopleError("conflict"));
        expect((await world.row(eventId)).hidden).toBe(false);

        expect(await world.hide(eventId)).toEqual({ eventId, version: 2 });
        expect(await world.row(eventId)).toEqual({
          version: 2,
          deleted_by: world.actor,
          hidden: true,
          just_now: true,
        });
        // A second delete finds nothing.
        await expect(world.hide(eventId, 2)).rejects.toEqual(MISSING);
      }
    });
  });

  it("answers missing for a child's event unless the caller has the admin view", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const childId = await world.child(householdId);
      const eventId = await world.event({ personId: childId });

      // Missing comes before the version check.
      for (const version of [1, 9]) {
        await expect(world.hide(eventId, version)).rejects.toEqual(MISSING);
      }
      expect((await world.row(eventId)).hidden).toBe(false);
      expect(await world.hide(eventId, 1, "admin")).toEqual({ eventId, version: 2 });
    });
  });

  it("answers missing for an event of a hidden person or family", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(null);
      const personEvent = await world.event({ personId });
      const familyEvent = await world.event({ householdId });
      await world.age("persons", personId, 1);
      await world.age("households", householdId, 1);

      await expect(world.hide(personEvent)).rejects.toEqual(MISSING);
      await expect(world.hide(familyEvent)).rejects.toEqual(MISSING);
    });
  });

  it("answers missing across communities and organisations, for delete, restore and the list", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const kept = await world.event({ personId });
      const hidden = await world.event({ householdId });
      await world.hide(hidden);

      for (const scope of [world.sibling, world.otherOrg]) {
        await expect(world.hide(kept, 1, "admin", scope)).rejects.toEqual(MISSING);
        await expect(world.restore(hidden, 2, "admin", scope)).rejects.toEqual(MISSING);
        for (const subject of [{ personId }, { householdId }]) {
          await expect(world.deleted(subject, "admin", scope)).rejects.toEqual(MISSING);
        }
        const own = await world.household(scope);
        expect(await world.deleted({ householdId: own }, "admin", scope)).toEqual({
          items: [],
          truncated: false,
        });
      }
      expect((await world.row(kept)).hidden).toBe(false);
      expect((await world.row(hidden)).hidden).toBe(true);
    });
  });

  it("leaves a hidden event out of the person list and the family list", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const childId = await world.child(householdId);
      const kept = await world.event({ personId });
      const gone = await world.event({ personId });
      const familyGone = await world.event({ householdId });
      const childKept = await world.event({ personId: childId });
      const childGone = await world.event({ personId: childId });
      await world.hide(gone);
      await world.hide(familyGone);
      await world.hide(childGone, 1, "admin");

      const personList = (id: string, childView: ChildView) =>
        world.run(world.home, (tx) =>
          listLifeEvents(tx, world.kms, KEY_ARN, { personId: id, childView, actorUserId: null }),
        );
      expect(idsOf(await personList(personId, "presence"))).toEqual([kept]);
      expect(idsOf(await personList(childId, "admin"))).toEqual([childKept]);
      const family = await world.run(world.home, (tx) =>
        listFamilyLifeEvents(tx, world.kms, KEY_ARN, {
          householdId,
          childView: "presence",
          actorUserId: null,
        }),
      );
      expect(idsOf(family)).toEqual([kept]);
    });
  });

  it("does not count a hidden event toward the person's or the family's cap of 50", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const first = await world.event(subject);
        await world.run(world.home, async (tx) => {
          for (let i = 1; i < 50; i += 1) {
            await createLifeEvent(tx, world.kms, KEY_ARN, {
              ...FIELDS,
              ...subject,
              title: "Parish record",
              date: "2020-02-02",
            });
          }
        });
        await expect(world.event(subject)).rejects.toEqual(new PeopleError("too_many"));
        await world.hide(first);
        await expect(world.event(subject)).resolves.toEqual(expect.any(String));
      }
    });
  });

  it("a hidden event answers missing on update", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const eventId = await world.event(subject);
        await world.hide(eventId);
        await expect(
          world.run(world.home, (tx) =>
            updateLifeEvent(tx, world.kms, KEY_ARN, {
              ...FIELDS,
              eventId,
              version: 2,
              title: "Changed",
              date: "2020-02-02",
            }),
          ),
        ).rejects.toEqual(MISSING);
        expect((await world.row(eventId)).version).toBe(2);
      }
    });
  });

  it("writes ids-only audit rows, and activity entries for a person event only", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const personEvent = await world.event({ personId }, "Quillfeather wedding", "2017-07-17");
      const familyEvent = await world.event({ householdId }, "Quillfeather blessing");
      for (const eventId of [personEvent, familyEvent]) {
        await world.hide(eventId);
        await world.restore(eventId, 2);
      }

      for (const action of ["people.life_event.deleted", "people.life_event.restored"]) {
        const rows = await audits(world, action);
        expect(rows.map((row) => [row.actor_id, row.target_ids])).toEqual([
          [world.actor, [personEvent]],
          [world.actor, [familyEvent]],
        ]);
        for (const row of rows) {
          expect(row.whole).not.toContain("Quillfeather");
          expect(row.whole).not.toContain("2017-07-17");
        }
      }
      expect(await activity(world)).toEqual([
        { kind: "life_event_deleted", person_id: personId, detail: { lifeEventId: personEvent } },
        { kind: "life_event_restored", person_id: personId, detail: { lifeEventId: personEvent } },
      ]);
    });
  });

  it("writes no activity entry for a child's event", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const childId = await world.child(householdId);
      const eventId = await world.event({ personId: childId });
      await world.hide(eventId, 1, "admin");
      await world.restore(eventId, 2, "admin");
      expect(await activity(world)).toEqual([]);
    });
  });
});

describe("the deleted list", () => {
  it("holds an adult's hidden events with their fields and deletedAt, newest hidden first", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const older = await world.event({ personId }, "Older hide", "2021-01-01");
      const newer = await world.event({ personId }, "Newer hide", "2001-01-01");
      await world.event({ personId }, "Still here");
      await world.age("life_events", older, 5);
      await world.age("life_events", newer, 2);

      const result = await world.deleted({ personId });
      expect(result).toEqual({
        items: [
          {
            eventId: newer,
            version: 1,
            title: "Newer hide",
            type: "other",
            date: "2001-01-01",
            place: null,
            notes: null,
            deletedAt: expect.any(String),
          },
          {
            eventId: older,
            version: 1,
            title: "Older hide",
            type: "other",
            date: "2021-01-01",
            place: null,
            notes: null,
            deletedAt: expect.any(String),
          },
        ],
        truncated: false,
      });
      const [first, second] = result.items;
      expect(Date.parse(first!.deletedAt) - Date.parse(second!.deletedAt)).toBeGreaterThan(0);
      const listed = await audits(world, "people.life_event.listed");
      expect(listed.map((row) => row.target_ids)).toEqual([[newer, older]]);
    });
  });

  it("by household holds the family's and its adults' events, never a child's or a hidden adult's", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const goneId = await world.adult(householdId);
      const childId = await world.child(householdId);
      const familyEvent = await world.event({ householdId });
      const adultEvent = await world.event({ personId });
      const goneEvent = await world.event({ personId: goneId });
      const childEvent = await world.event({ personId: childId });
      await world.hide(familyEvent);
      await world.hide(adultEvent);
      await world.hide(goneEvent);
      await world.hide(childEvent, 1, "admin");
      await world.age("persons", goneId, 1);

      for (const view of ["presence", "admin"] as const) {
        const result = await world.deleted({ householdId }, view);
        expect(
          result.items.map((item) => [item.eventId, "subject" in item && item.subject]),
        ).toEqual([
          [adultEvent, personId],
          [familyEvent, "family"],
        ]);
      }
    });
  });

  it("by person shows a child's events to the admin view only, as ids, version and deletedAt", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const childId = await world.child(householdId);
      const eventId = await world.event({ personId: childId });
      await world.hide(eventId, 1, "admin");

      expect(await world.deleted({ personId: childId }, "admin")).toEqual({
        items: [{ eventId, version: 2, deletedAt: expect.any(String) }],
        truncated: false,
      });
      await expect(world.deleted({ personId: childId })).rejects.toEqual(MISSING);
    });
  });

  it("answers missing for a hidden person and a hidden family", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(null);
      await world.age("persons", personId, 1);
      await world.age("households", householdId, 1);
      await expect(world.deleted({ personId })).rejects.toEqual(MISSING);
      await expect(world.deleted({ householdId })).rejects.toEqual(MISSING);
    });
  });

  it("leaves out an event hidden 721 hours and keeps one hidden 719 hours", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const due = await world.event({ householdId });
      const inside = await world.event({ householdId });
      await world.age("life_events", due, 721);
      await world.age("life_events", inside, 719);
      expect(idsOf(await world.deleted({ householdId }))).toEqual([inside]);
    });
  });

  it("cuts to the 200 newest hidden and says so", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      // Created and hidden one at a time in one transaction, so the cap of 50 is never reached.
      await world.run(world.home, async (tx) => {
        for (let i = 0; i < 200; i += 1) {
          const { eventId } = await createLifeEvent(tx, world.kms, KEY_ARN, {
            ...FIELDS,
            householdId,
            title: "Parish record",
            date: "2020-02-02",
          });
          await hideLifeEvent(tx, {
            eventId,
            version: 1,
            actorUserId: world.actor,
            childView: "presence",
            now: NOW,
          });
        }
      });

      const full = await world.deleted({ householdId });
      expect(full.items).toHaveLength(200);
      expect(full.truncated).toBe(false);

      // One more, hidden longer ago than all the others.
      const oldest = await world.event({ householdId });
      await world.age("life_events", oldest, 100);
      const cut = await world.deleted({ householdId });
      expect(cut.items).toHaveLength(200);
      expect(cut.truncated).toBe(true);
      expect(idsOf(cut)).not.toContain(oldest);
    });
  }, 120_000);
});

describe("restore a life event", () => {
  it("restores an adult's and a family event, and a stale version conflicts", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const eventId = await world.event(subject);
        // An event that is not hidden cannot be restored.
        await expect(world.restore(eventId, 1)).rejects.toEqual(MISSING);
        await world.hide(eventId);
        await expect(world.restore(eventId, 1)).rejects.toEqual(new PeopleError("conflict"));

        expect(await world.restore(eventId, 2)).toEqual({ eventId, version: 3 });
        expect(await world.row(eventId)).toEqual({
          version: 3,
          deleted_by: null,
          hidden: false,
          just_now: false,
        });
      }
    });
  });

  it("restores at 719 hours and answers missing at 721 hours", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const inside = await world.event({ householdId });
      const due = await world.event({ householdId });
      await world.age("life_events", inside, 719);
      await world.age("life_events", due, 721);

      expect(await world.restore(inside, 1)).toEqual({ eventId: inside, version: 2 });
      await expect(world.restore(due, 1)).rejects.toEqual(MISSING);
      expect((await world.row(due)).hidden).toBe(true);
    });
  });

  it("refuses a restore at 50 visible events, for a person and for a family", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const eventId = await world.event(subject);
        await world.hide(eventId);
        await world.run(world.home, async (tx) => {
          for (let i = 0; i < 50; i += 1) {
            await createLifeEvent(tx, world.kms, KEY_ARN, {
              ...FIELDS,
              ...subject,
              title: "Parish record",
              date: "2020-02-02",
            });
          }
        });
        await expect(world.restore(eventId, 2)).rejects.toEqual(new PeopleError("too_many"));
        expect((await world.row(eventId)).hidden).toBe(true);
      }
    });
  });

  it("refuses a restore for a hidden person and a hidden family as subject_hidden", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(null);
      const personEvent = await world.event({ personId });
      const familyEvent = await world.event({ householdId });
      await world.hide(personEvent);
      await world.hide(familyEvent);
      await world.age("persons", personId, 1);
      await world.age("households", householdId, 1);

      for (const eventId of [personEvent, familyEvent]) {
        await expect(world.restore(eventId, 2)).rejects.toEqual(new PeopleError("subject_hidden"));
        expect((await world.row(eventId)).hidden).toBe(true);
      }
    });
  });

  it("an adult in a hidden family keeps their own events", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      const eventId = await world.event({ personId });
      await world.hide(eventId);
      await world.age("households", householdId, 1);
      expect(await world.restore(eventId, 2)).toEqual({ eventId, version: 3 });
    });
  });

  it("answers missing for a child's event before any conflict, unless the admin view", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const childId = await world.child(householdId);
      const eventId = await world.event({ personId: childId });
      await world.hide(eventId, 1, "admin");
      await world.age("persons", childId, 1);

      // Not a conflict (wrong version), and not subject_hidden.
      for (const version of [1, 2]) {
        await expect(world.restore(eventId, version)).rejects.toEqual(MISSING);
      }
      await expect(world.restore(eventId, 2, "admin")).rejects.toEqual(
        new PeopleError("subject_hidden"),
      );

      // At the cap of 50 too: missing for a non-admin, never too_many.
      const fullChildId = await world.child(householdId);
      const fullEventId = await world.event({ personId: fullChildId });
      await world.hide(fullEventId, 1, "admin");
      await world.run(world.home, async (tx) => {
        for (let i = 0; i < 50; i += 1) {
          await createLifeEvent(tx, world.kms, KEY_ARN, {
            ...FIELDS,
            personId: fullChildId,
            title: "Parish record",
            date: "2020-02-02",
          });
        }
      });
      await expect(world.restore(fullEventId, 2)).rejects.toEqual(MISSING);
      await expect(world.restore(fullEventId, 2, "admin")).rejects.toEqual(
        new PeopleError("too_many"),
      );
    });
  });

  it("serialises a restore with a create on the subject's row, so the cap holds", async () => {
    await withWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      for (const subject of [{ personId }, { householdId }]) {
        const eventId = await world.event(subject);
        await world.hide(eventId);
        await world.run(world.home, async (tx) => {
          for (let i = 0; i < 49; i += 1) {
            await createLifeEvent(tx, world.kms, KEY_ARN, {
              ...FIELDS,
              ...subject,
              title: "Parish record",
              date: "2020-02-02",
            });
          }
        });

        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        let firstStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          firstStarted = resolve;
        });
        let holderPid = 0;
        const first = world.run(world.home, async (tx) => {
          await createLifeEvent(tx, world.kms, KEY_ARN, {
            ...FIELDS,
            ...subject,
            title: "Parish record",
            date: "2020-02-02",
          });
          const backend = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = backend[0]!.pid;
          firstStarted();
          await hold;
        });
        await started;
        let done = false;
        const settled = world
          .restore(eventId, 2)
          .then(
            () => "restored",
            (error: unknown) => error,
          )
          .finally(() => {
            done = true;
          });
        let waiting: string | null = null;
        try {
          waiting = await statementWaitingOn(world, holderPid, () => done);
        } finally {
          release();
          await first;
        }
        // The restore waits for the subject's row, before it counts. A wait further on (the audit
        // chain) would be too late.
        expect(waiting).toMatch(/from app\.(persons|households)[\s\S]*for update/);
        expect(await settled).toEqual(new PeopleError("too_many"));
      }
    });
  }, 90_000);
});
