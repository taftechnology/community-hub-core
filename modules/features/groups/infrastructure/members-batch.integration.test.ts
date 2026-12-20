import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { newId, type AppTransaction } from "@community-hub/db";
import { createPerson, hideMinor, hidePerson, recordPersonActivity } from "@community-hub/people";

vi.mock("@community-hub/people", async (importOriginal) => {
  // A spy that calls the real writer, so a call made for a child can be counted (pin 47).
  const actual = await importOriginal<typeof import("@community-hub/people")>();
  return { ...actual, recordPersonActivity: vi.fn(actual.recordPersonActivity) };
});

import {
  addMember,
  addMembers,
  createGroup,
  GroupsError,
  MAX_MEMBERS_PER_BATCH,
  removeMember,
  setMemberRole,
  archiveGroup,
} from "../public/index.js";
import {
  aboutYearsAgo,
  createTestKms,
  KEY_ARN,
  openHarness,
  seedChild,
  seedHousehold,
  type Harness,
} from "../test/fixtures/group-harness.js";

// Batch add, and the activity row that adding, removing and changing a member writes (plan Task 6,
// pins 14, 15, 30 and 47). Adults about 40 years old and children about 8 are made from the real
// clock, so no fixture date goes stale.

const kms = createTestKms();
const T0 = new Date(Date.now() - 3_600_000);
const T1 = new Date(Date.now() - 1_800_000);

let h: Harness;

beforeAll(async () => {
  h = await openHarness("members-batch");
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

async function adult(tx: AppTransaction, kmsPort: KmsPort, name: string): Promise<string> {
  const created = await createPerson(tx, kmsPort, KEY_ARN, {
    now: T0,
    declaredAdult: false,
    householdId: null,
    dateOfBirth: aboutYearsAgo(40),
    givenName: name,
    familyName: "Batchfield",
    email: null,
    phone: null,
    actorUserId: newId(),
  });
  return created.personId;
}

type ActivityRow = { person_id: string; kind: string; detail: unknown; actor_user_id: string };

async function groupActivity(tx: AppTransaction, personIds: string[]): Promise<ActivityRow[]> {
  return tx<ActivityRow[]>`
    select person_id::text as person_id, kind, detail, actor_user_id::text as actor_user_id
    from app.person_activity
    where person_id = any(${personIds}::uuid[])
      and kind in ('group_added', 'group_removed', 'group_role_changed')
    order by occurred_at asc, id asc
  `;
}

async function memberIds(tx: AppTransaction, groupId: string): Promise<string[]> {
  const rows = await tx<{ person_id: string }[]>`
    select person_id::text as person_id from app.group_members
    where group_id = ${groupId}::uuid
    order by person_id asc
  `;
  return rows.map((row) => row.person_id);
}

describe("addMembers", () => {
  it("adds every adult in one call, with the role, one audit row each and one group_added activity row each", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Batch", kind: "group", now: T0, actorUserId });
      const one = await adult(tx, kms, "Bea");
      const two = await adult(tx, kms, "Cleo");

      const added = await addMembers(tx, {
        groupId: group.id,
        personIds: [one, two],
        role: "leader",
        now: T1,
        actorUserId,
      });
      expect(added).toEqual([
        { personId: one, role: "leader", isMinor: false, addedAt: T1 },
        { personId: two, role: "leader", isMinor: false, addedAt: T1 },
      ]);
      expect(await memberIds(tx, group.id)).toEqual([one, two].sort());

      const activity = await groupActivity(tx, [one, two]);
      expect(activity).toHaveLength(2);
      for (const row of activity) {
        expect(row.kind).toBe("group_added");
        expect(row.detail).toEqual({ groupId: group.id });
        expect(row.actor_user_id).toBe(actorUserId);
      }
      expect(new Set(activity.map((row) => row.person_id))).toEqual(new Set([one, two]));

      const audit = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids from app.audit_events
        where action = 'groups.member.added'
      `;
      expect(audit.map((row) => row.target_ids).sort()).toEqual(
        [
          [group.id, one],
          [group.id, two],
        ].sort(),
      );
    });
  });

  it("defaults the role to member", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Default", kind: "group", now: T0, actorUserId });
      const one = await adult(tx, kms, "Dina");
      const [added] = await addMembers(tx, {
        groupId: group.id,
        personIds: [one],
        now: T1,
        actorUserId,
      });
      expect(added?.role).toBe("member");
    });
  });

  it("pin 15: refuses more than 50 ids and accepts exactly 50, and refuses none and duplicates", async () => {
    expect(MAX_MEMBERS_PER_BATCH).toBe(50);
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Limit", kind: "group", now: T0, actorUserId });

      // 51 well-formed ids: refused for the size, before any person is looked up.
      const tooMany = Array.from({ length: MAX_MEMBERS_PER_BATCH + 1 }, () => newId());
      expect(
        await codeOf(() =>
          addMembers(tx, { groupId: group.id, personIds: tooMany, now: T1, actorUserId }),
        ),
      ).toBe("invalid_input");

      expect(
        await codeOf(() =>
          addMembers(tx, { groupId: group.id, personIds: [], now: T1, actorUserId }),
        ),
      ).toBe("invalid_input");

      const dup = newId();
      expect(
        await codeOf(() =>
          addMembers(tx, { groupId: group.id, personIds: [dup, dup], now: T1, actorUserId }),
        ),
      ).toBe("invalid_input");
      expect(
        await codeOf(() =>
          addMembers(tx, {
            groupId: group.id,
            personIds: ["not-a-uuid"],
            now: T1,
            actorUserId,
          }),
        ),
      ).toBe("invalid_input");
      expect(await memberIds(tx, group.id)).toEqual([]);

      const fifty: string[] = [];
      for (let i = 0; i < MAX_MEMBERS_PER_BATCH; i += 1) {
        fifty.push(await adult(tx, kms, `Fifty${i}`));
      }
      const added = await addMembers(tx, {
        groupId: group.id,
        personIds: fifty,
        now: T1,
        actorUserId,
      });
      expect(added).toHaveLength(50);
      expect(await memberIds(tx, group.id)).toHaveLength(50);
    });
  });

  it("pin 14: one id that is in another community or organisation, hidden or a child fails the whole batch with person_not_found and adds nobody", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const otherOrg = await h.newScope();
    const actorUserId = newId();

    const inSibling = await h.inScope(sibling, (tx) => adult(tx, kms, "Sibling"));
    const inOtherOrg = await h.inScope(otherOrg, (tx) => adult(tx, kms, "Elsewhere"));

    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Scope", kind: "group", now: T0, actorUserId });
      const own = await adult(tx, kms, "Own");
      const hidden = await adult(tx, kms, "Hidden");
      await hidePerson(tx, { personId: hidden, actorUserId });
      const household = await seedHousehold(tx, kms, actorUserId, "Batch family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Kid",
        familyName: "Batchfield",
      });

      // The good id comes first, so a check that looks only at the first id passes it.
      for (const [label, bad] of [
        ["another community", inSibling],
        ["another organisation", inOtherOrg],
        ["a hidden contact", hidden],
        ["a child", child],
        ["an id that does not exist", newId()],
      ] as const) {
        expect(
          await codeOf(() =>
            addMembers(tx, {
              groupId: group.id,
              personIds: [own, bad],
              now: T1,
              actorUserId,
            }),
          ),
          label,
        ).toBe("person_not_found");
        expect(await memberIds(tx, group.id), label).toEqual([]);
        expect(await groupActivity(tx, [own]), label).toEqual([]);
      }
    });

    // Nothing was written in the other scopes either.
    await h.inScope(sibling, async (tx) => {
      expect(await groupActivity(tx, [inSibling])).toEqual([]);
    });
  });

  it("refuses an archived group and another community's group, and adds nobody", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const actorUserId = newId();
    const foreignGroup = await h.inScope(sibling, (tx) =>
      createGroup(tx, { name: "Foreign", kind: "group", now: T0, actorUserId }),
    );
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Closed", kind: "group", now: T0, actorUserId });
      const one = await adult(tx, kms, "Edie");
      await archiveGroup(tx, group.id, { now: T0, actorUserId });
      expect(
        await codeOf(() =>
          addMembers(tx, { groupId: group.id, personIds: [one], now: T1, actorUserId }),
        ),
      ).toBe("group_archived");
      expect(
        await codeOf(() =>
          addMembers(tx, { groupId: foreignGroup.id, personIds: [one], now: T1, actorUserId }),
        ),
      ).toBe("group_not_found");
      expect(await memberIds(tx, group.id)).toEqual([]);
      expect(await groupActivity(tx, [one])).toEqual([]);
    });
  });

  it("a person who is already a member fails the whole batch with already_member and adds nobody", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Twice", kind: "group", now: T0, actorUserId });
      const member = await adult(tx, kms, "Fay");
      const fresh = await adult(tx, kms, "Gus");
      await addMember(tx, kms, KEY_ARN, {
        groupId: group.id,
        personId: member,
        now: T0,
        actorUserId,
        childView: "presence",
      });
      expect(
        await codeOf(() =>
          addMembers(tx, {
            groupId: group.id,
            personIds: [fresh, member],
            now: T1,
            actorUserId,
          }),
        ),
      ).toBe("already_member");
      expect(await memberIds(tx, group.id)).toEqual([member]);
      expect(await groupActivity(tx, [fresh])).toEqual([]);
    });
  });
});

describe("removeMember and setMemberRole write activity", () => {
  it("removeMember writes one group_removed row with the group id, and nothing when the person was not a member", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Leave", kind: "group", now: T0, actorUserId });
      const member = await adult(tx, kms, "Hana");
      const outsider = await adult(tx, kms, "Ivo");
      await addMembers(tx, { groupId: group.id, personIds: [member], now: T0, actorUserId });

      expect(
        await removeMember(tx, {
          groupId: group.id,
          personId: outsider,
          now: T1,
          actorUserId,
          childView: "presence",
        }),
      ).toBe(false);
      expect(await groupActivity(tx, [outsider])).toEqual([]);

      expect(
        await removeMember(tx, {
          groupId: group.id,
          personId: member,
          now: T1,
          actorUserId,
          childView: "presence",
        }),
      ).toBe(true);
      const rows = await groupActivity(tx, [member]);
      expect(rows.map((row) => row.kind)).toEqual(["group_added", "group_removed"]);
      expect(rows[1]?.detail).toEqual({ groupId: group.id });
      expect(rows[1]?.actor_user_id).toBe(actorUserId);
    });
  });

  it("setMemberRole writes one group_role_changed row with the group id and the new role, and none when the role is unchanged", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Roles", kind: "group", now: T0, actorUserId });
      const member = await adult(tx, kms, "Jun");
      await addMembers(tx, { groupId: group.id, personIds: [member], now: T0, actorUserId });

      await setMemberRole(tx, {
        groupId: group.id,
        personId: member,
        role: "member",
        now: T1,
        actorUserId,
        childView: "presence",
      });
      expect((await groupActivity(tx, [member])).map((row) => row.kind)).toEqual(["group_added"]);

      await setMemberRole(tx, {
        groupId: group.id,
        personId: member,
        role: "leader",
        now: T1,
        actorUserId,
        childView: "presence",
      });
      const rows = await groupActivity(tx, [member]);
      expect(rows.map((row) => row.kind)).toEqual(["group_added", "group_role_changed"]);
      expect(rows[1]?.detail).toEqual({ groupId: group.id, role: "leader" });
      expect(rows[1]?.actor_user_id).toBe(actorUserId);
    });
  });
});

describe("a child member", () => {
  it("pin 30: removing a child needs the Community Admin's view; under it the child goes and no activity row is written for it", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Kids", kind: "group", now: T0, actorUserId });
      const household = await seedHousehold(tx, kms, actorUserId, "Kid family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Mika",
        familyName: "Kidfield",
      });
      await addMember(tx, kms, KEY_ARN, {
        groupId: group.id,
        personId: child,
        now: T0,
        actorUserId,
        childView: "admin",
      });

      // Anyone else: the answer for a person who does not exist, and the child stays a member.
      expect(
        await codeOf(() =>
          removeMember(tx, {
            groupId: group.id,
            personId: child,
            now: T1,
            actorUserId,
            childView: "presence",
          }),
        ),
      ).toBe("person_not_found");
      expect(await memberIds(tx, group.id)).toEqual([child]);

      // The Community Admin's view removes it, and writes no activity row for a child.
      expect(
        await removeMember(tx, {
          groupId: group.id,
          personId: child,
          now: T1,
          actorUserId,
          childView: "admin",
        }),
      ).toBe(true);
      expect(await memberIds(tx, group.id)).toEqual([]);
      expect(await groupActivity(tx, [child])).toEqual([]);
    });
  });

  it("pin 47: a child's role is never changed, not even under the Community Admin's view, and no activity row is written", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Roles kids",
        kind: "group",
        now: T0,
        actorUserId,
      });
      const household = await seedHousehold(tx, kms, actorUserId, "Role family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Nori",
        familyName: "Rolefield",
      });
      await addMember(tx, kms, KEY_ARN, {
        groupId: group.id,
        personId: child,
        now: T0,
        actorUserId,
        childView: "admin",
      });

      for (const childView of ["presence", "admin"] as const) {
        expect(
          await codeOf(() =>
            setMemberRole(tx, {
              groupId: group.id,
              personId: child,
              role: "leader",
              now: T1,
              actorUserId,
              childView,
            }),
          ),
          childView,
        ).toBe("person_not_found");
      }
      const roles = await tx<{ role: string }[]>`
        select role from app.group_members
        where group_id = ${group.id}::uuid and person_id = ${child}::uuid
      `;
      expect(roles).toEqual([{ role: "member" }]);
      expect(await groupActivity(tx, [child])).toEqual([]);
    });
  });
});

// A child in a batch (plan Task 8, pins 46 to 49). Under "presence" the whole batch answers as it
// always did, with a child's id the same as a missing one. Under "admin" a live child of this
// community is added, with its real isMinor, and writes no activity row. A hidden child and a child
// of another community stay not found for the Community Admin too.
describe("a child in an add batch", () => {
  it("pin 46: a batch under presence with a child id answers person_not_found for the whole batch and adds nobody", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "NoKids", kind: "group", now: T0, actorUserId });
      const own = await adult(tx, kms, "Pallas");
      const household = await seedHousehold(tx, kms, actorUserId, "Presence family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Pip",
        familyName: "Presence",
      });

      for (const ids of [[own, child], [child, own], [child]]) {
        expect(
          await codeOf(() =>
            addMembers(tx, {
              childView: "presence",
              groupId: group.id,
              personIds: ids,
              now: T1,
              actorUserId,
            }),
          ),
        ).toBe("person_not_found");
      }
      expect(await memberIds(tx, group.id)).toEqual([]);
      expect(await groupActivity(tx, [own])).toEqual([]);
    });
  });

  it("pin 47: an admin adds a child with its real isMinor, and no activity row is written for it", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Kids", kind: "group", now: T0, actorUserId });
      const own = await adult(tx, kms, "Quill");
      const household = await seedHousehold(tx, kms, actorUserId, "Admin family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Ottilie",
        familyName: "Admin",
      });

      vi.mocked(recordPersonActivity).mockClear();
      const added = await addMembers(tx, {
        childView: "admin",
        groupId: group.id,
        personIds: [own, child],
        now: T1,
        actorUserId,
      });
      expect(added).toEqual([
        { personId: own, role: "member", isMinor: false, addedAt: T1 },
        { personId: child, role: "member", isMinor: true, addedAt: T1 },
      ]);
      expect(await memberIds(tx, group.id)).toEqual([own, child].sort());

      expect(await groupActivity(tx, [child])).toEqual([]);
      const activity = await groupActivity(tx, [own]);
      expect(activity.map((row) => row.kind)).toEqual(["group_added"]);
      // The writer is not even called for the child (pin 47b).
      const calls = vi.mocked(recordPersonActivity).mock.calls;
      expect(calls.filter(([, input]) => input.personId === child)).toEqual([]);
      expect(calls.filter(([, input]) => input.personId === own)).toHaveLength(1);
    });
  });

  it("pin 48: a hidden child, and a child of another community, answer person_not_found in an admin batch and nobody is added", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const actorUserId = newId();
    const siblingChild = await h.inScope(sibling, async (tx) => {
      const household = await seedHousehold(tx, kms, actorUserId, "Sibling family");
      return seedChild(tx, kms, actorUserId, household, { givenName: "Far", familyName: "Away" });
    });

    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Hidden", kind: "group", now: T0, actorUserId });
      const own = await adult(tx, kms, "Rhoda");
      const household = await seedHousehold(tx, kms, actorUserId, "Hidden family");
      const child = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Gone",
        familyName: "Hidden",
      });
      await hideMinor(tx, { personId: child, version: 1, actorUserId });

      // The good id comes first, so a check that looks only at the first id passes it.
      for (const [label, bad] of [
        ["a hidden child", child],
        ["a child of another community", siblingChild],
      ] as const) {
        expect(
          await codeOf(() =>
            addMembers(tx, {
              childView: "admin",
              groupId: group.id,
              personIds: [own, bad],
              now: T1,
              actorUserId,
            }),
          ),
          label,
        ).toBe("person_not_found");
        expect(await memberIds(tx, group.id), label).toEqual([]);
        expect(await groupActivity(tx, [own]), label).toEqual([]);
      }
    });
  });
});
