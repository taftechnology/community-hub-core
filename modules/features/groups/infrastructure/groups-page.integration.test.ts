import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId, type AppTransaction } from "@community-hub/db";
import { hidePerson, lockPersonForDelete } from "@community-hub/people";

import {
  activeGroupsForPersons,
  addMember,
  archiveGroup,
  createGroup,
  GroupsError,
  listGroupsPage,
  readGroupDetail,
  type ListGroupsPageInput,
} from "../public/index.js";
import {
  createTestKms,
  KEY_ARN,
  openHarness,
  seedAdult,
  seedChild,
  seedHousehold,
  type Harness,
  type Scope,
} from "../test/fixtures/group-harness.js";

// The list page, the detail and the groups of a contact (plan Task 5, pins 12 and 13).

const kms = createTestKms();
const groupCrypto = { kms, keyArn: KEY_ARN };
const NOW = new Date(Date.now() - 3_600_000);
const LOCATION = "Vandermolen Close, Ashgrovekell";

// Unusual on purpose: a substring hit is never a coincidence.
const CHILD = { givenName: "Zephyrine", familyName: "Quillonwick" };
const CHILD_TWO = { givenName: "Thessaly", familyName: "Brannochmoor" };

let h: Harness;
let world: World;

beforeAll(async () => {
  h = await openHarness("groups-page");
  world = await seedWorld();
});

afterAll(async () => {
  await h?.close();
});

type World = {
  scope: Scope;
  actorUserId: string;
  choirId: string;
  altarId: string;
  archivedId: string;
  leaderId: string;
  memberId: string;
  hiddenId: string;
  childId: string;
  childTwoId: string;
  childLeaderId: string;
};

function page(
  world: World,
  childView: "admin" | "presence",
  extra: Partial<ListGroupsPageInput> = {},
): ListGroupsPageInput {
  return { actorUserId: world.actorUserId, childView, ...extra };
}

// Choir: an adult leader, an adult member, an adult who is later hidden, two children, and a child
// whose role is leader. Altar Servers: the adult member and one child. Old Group: archived, with
// the adult member and a child.
async function seedWorld(): Promise<World> {
  const scope = await h.newScope();
  const actorUserId = newId();
  const ids = await h.inScope(scope, async (tx) => {
    const household = await seedHousehold(tx, kms, actorUserId, "Marchetti");
    const leaderId = await seedAdult(tx, kms, actorUserId, household, {
      givenName: "Aurelia",
      familyName: "Marchetti",
      email: "aurelia.marchetti@example.test",
      phone: "+61400111222",
    });
    const memberId = await seedAdult(tx, kms, actorUserId, household, {
      givenName: "Olivier",
      familyName: "Ashcombe",
    });
    const hiddenId = await seedAdult(tx, kms, actorUserId, null, {
      givenName: "Hesper",
      familyName: "Hiddenwick",
    });
    const childId = await seedChild(tx, kms, actorUserId, household, CHILD);
    const childTwoId = await seedChild(tx, kms, actorUserId, household, CHILD_TWO);
    const childLeaderId = await seedChild(tx, kms, actorUserId, household, {
      givenName: "Corvinus",
      familyName: "Penhaligon",
    });

    const choir = await createGroup(
      tx,
      {
        name: "Choir",
        kind: "ministry",
        category: "Music",
        colour: "teal",
        location: LOCATION,
        meetingDay: 3,
        meetingTime: "19:30",
        now: NOW,
        actorUserId,
      },
      groupCrypto,
    );
    const altar = await createGroup(tx, {
      name: "Altar Servers",
      kind: "ministry",
      category: "Liturgy",
      colour: "orange",
      now: NOW,
      actorUserId,
    });
    const archived = await createGroup(tx, {
      name: "Old Group",
      kind: "group",
      category: "Music",
      now: NOW,
      actorUserId,
    });

    const add = (groupId: string, personId: string, role: "leader" | "member", view: "admin") =>
      addMember(tx, kms, KEY_ARN, {
        groupId,
        personId,
        role,
        now: NOW,
        actorUserId,
        childView: view,
      });
    await add(choir.id, leaderId, "leader", "admin");
    await add(choir.id, memberId, "member", "admin");
    await add(choir.id, hiddenId, "leader", "admin");
    await add(choir.id, childId, "member", "admin");
    await add(choir.id, childTwoId, "member", "admin");
    await add(choir.id, childLeaderId, "leader", "admin");
    await add(altar.id, memberId, "member", "admin");
    await add(altar.id, childId, "member", "admin");
    await add(archived.id, memberId, "member", "admin");
    await add(archived.id, childId, "member", "admin");
    await archiveGroup(tx, archived.id, { now: NOW, actorUserId });
    return {
      choirId: choir.id,
      altarId: altar.id,
      archivedId: archived.id,
      leaderId,
      memberId,
      hiddenId,
      childId,
      childTwoId,
      childLeaderId,
    };
  });
  await h.inScope(scope, async (tx) => {
    await lockPersonForDelete(tx, { personId: ids.hiddenId, version: 1 });
    await hidePerson(tx, { personId: ids.hiddenId, actorUserId });
  });
  return { scope, actorUserId, ...ids };
}

function names(items: { name: string }[]): string[] {
  return items.map((item) => item.name);
}

describe("listGroupsPage: filters and paging", () => {
  it("lists active groups by default, ordered by name, with the fields but never the location", async () => {
    const result = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence")),
    );
    expect(names(result.items)).toEqual(["Altar Servers", "Choir"]);
    expect(result.total).toBe(2);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(25);
    const choir = result.items.find((item) => item.name === "Choir");
    expect(choir).toMatchObject({
      id: world.choirId,
      kind: "ministry",
      category: "Music",
      colour: "teal",
      meetingDay: 3,
      meetingTime: "19:30",
      status: "active",
    });
    expect(Object.keys(choir as object)).not.toContain("location");
    expect(JSON.stringify(result)).not.toContain(LOCATION);
    expect(JSON.stringify(result)).not.toContain("Vandermolen");
  });

  it("searches the name as a case-insensitive substring", async () => {
    const lower = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { search: "HOI" })),
    );
    expect(names(lower.items)).toEqual(["Choir"]);
    const middle = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { search: "  ar  servers " })),
    );
    expect(names(middle.items)).toEqual(["Altar Servers"]);
    const none = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { search: "zzz" })),
    );
    expect(none.items).toEqual([]);
    expect(none.total).toBe(0);
  });

  it("matches a category exactly", async () => {
    const music = await h.inScope(world.scope, (tx) =>
      listGroupsPage(
        tx,
        kms,
        KEY_ARN,
        page(world, "presence", { category: "Music", status: "all" }),
      ),
    );
    expect(names(music.items)).toEqual(["Choir", "Old Group"]);
    const partial = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { category: "Mus", status: "all" })),
    );
    expect(partial.items).toEqual([]);
    const lower = await h.inScope(world.scope, (tx) =>
      listGroupsPage(
        tx,
        kms,
        KEY_ARN,
        page(world, "presence", { category: "music", status: "all" }),
      ),
    );
    expect(lower.items).toEqual([]);
  });

  it("filters by status: active, archived or all", async () => {
    const archived = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { status: "archived" })),
    );
    expect(names(archived.items)).toEqual(["Old Group"]);
    const all = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { status: "all" })),
    );
    expect(names(all.items)).toEqual(["Altar Servers", "Choir", "Old Group"]);
  });

  it("reports the counts of the whole community, and the categories in use", async () => {
    const filtered = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { search: "choir" })),
    );
    expect(filtered.counts).toEqual({
      totalGroups: 3,
      activeGroups: 2,
      archivedGroups: 1,
      totalMembers: 3,
    });
    expect(filtered.categories).toEqual(["Liturgy", "Music"]);
  });

  it("pages 25 at a time, by name and then id", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      for (let i = 0; i < 30; i += 1) {
        await createGroup(tx, {
          name: `Group ${String(i).padStart(2, "0")}`,
          kind: "group",
          now: NOW,
          actorUserId,
        });
      }
    });
    const input = { actorUserId, childView: "presence" as const };
    const first = await h.inScope(scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, { ...input, page: 1 }),
    );
    const second = await h.inScope(scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, { ...input, page: 2 }),
    );
    const third = await h.inScope(scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, { ...input, page: 3 }),
    );
    expect(first.items).toHaveLength(25);
    expect(second.items).toHaveLength(5);
    expect(third.items).toEqual([]);
    expect(first.total).toBe(30);
    expect(names([...first.items, ...second.items])).toEqual(
      Array.from({ length: 30 }, (_, i) => `Group ${String(i).padStart(2, "0")}`),
    );
    expect(second.page).toBe(2);
  });

  it("refuses a missing view, a bad page, a bad status and an over-long search", async () => {
    const run = (input: unknown): Promise<unknown> =>
      h.inScope(world.scope, (tx) =>
        listGroupsPage(tx, kms, KEY_ARN, input as ListGroupsPageInput),
      );
    await expect(run({ actorUserId: world.actorUserId })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(run(page(world, "presence", { page: 0 }))).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(run({ ...page(world, "presence"), status: "deleted" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(run(page(world, "presence", { search: "x".repeat(121) }))).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(run({ ...page(world, "presence"), actorUserId: "nope" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("listGroupsPage: people", () => {
  it("pin 12: children are left out of counts unless the view is admin, and never lead", async () => {
    const presence = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "presence", { status: "all" })),
    );
    const admin = await h.inScope(world.scope, (tx) =>
      listGroupsPage(tx, kms, KEY_ARN, page(world, "admin", { status: "all" })),
    );
    const count = (result: typeof presence, name: string): number | undefined =>
      result.items.find((item) => item.name === name)?.memberCount;

    // Choir: leader and member are adults; the hidden adult is never counted.
    expect(count(presence, "Choir")).toBe(2);
    // Under admin the three children join: 2 adults + 3 children.
    expect(count(admin, "Choir")).toBe(5);
    expect(count(presence, "Altar Servers")).toBe(1);
    expect(count(admin, "Altar Servers")).toBe(2);
    expect(count(presence, "Old Group")).toBe(1);
    expect(count(admin, "Old Group")).toBe(2);

    // Total Members counts memberships of groups that are not archived.
    expect(presence.counts.totalMembers).toBe(3);
    expect(admin.counts.totalMembers).toBe(7);

    // The leaders are adults for everyone: a child with the leader role is never listed.
    for (const result of [presence, admin]) {
      const choir = result.items.find((item) => item.name === "Choir");
      expect(choir?.leaders).toEqual([
        { personId: world.leaderId, givenName: "Aurelia", familyName: "Marchetti" },
      ]);
      const text = JSON.stringify(result);
      for (const value of [CHILD.givenName, CHILD.familyName, CHILD_TWO.givenName, "Penhaligon"]) {
        expect(text).not.toContain(value);
      }
    }
  });

  it("pin 13: a hidden contact is in no count, no leader list and no detail", async () => {
    for (const view of ["presence", "admin"] as const) {
      const result = await h.inScope(world.scope, (tx) =>
        listGroupsPage(tx, kms, KEY_ARN, page(world, view, { status: "all" })),
      );
      const choir = result.items.find((item) => item.name === "Choir");
      // The hidden adult led the Choir before it was hidden. It is not a leader, not a member and
      // not in the cards: 2 adults, plus 3 children for an admin view.
      expect(choir?.leaders.map((leader) => leader.personId)).toEqual([world.leaderId]);
      expect(choir?.memberCount).toBe(view === "admin" ? 5 : 2);
      expect(result.counts.totalMembers).toBe(view === "admin" ? 7 : 3);
      expect(JSON.stringify(result)).not.toContain("Hiddenwick");
    }
    const detail = await h.inScope(world.scope, (tx) =>
      readGroupDetail(tx, kms, KEY_ARN, {
        groupId: world.choirId,
        actorUserId: world.actorUserId,
        childView: "admin",
      }),
    );
    expect(detail.members.map((m) => m.personId)).not.toContain(world.hiddenId);
    expect(JSON.stringify(detail)).not.toContain("Hiddenwick");
    // 2 adults + 3 children, with the hidden adult left out.
    expect(detail.members).toHaveLength(5);
  });

  it("never crosses organisations or communities", async () => {
    const other = await h.newScope();
    const sameOrg = await h.newCommunityIn(world.scope.orgId);
    for (const scope of [other, sameOrg]) {
      const result = await h.inScope(scope, (tx) =>
        listGroupsPage(tx, kms, KEY_ARN, page(world, "admin", { status: "all" })),
      );
      expect(result.items).toEqual([]);
      expect(result.total).toBe(0);
      expect(result.counts).toEqual({
        totalGroups: 0,
        activeGroups: 0,
        archivedGroups: 0,
        totalMembers: 0,
      });
      expect(result.categories).toEqual([]);
    }
  });
});

describe("readGroupDetail", () => {
  const read = (
    view: "admin" | "presence",
    groupId: string = world.choirId,
    scope: Scope = world.scope,
  ): Promise<Awaited<ReturnType<typeof readGroupDetail>>> =>
    h.inScope(scope, (tx) =>
      readGroupDetail(tx, kms, KEY_ARN, {
        groupId,
        actorUserId: world.actorUserId,
        childView: view,
      }),
    );

  it("returns the group with its decrypted location and the adults with their contact values", async () => {
    const detail = await read("presence");
    expect(detail.group).toMatchObject({
      id: world.choirId,
      name: "Choir",
      category: "Music",
      colour: "teal",
      meetingDay: 3,
      meetingTime: "19:30",
      location: LOCATION,
    });
    expect(detail.members.every((member) => member.kind === "adult")).toBe(true);
    const leader = detail.members.find((member) => member.personId === world.leaderId);
    expect(leader).toEqual({
      kind: "adult",
      personId: world.leaderId,
      givenName: "Aurelia",
      familyName: "Marchetti",
      email: "aurelia.marchetti@example.test",
      // The phone is stored in its normalised form.
      phone: "61400111222",
      role: "leader",
      addedAt: expect.any(Date),
    });
    const member = detail.members.find((entry) => entry.personId === world.memberId);
    expect(member).toMatchObject({ kind: "adult", email: null, phone: null, role: "member" });
    expect(detail.members).toHaveLength(2);
  });

  it("shows a child as an id and a label to an admin view only, with nothing else", async () => {
    const presence = await read("presence");
    expect(JSON.stringify(presence)).not.toMatch(/Child \d/);
    expect(presence.members.map((m) => m.personId)).not.toContain(world.childId);

    const admin = await read("admin");
    const children = admin.members.filter((member) => member.kind === "child");
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(Object.keys(child).sort()).toEqual(["kind", "label", "personId"]);
      expect(child).toMatchObject({ label: expect.stringMatching(/^Child \d+$/) });
    }
    const text = JSON.stringify(admin);
    for (const value of [CHILD.givenName, CHILD.familyName, CHILD_TWO.givenName, "Penhaligon"]) {
      expect(text).not.toContain(value);
    }
  });

  it("answers group_not_found for another community's or organisation's id, or a malformed one", async () => {
    const other = await h.newScope();
    const sameOrg = await h.newCommunityIn(world.scope.orgId);
    for (const scope of [other, sameOrg]) {
      await expect(read("admin", world.choirId, scope)).rejects.toMatchObject({
        code: "group_not_found",
      });
    }
    await expect(read("admin", newId())).rejects.toMatchObject({ code: "group_not_found" });
    await expect(read("admin", "not-a-uuid")).rejects.toMatchObject({ code: "group_not_found" });
  });

  it("reads an archived group too", async () => {
    const detail = await read("presence", world.archivedId);
    expect(detail.group.status).toBe("archived");
    expect(detail.members.map((m) => m.personId)).toEqual([world.memberId]);
  });

  it("refuses a missing view", async () => {
    await expect(
      h.inScope(world.scope, (tx) =>
        readGroupDetail(tx, kms, KEY_ARN, {
          groupId: world.choirId,
          actorUserId: world.actorUserId,
        } as never),
      ),
    ).rejects.toBeInstanceOf(GroupsError);
  });
});

describe("activeGroupsForPersons", () => {
  const run = (
    tx: AppTransaction,
    ids: string[],
    view: "admin" | "presence",
  ): ReturnType<typeof activeGroupsForPersons> =>
    activeGroupsForPersons(tx, ids, { childView: view });

  it("returns the group id, name, role and colour of each active group, by name", async () => {
    const groups = await h.inScope(world.scope, (tx) =>
      run(tx, [world.leaderId, world.memberId], "presence"),
    );
    expect(groups.get(world.leaderId)).toEqual([
      { id: world.choirId, name: "Choir", role: "leader", colour: "teal" },
    ]);
    expect(groups.get(world.memberId)).toEqual([
      { id: world.altarId, name: "Altar Servers", role: "member", colour: "orange" },
      { id: world.choirId, name: "Choir", role: "member", colour: "teal" },
    ]);
  });

  it("gives a person of another community or organisation an empty answer", async () => {
    const other = await h.newScope();
    const sameOrg = await h.newCommunityIn(world.scope.orgId);
    for (const scope of [other, sameOrg]) {
      const groups = await h.inScope(scope, (tx) => run(tx, [world.leaderId], "admin"));
      expect(groups.get(world.leaderId)).toBeUndefined();
      expect([...groups.keys()]).toEqual([]);
    }
  });

  it("gives a child nothing unless the view is admin", async () => {
    const presence = await h.inScope(world.scope, (tx) => run(tx, [world.childId], "presence"));
    expect([...presence.keys()]).toEqual([]);
    const admin = await h.inScope(world.scope, (tx) => run(tx, [world.childId], "admin"));
    expect(admin.get(world.childId)?.map((g) => g.name)).toEqual(["Altar Servers", "Choir"]);
  });
});
