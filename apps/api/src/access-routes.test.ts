import util from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BillingReadOnly } from "@community-hub/billing";
import {
  CAPABILITIES_ALLOW_LIST,
  listUsersResponse,
  type CapabilitiesResponse,
} from "@community-hub/contracts/access";
import { withRequest } from "@community-hub/kernel";
import { bundle } from "@community-hub/policy";

const identity = vi.hoisted(() => ({
  consumeFreshFactor: vi.fn(),
  lastSignIns: vi.fn(),
  readSession: vi.fn(),
  readSessionFreshness: vi.fn(),
  readSetupCodeStatus: vi.fn(),
  readUserProfiles: vi.fn(),
}));

const people = vi.hoisted(() => ({
  readLinkedContacts: vi.fn(),
}));

const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));

const access = vi.hoisted(() => {
  class AccessError extends Error {
    readonly code: string;
    constructor(code: string) {
      super(code);
      this.name = "AccessError";
      this.code = code;
    }
  }
  return {
    AccessError,
    grantRole: vi.fn(),
    revokeRole: vi.fn(),
    createCustomRole: vi.fn(),
    updateCustomRole: vi.fn(),
    deleteCustomRole: vi.fn(),
    linkUser: vi.fn(),
    unlinkUser: vi.fn(),
    setMemberStatus: vi.fn(),
    authoriseMemberRemoval: vi.fn(),
    removeMember: vi.fn(),
    holdsAnyGrant: vi.fn(),
    holdsPermission: vi.fn(),
    isCommunityAdmin: vi.fn(),
  };
});

const entitlementGuard = vi.hoisted(() => ({
  checkEntitlement: vi.fn(),
}));

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(async () => undefined),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return {
    ...actual,
    consumeFreshFactor: identity.consumeFreshFactor,
    lastSignIns: identity.lastSignIns,
    readSession: identity.readSession,
    readSessionFreshness: identity.readSessionFreshness,
    readSetupCodeStatus: identity.readSetupCodeStatus,
    readUserProfiles: identity.readUserProfiles,
  };
});

vi.mock("@community-hub/people", () => ({
  readLinkedContacts: people.readLinkedContacts,
}));

vi.mock("@community-hub/tenancy", () => tenancy);

vi.mock("@community-hub/access", () => ({
  AccessError: access.AccessError,
  grantRole: access.grantRole,
  revokeRole: access.revokeRole,
  createCustomRole: access.createCustomRole,
  updateCustomRole: access.updateCustomRole,
  deleteCustomRole: access.deleteCustomRole,
  linkUser: access.linkUser,
  unlinkUser: access.unlinkUser,
  setMemberStatus: access.setMemberStatus,
  authoriseMemberRemoval: access.authoriseMemberRemoval,
  removeMember: access.removeMember,
  holdsAnyGrant: access.holdsAnyGrant,
  holdsPermission: access.holdsPermission,
  isCommunityAdmin: access.isCommunityAdmin,
  readAppOnlyMembers: () => Promise.resolve(new Set<string>()),
}));

const entitlementReads = vi.hoisted(() => ({ hasPlan: vi.fn() }));

vi.mock("@community-hub/entitlements", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/entitlements")>(
    "@community-hub/entitlements",
  );
  return { ...actual, hasPlan: entitlementReads.hasPlan };
});

vi.mock("./entitlement-guard.js", async () => {
  const actual =
    await vi.importActual<typeof import("./entitlement-guard.js")>("./entitlement-guard.js");
  return {
    ...actual,
    checkEntitlement: entitlementGuard.checkEntitlement,
  };
});

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});

vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import { accessRoutes, sortUsers, type AccessDeps } from "./access-routes.js";

const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const TOKEN = "secret-access-token";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000011";
const ORG_GRANT = "00000000-0000-4000-8000-000000000020";
const COMMUNITY_GRANT = "00000000-0000-4000-8000-000000000021";
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

let grantsVisible = true;
let directoryMode: "owner" | "billing" = "owner";
let customRoles: {
  custom_role_id: string;
  key: string;
  name?: string | null;
  description?: string | null;
}[] = [];
let customRolePermissions: { custom_role_id: string; permission: string }[] = [];
let userLinks: { user_id: string; person_id: string }[] = [];
let customOrgGrants: { grant_id: string; user_id: string; role_key: string }[] | undefined;
let customCommunityGrants:
  | {
      grant_id: string;
      user_id: string;
      role_key: string | null;
      custom_role_id: string | null;
      custom_role_key: string | null;
    }[]
  | undefined;
let customMembers: { user_id: string }[] | undefined;
let customMemberStatuses: { user_id: string; status: string }[] | undefined;
let invitationOnlyMember: string | undefined;

function fakeTx(strings: TemplateStringsArray): unknown[] {
  const text = strings.join(" ");
  if (text.includes("from app.custom_roles")) {
    return customRoles.map((role) => ({ name: null, description: null, ...role }));
  }
  if (text.includes("from app.custom_role_permissions")) {
    return customRolePermissions;
  }
  if (text.includes("from app.user_links")) {
    return userLinks;
  }
  if (text.includes("app.organisation_members") && text.includes("status")) {
    if (customMemberStatuses !== undefined) {
      return customMemberStatuses;
    }
    if (customMembers !== undefined) {
      return customMembers.map((m) => ({ user_id: m.user_id, status: "active" }));
    }
    if (customOrgGrants !== undefined || customCommunityGrants !== undefined) {
      const ids = new Set<string>();
      for (const g of customOrgGrants ?? []) ids.add(g.user_id);
      for (const g of customCommunityGrants ?? []) ids.add(g.user_id);
      for (const l of userLinks) ids.add(l.user_id);
      if (invitationOnlyMember !== undefined) {
        ids.add(invitationOnlyMember);
      }
      return Array.from(ids).map((userId) => ({ user_id: userId, status: "active" }));
    }
    return [{ user_id: USER, status: "active" }];
  }
  if (customMembers !== undefined && text.includes("app.organisation_members")) {
    if (!text.includes("community_id")) {
      return [...customMembers, { user_id: "00000000-0000-4000-8000-000000000060" }];
    }
    return customMembers;
  }
  if (text.includes("app.organisation_members")) {
    if (customOrgGrants !== undefined || customCommunityGrants !== undefined) {
      const ids = new Set<string>();
      for (const g of customOrgGrants ?? []) ids.add(g.user_id);
      for (const g of customCommunityGrants ?? []) ids.add(g.user_id);
      for (const l of userLinks) ids.add(l.user_id);
      if (invitationOnlyMember !== undefined) {
        ids.add(invitationOnlyMember);
      }
      return Array.from(ids).map((userId) => ({ user_id: userId }));
    }
    return [{ user_id: USER }];
  }
  if (customOrgGrants !== undefined && text.includes("app.organisation_role_grants")) {
    return customOrgGrants;
  }
  if (customCommunityGrants !== undefined && text.includes("app.community_role_grants")) {
    return customCommunityGrants;
  }
  if (!grantsVisible || directoryMode === "billing") {
    if (directoryMode === "billing" && text.includes("app.organisation_role_grants")) {
      return [{ grant_id: ORG_GRANT, user_id: USER, role_key: "org_billing" }];
    }
    return [];
  }
  if (text.includes("app.organisation_role_grants")) {
    return [{ grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" }];
  }
  if (text.includes("app.community_role_grants")) {
    return [
      {
        grant_id: COMMUNITY_GRANT,
        user_id: USER,
        role_key: "community_admin",
        custom_role_id: null,
        custom_role_key: null,
      },
    ];
  }
  return [];
}

function deps(log: AccessDeps["log"] = () => undefined): AccessDeps {
  return {
    checkout: (_role, run) => run({} as never),
    kms: {} as AccessDeps["kms"],
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-example",
    now: () => new Date("2026-10-11T00:00:00.000Z"),
    apiHostname: API_HOSTNAME,
    log,
    guardLog: () => undefined,
  };
}

function request(path: string, hostname: string, body: unknown, authorization?: string): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": hostname,
  });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function route(path: string, bound: AccessDeps = deps()) {
  const found = accessRoutes(bound).find((item) => item.pattern === path);
  if (found === undefined) {
    throw new Error(`missing ${path}`);
  }
  return {
    ...found,
    handle: (request: Request, context = { billing: found.billing, pattern: found.pattern }) =>
      found.handle(request, context),
  };
}

describe("access routes", () => {
  beforeEach(() => {
    grantsVisible = true;
    directoryMode = "owner";
    identity.readSession.mockReset();
    tenancy.findCommunityBySlug.mockReset();
    access.createCustomRole.mockReset();
    access.updateCustomRole.mockReset();
    access.deleteCustomRole.mockReset();
    tenancy.isCommunitySuspended.mockReset();
    access.grantRole.mockReset();
    access.linkUser.mockReset();
    access.unlinkUser.mockReset();
    access.setMemberStatus.mockReset();
    access.authoriseMemberRemoval.mockReset();
    access.removeMember.mockReset();
    identity.consumeFreshFactor.mockReset();
    identity.readSessionFreshness.mockReset();
    access.holdsAnyGrant.mockReset();
    access.holdsAnyGrant.mockResolvedValue(true);
    access.holdsPermission.mockReset();
    access.holdsPermission.mockResolvedValue(true);
    access.isCommunityAdmin.mockReset();
    access.isCommunityAdmin.mockResolvedValue(false);
    entitlementGuard.checkEntitlement.mockReset();
    entitlementGuard.checkEntitlement.mockResolvedValue(true);
    billing.assertWritable.mockReset();
    billing.assertWritable.mockResolvedValue("ok");
    entitlementReads.hasPlan.mockReset();
    entitlementReads.hasPlan.mockResolvedValue(true);
    db.withAppTransaction.mockReset();
    db.appendAuditEvent.mockReset();
    db.withAppTransaction.mockImplementation(
      async (_sql: unknown, _scope: unknown, fn: (tx: typeof fakeTx) => Promise<unknown>) =>
        fn(fakeTx),
    );
    identity.readSession.mockResolvedValue({ userId: USER });
    tenancy.findCommunityBySlug.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "parish",
      region: "au",
    });
    customRoles = [];
    customRolePermissions = [];
    userLinks = [];
    customOrgGrants = undefined;
    customCommunityGrants = undefined;
    customMembers = undefined;
    customMemberStatuses = undefined;
    invitationOnlyMember = undefined;
    people.readLinkedContacts.mockReset();
    identity.lastSignIns.mockReset();
    identity.readSetupCodeStatus.mockReset();
    identity.readUserProfiles.mockReset();
    people.readLinkedContacts.mockResolvedValue(new Map());
    identity.lastSignIns.mockResolvedValue(new Map());
    identity.readSetupCodeStatus.mockResolvedValue([]);
    identity.readUserProfiles.mockResolvedValue(new Map());
  });

  it("registers seventeen tenant posts", () => {
    const routes = accessRoutes(deps());
    expect(routes.map((item) => `${item.method} ${item.pattern}`)).toEqual([
      "POST /v1/access/grants/list",
      "POST /v1/access/communities/list",
      "POST /v1/access/users/list",
      "POST /v1/access/capabilities",
      "POST /v1/access/grants",
      "POST /v1/access/grants/revoke",
      "POST /v1/access/custom-roles",
      "POST /v1/access/custom-roles/update",
      "POST /v1/access/custom-roles/delete",
      "POST /v1/access/user-links",
      "POST /v1/access/user-links/delete",
      "POST /v1/access/second-factor/reset",
      "POST /v1/access/users/setup-code",
      "POST /v1/access/members/app-status",
      "POST /v1/access/members/deactivate",
      "POST /v1/access/members/reactivate",
      "POST /v1/access/members/remove",
      "POST /v1/access/members/app-passkey/reset",
    ]);
    expect(routes.every((item) => item.surface === "tenant")).toBe(true);
  });

  it("returns 401 when the token is missing or unknown", async () => {
    identity.readSession.mockClear();
    const missing = await route("/v1/access/grants/list").handle(
      request("/v1/access/grants/list", API_HOSTNAME, { communitySlug: "parish" }),
    );
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe("");
    expect(identity.readSession).not.toHaveBeenCalled();

    identity.readSession.mockResolvedValue(null);
    const unknown = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe("");
  });

  it("returns 400 for an extra key and does not grant an organisation id", async () => {
    const extra = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish", extra: true },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(extra.status).toBe(400);
    expect(await extra.text()).toBe("");

    access.grantRole.mockClear();
    db.withAppTransaction.mockClear();
    const planted = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          userId: USER,
          roleKey: "staff",
          organisationId: "00000000-0000-4000-8000-000000000001",
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(planted.status).toBe(400);
    expect(await planted.text()).toBe("");
    expect(access.grantRole).not.toHaveBeenCalled();
    expect(db.withAppTransaction).not.toHaveBeenCalled();
  });

  it("lists the owner grant on the api hostname and hides it on the auth hostname", async () => {
    const entries: unknown[] = [];
    const bound = deps((message, fields) => {
      entries.push({ message, fields });
    });
    const listed = await route("/v1/access/grants/list", bound).handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      grants: { grantId: string; roleKey: string | null }[];
      permissions: string[];
    };
    expect(body.permissions).toEqual([
      "access.users.view",
      "access.users.manage",
      "access.roles.view",
      "access.roles.manage",
      "people.view",
      "people.manage",
      "people.restricted.read",
      "entitlements.view",
      "entitlements.manage",
      "service_times.manage",
      "people.delete",
      "bulletins.manage",
      "groups.manage",
      "groups.export",
      "notices.manage",
      "notices.approve",
      "events.manage",
      "giving.view",
      "giving.manage",
      "giving.refund",
      "giving.export",
      "giving.settings",
      "forms.manage",
      "enquiries.view",
      "enquiries.export",
      "settings.manage",
      "certifications.manage",
      "broadcasts.send",
      "records.manage",
      "volunteers.manage",
      "membership.manage",
      "commerce.manage",
      "people.pastoral_notes",
      "website.manage",
      "website.edit",
    ]);
    expect(body.grants).toEqual([
      {
        grantId: ORG_GRANT,
        scope: "organisation",
        userId: USER,
        roleKey: "org_owner",
        customRoleId: null,
        customRoleKey: null,
      },
      {
        grantId: COMMUNITY_GRANT,
        scope: "community",
        userId: USER,
        roleKey: "community_admin",
        customRoleId: null,
        customRoleKey: null,
      },
    ]);

    identity.readSession.mockClear();
    const hidden = await route("/v1/access/grants/list", bound).handle(
      request(
        "/v1/access/grants/list",
        AUTH_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe("");
    expect(identity.readSession).not.toHaveBeenCalled();
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain("@");
    expect(logged).not.toContain(TOKEN);
  });

  it("rejects an unknown slug", async () => {
    tenancy.findCommunityBySlug.mockResolvedValue(null);
    const listed = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "missing" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(listed.status).toBe(403);
    expect(await listed.text()).toBe("");
  });

  it("answers an unknown slug and a community with no role the same way", async () => {
    tenancy.findCommunityBySlug.mockResolvedValue(null);
    const missing = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "missing" },
        `Bearer ${TOKEN}`,
      ),
    );
    tenancy.findCommunityBySlug.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "other",
      region: "au",
    });
    grantsVisible = false;
    const absent = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "other" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(absent.status).toBe(missing.status);
    expect(missing.status).toBe(403);
    expect(await absent.text()).toBe(await missing.text());
    expect(await missing.text()).toBe("");
  });

  it("refuses a link and an unlink when the caller cannot manage users", async () => {
    directoryMode = "billing";
    const linked = await route("/v1/access/user-links").handle(
      request(
        "/v1/access/user-links",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          userId: "00000000-0000-4000-8000-000000000030",
          personId: "00000000-0000-4000-8000-000000000031",
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(linked.status).toBe(403);
    expect(await linked.text()).toBe("");
    expect(access.linkUser).not.toHaveBeenCalled();
    const unlinked = await route("/v1/access/user-links/delete").handle(
      request(
        "/v1/access/user-links/delete",
        API_HOSTNAME,
        { communitySlug: "parish", userId: "00000000-0000-4000-8000-000000000030" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(unlinked.status).toBe(403);
    expect(await unlinked.text()).toBe("");
    expect(access.unlinkUser).not.toHaveBeenCalled();
  });

  it("creates a custom role with groups.export and returns 400 for an unknown permission key", async () => {
    const customRoleId = "00000000-0000-4000-8000-000000000088";
    access.createCustomRole.mockReset();
    access.createCustomRole.mockResolvedValueOnce({ customRoleId });

    const created = await route("/v1/access/custom-roles").handle(
      request(
        "/v1/access/custom-roles",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          key: "groups_exporter",
          name: "  Groups Exporter  ",
          description: "  Exports group rosters  ",
          permissions: ["groups.export"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({ customRoleId });
    expect(access.createCustomRole).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        key: "groups_exporter",
        name: "Groups Exporter",
        description: "Exports group rosters",
        permissions: ["groups.export"],
        actorUserId: USER,
      }),
    );

    access.createCustomRole.mockReset();
    access.createCustomRole.mockRejectedValueOnce(new access.AccessError("invalid_permission"));
    const unknown = await route("/v1/access/custom-roles").handle(
      request(
        "/v1/access/custom-roles",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          key: "unknown_perm",
          name: "Unknown Perm",
          description: "Unknown permission test",
          permissions: ["groups.unknown"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toBe("");
  });

  it("refuses create without name or description (400) and maps duplicate_name to 409 json", async () => {
    const missingName = await route("/v1/access/custom-roles").handle(
      request(
        "/v1/access/custom-roles",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          key: "no_name",
          description: "Has description only",
          permissions: ["groups.export"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(missingName.status).toBe(400);
    expect(access.createCustomRole).not.toHaveBeenCalled();

    const missingDesc = await route("/v1/access/custom-roles").handle(
      request(
        "/v1/access/custom-roles",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          key: "no_desc",
          name: "Has Name",
          permissions: ["groups.export"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(missingDesc.status).toBe(400);
    expect(access.createCustomRole).not.toHaveBeenCalled();

    access.createCustomRole.mockRejectedValueOnce(new access.AccessError("duplicate_name"));
    const dup = await route("/v1/access/custom-roles").handle(
      request(
        "/v1/access/custom-roles",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          key: "dup_name",
          name: "Leaders",
          description: "Duplicate name",
          permissions: ["groups.export"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "duplicate_name" });
  });

  it("updates a custom role, rejects extra body fields (400), and maps errors", async () => {
    const customRoleId = "00000000-0000-4000-8000-000000000089";
    access.updateCustomRole.mockResolvedValueOnce(undefined);

    const updated = await route("/v1/access/custom-roles/update").handle(
      request(
        "/v1/access/custom-roles/update",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          customRoleId,
          name: "  Choir Lead  ",
          description: "  Updated description  ",
          permissions: ["people.view"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({});
    expect(access.updateCustomRole).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customRoleId,
        name: "Choir Lead",
        description: "Updated description",
        permissions: ["people.view"],
        actorUserId: USER,
      }),
    );

    access.updateCustomRole.mockReset();
    const extra = await route("/v1/access/custom-roles/update").handle(
      request(
        "/v1/access/custom-roles/update",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          customRoleId,
          name: "Choir Lead",
          description: "Updated",
          permissions: ["people.view"],
          extra: true,
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(extra.status).toBe(400);
    expect(access.updateCustomRole).not.toHaveBeenCalled();

    for (const [code, status] of [
      ["invalid_name", 400],
      ["invalid_description", 400],
      ["invalid_permission", 400],
      ["forbidden", 403],
      ["not_found", 404],
    ] as const) {
      access.updateCustomRole.mockRejectedValueOnce(new access.AccessError(code));
      const res = await route("/v1/access/custom-roles/update").handle(
        request(
          "/v1/access/custom-roles/update",
          API_HOSTNAME,
          {
            communitySlug: "parish",
            customRoleId,
            name: "Choir Lead",
            description: "Updated",
            permissions: ["people.view"],
          },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status, code).toBe(status);
      expect(await res.text(), code).toBe("");
    }

    access.updateCustomRole.mockRejectedValueOnce(new access.AccessError("duplicate_name"));
    const dup = await route("/v1/access/custom-roles/update").handle(
      request(
        "/v1/access/custom-roles/update",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          customRoleId,
          name: "Choir Lead",
          description: "Updated",
          permissions: ["people.view"],
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "duplicate_name" });
  });

  it("returns name and description in grants/list customRoles (including null for legacy rows)", async () => {
    const legacyId = "00000000-0000-4000-8000-000000000091";
    const namedId = "00000000-0000-4000-8000-000000000092";
    customRoles = [
      { custom_role_id: legacyId, key: "legacy_role", name: null, description: null },
      {
        custom_role_id: namedId,
        key: "named_role",
        name: "Named Role",
        description: "Has description",
      },
    ];
    customRolePermissions = [
      { custom_role_id: legacyId, permission: "people.view" },
      { custom_role_id: namedId, permission: "groups.manage" },
    ];
    const listed = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      customRoles: Array<{
        customRoleId: string;
        key: string;
        name: string | null;
        description: string | null;
        permissions: string[];
      }>;
    };
    expect(body.customRoles).toEqual([
      {
        customRoleId: legacyId,
        key: "legacy_role",
        name: null,
        description: null,
        permissions: ["people.view"],
      },
      {
        customRoleId: namedId,
        key: "named_role",
        name: "Named Role",
        description: "Has description",
        permissions: ["groups.manage"],
      },
    ]);
  });

  it("maps a forbidden grant to an empty 403 and takes the actor from the session", async () => {
    const subject = "00000000-0000-4000-8000-000000000030";
    access.grantRole.mockResolvedValue({ grantId: ORG_GRANT, scope: "community" });
    const granted = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: subject, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(granted.status).toBe(200);
    expect(access.grantRole).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actorUserId: USER, userId: subject }),
    );
    access.createCustomRole.mockReset();
    access.updateCustomRole.mockReset();
    access.deleteCustomRole.mockReset();
    access.grantRole.mockReset();
    access.grantRole.mockRejectedValue(new access.AccessError("forbidden"));
    const refused = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: subject, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("");
    access.createCustomRole.mockReset();
    access.updateCustomRole.mockReset();
    access.deleteCustomRole.mockReset();
    access.grantRole.mockReset();
    const planted = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: subject, roleKey: "member", actorUserId: subject },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(planted.status).toBe(400);
    expect(access.grantRole).not.toHaveBeenCalled();
  });

  it("maps not_member to 422 with json error on POST /v1/access/grants and /v1/access/user-links", async () => {
    const subject = "00000000-0000-4000-8000-000000000030";
    access.createCustomRole.mockReset();
    access.updateCustomRole.mockReset();
    access.deleteCustomRole.mockReset();
    access.grantRole.mockReset();
    access.grantRole.mockRejectedValue(new access.AccessError("not_member"));
    const grantRes = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: subject, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(grantRes.status).toBe(422);
    expect(grantRes.headers.get("content-type")).toBe("application/json");
    expect(await grantRes.text()).toBe('{"error":"user_not_member"}');

    access.linkUser.mockReset();
    access.linkUser.mockRejectedValue(new access.AccessError("not_member"));
    const linkRes = await route("/v1/access/user-links").handle(
      request(
        "/v1/access/user-links",
        API_HOSTNAME,
        {
          communitySlug: "parish",
          userId: subject,
          personId: "00000000-0000-4000-8000-000000000031",
        },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(linkRes.status).toBe(422);
    expect(linkRes.headers.get("content-type")).toBe("application/json");
    expect(await linkRes.text()).toBe('{"error":"user_not_member"}');
  });

  it("pin 131: a child's person id on POST /v1/access/user-links answers the empty 404 of a missing person, and a grant to a user linked to a child keeps its 409 (checkpoint 2, L4)", async () => {
    const userId = "00000000-0000-4000-8000-000000000030";
    const personId = "00000000-0000-4000-8000-000000000031";
    const link = () =>
      route("/v1/access/user-links").handle(
        request(
          "/v1/access/user-links",
          API_HOSTNAME,
          { communitySlug: "parish", userId, personId },
          `Bearer ${TOKEN}`,
        ),
      );

    // The module refuses a child with minor_forbidden, and a missing person with not_found. The
    // route answers both the same way, so a child's id is not confirmed to a caller who guesses it.
    access.linkUser.mockReset();
    access.linkUser.mockRejectedValueOnce(new access.AccessError("minor_forbidden"));
    const child = await link();
    access.linkUser.mockRejectedValueOnce(new access.AccessError("not_found"));
    const missing = await link();
    expect(missing.status).toBe(404);
    expect(child.status).toBe(404);
    expect(await child.text()).toBe("");
    expect(await missing.text()).toBe("");
    expect([...child.headers.entries()]).toEqual([...missing.headers.entries()]);

    // A role grant to a user who is already linked to a child is another case, and stays a 409.
    access.createCustomRole.mockReset();
    access.updateCustomRole.mockReset();
    access.deleteCustomRole.mockReset();
    access.grantRole.mockReset();
    access.grantRole.mockRejectedValue(new access.AccessError("minor_forbidden"));
    const grant = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(grant.status).toBe(409);
    expect(await grant.text()).toBe("");
  });

  it("a member without access.roles.manage gets 402 on POST /v1/access/grants in read_only and 403 in ok", async () => {
    access.grantRole.mockRejectedValue(new access.AccessError("forbidden"));
    billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));

    const blocked = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: USER, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(blocked.status).toBe(402);
    expect(await blocked.text()).toBe("");
    expect(access.grantRole).not.toHaveBeenCalled();

    billing.assertWritable.mockResolvedValue("ok");
    const allowed = await route("/v1/access/grants").handle(
      request(
        "/v1/access/grants",
        API_HOSTNAME,
        { communitySlug: "parish", userId: USER, roleKey: "member" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(allowed.status).toBe(403);
    expect(await allowed.text()).toBe("");
    expect(access.grantRole).toHaveBeenCalled();
  });

  it("grants/list answers 200 in read_only and when assertWritable rejects", async () => {
    billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
    const listedReadOnly = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(listedReadOnly.status).toBe(200);

    billing.assertWritable.mockRejectedValue(new Error("platform db outage"));
    const listedOutage = await route("/v1/access/grants/list").handle(
      request(
        "/v1/access/grants/list",
        API_HOSTNAME,
        { communitySlug: "parish" },
        `Bearer ${TOKEN}`,
      ),
    );
    expect(listedOutage.status).toBe(200);
    expect(billing.assertWritable).not.toHaveBeenCalled();
  });

  describe("POST /v1/access/capabilities (pins 17-19)", () => {
    it("pin 75: the capabilities answer reports each notice permission as the caller holds it: an admin both, a content editor manage only, staff neither", async () => {
      const held: Record<string, string[]> = {
        admin: ["notices.manage", "notices.approve"],
        contentEditor: ["notices.manage"],
        staff: [],
      };
      for (const [who, keys] of Object.entries(held)) {
        access.holdsAnyGrant.mockResolvedValueOnce(true);
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _userId: string, perm: string) => keys.includes(perm),
        );
        const res = await route("/v1/access/capabilities").handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(res.status, who).toBe(200);
        const data = (await res.json()) as CapabilitiesResponse;
        expect(data.permissions["notices.manage"], who).toBe(keys.includes("notices.manage"));
        expect(data.permissions["notices.approve"], who).toBe(keys.includes("notices.approve"));
      }
    });

    it("pin 99: reports events.manage true for community_admin and content_editor and false for staff", async () => {
      for (const roleKey of ["community_admin", "content_editor", "staff"] as const) {
        const held = new Set(bundle(roleKey) ?? []);
        access.holdsAnyGrant.mockResolvedValueOnce(true);
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _userId: string, perm: string) => held.has(perm),
        );
        const res = await route("/v1/access/capabilities").handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(res.status, roleKey).toBe(200);
        const data = (await res.json()) as CapabilitiesResponse;
        expect(data.permissions["events.manage"], roleKey).toBe(roleKey !== "staff");
      }
    });

    it("reports the three forms permissions per built-in role: all three for the admin roles, forms.manage alone for content_editor, none for staff", async () => {
      const expected: Record<string, readonly [boolean, boolean, boolean]> = {
        org_owner: [true, true, true],
        org_admin: [true, true, true],
        community_admin: [true, true, true],
        content_editor: [true, false, false],
        staff: [false, false, false],
        member: [false, false, false],
      };
      for (const [roleKey, [manage, view, exportKey]] of Object.entries(expected)) {
        const held = new Set(bundle(roleKey) ?? []);
        access.holdsAnyGrant.mockResolvedValueOnce(true);
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _userId: string, perm: string) => held.has(perm),
        );
        const res = await route("/v1/access/capabilities").handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(res.status, roleKey).toBe(200);
        const data = (await res.json()) as CapabilitiesResponse;
        expect(data.permissions["forms.manage"], roleKey).toBe(manage);
        expect(data.permissions["enquiries.view"], roleKey).toBe(view);
        expect(data.permissions["enquiries.export"], roleKey).toBe(exportKey);
      }
    });

    it("reports module.forms from the entitlement check, asked for under that key", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "module.forms",
      );
      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as CapabilitiesResponse;
      expect(data.entitlements["module.forms"]).toBe(true);
      expect(data.entitlements["module.giving"]).toBe(false);
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "module.forms",
      );
    });

    it("returns 200 with all permissions and entitlements when caller has grants", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      access.isCommunityAdmin.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as CapabilitiesResponse;
      expect(data).toEqual({
        // The caller's own id, from the session
        userId: USER,
        permissions: {
          "people.view": true,
          "people.manage": true,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": true,
          "bulletins.manage": true,
          "groups.manage": true,
          "groups.export": true,
          "notices.manage": true,
          "notices.approve": true,
          "events.manage": true,
          "giving.view": true,
          "giving.manage": true,
          "giving.refund": true,
          "giving.export": true,
          "giving.settings": true,
          "forms.manage": true,
          "enquiries.view": true,
          "enquiries.export": true,
          "settings.manage": true,
          "certifications.manage": true,
          "broadcasts.send": true,
          "records.manage": true,
          "volunteers.manage": true,
          "membership.manage": true,
          "commerce.manage": true,
          "people.pastoral_notes": true,
          "website.manage": true,
          "website.edit": true,
        },
        entitlements: {
          "people.directory": true,
          "people.households": true,
          "module.engagement": true,
          "groups.basic": true,
          "module.giving": true,
          "module.forms": true,
          "module.records": true,
          "module.volunteers": true,
          "module.membership": true,
          "module.commerce": true,
          "website.jellycube": true,
          "communications.email": true,
          "communications.push": true,
        },
        roles: { communityAdmin: true, orgOwner: true, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      });

      // Pin 17: response key set equals the constant allow-list
      expect(Object.keys(data.permissions).sort()).toEqual(
        [...CAPABILITIES_ALLOW_LIST.permissions].sort(),
      );
      expect(Object.keys(data.entitlements).sort()).toEqual(
        [...CAPABILITIES_ALLOW_LIST.entitlements].sort(),
      );

      // Finding 1: verify checkEntitlement receives the exact scope
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "people.directory",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "people.households",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "module.engagement",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "groups.basic",
      );
    });

    it("pin 49: answers supportRequests true when the setting is on and false when it is off or not given", async () => {
      const ask = async (bound: AccessDeps) => {
        access.holdsAnyGrant.mockResolvedValueOnce(true);
        access.holdsPermission.mockResolvedValue(true);
        const res = await route("/v1/access/capabilities", bound).handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(res.status).toBe(200);
        return (await res.json()) as CapabilitiesResponse;
      };
      expect((await ask({ ...deps(), supportRequestsEnabled: true })).supportRequests).toBe(true);
      expect((await ask({ ...deps(), supportRequestsEnabled: false })).supportRequests).toBe(false);
      expect((await ask(deps())).supportRequests).toBe(false);
    });

    it("answers hasPlan for the organisation in view", async () => {
      access.holdsPermission.mockResolvedValue(true);
      const ask = async () => {
        const res = await route("/v1/access/capabilities", deps()).handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        return (await res.json()) as CapabilitiesResponse;
      };
      entitlementReads.hasPlan.mockResolvedValueOnce(false);
      expect((await ask()).hasPlan).toBe(false);
      entitlementReads.hasPlan.mockResolvedValueOnce(true);
      expect((await ask()).hasPlan).toBe(true);
      expect(entitlementReads.hasPlan).toHaveBeenLastCalledWith(
        expect.anything(),
        ORG,
        expect.any(Date),
      );
    });

    it("answers suspended: true for a member of a suspended community, asking about that community only (spec D3)", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      tenancy.isCommunitySuspended.mockResolvedValueOnce(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as CapabilitiesResponse;
      expect(data.suspended).toBe(true);
      expect(tenancy.isCommunitySuspended).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG,
        communityId: COMMUNITY,
      });
    });

    it("answers 403, not suspended, to a non-member of a suspended community, and never reads suspension for them", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(false);
      tenancy.isCommunitySuspended.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expect(tenancy.isCommunitySuspended).not.toHaveBeenCalled();
    });

    it("pin 136: takes roles.communityAdmin from isCommunityAdmin, not from people.restricted.read", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      access.isCommunityAdmin.mockResolvedValue(false);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as CapabilitiesResponse;
      expect(data.permissions["people.restricted.read"]).toBe(true);
      expect(data.roles).toEqual({ communityAdmin: false, orgOwner: true, orgAdmin: false });
      expect(access.isCommunityAdmin).toHaveBeenCalledTimes(1);
    });

    it("fills orgOwner and orgAdmin for owner, admin and staff callers with communityAdmin unchanged and no audit row", async () => {
      access.holdsAnyGrant.mockResolvedValue(true);
      access.holdsPermission.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      customOrgGrants = [{ grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" }];
      access.isCommunityAdmin.mockResolvedValueOnce(false);
      const ownerRes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(ownerRes.status).toBe(200);
      expect(((await ownerRes.json()) as CapabilitiesResponse).roles).toEqual({
        communityAdmin: false,
        orgOwner: true,
        orgAdmin: false,
      });

      customOrgGrants = [{ grant_id: ORG_GRANT, user_id: USER, role_key: "org_admin" }];
      access.isCommunityAdmin.mockResolvedValueOnce(true);
      const adminRes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(adminRes.status).toBe(200);
      expect(((await adminRes.json()) as CapabilitiesResponse).roles).toEqual({
        communityAdmin: true,
        orgOwner: false,
        orgAdmin: true,
      });

      customOrgGrants = [];
      access.isCommunityAdmin.mockResolvedValueOnce(false);
      const staffRes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(staffRes.status).toBe(200);
      expect(((await staffRes.json()) as CapabilitiesResponse).roles).toEqual({
        communityAdmin: false,
        orgOwner: false,
        orgAdmin: false,
      });

      expect(db.appendAuditEvent).not.toHaveBeenCalled();
    });

    it("returns 200 with all permissions false when caller has role grant with no people permissions (finding 2)", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(false);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as CapabilitiesResponse;
      expect(data.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });
      expect(data.entitlements).toEqual({
        "people.directory": true,
        "people.households": true,
        "module.engagement": true,
        "groups.basic": true,
        "module.giving": true,
        "module.forms": true,
        "module.records": true,
        "module.volunteers": true,
        "module.membership": true,
        "module.commerce": true,
        "website.jellycube": true,
        "communications.email": true,
        "communications.push": true,
      });
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "people.directory",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "people.households",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "module.engagement",
      );
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "groups.basic",
      );
    });

    it("hides the capabilities route on a foreign hostname before any lookup (finding H5a)", async () => {
      for (const hostname of [AUTH_HOSTNAME, "other.example.test"]) {
        const res = await route("/v1/access/capabilities").handle(
          request(
            "/v1/access/capabilities",
            hostname,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(res.status).toBe(404);
        expect(await res.text()).toBe("");
      }
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(tenancy.findCommunityBySlug).not.toHaveBeenCalled();
      expect(access.holdsAnyGrant).not.toHaveBeenCalled();
      expect(access.holdsPermission).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
    });

    it("returns 400 when body carries extra keys or non-slug fields (pin 17)", async () => {
      const extra = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish", extra: true },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(extra.status).toBe(400);

      const extraPerm = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish", permissions: ["people.view"] },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(extraPerm.status).toBe(400);
    });

    it("evaluates each boolean independently based on its own permission or entitlement (pin 18)", async () => {
      // only people.view
      access.holdsAnyGrant.mockResolvedValue(true);
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "people.view",
      );
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const resView = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resView.status).toBe(200);
      const dataView = (await resView.json()) as CapabilitiesResponse;
      expect(dataView.permissions).toEqual({
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only people.manage
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "people.manage",
      );
      const resManage = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resManage.status).toBe(200);
      const dataManage = (await resManage.json()) as CapabilitiesResponse;
      expect(dataManage.permissions).toEqual({
        "people.view": false,
        "people.manage": true,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only people.restricted.read
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "people.restricted.read",
      );
      const resRestricted = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resRestricted.status).toBe(200);
      const dataRestricted = (await resRestricted.json()) as CapabilitiesResponse;
      expect(dataRestricted.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": true,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only service_times.manage
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "service_times.manage",
      );
      const resServiceTimes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resServiceTimes.status).toBe(200);
      const dataServiceTimes = (await resServiceTimes.json()) as CapabilitiesResponse;
      expect(dataServiceTimes.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": true,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only people.delete
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "people.delete",
      );
      const resDelete = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resDelete.status).toBe(200);
      const dataDelete = (await resDelete.json()) as CapabilitiesResponse;
      expect(dataDelete.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": true,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only groups.manage
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "groups.manage",
      );
      const resGroupsManage = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resGroupsManage.status).toBe(200);
      const dataGroupsManage = (await resGroupsManage.json()) as CapabilitiesResponse;
      expect(dataGroupsManage.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": true,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only groups.export
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "groups.export",
      );
      const resGroupsExport = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resGroupsExport.status).toBe(200);
      const dataGroupsExport = (await resGroupsExport.json()) as CapabilitiesResponse;
      expect(dataGroupsExport.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": true,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": false,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // only notices.manage (a content editor), then only notices.approve
      for (const only of ["notices.manage", "notices.approve"] as const) {
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _userId: string, perm: string) => perm === only,
        );
        const resNotices = await route("/v1/access/capabilities").handle(
          request(
            "/v1/access/capabilities",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
        );
        expect(resNotices.status).toBe(200);
        const dataNotices = (await resNotices.json()) as CapabilitiesResponse;
        expect(dataNotices.permissions).toEqual({
          "people.view": false,
          "people.manage": false,
          "people.restricted.read": false,
          "service_times.manage": false,
          "people.delete": false,
          "bulletins.manage": false,
          "groups.manage": false,
          "groups.export": false,
          "notices.manage": only === "notices.manage",
          "notices.approve": only === "notices.approve",
          "events.manage": false,
          "giving.view": false,
          "giving.manage": false,
          "giving.refund": false,
          "giving.export": false,
          "giving.settings": false,
          "forms.manage": false,
          "enquiries.view": false,
          "enquiries.export": false,
          "settings.manage": false,
          "certifications.manage": false,
          "broadcasts.send": false,
          "records.manage": false,
          "volunteers.manage": false,
          "membership.manage": false,
          "commerce.manage": false,
          "people.pastoral_notes": false,
          "website.manage": false,
          "website.edit": false,
        });
      }

      // only events.manage
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "events.manage",
      );
      const resEvents = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resEvents.status).toBe(200);
      const dataEvents = (await resEvents.json()) as CapabilitiesResponse;
      expect(dataEvents.permissions).toEqual({
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
        "service_times.manage": false,
        "people.delete": false,
        "bulletins.manage": false,
        "groups.manage": false,
        "groups.export": false,
        "notices.manage": false,
        "notices.approve": false,
        "events.manage": true,
        "giving.view": false,
        "giving.manage": false,
        "giving.refund": false,
        "giving.export": false,
        "giving.settings": false,
        "forms.manage": false,
        "enquiries.view": false,
        "enquiries.export": false,
        "settings.manage": false,
        "certifications.manage": false,
        "broadcasts.send": false,
        "records.manage": false,
        "volunteers.manage": false,
        "membership.manage": false,
        "commerce.manage": false,
        "people.pastoral_notes": false,
        "website.manage": false,
        "website.edit": false,
      });

      // Entitlements toggles
      access.holdsPermission.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "people.directory",
      );
      const resEnt1 = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resEnt1.status).toBe(200);
      const dataEnt1 = (await resEnt1.json()) as CapabilitiesResponse;
      expect(dataEnt1.entitlements).toEqual({
        "people.directory": true,
        "people.households": false,
        "module.engagement": false,
        "groups.basic": false,
        "module.giving": false,
        "module.forms": false,
        "module.records": false,
        "module.volunteers": false,
        "module.membership": false,
        "module.commerce": false,
        "website.jellycube": false,
        "communications.email": false,
        "communications.push": false,
      });

      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "people.households",
      );
      const resEnt2 = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resEnt2.status).toBe(200);
      const dataEnt2 = (await resEnt2.json()) as CapabilitiesResponse;
      expect(dataEnt2.entitlements).toEqual({
        "people.directory": false,
        "people.households": true,
        "module.engagement": false,
        "groups.basic": false,
        "module.giving": false,
        "module.forms": false,
        "module.records": false,
        "module.volunteers": false,
        "module.membership": false,
        "module.commerce": false,
        "website.jellycube": false,
        "communications.email": false,
        "communications.push": false,
      });

      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "module.engagement",
      );
      const resEnt3 = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resEnt3.status).toBe(200);
      const dataEnt3 = (await resEnt3.json()) as CapabilitiesResponse;
      expect(dataEnt3.entitlements).toEqual({
        "people.directory": false,
        "people.households": false,
        "module.engagement": true,
        "groups.basic": false,
        "module.giving": false,
        "module.forms": false,
        "module.records": false,
        "module.volunteers": false,
        "module.membership": false,
        "module.commerce": false,
        "website.jellycube": false,
        "communications.email": false,
        "communications.push": false,
      });

      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "groups.basic",
      );
      const resEnt4 = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resEnt4.status).toBe(200);
      const dataEnt4 = (await resEnt4.json()) as CapabilitiesResponse;
      expect(dataEnt4.entitlements).toEqual({
        "people.directory": false,
        "people.households": false,
        "module.engagement": false,
        "groups.basic": true,
        "module.giving": false,
        "module.forms": false,
        "module.records": false,
        "module.volunteers": false,
        "module.membership": false,
        "module.commerce": false,
        "website.jellycube": false,
        "communications.email": false,
        "communications.push": false,
      });

      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "module.giving",
      );
      const resEnt5 = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      const dataEnt5 = (await resEnt5.json()) as CapabilitiesResponse;
      expect(dataEnt5.entitlements).toEqual({
        "people.directory": false,
        "people.households": false,
        "module.engagement": false,
        "groups.basic": false,
        "module.giving": true,
        "module.forms": false,
        "module.records": false,
        "module.volunteers": false,
        "module.membership": false,
        "module.commerce": false,
        "website.jellycube": false,
        "communications.email": false,
        "communications.push": false,
      });
      expect(entitlementGuard.checkEntitlement).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        "module.giving",
      );
    });

    it("pin 38: reports groups.manage, groups.export and groups.basic true for community_admin with entitlement and false for staff without entitlement", async () => {
      access.holdsAnyGrant.mockResolvedValue(true);
      const adminPerms = new Set(bundle("community_admin") ?? []);
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => adminPerms.has(perm),
      );
      access.isCommunityAdmin.mockResolvedValueOnce(true);
      entitlementGuard.checkEntitlement.mockImplementation(
        async (_deps: unknown, _scope: unknown, key: string) => key === "groups.basic",
      );

      const adminRes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(adminRes.status).toBe(200);
      const adminData = (await adminRes.json()) as CapabilitiesResponse;
      expect(adminData.permissions["groups.manage"]).toBe(true);
      expect(adminData.permissions["groups.export"]).toBe(true);
      expect(adminData.entitlements["groups.basic"]).toBe(true);

      const staffPerms = new Set(bundle("staff") ?? []);
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => staffPerms.has(perm),
      );
      access.isCommunityAdmin.mockResolvedValueOnce(false);
      entitlementGuard.checkEntitlement.mockResolvedValue(false);

      const staffRes = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(staffRes.status).toBe(200);
      const staffData = (await staffRes.json()) as CapabilitiesResponse;
      expect(staffData.permissions["groups.manage"]).toBe(false);
      expect(staffData.permissions["groups.export"]).toBe(false);
      expect(staffData.entitlements["groups.basic"]).toBe(false);
    });

    it("answers stranger and unknown slug with identical empty 403 (pin 19)", async () => {
      // Unknown slug
      tenancy.findCommunityBySlug.mockResolvedValueOnce(null);
      const resUnknown = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "unknown-slug" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resUnknown.status).toBe(403);
      const bodyUnknown = await resUnknown.text();
      expect(bodyUnknown).toBe("");

      // Stranger (holdsAnyGrant returns false)
      access.holdsAnyGrant.mockResolvedValueOnce(false);
      const resStranger = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(resStranger.status).toBe(403);
      const bodyStranger = await resStranger.text();
      expect(bodyStranger).toBe("");

      expect(bodyUnknown).toBe(bodyStranger);
    });

    it("works for a read-only organisation (billing: read)", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities").handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);
    });

    it("never logs caller permissions, user id or community internal ids", async () => {
      const logCalls: unknown[] = [];
      const bound = deps((message, fields) => {
        logCalls.push({ message, fields });
      });
      access.holdsAnyGrant.mockResolvedValueOnce(true);
      access.holdsPermission.mockResolvedValue(true);
      entitlementGuard.checkEntitlement.mockResolvedValue(true);

      const res = await route("/v1/access/capabilities", bound).handle(
        request(
          "/v1/access/capabilities",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(res.status).toBe(200);

      const logged = JSON.stringify(logCalls);
      expect(logged).not.toContain(USER);
      expect(logged).not.toContain(ORG);
      expect(logged).not.toContain(COMMUNITY);
      expect(logged).not.toContain("canReadMinors");
      expect(logged).not.toContain("people.view");
    });
  });

  describe("POST /v1/access/communities/list", () => {
    it("b2 pin 36: on the auth hostname, which the gate lets through, it answers 404 and reads no session and no list", async () => {
      // A checkout that never runs the callback: it records the role and answers as the identity
      // store (a valid session) or the app store (an empty list). Without the hostname check the
      // route would reach it and answer 200, so the test fails on the status, not on a crash.
      const roles: string[] = [];
      const bound: AccessDeps = {
        ...deps(),
        checkout: (async (role: string) => {
          roles.push(role);
          return role === "identity" ? { userId: USER } : [];
        }) as unknown as AccessDeps["checkout"],
      };

      const res = await withRequest(
        { requestId: REQUEST_ID },
        async () =>
          await route("/v1/access/communities/list", bound).handle(
            request("/v1/access/communities/list", AUTH_HOSTNAME, {}, `Bearer ${TOKEN}`),
          ),
      );

      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
      expect(roles).toEqual([]);
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
    });
  });

  describe("POST /v1/access/users/list", () => {
    async function callUsersList(
      body: unknown,
      token = TOKEN,
      hostname = API_HOSTNAME,
      bound = deps(),
    ): Promise<Response> {
      return await withRequest(
        { requestId: REQUEST_ID },
        async () =>
          await route("/v1/access/users/list", bound).handle(
            request(
              "/v1/access/users/list",
              hostname,
              body,
              token === "" ? undefined : `Bearer ${token}`,
            ),
          ),
      );
    }

    it("Pin 12: returns 404 with no-store and empty body on foreign host", async () => {
      const res = await callUsersList({ communitySlug: "parish" }, TOKEN, "foreign.example.test");
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    });

    it("Pin 12: returns 401 with no-store and empty body when unauthenticated or session invalid", async () => {
      const missing = await callUsersList({ communitySlug: "parish" }, "");
      expect(missing.status).toBe(401);
      expect(missing.headers.get("cache-control")).toBe("no-store");
      expect(await missing.text()).toBe("");

      identity.readSession.mockResolvedValueOnce(null);
      const invalid = await callUsersList({ communitySlug: "parish" });
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get("cache-control")).toBe("no-store");
      expect(await invalid.text()).toBe("");
    });

    it("Pin 4: returns 400 with no-store and empty body on body with extra userIds, calling neither export", async () => {
      const res = await callUsersList({
        communitySlug: "parish",
        userIds: [USER],
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
      expect(people.readLinkedContacts).not.toHaveBeenCalled();
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
    });

    it("Pin 12: returns 403 with no-store and empty body when community slug is unknown", async () => {
      tenancy.findCommunityBySlug.mockResolvedValueOnce(null);
      const res = await callUsersList({ communitySlug: "unknown-parish" });
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    });

    it("Pin 1: checks permissions (roles.view only -> 403, users.view only -> 403, both -> 200)", async () => {
      const customRoleId = "00000000-0000-4000-8000-000000000077";
      const linkedPersonId = "00000000-0000-4000-8000-000000000055";
      userLinks = [{ user_id: USER, person_id: linkedPersonId }];
      people.readLinkedContacts.mockResolvedValue(
        new Map([
          [linkedPersonId, { minor: false, given: "Ada", family: "Lovelace", phone: null }],
        ]),
      );
      customOrgGrants = [];

      // Case 1: Caller with access.roles.view only
      customRoles = [{ custom_role_id: customRoleId, key: "role_viewer" }];
      customRolePermissions = [{ custom_role_id: customRoleId, permission: "access.roles.view" }];
      customCommunityGrants = [
        {
          grant_id: COMMUNITY_GRANT,
          user_id: USER,
          role_key: null,
          custom_role_id: customRoleId,
          custom_role_key: "role_viewer",
        },
      ];
      people.readLinkedContacts.mockClear();
      identity.readUserProfiles.mockClear();
      db.appendAuditEvent.mockClear();
      const rolesOnly = await callUsersList({ communitySlug: "parish" });
      expect(rolesOnly.status).toBe(403);
      expect(rolesOnly.headers.get("cache-control")).toBe("no-store");
      expect(await rolesOnly.text()).toBe("");
      expect(people.readLinkedContacts).not.toHaveBeenCalled();
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "access.permission.denied",
          purpose: "access.users.view",
          targetIds: [USER],
        }),
      );

      // Case 2: Caller with access.users.view only
      customRoles = [{ custom_role_id: customRoleId, key: "user_viewer" }];
      customRolePermissions = [{ custom_role_id: customRoleId, permission: "access.users.view" }];
      customCommunityGrants = [
        {
          grant_id: COMMUNITY_GRANT,
          user_id: USER,
          role_key: null,
          custom_role_id: customRoleId,
          custom_role_key: "user_viewer",
        },
      ];
      people.readLinkedContacts.mockClear();
      identity.readUserProfiles.mockClear();
      db.appendAuditEvent.mockClear();
      const usersOnly = await callUsersList({ communitySlug: "parish" });
      expect(usersOnly.status).toBe(403);
      expect(usersOnly.headers.get("cache-control")).toBe("no-store");
      expect(await usersOnly.text()).toBe("");
      expect(people.readLinkedContacts).not.toHaveBeenCalled();
      expect(identity.readUserProfiles).not.toHaveBeenCalled();

      // Case 3: Caller who lacks both
      customCommunityGrants = [];
      people.readLinkedContacts.mockClear();
      identity.readUserProfiles.mockClear();
      db.appendAuditEvent.mockClear();
      const neither = await callUsersList({ communitySlug: "parish" });
      expect(neither.status).toBe(403);
      expect(neither.headers.get("cache-control")).toBe("no-store");
      expect(await neither.text()).toBe("");
      expect(people.readLinkedContacts).not.toHaveBeenCalled();
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "access.permission.denied",
          purpose: "access.roles.view",
          targetIds: [USER],
        }),
      );

      // Case 4: Caller with both (e.g. org_owner from default fakeTx)
      customCommunityGrants = undefined;
      customOrgGrants = undefined;
      customRoles = [];
      customRolePermissions = [];
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([[USER, { email: "owner@example.com", name: null }]]),
      );
      const ok = await callUsersList({ communitySlug: "parish" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      const parsed = listUsersResponse.safeParse(await ok.json());
      expect(parsed.success).toBe(true);
    });

    it("Pin 2: phone needs people.view (both view permissions without people.view -> phone null, phoneVisible false)", async () => {
      customOrgGrants = [];
      customCommunityGrants = [
        {
          grant_id: COMMUNITY_GRANT,
          user_id: USER,
          role_key: "staff",
          custom_role_id: null,
          custom_role_key: null,
        },
      ];
      const personId = "00000000-0000-4000-8000-000000000033";
      userLinks = [{ user_id: USER, person_id: personId }];
      people.readLinkedContacts.mockResolvedValueOnce(
        new Map([
          [
            personId,
            {
              minor: false,
              given: "Staff",
              family: "Member",
              phone: "+61491570006",
            },
          ],
        ]),
      );
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([[USER, { email: "staff@example.com", name: null }]]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      expect(people.readLinkedContacts).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          includePhone: false,
          actorUserId: USER,
          personIds: [personId],
        }),
      );

      const body = listUsersResponse.parse(await res.json());
      expect(body.phoneVisible).toBe(false);
      expect(body.users).toHaveLength(1);
      expect(body.users[0]?.phone).toBeNull();
      expect(body.users[0]?.name).toEqual({ given: "Staff", family: "Member" });
      expect(body.users[0]?.email).toBe("staff@example.com");
    });

    it("Pin 3: for a Community Admin, a minor-linked user never reaches readUserProfiles and the row has minor: true and nulls", async () => {
      const minorPersonId = "00000000-0000-4000-8000-000000000044";
      userLinks = [{ user_id: USER, person_id: minorPersonId }];
      access.isCommunityAdmin.mockResolvedValue(true);
      people.readLinkedContacts.mockResolvedValueOnce(new Map([[minorPersonId, { minor: true }]]));

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      expect(people.readLinkedContacts).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ childView: "admin", personIds: [minorPersonId] }),
      );

      const body = listUsersResponse.parse(await res.json());
      expect(body.users).toEqual([
        {
          userId: USER,
          personId: minorPersonId,
          name: null,
          email: null,
          accountName: null,
          phone: null,
          minor: true,
          awaitingSetupCode: false,
          appOnly: false,
          lastSignedInAt: null,
          status: "active",
        },
      ]);
    });

    it("Pin 3b: a caller who is not a Community Admin sees a minor-linked user with no linked contact, no person id and no flag", async () => {
      const minorPersonId = "00000000-0000-4000-8000-000000000044";
      userLinks = [{ user_id: USER, person_id: minorPersonId }];
      // The reader leaves a child out under "presence". A reader that did return the child must
      // still not reach the answer.
      for (const readerAnswer of [new Map(), new Map([[minorPersonId, { minor: true }]])]) {
        identity.readUserProfiles.mockClear();
        people.readLinkedContacts.mockClear();
        people.readLinkedContacts.mockResolvedValueOnce(readerAnswer);

        const res = await callUsersList({ communitySlug: "parish" });
        expect(res.status).toBe(200);
        expect(identity.readUserProfiles).not.toHaveBeenCalled();
        expect(people.readLinkedContacts).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ childView: "presence", personIds: [minorPersonId] }),
        );

        const text = await res.text();
        expect(text).not.toContain(minorPersonId);
        expect(listUsersResponse.parse(JSON.parse(text)).users).toEqual([
          {
            userId: USER,
            personId: null,
            name: null,
            email: null,
            accountName: null,
            phone: null,
            minor: false,
            awaitingSetupCode: false,
            appOnly: false,
            lastSignedInAt: null,
            status: "active",
          },
        ]);
      }
    });

    it("pin 130: the users list asks for the admin view for a Community Admin and the presence view for everyone else (checkpoint 2, L3)", async () => {
      // The route's own isAdmin branches give one answer under either view, so a flipped polarity
      // cannot be seen in the body. The argument is the setting, and it is checked here, once for
      // each side, with an adult-linked user so no other branch decides the answer.
      const personId = "00000000-0000-4000-8000-000000000044";
      userLinks = [{ user_id: USER, person_id: personId }];
      for (const [isAdmin, view] of [
        [true, "admin"],
        [false, "presence"],
      ] as const) {
        access.isCommunityAdmin.mockResolvedValue(isAdmin);
        people.readLinkedContacts.mockClear();
        people.readLinkedContacts.mockResolvedValueOnce(
          new Map([[personId, { minor: false, given: "Ada", family: "Lovelace", phone: null }]]),
        );

        const res = await callUsersList({ communitySlug: "parish" });

        expect(res.status, view).toBe(200);
        expect(people.readLinkedContacts).toHaveBeenCalledTimes(1);
        expect(people.readLinkedContacts).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ childView: view }),
        );
      }
    });

    it("a linked user whose person is not returned is hidden and never reaches readUserProfiles", async () => {
      const missingPersonId = "00000000-0000-4000-8000-000000000088";
      userLinks = [{ user_id: USER, person_id: missingPersonId }];
      access.isCommunityAdmin.mockResolvedValue(true);
      people.readLinkedContacts.mockResolvedValueOnce(new Map());
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([[USER, { email: "hidden@example.test", name: "Hidden Name" }]]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);

      const body = listUsersResponse.parse(await res.json());
      expect(body.users).toEqual([
        {
          userId: USER,
          personId: missingPersonId,
          name: null,
          email: null,
          accountName: null,
          phone: null,
          minor: true,
          awaitingSetupCode: false,
          appOnly: false,
          lastSignedInAt: null,
          status: "active",
        },
      ]);

      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      for (const call of identity.readUserProfiles.mock.calls) {
        expect((call[3] as string[] | undefined) ?? []).not.toContain(USER);
      }
    });

    it("for a caller who is not a Community Admin, a linked user whose person is not returned has no linked contact and no person id", async () => {
      const missingPersonId = "00000000-0000-4000-8000-000000000088";
      userLinks = [{ user_id: USER, person_id: missingPersonId }];
      people.readLinkedContacts.mockResolvedValueOnce(new Map());
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([[USER, { email: "hidden@users.example.test", name: "Hidden Name" }]]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);

      const text = await res.text();
      expect(text).not.toContain(missingPersonId);
      expect(text).not.toContain("hidden@users.example.test");
      expect(listUsersResponse.parse(JSON.parse(text)).users).toEqual([
        {
          userId: USER,
          personId: null,
          name: null,
          email: null,
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          appOnly: false,
          lastSignedInAt: null,
          status: "active",
        },
      ]);
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
    });

    it("mixed directory (L3): readUserProfiles receives exactly the adult-linked user and unlinked user, never the minor", async () => {
      const userAdult = USER;
      const userMinor = "00000000-0000-4000-8000-0000000000a2";
      const userUnlinked = "00000000-0000-4000-8000-0000000000a3";
      const adultPersonId = "00000000-0000-4000-8000-0000000000b1";
      const minorPersonId = "00000000-0000-4000-8000-0000000000b2";

      customOrgGrants = [
        {
          grant_id: "00000000-0000-4000-8000-0000000000c1",
          user_id: userAdult,
          role_key: "org_owner",
        },
        {
          grant_id: "00000000-0000-4000-8000-0000000000c2",
          user_id: userMinor,
          role_key: "member",
        },
        {
          grant_id: "00000000-0000-4000-8000-0000000000c3",
          user_id: userUnlinked,
          role_key: "member",
        },
      ];
      userLinks = [
        { user_id: userAdult, person_id: adultPersonId },
        { user_id: userMinor, person_id: minorPersonId },
      ];
      people.readLinkedContacts.mockResolvedValueOnce(
        new Map([
          [
            adultPersonId,
            { minor: false, given: "Adult", family: "Person", phone: "+61491570111" },
          ],
          [minorPersonId, { minor: true }],
        ]),
      );
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([
          [userAdult, { email: "adult@example.com", name: "Adult Account" }],
          [userUnlinked, { email: "unlinked@example.com", name: "Unlinked Account" }],
        ]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);

      expect(identity.readUserProfiles).toHaveBeenCalledTimes(1);
      const fourthArg = (identity.readUserProfiles.mock.calls[0]?.[3] as string[]) ?? [];
      expect(new Set(fourthArg)).toEqual(new Set([userAdult, userUnlinked]));
      expect(fourthArg).toHaveLength(2);
      expect(fourthArg).not.toContain(userMinor);

      // The account name is a fallback for a member with no linked adult contact only.
      const body = listUsersResponse.parse(await res.json());
      const byId = new Map(body.users.map((user) => [user.userId, user]));
      expect(byId.get(userAdult)?.name).toEqual({ given: "Adult", family: "Person" });
      expect(byId.get(userAdult)?.accountName).toBeNull();
      expect(byId.get(userUnlinked)?.name).toBeNull();
      expect(byId.get(userUnlinked)?.accountName).toBe("Unlinked Account");
      expect(byId.get(userMinor)?.accountName).toBeNull();
    });

    it("task 5: a hidden or minor-linked user never reaches readUserProfiles, so no account name appears, for a Community Admin and for anyone else", async () => {
      const userMinor = "00000000-0000-4000-8000-0000000000a2";
      const userUnreadable = "00000000-0000-4000-8000-0000000000a4";
      const userVisible = "00000000-0000-4000-8000-0000000000a3";
      const minorPersonId = "00000000-0000-4000-8000-0000000000b2";
      const unreadablePersonId = "00000000-0000-4000-8000-0000000000b3";
      customOrgGrants = [
        { grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" },
        {
          grant_id: "00000000-0000-4000-8000-0000000000c2",
          user_id: userMinor,
          role_key: "member",
        },
        {
          grant_id: "00000000-0000-4000-8000-0000000000c4",
          user_id: userUnreadable,
          role_key: "member",
        },
        {
          grant_id: "00000000-0000-4000-8000-0000000000c3",
          user_id: userVisible,
          role_key: "member",
        },
      ];
      userLinks = [
        { user_id: userMinor, person_id: minorPersonId },
        { user_id: userUnreadable, person_id: unreadablePersonId },
      ];

      for (const isAdmin of [true, false]) {
        access.isCommunityAdmin.mockResolvedValue(isAdmin);
        identity.readUserProfiles.mockClear();
        // The reader does not return the unreadable person at all.
        people.readLinkedContacts.mockResolvedValueOnce(
          new Map([[minorPersonId, { minor: true }]]),
        );
        // A leaky identity answer: it holds a name for every id, hidden ones included.
        identity.readUserProfiles.mockImplementationOnce(
          async (_sql: unknown, _kms: unknown, _arn: unknown, ids: readonly string[]) =>
            new Map(ids.map((id) => [id, { email: `${id}@example.test`, name: `Name ${id}` }])),
        );

        const res = await callUsersList({ communitySlug: "parish" });
        expect(res.status, String(isAdmin)).toBe(200);

        expect(identity.readUserProfiles).toHaveBeenCalledTimes(1);
        const ids = (identity.readUserProfiles.mock.calls[0]?.[3] as string[]) ?? [];
        expect(new Set(ids)).toEqual(new Set([USER, userVisible]));
        expect(ids).toHaveLength(2);

        const text = await res.text();
        expect(text).not.toContain(`Name ${userMinor}`);
        expect(text).not.toContain(`Name ${userUnreadable}`);
        const body = listUsersResponse.parse(JSON.parse(text));
        const byId = new Map(body.users.map((user) => [user.userId, user]));
        expect(byId.get(userMinor)?.accountName).toBeNull();
        expect(byId.get(userUnreadable)?.accountName).toBeNull();
        expect(byId.get(userVisible)?.accountName).toBe(`Name ${userVisible}`);
        expect(byId.get(USER)?.accountName).toBe(`Name ${USER}`);
      }
    });

    it("task 5: a member with a linked adult contact shows the contact name and a null account name", async () => {
      const personId = "00000000-0000-4000-8000-000000000044";
      userLinks = [{ user_id: USER, person_id: personId }];
      people.readLinkedContacts.mockResolvedValueOnce(
        new Map([[personId, { minor: false, given: "Ada", family: "Lovelace", phone: null }]]),
      );
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([[USER, { email: "ada@example.test", name: "Account Holder" }]]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      expect(identity.readUserProfiles).toHaveBeenCalledTimes(1);
      const text = await res.text();
      expect(text).not.toContain("Account Holder");
      const body = listUsersResponse.parse(JSON.parse(text));
      expect(body.users[0]?.name).toEqual({ given: "Ada", family: "Lovelace" });
      expect(body.users[0]?.accountName).toBeNull();
      expect(body.users[0]?.email).toBe("ada@example.test");
    });

    it("task 5: a member with no contact shows the account name, and null when none is set", async () => {
      const named = "00000000-0000-4000-8000-0000000000d1";
      customOrgGrants = [
        { grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" },
        { grant_id: "00000000-0000-4000-8000-0000000000d2", user_id: named, role_key: "member" },
      ];
      identity.readUserProfiles.mockResolvedValueOnce(
        new Map([
          [USER, { email: "owner@example.test", name: null }],
          [named, { email: "named@example.test", name: "Sam Account" }],
        ]),
      );

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      expect(identity.readUserProfiles).toHaveBeenCalledTimes(1);
      const ids = (identity.readUserProfiles.mock.calls[0]?.[3] as string[]) ?? [];
      expect(new Set(ids)).toEqual(new Set([USER, named]));
      const body = listUsersResponse.parse(await res.json());
      const byId = new Map(body.users.map((user) => [user.userId, user]));
      expect(byId.get(named)?.accountName).toBe("Sam Account");
      expect(byId.get(USER)?.accountName).toBeNull();
    });

    it("Pin 9: 501 directory users -> 409 (too_many) with no export calls and no audit, 500 -> 200", async () => {
      const makeUsers = (count: number) => {
        const grants = [];
        for (let i = 0; i < count; i += 1) {
          const hex = i.toString(16).padStart(12, "0");
          grants.push({
            grant_id: `00000000-0000-4000-8000-${hex}`,
            user_id: `00000000-0000-4000-8000-${hex}`,
            role_key: i === 0 ? "org_owner" : "member",
          });
        }
        return grants;
      };

      // 501 users
      customOrgGrants = makeUsers(501);
      userLinks = [{ user_id: USER, person_id: "00000000-0000-4000-8000-000000000099" }];
      db.appendAuditEvent.mockClear();
      people.readLinkedContacts.mockClear();
      identity.readUserProfiles.mockClear();

      const tooMany = await callUsersList({ communitySlug: "parish" });
      expect(tooMany.status).toBe(409);
      expect(tooMany.headers.get("cache-control")).toBe("no-store");
      expect(await tooMany.text()).toBe("");
      expect(people.readLinkedContacts).not.toHaveBeenCalled();
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).not.toHaveBeenCalled();

      // Exactly 500 users
      customOrgGrants = makeUsers(500);
      people.readLinkedContacts.mockClear();
      identity.readUserProfiles.mockClear();
      identity.readUserProfiles.mockResolvedValueOnce(new Map());

      const exactly500 = await callUsersList({ communitySlug: "parish" });
      expect(exactly500.status).toBe(200);
      expect(exactly500.headers.get("cache-control")).toBe("no-store");
      const body = listUsersResponse.parse(await exactly500.json());
      expect(body.users).toHaveLength(500);
    });

    it("500 directory users plus one accepted-invitation member gives 409 with no readUserProfiles call and no audit row", async () => {
      const makeUsers = (count: number) => {
        const grants = [];
        for (let i = 0; i < count; i += 1) {
          const hex = i.toString(16).padStart(12, "0");
          grants.push({
            grant_id: `00000000-0000-4000-8000-${hex}`,
            user_id: `00000000-0000-4000-8000-${hex}`,
            role_key: i === 0 ? "org_owner" : "member",
          });
        }
        return grants;
      };

      customOrgGrants = makeUsers(500);
      invitationOnlyMember = "00000000-0000-4000-8000-0000000001f4";
      db.appendAuditEvent.mockClear();
      identity.readUserProfiles.mockClear();

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(409);
      expect(await res.text()).toBe("");
      expect(identity.readUserProfiles).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
    });

    it("Pin 12: every response carries cache-control: no-store, empty bodies on non-200, grants/list 200 untouched", async () => {
      const ok = await callUsersList({ communitySlug: "parish" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      listUsersResponse.parse(await ok.json());

      const grantsRes = await route("/v1/access/grants/list").handle(
        request(
          "/v1/access/grants/list",
          API_HOSTNAME,
          { communitySlug: "parish" },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(grantsRes.status).toBe(200);
      expect(grantsRes.headers.get("cache-control")).toBeNull();

      identity.readUserProfiles.mockRejectedValueOnce(new Error("kms decrypt error"));
      const decryptFail = await callUsersList({ communitySlug: "parish" });
      expect(decryptFail.status).toBe(500);
      expect(decryptFail.headers.get("cache-control")).toBe("no-store");
      expect(await decryptFail.text()).toBe("");

      tenancy.findCommunityBySlug.mockRejectedValueOnce(new Error("platform db dead"));
      const platformFail = await callUsersList({ communitySlug: "parish" });
      expect(platformFail.status).toBe(500);
      expect(platformFail.headers.get("cache-control")).toBe("no-store");
      expect(await platformFail.text()).toBe("");

      identity.readSession.mockRejectedValueOnce(new Error("identity session db dead"));
      const sessionFail = await callUsersList({ communitySlug: "parish" });
      expect(sessionFail.status).toBe(500);
      expect(sessionFail.headers.get("cache-control")).toBe("no-store");
      expect(await sessionFail.text()).toBe("");
    });

    it("Pin 15: logs on 500 record primitive fields only and leak no fixture, SQL, hostname or stack", async () => {
      const logCalls: { message: string; fields?: Record<string, unknown> }[] = [];
      const bound = deps((message, fields) => {
        logCalls.push({ message, fields });
      });

      const fixtureEmail = "morgan@example.test";
      const sensitiveMessage = `forced error with ${fixtureEmail} and select email from identity.users`;
      identity.readUserProfiles.mockRejectedValueOnce(new Error(sensitiveMessage));

      const res = await callUsersList({ communitySlug: "parish" }, TOKEN, API_HOSTNAME, bound);
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(logCalls).toHaveLength(1);

      const loggedCall = logCalls[0]!;
      expect(loggedCall.fields).toBeDefined();

      for (const value of Object.values(loggedCall.fields ?? {})) {
        const isPrimitive =
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean" ||
          value === null ||
          value === undefined;
        expect(isPrimitive).toBe(true);
      }

      const rendered = util.inspect(loggedCall, { depth: null });
      expect(rendered).not.toContain(fixtureEmail);
      expect(rendered).not.toContain("Morgan");
      expect(rendered).not.toContain("+61491570");
      expect(rendered).not.toContain("select");
      expect(rendered).not.toContain("identity.");
      expect(rendered).not.toContain(API_HOSTNAME);
      expect(rendered).not.toContain("at ");
    });

    it("sortUsers pure function: handles named rows, unnamed rows, null emails, accented names, and ties", () => {
      const items = [
        {
          userId: "00000000-0000-4000-8000-000000000003",
          personId: null,
          name: null,
          email: "charlie@example.com",
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
        {
          userId: "00000000-0000-4000-8000-000000000001",
          personId: "00000000-0000-4000-8000-000000000010",
          name: { given: "Bob", family: "Smith" },
          email: "bob@example.com",
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
        {
          userId: "00000000-0000-4000-8000-000000000002",
          personId: "00000000-0000-4000-8000-000000000011",
          name: { given: "Alice", family: "Smith" },
          email: "alice@example.com",
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
        {
          userId: "00000000-0000-4000-8000-000000000004",
          personId: null,
          name: null,
          email: null,
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
        {
          userId: "00000000-0000-4000-8000-000000000005",
          personId: "00000000-0000-4000-8000-000000000012",
          name: { given: "Chloë", family: "Brown" },
          email: "chloe2@example.com",
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
        {
          userId: "00000000-0000-4000-8000-000000000006",
          personId: "00000000-0000-4000-8000-000000000013",
          name: { given: "Chloe", family: "Brown" },
          email: "chloe1@example.com",
          accountName: null,
          phone: null,
          minor: false,
          awaitingSetupCode: false,
          status: "active" as const,
        },
      ];

      const sorted = sortUsers(items);
      expect(sorted.map((u) => u.userId)).toEqual([
        "00000000-0000-4000-8000-000000000006",
        "00000000-0000-4000-8000-000000000005",
        "00000000-0000-4000-8000-000000000002",
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000003",
        "00000000-0000-4000-8000-000000000004",
      ]);
    });

    it("task 5: sortUsers orders by contact name, then account name, then email, then user id", () => {
      const base = {
        personId: null,
        phone: null,
        minor: false,
        awaitingSetupCode: false,
        status: "active" as const,
      };
      const items = [
        {
          ...base,
          userId: "00000000-0000-4000-8000-000000000001",
          name: null,
          accountName: null,
          email: "aaa@example.test",
        },
        {
          ...base,
          userId: "00000000-0000-4000-8000-000000000002",
          name: null,
          accountName: "Zed Account",
          email: "zzz@example.test",
        },
        {
          ...base,
          userId: "00000000-0000-4000-8000-000000000003",
          name: null,
          accountName: "Amy Account",
          email: "mmm@example.test",
        },
        {
          ...base,
          userId: "00000000-0000-4000-8000-000000000004",
          name: { given: "Zoe", family: "Zimmer" },
          accountName: null,
          email: "zoe@example.test",
        },
        {
          ...base,
          userId: "00000000-0000-4000-8000-000000000005",
          name: null,
          accountName: "Amy Account",
          email: "bbb@example.test",
        },
      ];
      expect(sortUsers(items).map((u) => u.userId)).toEqual([
        "00000000-0000-4000-8000-000000000004",
        "00000000-0000-4000-8000-000000000005",
        "00000000-0000-4000-8000-000000000003",
        "00000000-0000-4000-8000-000000000002",
        "00000000-0000-4000-8000-000000000001",
      ]);
    });

    it("pin 43 (unit a): users list excludes directory users who have no organisation membership", async () => {
      const nonMemberUser = "00000000-0000-4000-8000-000000000050";
      customOrgGrants = [
        { grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" },
        {
          grant_id: "00000000-0000-4000-8000-000000000051",
          user_id: nonMemberUser,
          role_key: "member",
        },
      ];
      // Only USER is an organisation member
      customMembers = [{ user_id: USER }];

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { users: { userId: string }[] };
      const returnedIds = data.users.map((u) => u.userId);
      expect(returnedIds).toContain(USER);
      expect(returnedIds).not.toContain(nonMemberUser);
    });

    it("pin 43 (unit b): users list excludes organisation members who belong only to a sibling community", async () => {
      const siblingMemberUser = "00000000-0000-4000-8000-000000000060";
      const acceptedInviteUser = "00000000-0000-4000-8000-000000000070";
      customOrgGrants = [{ grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" }];
      // Membership query with community filter answers only USER and the accepted-invite member for this community
      customMembers = [{ user_id: USER }, { user_id: acceptedInviteUser }];

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { users: { userId: string }[] };
      const returnedIds = data.users.map((u) => u.userId);
      expect(returnedIds).toContain(USER);
      expect(returnedIds).toContain(acceptedInviteUser);
      expect(returnedIds).not.toContain(siblingMemberUser);
    });

    it("maps awaitingSetupCode from readSetupCodeStatus case-insensitively", async () => {
      const otherUser = "00000000-0000-4000-8000-0000000000aa";
      customOrgGrants = [
        { grant_id: ORG_GRANT, user_id: USER, role_key: "org_owner" },
        { grant_id: "00000000-0000-4000-8000-0000000000ab", user_id: otherUser, role_key: "staff" },
      ];
      identity.readSetupCodeStatus.mockResolvedValueOnce([
        { userId: otherUser.toUpperCase(), awaitingSetupCode: true },
        { userId: USER, awaitingSetupCode: false },
      ]);

      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      const body = listUsersResponse.parse(await res.json());
      const byId = new Map(body.users.map((u) => [u.userId, u.awaitingSetupCode]));
      expect(byId.get(USER)).toBe(false);
      expect(byId.get(otherUser)).toBe(true);
    });

    it("b2b pin 10f (unit): allows() ignores grants of a deactivated member or a user with no membership row", async () => {
      customMemberStatuses = [{ user_id: USER, status: "deactivated" }];
      const deactRes = await callUsersList({ communitySlug: "parish" });
      expect(deactRes.status).toBe(403);
      expect(await deactRes.text()).toBe("");

      customMemberStatuses = [];
      const noRowRes = await callUsersList({ communitySlug: "parish" });
      expect(noRowRes.status).toBe(403);
      expect(await noRowRes.text()).toBe("");
    });

    it("users/list sets status to null when a listed user has no membership status row", async () => {
      const noStatusUser = "00000000-0000-4000-8000-000000000091";
      customMembers = [{ user_id: USER }, { user_id: noStatusUser }];
      customMemberStatuses = [{ user_id: USER, status: "active" }];
      const res = await callUsersList({ communitySlug: "parish" });
      expect(res.status).toBe(200);
      const body = listUsersResponse.parse(await res.json());
      const byId = new Map(body.users.map((u) => [u.userId, u.status]));
      expect(byId.get(USER)).toBe("active");
      expect(byId.get(noStatusUser)).toBeNull();
    });
  });

  describe("POST /v1/access/members/deactivate and /reactivate", () => {
    const TARGET = "00000000-0000-4000-8000-000000000099";

    it("forwards deactivate and reactivate to setMemberStatus and maps self, not_found, forbidden", async () => {
      access.setMemberStatus.mockResolvedValueOnce(undefined);
      const okDeact = await route("/v1/access/members/deactivate").handle(
        request(
          "/v1/access/members/deactivate",
          API_HOSTNAME,
          { communitySlug: "parish", userId: TARGET },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(okDeact.status).toBe(200);
      expect(okDeact.headers.get("cache-control")).toBe("no-store");
      expect(await okDeact.json()).toEqual({});
      expect(access.setMemberStatus).toHaveBeenCalledWith(expect.anything(), {
        now: new Date("2026-10-11T00:00:00.000Z"),
        userId: TARGET,
        status: "deactivated",
        actorUserId: USER,
        fromApp: false,
      });

      access.setMemberStatus.mockResolvedValueOnce(undefined);
      const okReact = await route("/v1/access/members/reactivate").handle(
        request(
          "/v1/access/members/reactivate",
          API_HOSTNAME,
          { communitySlug: "parish", userId: TARGET },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(okReact.status).toBe(200);
      expect(await okReact.json()).toEqual({});

      access.setMemberStatus.mockRejectedValueOnce(new access.AccessError("self"));
      const selfRes = await route("/v1/access/members/deactivate").handle(
        request(
          "/v1/access/members/deactivate",
          API_HOSTNAME,
          { communitySlug: "parish", userId: TARGET },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(selfRes.status).toBe(422);
      expect(await selfRes.json()).toEqual({ error: "self" });

      access.setMemberStatus.mockRejectedValueOnce(new access.AccessError("not_found"));
      const notFoundRes = await route("/v1/access/members/reactivate").handle(
        request(
          "/v1/access/members/reactivate",
          API_HOSTNAME,
          { communitySlug: "parish", userId: TARGET },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(notFoundRes.status).toBe(404);

      access.setMemberStatus.mockRejectedValueOnce(new access.AccessError("forbidden"));
      const forbidRes = await route("/v1/access/members/deactivate").handle(
        request(
          "/v1/access/members/deactivate",
          API_HOSTNAME,
          { communitySlug: "parish", userId: TARGET },
          `Bearer ${TOKEN}`,
        ),
      );
      expect(forbidRes.status).toBe(403);
    });
  });

  describe("POST /v1/access/members/remove", () => {
    const TARGET = "00000000-0000-4000-8000-000000000099";
    const PATH = "/v1/access/members/remove";
    let events: string[];

    function call(): Promise<Response> {
      return Promise.resolve(
        route(PATH).handle(
          request(
            PATH,
            API_HOSTNAME,
            { communitySlug: "parish", userId: TARGET },
            `Bearer ${TOKEN}`,
          ),
        ),
      );
    }

    beforeEach(() => {
      events = [];
      access.authoriseMemberRemoval.mockImplementation(() => {
        events.push("authorise");
        return Promise.resolve();
      });
      access.removeMember.mockImplementation(() => {
        events.push("remove");
        return Promise.resolve();
      });
      identity.readSessionFreshness.mockImplementation(() => {
        events.push("read");
        return Promise.resolve({ fresh: true, recovery: false });
      });
      identity.consumeFreshFactor.mockImplementation(() => {
        events.push("spend");
        return Promise.resolve({ outcome: "consumed" });
      });
    });

    it("is a billing read tenant route", () => {
      const found = route(PATH);
      expect(found.surface).toBe("tenant");
      expect(found.billing).toBe("read");
    });

    it("authorises, reads freshness, spends the factor, then authorises again and removes", async () => {
      const response = await call();

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({});
      expect(events).toEqual(["authorise", "read", "spend", "authorise", "remove"]);
      expect(access.removeMember).toHaveBeenCalledWith(expect.anything(), {
        actorUserId: USER,
        userId: TARGET,
      });
    });

    it("returns a refused authorisation before freshness is read or anything is spent", async () => {
      for (const [code, status] of [
        ["forbidden", 403],
        ["self", 422],
        ["not_found", 404],
      ] as const) {
        events.length = 0;
        access.authoriseMemberRemoval.mockImplementationOnce(() => {
          events.push("authorise");
          return Promise.reject(new access.AccessError(code));
        });
        const response = await call();
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(events).toEqual(["authorise"]);
      }
    });

    it("refuses on freshness before spending and removes nothing", async () => {
      identity.readSessionFreshness.mockResolvedValueOnce({ fresh: false, recovery: false });
      const stale = await call();
      expect(stale.status).toBe(403);
      expect(await stale.json()).toEqual({ error: "fresh_required" });

      identity.readSessionFreshness.mockResolvedValueOnce({ fresh: false, recovery: true });
      const recovery = await call();
      expect(recovery.status).toBe(403);
      expect(await recovery.json()).toEqual({ error: "recovery_session" });

      expect(identity.consumeFreshFactor).not.toHaveBeenCalled();
      expect(access.removeMember).not.toHaveBeenCalled();
    });

    it("answers the spend's own not_fresh or recovery outcome and removes nothing", async () => {
      identity.consumeFreshFactor.mockResolvedValueOnce({ outcome: "not_fresh" });
      const stale = await call();
      expect(stale.status).toBe(403);
      expect(await stale.json()).toEqual({ error: "fresh_required" });

      identity.consumeFreshFactor.mockResolvedValueOnce({ outcome: "recovery" });
      const recovery = await call();
      expect(recovery.status).toBe(403);
      expect(await recovery.json()).toEqual({ error: "recovery_session" });

      expect(access.removeMember).not.toHaveBeenCalled();
    });

    it("answers 500 with no body when the removal raises after the spend, and logs the error class only", async () => {
      const logged: { message: string; fields: Record<string, unknown> }[] = [];
      access.removeMember.mockRejectedValueOnce(new Error("forced failure"));

      const response = await withRequest({ requestId: REQUEST_ID }, async () =>
        route(
          PATH,
          deps((message, fields) => logged.push({ message, fields })),
        ).handle(
          request(
            PATH,
            API_HOSTNAME,
            { communitySlug: "parish", userId: TARGET },
            `Bearer ${TOKEN}`,
          ),
        ),
      );

      expect(response.status).toBe(500);
      expect(await response.text()).toBe("");
      expect(events).toContain("spend");
      expect(logged).toHaveLength(1);
      expect(logged[0]?.fields).toMatchObject({ status: 500, errorClass: "Error" });
      expect(JSON.stringify(logged)).not.toContain("forced failure");
    });
  });
});
