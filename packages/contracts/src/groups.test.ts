import { describe, expect, it } from "vitest";

import {
  addGroupMembersBody,
  createGroupBody,
  exportGroupBody,
  GROUP_COLOURS,
  groupMember,
  listGroupMembersBody,
  listGroupsBody,
  listGroupsResponse,
  MAX_GROUP_MEMBERS_PER_REQUEST,
  personGroupsBody,
  personGroupsResponse,
  readGroupBody,
  readGroupResponse,
  removeGroupMemberBody,
  setGroupMemberRoleBody,
  updateGroupBody,
} from "./groups.js";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const PERSON_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_ID = "00000000-0000-4000-8000-000000000003";

function uuids(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  );
}

describe("group contract request bodies", () => {
  it("parses a valid body for every route", () => {
    const slug = { communitySlug: "parish-au" };
    expect(listGroupsBody.safeParse(slug).success).toBe(true);
    expect(
      listGroupsBody.safeParse({
        ...slug,
        search: "choir",
        category: "Music",
        status: "all",
        page: 2,
      }).success,
    ).toBe(true);
    expect(readGroupBody.safeParse({ ...slug, groupId: GROUP_ID }).success).toBe(true);
    expect(listGroupMembersBody.safeParse({ ...slug, groupId: GROUP_ID }).success).toBe(true);
    expect(exportGroupBody.safeParse({ ...slug, groupId: GROUP_ID }).success).toBe(true);
    expect(
      createGroupBody.safeParse({
        ...slug,
        name: "Parish Choir",
        kind: "ministry",
        description: null,
        category: "Music",
        colour: "teal",
        location: "Hall",
        meetingDay: 3,
        meetingTime: "19:30",
        memberIds: [PERSON_ID],
      }).success,
    ).toBe(true);
    expect(
      updateGroupBody.safeParse({
        ...slug,
        groupId: GROUP_ID,
        updatedAt: "2026-12-07T01:02:03.000Z",
        name: "Choir",
        location: null,
      }).success,
    ).toBe(true);
    expect(
      addGroupMembersBody.safeParse({ ...slug, groupId: GROUP_ID, personIds: [PERSON_ID] }).success,
    ).toBe(true);
    expect(
      removeGroupMemberBody.safeParse({ ...slug, groupId: GROUP_ID, personId: PERSON_ID }).success,
    ).toBe(true);
    expect(
      setGroupMemberRoleBody.safeParse({
        ...slug,
        groupId: GROUP_ID,
        personId: PERSON_ID,
        role: "leader",
      }).success,
    ).toBe(true);
    expect(personGroupsBody.safeParse({ ...slug, personId: PERSON_ID }).success).toBe(true);
  });

  it("pin 23: refuses a childView, includeRestricted or any unknown field on every body", () => {
    const slug = { communitySlug: "parish-au" };
    const bodies: Array<[string, { safeParse(data: unknown): { success: boolean } }, object]> = [
      ["list", listGroupsBody, slug],
      ["read", readGroupBody, { ...slug, groupId: GROUP_ID }],
      ["members/list", listGroupMembersBody, { ...slug, groupId: GROUP_ID }],
      ["export", exportGroupBody, { ...slug, groupId: GROUP_ID }],
      ["create", createGroupBody, { ...slug, name: "Choir", kind: "group" }],
      [
        "update",
        updateGroupBody,
        { ...slug, groupId: GROUP_ID, updatedAt: "2026-12-07T01:02:03.000Z" },
      ],
      ["members/add", addGroupMembersBody, { ...slug, groupId: GROUP_ID, personIds: [PERSON_ID] }],
      [
        "members/remove",
        removeGroupMemberBody,
        { ...slug, groupId: GROUP_ID, personId: PERSON_ID },
      ],
      [
        "members/role",
        setGroupMemberRoleBody,
        { ...slug, groupId: GROUP_ID, personId: PERSON_ID, role: "member" },
      ],
      ["people/groups", personGroupsBody, { ...slug, personId: PERSON_ID }],
    ];
    for (const [label, schema, valid] of bodies) {
      expect(schema.safeParse(valid).success, `${label} accepts its own fields`).toBe(true);
      for (const extra of [
        { childView: "admin" },
        { includeRestricted: true },
        { organisationId: GROUP_ID },
      ]) {
        expect(
          schema.safeParse({ ...valid, ...extra }).success,
          `${label} refuses ${Object.keys(extra)[0]}`,
        ).toBe(false);
      }
    }
  });

  it("checks field limits", () => {
    const base = { communitySlug: "parish-au", name: "Choir", kind: "group" as const };
    expect(createGroupBody.safeParse({ ...base, name: "   " }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, name: "x".repeat(121) }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, kind: "team" }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, category: "x".repeat(61) }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, category: "" }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, colour: "magenta" }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, location: "x".repeat(201) }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, description: "x".repeat(2001) }).success).toBe(
      false,
    );
    expect(createGroupBody.safeParse({ ...base, meetingDay: 0 }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, meetingDay: 8 }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, meetingTime: "24:00" }).success).toBe(false);
    expect(createGroupBody.safeParse({ ...base, meetingTime: "7:30" }).success).toBe(false);
    for (const colour of GROUP_COLOURS) {
      expect(createGroupBody.safeParse({ ...base, colour }).success).toBe(true);
    }
    expect(listGroupsBody.safeParse({ communitySlug: "p", status: "deleted" }).success).toBe(false);
    expect(listGroupsBody.safeParse({ communitySlug: "p", page: 0 }).success).toBe(false);
    expect(
      updateGroupBody.safeParse({ communitySlug: "p", groupId: GROUP_ID, updatedAt: "yesterday" })
        .success,
    ).toBe(false);
  });

  it("takes 1 to 50 unique person ids on add and on create", () => {
    const base = { communitySlug: "parish-au", groupId: GROUP_ID };
    expect(MAX_GROUP_MEMBERS_PER_REQUEST).toBe(50);
    expect(addGroupMembersBody.safeParse({ ...base, personIds: uuids(50) }).success).toBe(true);
    expect(addGroupMembersBody.safeParse({ ...base, personIds: uuids(51) }).success).toBe(false);
    expect(addGroupMembersBody.safeParse({ ...base, personIds: [] }).success).toBe(false);
    expect(
      addGroupMembersBody.safeParse({ ...base, personIds: [PERSON_ID, PERSON_ID] }).success,
    ).toBe(false);
    expect(
      addGroupMembersBody.safeParse({ ...base, personIds: [PERSON_ID, OTHER_ID] }).success,
    ).toBe(true);
    expect(
      createGroupBody.safeParse({
        communitySlug: "p",
        name: "Choir",
        kind: "group",
        memberIds: uuids(51),
      }).success,
    ).toBe(false);
    expect(
      createGroupBody.safeParse({
        communitySlug: "p",
        name: "Choir",
        kind: "group",
        memberIds: [PERSON_ID, PERSON_ID],
      }).success,
    ).toBe(false);
  });
});

describe("group contract responses", () => {
  const summary = {
    id: GROUP_ID,
    name: "Parish Choir",
    description: null,
    kind: "group" as const,
    status: "active" as const,
    category: "Music",
    colour: "teal" as const,
    meetingDay: 3,
    meetingTime: "19:30",
    createdAt: "2026-12-07T01:02:03.000Z",
    updatedAt: "2026-12-07T01:02:03.000Z",
  };

  it("parses a list answer and refuses a field it does not name", () => {
    const answer = {
      items: [
        {
          ...summary,
          memberCount: 2,
          leaders: [{ personId: PERSON_ID, givenName: "Aurelia", familyName: "Marchetti" }],
        },
      ],
      page: 1,
      pageSize: 25,
      total: 1,
      counts: { totalGroups: 1, activeGroups: 1, archivedGroups: 0, totalMembers: 2 },
      categories: ["Music"],
    };
    expect(listGroupsResponse.safeParse(answer).success).toBe(true);
    const withLocation = {
      ...answer,
      items: [{ ...answer.items[0], location: "Hall" }],
    };
    expect(listGroupsResponse.safeParse(withLocation).success).toBe(false);
  });

  it("a read answer carries the location, and a child member is an id and a label only", () => {
    expect(
      readGroupResponse.safeParse({
        group: { ...summary, memberCount: 0, leaders: [], location: null },
      }).success,
    ).toBe(true);
    expect(
      groupMember.safeParse({ kind: "child", personId: PERSON_ID, label: "Child 1" }).success,
    ).toBe(true);
    for (const extra of [
      { givenName: "Zephyrine" },
      { role: "member" },
      { addedAt: "2026-12-07T01:02:03.000Z" },
      { email: null },
    ]) {
      expect(
        groupMember.safeParse({ kind: "child", personId: PERSON_ID, label: "Child 1", ...extra })
          .success,
      ).toBe(false);
    }
    expect(
      groupMember.safeParse({
        kind: "adult",
        personId: PERSON_ID,
        givenName: "Aurelia",
        familyName: "Marchetti",
        email: null,
        phone: null,
        role: "leader",
        addedAt: "2026-12-07T01:02:03.000Z",
      }).success,
    ).toBe(true);
  });

  it("a contact's group has no role for a child", () => {
    expect(
      personGroupsResponse.safeParse({
        groups: [{ id: GROUP_ID, name: "Parish Choir", colour: "teal" }],
      }).success,
    ).toBe(true);
    expect(
      personGroupsResponse.safeParse({
        groups: [{ id: GROUP_ID, name: "Parish Choir", colour: "teal", role: "leader" }],
      }).success,
    ).toBe(true);
    expect(
      personGroupsResponse.safeParse({
        groups: [{ id: GROUP_ID, name: "Parish Choir", colour: "teal", location: "Hall" }],
      }).success,
    ).toBe(false);
  });
});
