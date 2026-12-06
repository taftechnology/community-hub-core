import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "@community-hub/db";
import { openCommunityField } from "@community-hub/people";

import {
  archiveGroup,
  createGroup,
  GroupsError,
  readGroup,
  readGroupDetail,
  restoreGroup,
  updateGroup,
} from "../public/index.js";
import {
  createTestKms,
  KEY_ARN,
  openHarness,
  seedAdult,
  seedChild,
  seedHousehold,
  type Harness,
} from "../test/fixtures/group-harness.js";

// Group fields, the encrypted location, the update version and the create with members (plan
// Task 5, pins 10, 11, 32, 41 and 42).

const kms = createTestKms();
const groupCrypto = { kms, keyArn: KEY_ARN };
// Unusual on purpose: a substring hit is never a coincidence.
const LOCATION = "Quillonwick Terrace, Zephyrtown hall";
const OTHER_LOCATION = "Brannochmoor Lane chapel";

let h: Harness;

beforeAll(async () => {
  h = await openHarness("group-fields");
});

afterAll(async () => {
  await h?.close();
});

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof GroupsError ? error.code : `other:${String(error)}`;
  }
  return "none";
}

const T0 = new Date(Date.now() - 3_600_000);
const T1 = new Date(Date.now() - 1_800_000);
const T2 = new Date(Date.now() - 900_000);

describe("create with the new fields", () => {
  it("stores category, colour, meeting day and time, and defaults the colour to blue", async () => {
    const scope = await h.newScope();
    await h.inScope(scope, async (tx) => {
      const plain = await createGroup(tx, {
        name: "Plain",
        kind: "group",
        now: T0,
        actorUserId: newId(),
      });
      expect(plain).toMatchObject({
        category: null,
        colour: "blue",
        meetingDay: null,
        meetingTime: null,
      });
      const full = await createGroup(
        tx,
        {
          name: "Full",
          kind: "ministry",
          category: "  Youth  ",
          colour: "teal",
          meetingDay: 3,
          meetingTime: "19:30",
          location: LOCATION,
          now: T0,
          actorUserId: newId(),
        },
        groupCrypto,
      );
      expect(full).toMatchObject({
        category: "Youth",
        colour: "teal",
        meetingDay: 3,
        meetingTime: "19:30",
      });
      expect(JSON.stringify(full)).not.toContain(LOCATION);
      const read = await readGroup(tx, full.id);
      expect(read).toMatchObject({ category: "Youth", colour: "teal", meetingTime: "19:30" });
    });
  });

  it("refuses an invalid category, colour, day, time or location, and a time without a day", async () => {
    const scope = await h.newScope();
    await h.inScope(scope, async (tx) => {
      const base = { kind: "group" as const, now: T0, actorUserId: newId() };
      const cases: Record<string, Record<string, unknown>> = {
        category: { category: "x".repeat(61) },
        blankCategory: { category: "  " },
        colour: { colour: "red" },
        day: { meetingDay: 8 },
        time: { meetingDay: 1, meetingTime: "7:00" },
        timeWithoutDay: { meetingTime: "07:00" },
        location: { location: "x".repeat(201) },
      };
      for (const [label, extra] of Object.entries(cases)) {
        const code = await codeOf(() =>
          createGroup(tx, { ...base, name: `Bad ${label}`, ...extra } as never, groupCrypto),
        );
        expect(code, label).toBe("invalid_input");
      }
    });
  });

  it("refuses a location when no crypto is given, instead of storing it in the clear", async () => {
    const scope = await h.newScope();
    await h.inScope(scope, async (tx) => {
      const code = await codeOf(() =>
        createGroup(tx, {
          name: "No crypto",
          kind: "group",
          location: LOCATION,
          now: T0,
          actorUserId: newId(),
        }),
      );
      expect(code).toBe("invalid_input");
    });
  });
});

describe("location", () => {
  it("pin 10: the location is stored as bytes that are not the plaintext, and read back decrypted", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(
        tx,
        { name: "Home group", kind: "group", location: LOCATION, now: T0, actorUserId },
        groupCrypto,
      );
      const rows = await tx<{ location: Uint8Array | null }[]>`
        select location from app.groups where id = ${group.id}::uuid
      `;
      const stored = rows[0]?.location;
      expect(stored).toBeTruthy();
      expect(Buffer.from(stored as Uint8Array).includes(Buffer.from(LOCATION))).toBe(false);
      expect(Buffer.from(stored as Uint8Array).toString("utf8")).not.toContain("Quillonwick");

      const detail = await readGroupDetail(tx, kms, KEY_ARN, {
        groupId: group.id,
        actorUserId,
        childView: "presence",
      });
      expect(detail.group.location).toBe(LOCATION);

      await updateGroup(
        tx,
        group.id,
        { location: OTHER_LOCATION, now: T1, actorUserId },
        groupCrypto,
      );
      const after = await tx<{ location: Uint8Array | null }[]>`
        select location from app.groups where id = ${group.id}::uuid
      `;
      expect(
        Buffer.from(after[0]?.location as Uint8Array).includes(Buffer.from(OTHER_LOCATION)),
      ).toBe(false);
      const detail2 = await readGroupDetail(tx, kms, KEY_ARN, {
        groupId: group.id,
        actorUserId,
        childView: "presence",
      });
      expect(detail2.group.location).toBe(OTHER_LOCATION);
    });
  });

  it("pin 32: another group's id, or the label people.person_address, does not open a location", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const first = await createGroup(
        tx,
        { name: "First", kind: "group", location: LOCATION, now: T0, actorUserId },
        groupCrypto,
      );
      const second = await createGroup(
        tx,
        { name: "Second", kind: "group", location: OTHER_LOCATION, now: T0, actorUserId },
        groupCrypto,
      );
      const rows = await tx<{ id: string; location: Uint8Array }[]>`
        select id::text as id, location from app.groups where id = any(${[first.id, second.id]}::uuid[])
      `;
      const firstBytes = rows.find((row) => row.id === first.id)?.location as Uint8Array;

      // The right label and row id open it.
      expect(
        await openCommunityField(tx, kms, KEY_ARN, {
          label: "groups.group_location",
          rowId: first.id,
          bytes: firstBytes,
        }),
      ).toBe(LOCATION);
      // Another group's id does not.
      await expect(
        openCommunityField(tx, kms, KEY_ARN, {
          label: "groups.group_location",
          rowId: second.id,
          bytes: firstBytes,
        }),
      ).rejects.toThrow();
      // The address label of a person does not.
      await expect(
        openCommunityField(tx, kms, KEY_ARN, {
          label: "people.person_address",
          rowId: first.id,
          bytes: firstBytes,
        }),
      ).rejects.toThrow();
    });
  });

  it("is left alone when an update omits it, and cleared by null", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(
        tx,
        { name: "Keeps", kind: "group", location: LOCATION, now: T0, actorUserId },
        groupCrypto,
      );
      await updateGroup(tx, group.id, { description: "new", now: T1, actorUserId }, groupCrypto);
      const kept = await readGroupDetail(tx, kms, KEY_ARN, {
        groupId: group.id,
        actorUserId,
        childView: "presence",
      });
      expect(kept.group.location).toBe(LOCATION);
      await updateGroup(tx, group.id, { location: null, now: T2, actorUserId });
      const cleared = await readGroupDetail(tx, kms, KEY_ARN, {
        groupId: group.id,
        actorUserId,
        childView: "presence",
      });
      expect(cleared.group.location).toBeNull();
    });
  });
});

describe("update", () => {
  it("changes the new fields and keeps the ones it does not name", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Editable",
        kind: "group",
        category: "Music",
        colour: "green",
        meetingDay: 2,
        meetingTime: "10:00",
        now: T0,
        actorUserId,
      });
      const updated = await updateGroup(tx, group.id, {
        colour: "violet",
        meetingTime: "11:15",
        now: T1,
        actorUserId,
      });
      expect(updated).toMatchObject({
        category: "Music",
        colour: "violet",
        meetingDay: 2,
        meetingTime: "11:15",
      });
      const cleared = await updateGroup(tx, group.id, {
        category: null,
        meetingDay: null,
        meetingTime: null,
        now: T2,
        actorUserId,
      });
      expect(cleared).toMatchObject({ category: null, meetingDay: null, meetingTime: null });
    });
  });

  it("refuses a meeting time without a day, also when the update clears the day", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Pairs",
        kind: "group",
        meetingDay: 4,
        meetingTime: "08:00",
        now: T0,
        actorUserId,
      });
      expect(
        await codeOf(() => updateGroup(tx, group.id, { meetingDay: null, now: T1, actorUserId })),
      ).toBe("invalid_input");
      const bare = await createGroup(tx, { name: "Bare", kind: "group", now: T0, actorUserId });
      expect(
        await codeOf(() =>
          updateGroup(tx, bare.id, { meetingTime: "08:00", now: T1, actorUserId }),
        ),
      ).toBe("invalid_input");
    });
  });

  it("pin 11: an update with a stale updatedAt raises stale and writes nothing", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Versioned",
        kind: "group",
        now: T0,
        actorUserId,
      });
      const first = await updateGroup(tx, group.id, {
        name: "Versioned one",
        expectedUpdatedAt: group.updatedAt,
        now: T1,
        actorUserId,
      });
      expect(first.updatedAt.getTime()).toBe(T1.getTime());

      // The same version again: another edit landed first.
      expect(
        await codeOf(() =>
          updateGroup(tx, group.id, {
            name: "Versioned two",
            expectedUpdatedAt: group.updatedAt,
            now: T2,
            actorUserId,
          }),
        ),
      ).toBe("stale");
      const after = await readGroup(tx, group.id);
      expect(after.name).toBe("Versioned one");
      expect(after.updatedAt.getTime()).toBe(T1.getTime());

      // The current version still works.
      const third = await updateGroup(tx, group.id, {
        name: "Versioned three",
        expectedUpdatedAt: after.updatedAt,
        now: T2,
        actorUserId,
      });
      expect(third.name).toBe("Versioned three");
    });
  });

  it("pin 41: an archived group cannot be updated", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Archived one",
        kind: "group",
        now: T0,
        actorUserId,
      });
      await archiveGroup(tx, group.id, { now: T1, actorUserId });
      expect(
        await codeOf(() => updateGroup(tx, group.id, { name: "Changed", now: T2, actorUserId })),
      ).toBe("group_archived");
      expect(
        await codeOf(() =>
          updateGroup(tx, group.id, {
            name: "Changed",
            expectedUpdatedAt: new Date(0),
            now: T2,
            actorUserId,
          }),
        ),
      ).toBe("group_archived");
      expect((await readGroup(tx, group.id)).name).toBe("Archived one");
    });
  });

  it("pin 42: restoring a group when an active group took the name raises duplicate_name", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const old = await createGroup(tx, { name: "Choir", kind: "group", now: T0, actorUserId });
      await archiveGroup(tx, old.id, { now: T1, actorUserId });
      await createGroup(tx, { name: "choir", kind: "group", now: T1, actorUserId });
      expect(await codeOf(() => restoreGroup(tx, old.id, { now: T2, actorUserId }))).toBe(
        "duplicate_name",
      );
      expect((await readGroup(tx, old.id)).status).toBe("archived");
    });
  });
});

describe("create with members", () => {
  it("adds the members in the same transaction", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const one = await seedAdult(tx, kms, actorUserId, null, {
        givenName: "Aurelia",
        familyName: "Marchetti",
      });
      const two = await seedAdult(tx, kms, actorUserId, null, {
        givenName: "Olivier",
        familyName: "Ashcombe",
      });
      const group = await createGroup(
        tx,
        {
          name: "With members",
          kind: "group",
          memberIds: [one, two],
          childView: "presence",
          now: T0,
          actorUserId,
        },
        groupCrypto,
      );
      const rows = await tx<{ person_id: string; role: string }[]>`
        select person_id::text as person_id, role from app.group_members
        where group_id = ${group.id}::uuid order by person_id
      `;
      expect(rows.map((row) => row.person_id).sort()).toEqual([one, two].sort());
      expect(rows.every((row) => row.role === "member")).toBe(true);
    });
  });

  it("rolls the create back when a member id is bad", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    const good = await h.inScope(scope, (tx) =>
      seedAdult(tx, kms, actorUserId, null, { givenName: "Aurelia", familyName: "Marchetti" }),
    );
    const outcome = await h
      .inScope(scope, async (tx) => {
        await createGroup(
          tx,
          {
            name: "Rolled back",
            kind: "group",
            memberIds: [good, newId()],
            childView: "presence",
            now: T0,
            actorUserId,
          },
          groupCrypto,
        );
      })
      .then(
        () => "created",
        (error: unknown) => (error instanceof GroupsError ? error.code : "other"),
      );
    expect(outcome).toBe("person_not_found");
    const left = await h.inScope(scope, (tx) => tx<{ id: string }[]>`select id from app.groups`);
    expect(left).toEqual([]);
    const memberships = await h.inScope(
      scope,
      (tx) => tx<{ person_id: string }[]>`select person_id from app.group_members`,
    );
    expect(memberships).toEqual([]);
  });

  it("refuses a child for anyone but a Community Admin's view, and rolls back", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    const { childId } = await h.inScope(scope, async (tx) => {
      const household = await seedHousehold(tx, kms, actorUserId, "Marchetti");
      await seedAdult(tx, kms, actorUserId, household, {
        givenName: "Aurelia",
        familyName: "Marchetti",
      });
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Zephyrine",
        familyName: "Quillonwick",
      });
      return { childId: child };
    });
    const outcome = await h
      .inScope(scope, (tx) =>
        createGroup(
          tx,
          {
            name: "Child refused",
            kind: "group",
            memberIds: [childId],
            childView: "presence",
            now: T0,
            actorUserId,
          },
          groupCrypto,
        ),
      )
      .then(
        () => "created",
        (error: unknown) => (error instanceof GroupsError ? error.code : "other"),
      );
    expect(outcome).toBe("person_not_found");
    expect(await h.inScope(scope, (tx) => tx`select id from app.groups`)).toHaveLength(0);
  });

  it("refuses more than 50 members, duplicate ids, a missing view and a missing actor", async () => {
    const scope = await h.newScope();
    await h.inScope(scope, async (tx) => {
      const actorUserId = newId();
      const base = { kind: "group" as const, now: T0, actorUserId };
      const many = Array.from({ length: 51 }, () => newId());
      expect(
        await codeOf(() =>
          createGroup(
            tx,
            { ...base, name: "Too many", memberIds: many, childView: "presence" },
            groupCrypto,
          ),
        ),
      ).toBe("invalid_input");
      const dup = newId();
      expect(
        await codeOf(() =>
          createGroup(
            tx,
            { ...base, name: "Dups", memberIds: [dup, dup], childView: "presence" },
            groupCrypto,
          ),
        ),
      ).toBe("invalid_input");
      expect(
        await codeOf(() =>
          createGroup(tx, { ...base, name: "No view", memberIds: [newId()] } as never, groupCrypto),
        ),
      ).toBe("invalid_input");
      expect(
        await codeOf(() =>
          createGroup(
            tx,
            {
              name: "System actor",
              kind: "group",
              now: T0,
              actorUserId: null,
              memberIds: [newId()],
              childView: "presence",
            },
            groupCrypto,
          ),
        ),
      ).toBe("invalid_input");
    });
  });
});
