import { GroupsError } from "@community-hub/groups";
import { withRequest } from "@community-hub/kernel";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";
import { beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ readSession: vi.fn() }));
const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));
const access = vi.hoisted(() => ({
  holdsPermission: vi.fn(),
  holdsAnyGrant: vi.fn(),
  isCommunityAdmin: vi.fn(),
}));
const groups = vi.hoisted(() => ({
  listGroupsPage: vi.fn(),
  readGroupDetail: vi.fn(),
  createGroup: vi.fn(),
  updateGroup: vi.fn(),
  archiveGroup: vi.fn(),
  restoreGroup: vi.fn(),
  addMembers: vi.fn(),
  removeMember: vi.fn(),
  setMemberRole: vi.fn(),
  exportRosterCsv: vi.fn(),
}));
const entitlements = vi.hoisted(() => ({ readSnapshot: vi.fn() }));
const billing = vi.hoisted(() => ({ assertWritable: vi.fn() }));
const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(async () => undefined),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, readSession: identity.readSession };
});
vi.mock("@community-hub/tenancy", () => tenancy);
vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return {
    ...actual,
    holdsPermission: access.holdsPermission,
    holdsAnyGrant: access.holdsAnyGrant,
    isCommunityAdmin: access.isCommunityAdmin,
  };
});
vi.mock("@community-hub/groups", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/groups")>("@community-hub/groups");
  return { ...actual, ...groups };
});
vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});
vi.mock("@community-hub/entitlements", () => ({ readSnapshot: entitlements.readSnapshot }));
vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import { GROUP_COLOURS as CONTRACT_COLOURS } from "@community-hub/contracts/groups";
import { GROUP_COLOURS as MODULE_COLOURS } from "@community-hub/groups";
import { groupsRoutes, type GroupsDeps } from "./groups-routes.js";
import type { RouteContext } from "./gate.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000011";
const GROUP_ID = "00000000-0000-4000-8000-000000000020";
const PERSON_ID = "00000000-0000-4000-8000-000000000099";
const TOKEN = "session-token-abc";
const FIXED_NOW = new Date("2026-12-07T01:00:00.000Z");
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  "key/mrk-test",
].join(":");

function snapshot(keys: string[]): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: FIXED_NOW,
    planEntitlements: keys.map((key) => ({ key, limit: null })),
    addOnEntitlements: [],
    allocations: keys,
    toggles: [],
    overrides: [],
    flags: [],
  };
}

const record = {
  id: GROUP_ID,
  name: "Parish Choir",
  nameKey: "parish choir",
  description: null,
  kind: "group" as const,
  status: "active" as const,
  category: null,
  colour: "blue" as const,
  meetingDay: null,
  meetingTime: null,
  createdAt: FIXED_NOW,
  updatedAt: FIXED_NOW,
};

// Each route, its billing mark, the body that reaches the handler, and the permissions the spec's
// table asks for, in the order they are looked up.
const TABLE: Array<{
  pattern: string;
  billing: "read" | "write";
  body: Record<string, unknown>;
  permissions: string[];
}> = [
  { pattern: "/v1/groups/list", billing: "read", body: {}, permissions: ["people.view"] },
  {
    pattern: "/v1/groups/read",
    billing: "read",
    body: { groupId: GROUP_ID },
    permissions: ["people.view"],
  },
  {
    pattern: "/v1/groups/members/list",
    billing: "read",
    body: { groupId: GROUP_ID },
    permissions: ["people.view"],
  },
  {
    pattern: "/v1/groups/export",
    billing: "read",
    body: { groupId: GROUP_ID },
    permissions: ["groups.export", "people.view"],
  },
  {
    pattern: "/v1/groups/create",
    billing: "write",
    body: { name: "Parish Choir", kind: "group" },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/update",
    billing: "write",
    body: { groupId: GROUP_ID, updatedAt: FIXED_NOW.toISOString(), description: "x" },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/archive",
    billing: "write",
    body: { groupId: GROUP_ID },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/restore",
    billing: "write",
    body: { groupId: GROUP_ID },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/members/add",
    billing: "write",
    body: { groupId: GROUP_ID, personIds: [PERSON_ID] },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/members/remove",
    billing: "write",
    body: { groupId: GROUP_ID, personId: PERSON_ID },
    permissions: ["groups.manage", "people.view"],
  },
  {
    pattern: "/v1/groups/members/role",
    billing: "write",
    body: { groupId: GROUP_ID, personId: PERSON_ID, role: "leader" },
    permissions: ["groups.manage", "people.view"],
  },
];

describe("group routes", () => {
  function makeDeps(): GroupsDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as GroupsDeps["kms"],
      keyArn: KEY_ARN,
      now: () => FIXED_NOW,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
    };
  }

  async function call(
    pattern: string,
    body: Record<string, unknown>,
    options: { authorization?: string; hostname?: string } = {},
  ): Promise<Response> {
    const found = groupsRoutes(makeDeps()).find((item) => item.pattern === pattern);
    if (found === undefined) {
      throw new Error(`Route not found: ${pattern}`);
    }
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    const authorization = options.authorization ?? `Bearer ${TOKEN}`;
    if (authorization !== "") {
      headers.set("authorization", authorization);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ communitySlug: "parish", ...body }),
    });
    const context: RouteContext = { billing: found.billing, pattern: found.pattern };
    return withRequest({ requestId: REQUEST_ID }, async () => found.handle(request, context));
  }

  beforeEach(() => {
    for (const mock of [
      identity.readSession,
      tenancy.findCommunityBySlug,
      access.holdsPermission,
      access.holdsAnyGrant,
      access.isCommunityAdmin,
      entitlements.readSnapshot,
      billing.assertWritable,
      db.withAppTransaction,
      db.appendAuditEvent,
      ...Object.values(groups),
    ]) {
      mock.mockReset();
    }
    identity.readSession.mockResolvedValue({ userId: USER });
    tenancy.findCommunityBySlug.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "parish",
      region: "au",
    });
    entitlements.readSnapshot.mockResolvedValue(snapshot(["people.directory", "groups.basic"]));
    db.withAppTransaction.mockImplementation(
      async (_sql: unknown, _scope: unknown, run: (tx: unknown) => Promise<unknown>) => run({}),
    );
    access.holdsPermission.mockResolvedValue(true);
    access.holdsAnyGrant.mockResolvedValue(true);
    // Not a Community Admin unless a test says so: holding every permission does not make one.
    access.isCommunityAdmin.mockResolvedValue(false);
    billing.assertWritable.mockResolvedValue("ok");
    groups.listGroupsPage.mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 25,
      total: 0,
      counts: { totalGroups: 0, activeGroups: 0, archivedGroups: 0, totalMembers: 0 },
      categories: [],
    });
    groups.readGroupDetail.mockResolvedValue({ group: { ...record, location: null }, members: [] });
    groups.createGroup.mockResolvedValue(record);
    groups.updateGroup.mockResolvedValue(record);
    groups.archiveGroup.mockResolvedValue({ ...record, status: "archived" });
    groups.restoreGroup.mockResolvedValue(record);
    groups.addMembers.mockResolvedValue([{ personId: PERSON_ID }]);
    groups.removeMember.mockResolvedValue(true);
    groups.setMemberRole.mockResolvedValue(undefined);
    groups.exportRosterCsv.mockResolvedValue("given_name\n");
  });

  it("registers the eleven group routes with the billing mark of each", () => {
    const routes = groupsRoutes(makeDeps());
    expect(
      routes.map((route) => [route.pattern, route.billing, route.surface, route.method]),
    ).toEqual(
      expect.arrayContaining(TABLE.map((row) => [row.pattern, row.billing, "tenant", "POST"])),
    );
    expect(routes).toHaveLength(TABLE.length);
  });

  it("looks up the permissions of the spec's table, in order, on every route", async () => {
    for (const row of TABLE) {
      access.holdsPermission.mockClear();
      const res = await call(row.pattern, row.body);
      expect(res.status, row.pattern).toBeLessThan(300);
      expect(
        access.holdsPermission.mock.calls.map((args) => args[2]),
        row.pattern,
      ).toEqual(row.permissions);
    }
  });

  it("answers an empty no-store 403, and audits it, when a permission is missing", async () => {
    for (const row of TABLE) {
      for (let missing = 0; missing < row.permissions.length; missing += 1) {
        db.appendAuditEvent.mockClear();
        access.holdsPermission.mockReset();
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _user: string, key: string) => key !== row.permissions[missing],
        );
        const res = await call(row.pattern, row.body);
        expect(res.status, `${row.pattern} without ${row.permissions[missing]}`).toBe(403);
        expect(await res.text()).toBe("");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
      }
    }
    expect(groups.createGroup).not.toHaveBeenCalled();
    expect(groups.addMembers).not.toHaveBeenCalled();
  });

  it("checks the entitlement first: without groups.basic no permission is looked up", async () => {
    entitlements.readSnapshot.mockResolvedValue(snapshot(["people.directory"]));
    for (const row of TABLE) {
      const res = await call(row.pattern, row.body);
      expect(res.status, row.pattern).toBe(403);
      expect(await res.text()).toBe("");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(access.holdsPermission).not.toHaveBeenCalled();
    expect(db.withAppTransaction).not.toHaveBeenCalled();
  });

  it("answers 404 on another host, 401 without a session, 403 for an unknown community and 400 for a bad body", async () => {
    for (const row of TABLE) {
      expect((await call(row.pattern, row.body, { hostname: "auth.au.example.test" })).status).toBe(
        404,
      );
      expect((await call(row.pattern, row.body, { authorization: "" })).status).toBe(401);
      identity.readSession.mockResolvedValueOnce(null);
      expect((await call(row.pattern, row.body)).status).toBe(401);
      tenancy.findCommunityBySlug.mockResolvedValueOnce(null);
      expect((await call(row.pattern, row.body)).status).toBe(403);
      expect((await call(row.pattern, { ...row.body, childView: "admin" })).status).toBe(400);
      expect((await call(row.pattern, { ...row.body, includeRestricted: true })).status).toBe(400);
    }
    expect((await call("/v1/groups/read", { groupId: "not-a-uuid" })).status).toBe(400);
    expect(
      (await call("/v1/groups/members/add", { groupId: GROUP_ID, personIds: [] })).status,
    ).toBe(400);
  });

  it("takes the view of children from the caller's community_admin role and never from the body", async () => {
    await call("/v1/groups/list", {});
    expect(groups.listGroupsPage.mock.calls[0]?.[3]).toMatchObject({ childView: "presence" });
    access.isCommunityAdmin.mockResolvedValue(true);
    await call("/v1/groups/list", {});
    expect(groups.listGroupsPage.mock.calls[1]?.[3]).toMatchObject({ childView: "admin" });

    access.isCommunityAdmin.mockResolvedValue(false);
    // Every permission is held (people.restricted.read included), and the view is still "presence".
    for (const pattern of ["/v1/groups/read", "/v1/groups/members/list", "/v1/groups/export"]) {
      await call(pattern, { groupId: GROUP_ID });
    }
    expect(groups.readGroupDetail.mock.calls.map((args) => args[3].childView)).toEqual([
      "presence",
      "presence",
    ]);
    expect(groups.exportRosterCsv.mock.calls[0]?.[3]).toMatchObject({ childView: "presence" });

    await call("/v1/groups/members/remove", { groupId: GROUP_ID, personId: PERSON_ID });
    expect(groups.removeMember.mock.calls[0]?.[1]).toMatchObject({ childView: "presence" });
    access.isCommunityAdmin.mockResolvedValue(true);
    await call("/v1/groups/members/remove", { groupId: GROUP_ID, personId: PERSON_ID });
    expect(groups.removeMember.mock.calls[1]?.[1]).toMatchObject({ childView: "admin" });
  });

  it("adds members with the child view of the caller's role, and group create always with presence", async () => {
    access.isCommunityAdmin.mockResolvedValue(false);
    await call("/v1/groups/members/add", { groupId: GROUP_ID, personIds: [PERSON_ID] });
    expect(groups.addMembers.mock.calls[0]?.[1]).toMatchObject({ childView: "presence" });
    access.isCommunityAdmin.mockResolvedValue(true);
    await call("/v1/groups/members/add", { groupId: GROUP_ID, personIds: [PERSON_ID] });
    expect(groups.addMembers.mock.calls[1]?.[1]).toMatchObject({ childView: "admin" });

    // Pin 49 at the route: a Community Admin's create still adds its members with presence.
    await call("/v1/groups/create", {
      name: "Parish Choir",
      kind: "group",
      memberIds: [PERSON_ID],
    });
    expect(groups.addMembers.mock.calls[2]?.[1]).toMatchObject({ childView: "presence" });
  });

  it("answers each module refusal by its code, with a body only on a 409", async () => {
    const cases: Array<[GroupsError["code"], number, string | null]> = [
      ["duplicate_name", 409, "duplicate_name"],
      ["group_archived", 409, "group_archived"],
      ["stale", 409, "stale"],
      ["already_member", 409, "already_member"],
      ["person_not_found", 404, null],
      ["group_not_found", 404, null],
      ["invalid_input", 400, null],
    ];
    for (const [code, status, bodyCode] of cases) {
      groups.updateGroup.mockRejectedValueOnce(new GroupsError(code));
      const res = await call("/v1/groups/update", {
        groupId: GROUP_ID,
        updatedAt: FIXED_NOW.toISOString(),
        description: "x",
      });
      expect(res.status, code).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      expect(text, code).toBe(bodyCode === null ? "" : JSON.stringify({ code: bodyCode }));
    }
  });

  it("lets any other failure out of the route, so the gate answers an empty 500", async () => {
    groups.listGroupsPage.mockRejectedValueOnce(new Error("select * from app.groups"));
    await expect(call("/v1/groups/list", {})).rejects.toThrow();
  });

  it("answers a remove of a person who is no member as an empty 404", async () => {
    groups.removeMember.mockResolvedValueOnce(false);
    const res = await call("/v1/groups/members/remove", {
      groupId: GROUP_ID,
      personId: PERSON_ID,
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });

  it("creates a group first and then adds its members through the batch, in the same transaction", async () => {
    const res = await call("/v1/groups/create", {
      name: "Parish Choir",
      kind: "group",
      memberIds: [PERSON_ID],
    });
    expect(res.status).toBe(201);
    expect(groups.addMembers.mock.calls[0]?.[0]).toBe(groups.createGroup.mock.calls[0]?.[0]);
    expect(groups.createGroup.mock.calls[0]?.[1]).not.toHaveProperty("memberIds");
    expect(groups.addMembers.mock.calls[0]?.[1]).toMatchObject({
      groupId: GROUP_ID,
      personIds: [PERSON_ID],
      actorUserId: USER,
    });
    const created = (await res.json()) as { group: Record<string, unknown> };
    expect(Object.keys(created.group)).not.toContain("nameKey");
    expect(Object.keys(created.group)).not.toContain("location");
  });

  it("serves the export as a CSV attachment named without the group", async () => {
    const res = await call("/v1/groups/export", { groupId: GROUP_ID });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="group-members.csv"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("given_name\n");
  });

  it("offers the same ten colours as the groups module", () => {
    expect([...CONTRACT_COLOURS]).toEqual([...MODULE_COLOURS]);
  });
});
