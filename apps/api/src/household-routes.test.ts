import { beforeEach, describe, expect, it, vi } from "vitest";
import { withRequest } from "@community-hub/kernel";
import { BillingReadOnly } from "@community-hub/billing";
import { PeopleError } from "@community-hub/people";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";

const identity = vi.hoisted(() => ({
  readSession: vi.fn(),
}));

const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));

const access = vi.hoisted(() => ({
  holdsPermission: vi.fn(),
  holdsAnyGrant: vi.fn(),
  isCommunityAdmin: vi.fn(),
}));

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

const people = vi.hoisted(() => ({
  listHouseholds: vi.fn(),
  readHouseholdDetail: vi.fn(),
  createHousehold: vi.fn(),
  renameHousehold: vi.fn(),
  moveAdult: vi.fn(),
  addMinor: vi.fn(),
  addAdult: vi.fn(),
  linkGuardian: vi.fn(),
  unlinkGuardian: vi.fn(),
  personIsMinor: vi.fn(),
  guardianLinkChildIsMinor: vi.fn(),
  householdHasMinor: vi.fn(),
  hideHousehold: vi.fn(),
  restoreHousehold: vi.fn(),
  updateMinor: vi.fn(),
  moveMinor: vi.fn(),
  hideMinor: vi.fn(),
  restoreMinor: vi.fn(),
  listDeletedChildren: vi.fn(),
}));

const sweeps = vi.hoisted(() => ({
  households: vi.fn(async () => undefined),
  contacts: vi.fn(async () => undefined),
}));

const entitlements = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
}));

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

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return {
    ...actual,
    assertWritable: billing.assertWritable,
  };
});

vi.mock("@community-hub/people", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/people")>("@community-hub/people");
  return {
    ...actual,
    listHouseholds: people.listHouseholds,
    readHouseholdDetail: people.readHouseholdDetail,
    createHousehold: people.createHousehold,
    renameHousehold: people.renameHousehold,
    moveAdult: people.moveAdult,
    addMinor: people.addMinor,
    addAdult: people.addAdult,
    linkGuardian: people.linkGuardian,
    unlinkGuardian: people.unlinkGuardian,
    personIsMinor: people.personIsMinor,
    guardianLinkChildIsMinor: people.guardianLinkChildIsMinor,
    householdHasMinor: people.householdHasMinor,
    hideHousehold: people.hideHousehold,
    restoreHousehold: people.restoreHousehold,
    updateMinor: people.updateMinor,
    moveMinor: people.moveMinor,
    hideMinor: people.hideMinor,
    restoreMinor: people.restoreMinor,
    listDeletedChildren: people.listDeletedChildren,
  };
});

vi.mock("./family-sweep.js", () => ({
  sweepDeletedHouseholds: sweeps.households,
}));

vi.mock("./contact-sweep.js", async () => {
  const actual = await vi.importActual<typeof import("./contact-sweep.js")>("./contact-sweep.js");
  return { ...actual, sweepDeletedContacts: sweeps.contacts };
});

vi.mock("@community-hub/entitlements", () => ({
  readSnapshot: entitlements.readSnapshot,
}));

vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import {
  householdRoutes,
  statusForHouseholds,
  statusForMinorWrites,
  type HouseholdDeps,
} from "./household-routes.js";
import type { RouteContext } from "./gate.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const SLUG = "parish-of-st-mary";
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const FIXED_NOW = new Date("2026-11-01T12:00:00Z");
const TOKEN = "valid-token-example";
const HOUSEHOLD_ID = "00000000-0000-4000-8000-000000000099";
const PERSON_ID = "00000000-0000-4000-8000-000000000005";
const GUARDIAN_ID = "00000000-0000-4000-8000-000000000006";
const LINK_ID = "00000000-0000-4000-8000-000000000007";
const TARGET_HOUSEHOLD_ID = "00000000-0000-4000-8000-000000000098";
const DELETED_CHILD_AT = new Date("2026-10-30T12:00:00.000Z");

function createSnapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: FIXED_NOW,
    planEntitlements: [{ key: "people.households", limit: null }],
    addOnEntitlements: [],
    allocations: ["people.households"],
    toggles: [],
    overrides: [],
    flags: [],
    ...overrides,
  };
}

describe("household read routes (Task 9: list and read)", () => {
  const logCalls: { message: string; fields?: Record<string, unknown> }[] = [];

  function makeDeps(overrides: Partial<HouseholdDeps> = {}): HouseholdDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as HouseholdDeps["kms"],
      keyArn: KEY_ARN,
      now: () => FIXED_NOW,
      apiHostname: API_HOSTNAME,
      files: undefined,
      log: (message, fields) => {
        logCalls.push(fields !== undefined ? { message, fields } : { message });
      },
      guardLog: () => undefined,
      ...overrides,
    };
  }

  function request(
    pathName: string,
    hostname: string,
    body: unknown,
    authorization?: string,
  ): Request {
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": hostname,
    });
    if (authorization !== undefined) {
      headers.set("authorization", authorization);
    }
    return new Request(`http://127.0.0.1${pathName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  function route(pathName: string, bound: HouseholdDeps = makeDeps()) {
    const found = householdRoutes(bound).find((item) => item.pattern === pathName);
    if (found === undefined) {
      throw new Error(`Route not found: ${pathName}`);
    }
    return found;
  }

  async function call(
    pathName: string,
    body: unknown,
    authorization?: string,
    hostname = API_HOSTNAME,
    bound: HouseholdDeps = makeDeps(),
  ): Promise<Response> {
    const targetRoute = route(pathName, bound);
    const context: RouteContext = {
      pattern: targetRoute.pattern,
      billing: targetRoute.billing,
    };
    const authHeader = authorization === undefined ? `Bearer ${TOKEN}` : authorization;
    return withRequest({ requestId: REQUEST_ID }, async () =>
      targetRoute.handle(
        request(pathName, hostname, body, authHeader === "" ? undefined : authHeader),
        context,
      ),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    logCalls.length = 0;

    identity.readSession.mockResolvedValue({
      userId: USER,
      createdAt: FIXED_NOW,
      expiresAt: new Date(FIXED_NOW.getTime() + 3600_000),
    });

    tenancy.findCommunityBySlug.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: SLUG,
    });

    access.holdsPermission.mockResolvedValue(true);
    access.holdsAnyGrant.mockResolvedValue(true);
    // Not a Community Admin unless a test says so: a child is a count for everyone else.
    access.isCommunityAdmin.mockResolvedValue(false);
    billing.assertWritable.mockResolvedValue("ok");
    entitlements.readSnapshot.mockResolvedValue(createSnapshot());

    db.withAppTransaction.mockImplementation((_sql, _scope, callback) => callback({} as never));

    people.listHouseholds.mockResolvedValue({
      items: [
        {
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "Smith Family",
          adultCount: 2,
        },
      ],
      nextCursor: null,
    });

    people.readHouseholdDetail.mockResolvedValue({
      householdId: HOUSEHOLD_ID,
      version: 1,
      label: "Smith Family",
      adults: [
        {
          personId: USER,
          givenName: "John",
          familyName: "Smith",
          version: 1,
        },
      ],
      guardians: [],
    });

    people.createHousehold.mockResolvedValue({
      householdId: HOUSEHOLD_ID,
      version: 1,
    });
    people.renameHousehold.mockResolvedValue({ version: 2 });
    people.moveAdult.mockResolvedValue({ version: 2 });
    people.addMinor.mockResolvedValue({ personId: PERSON_ID, linkId: LINK_ID });
    people.addAdult.mockResolvedValue({ personId: PERSON_ID });
    people.linkGuardian.mockResolvedValue({ linkId: LINK_ID });
    people.unlinkGuardian.mockResolvedValue(undefined);
    // A family without a child, and an adult target, unless a test says otherwise.
    people.personIsMinor.mockResolvedValue(false);
    people.guardianLinkChildIsMinor.mockResolvedValue(false);
    people.householdHasMinor.mockResolvedValue(false);
    people.hideHousehold.mockResolvedValue({
      householdId: HOUSEHOLD_ID,
      version: 2,
      purgeAfter: new Date("2027-01-01T00:00:00Z"),
    });
    people.restoreHousehold.mockResolvedValue({ householdId: HOUSEHOLD_ID, version: 3 });
    people.updateMinor.mockResolvedValue({ version: 2 });
    people.moveMinor.mockResolvedValue({
      version: 2,
      householdId: TARGET_HOUSEHOLD_ID,
      guardianLinkId: LINK_ID,
    });
    people.hideMinor.mockResolvedValue({
      version: 2,
      purgeAfter: new Date("2027-01-01T00:00:00Z"),
    });
    people.restoreMinor.mockResolvedValue({ version: 3 });
    people.listDeletedChildren.mockResolvedValue([]);
    sweeps.households.mockClear();
    sweeps.contacts.mockClear();
  });

  describe("Route registration and properties", () => {
    it("registers list and read routes as tenant surface with billing: 'read'", () => {
      const routes = householdRoutes(makeDeps());
      const listRoute = routes.find((r) => r.pattern === "/v1/households/list");
      const readRoute = routes.find((r) => r.pattern === "/v1/households/read");

      expect(listRoute).toBeDefined();
      expect(listRoute?.method).toBe("POST");
      expect(listRoute?.surface).toBe("tenant");
      expect(listRoute?.billing).toBe("read");

      expect(readRoute).toBeDefined();
      expect(readRoute?.method).toBe("POST");
      expect(readRoute?.surface).toBe("tenant");
      expect(readRoute?.billing).toBe("read");
    });
  });

  describe("Validation & Strict bodies (Pin 10)", () => {
    it("rejects bodies with extra keys on households/list (400)", async () => {
      const res = await call("/v1/households/list", {
        communitySlug: SLUG,
        includeRestricted: true,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    });

    it("rejects bodies with isMinor, orgId, or communityId on households/read (400)", async () => {
      for (const extraKey of ["includeRestricted", "isMinor", "orgId", "communityId"]) {
        const res = await call("/v1/households/read", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          [extraKey]: "forbidden",
        });
        expect(res.status).toBe(400);
        expect(await res.text()).toBe("");
      }
    });

    it("rejects limit > 25 on households/list (400)", async () => {
      const res = await call("/v1/households/list", {
        communitySlug: SLUG,
        limit: 26,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    });

    it("rejects malformed json (400)", async () => {
      const targetRoute = route("/v1/households/list");
      const context: RouteContext = {
        pattern: targetRoute.pattern,
        billing: targetRoute.billing,
      };
      const badReq = new Request("http://127.0.0.1/v1/households/list", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": API_HOSTNAME,
          authorization: `Bearer ${TOKEN}`,
        },
        body: "{ bad json",
      });
      const res = await withRequest({ requestId: REQUEST_ID }, async () =>
        targetRoute.handle(badReq, context),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    });
  });

  describe("Authentication & Hostname", () => {
    it("rejects requests missing bearer token (401)", async () => {
      const res = await call("/v1/households/list", { communitySlug: SLUG }, "");
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    });

    it("rejects invalid / expired session (401)", async () => {
      identity.readSession.mockResolvedValueOnce(null);
      const res = await call("/v1/households/list", { communitySlug: SLUG });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    });

    it("rejects foreign hostname header (404)", async () => {
      const res = await call(
        "/v1/households/list",
        { communitySlug: SLUG },
        `Bearer ${TOKEN}`,
        "wrong-host.test",
      );
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    });
  });

  describe("Slug & Stranger Isolation (Pin 19)", () => {
    it("returns empty 403 when community slug is not found", async () => {
      tenancy.findCommunityBySlug.mockResolvedValueOnce(null);
      const res = await call("/v1/households/list", { communitySlug: "non-existent" });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
    });
  });

  describe("Entitlement check (Pin 13)", () => {
    it("refuses with 403 when people.households is disabled", async () => {
      entitlements.readSnapshot.mockResolvedValueOnce(
        createSnapshot({
          planEntitlements: [],
          allocations: [],
        }),
      );
      const res = await call("/v1/households/list", { communitySlug: SLUG });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
    });

    it("allows with 200 when people.directory is disabled and people.households is enabled", async () => {
      entitlements.readSnapshot.mockResolvedValueOnce(
        createSnapshot({
          planEntitlements: [{ key: "people.households", limit: null }],
          allocations: ["people.households"],
        }),
      );
      const res = await call("/v1/households/list", { communitySlug: SLUG });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { items: unknown[] };
      expect(data.items).toHaveLength(1);
    });
  });

  describe("Billing guard: read routes are allowed during read_only (Pin 14)", () => {
    it("allows list and read even when organisation is in read-only billing state", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));

      const listRes = await call("/v1/households/list", { communitySlug: SLUG });
      expect(listRes.status).toBe(200);

      const readRes = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(readRes.status).toBe(200);
    });
  });

  describe("Permission Matrix (Pin 11)", () => {
    it("households/list: requires people.view; refuses people.manage only or people.restricted.read only with 403", async () => {
      // Caller with people.manage only
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.manage";
      });

      const resManage = await call("/v1/households/list", { communitySlug: SLUG });
      expect(resManage.status).toBe(403);
      expect(await resManage.text()).toBe("");
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          actorKind: "user",
          actorId: USER,
          action: "people.permission.denied",
          purpose: "people.person.view",
          targetIds: [ORG, COMMUNITY],
        }),
      );

      // Caller with people.restricted.read only
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.restricted.read";
      });

      const resRestricted = await call("/v1/households/list", { communitySlug: SLUG });
      expect(resRestricted.status).toBe(403);
      expect(await resRestricted.text()).toBe("");

      // Caller with people.view
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.view";
      });

      const resView = await call("/v1/households/list", { communitySlug: SLUG });
      expect(resView.status).toBe(200);
    });

    it("households/read: requires people.view OR people.restricted.read; refuses people.manage only with 403", async () => {
      // Caller with people.manage only
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.manage";
      });

      const resManage = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(resManage.status).toBe(403);
      expect(await resManage.text()).toBe("");
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          actorKind: "user",
          actorId: USER,
          action: "people.permission.denied",
          purpose: "people.person.view",
          targetIds: [ORG, COMMUNITY],
        }),
      );

      // Caller with people.view only
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.view";
      });

      const resView = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(resView.status).toBe(200);

      // Caller with people.restricted.read only (safeguarding officer)
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.restricted.read";
      });

      const resRestricted = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(resRestricted.status).toBe(200);
    });
  });

  describe("Restricted derivation & Field redaction (Pins 9 & 10)", () => {
    it("passes includeRestricted: false when caller lacks people.restricted.read on list and read", async () => {
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.view";
      });

      await call("/v1/households/list", { communitySlug: SLUG });
      expect(people.listHouseholds).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({
          includeRestricted: false,
          includeLifeEventCount: false,
          actorUserId: USER,
        }),
      );

      await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(people.readHouseholdDetail).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({
          includeRestricted: false,
          childView: "presence",
          householdId: HOUSEHOLD_ID,
          actorUserId: USER,
        }),
      );
    });

    it("passes includeRestricted: true, and childView presence, when caller holds people.restricted.read but is not a Community Admin (pin 73)", async () => {
      access.holdsPermission.mockImplementation(async (_tx, _userId, perm) => {
        return perm === "people.view" || perm === "people.restricted.read";
      });

      await call("/v1/households/list", { communitySlug: SLUG });
      expect(people.listHouseholds).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({
          includeRestricted: true,
          includeLifeEventCount: true,
          actorUserId: USER,
        }),
      );

      await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(people.readHouseholdDetail).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({
          includeRestricted: true,
          childView: "presence",
          householdId: HOUSEHOLD_ID,
          actorUserId: USER,
        }),
      );
      expect(access.isCommunityAdmin).toHaveBeenCalledTimes(1);
    });

    it("passes childView admin only when isCommunityAdmin says so, and not for people.restricted.read alone (pin 73)", async () => {
      access.holdsPermission.mockResolvedValue(true);
      access.isCommunityAdmin.mockResolvedValue(true);
      await call("/v1/households/read", { communitySlug: SLUG, householdId: HOUSEHOLD_ID });
      expect(people.readHouseholdDetail).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({ childView: "admin", actorUserId: USER }),
      );

      // Every permission, but no Community Admin grant: still the presence view.
      people.readHouseholdDetail.mockClear();
      access.isCommunityAdmin.mockResolvedValue(false);
      await call("/v1/households/read", { communitySlug: SLUG, householdId: HOUSEHOLD_ID });
      expect(people.readHouseholdDetail).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        expect.objectContaining({ childView: "presence" }),
      );
    });

    it("does not ask isCommunityAdmin when the caller may not read at all, and the refusal stays empty", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const res = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expect(access.isCommunityAdmin).not.toHaveBeenCalled();
      expect(people.readHouseholdDetail).not.toHaveBeenCalled();
    });
  });

  describe("Tenant scope and Not Found (Pins 12 & 15)", () => {
    it("returns empty 404 when readHouseholdDetail returns null (absent, cross-community or cross-org)", async () => {
      people.readHouseholdDetail.mockResolvedValueOnce(null);

      const res = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    });

    it("returns empty 404 when readHouseholdDetail throws not_found PeopleError", async () => {
      people.readHouseholdDetail.mockRejectedValueOnce(new PeopleError("not_found"));

      const res = await call("/v1/households/read", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    });
  });

  describe("Log & Audit Hygiene (Pin 16)", () => {
    it("logs only route path, status, and requestId with no personal data or names", async () => {
      await call("/v1/households/list", { communitySlug: SLUG });

      expect(logCalls).toContainEqual({
        message: "request",
        fields: {
          path: "/v1/households/list",
          status: 200,
          requestId: REQUEST_ID,
        },
      });

      // Assert no personal name in logged fields
      for (const call of logCalls) {
        const str = JSON.stringify(call);
        expect(str).not.toContain("Smith");
        expect(str).not.toContain("John");
      }
    });
  });

  describe("Household Write Routes (Task 10)", () => {
    describe("Route registration and properties", () => {
      it("registers all seven write routes as tenant surface with billing: 'write'", () => {
        const routes = householdRoutes(makeDeps());
        const patterns = [
          "/v1/households/create",
          "/v1/households/rename",
          "/v1/households/members/move-adult",
          "/v1/households/members/add-minor",
          "/v1/households/members/add-adult",
          "/v1/households/guardians/link",
          "/v1/households/guardians/unlink",
        ];

        for (const pattern of patterns) {
          const r = routes.find((item) => item.pattern === pattern);
          expect(r).toBeDefined();
          expect(r?.method).toBe("POST");
          expect(r?.surface).toBe("tenant");
          expect(r?.billing).toBe("write");
        }
      });
    });

    describe("Strict bodies and Validation (Pin 10)", () => {
      it("rejects extra keys on all write routes with 400", async () => {
        const resCreate = await call("/v1/households/create", {
          communitySlug: SLUG,
          includeRestricted: true,
        });
        expect(resCreate.status).toBe(400);

        const resRename = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New Name",
          isMinor: false,
        });
        expect(resRename.status).toBe(400);

        const resMove = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
          communityId: COMMUNITY,
        });
        expect(resMove.status).toBe(400);

        const resAdd = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "2015-05-10",
          guardianId: GUARDIAN_ID,
          orgId: ORG,
        });
        expect(resAdd.status).toBe(400);

        for (const key of [
          "isMinor",
          "declaredAdult",
          "orgId",
          "communityId",
          "personId",
          "version",
        ]) {
          const res = await call("/v1/households/members/add-adult", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            givenName: "Alice",
            familyName: "Smith",
            [key]: "disallowed",
          });
          expect(res.status).toBe(400);
        }

        const resLink = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
          includeRestricted: false,
        });
        expect(resLink.status).toBe(400);

        const resUnlink = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
          orgId: ORG,
        });
        expect(resUnlink.status).toBe(400);
      });
    });

    describe("Billing Guard: write routes return 402 on read_only (Pin 14)", () => {
      it("blocks all seven write routes with empty 402 when organisation is read-only", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [
              { key: "people.households", limit: null },
              { key: "people.directory", limit: null },
            ],
            allocations: ["people.households", "people.directory"],
          }),
        );
        billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));

        const calls = [
          call("/v1/households/create", { communitySlug: SLUG }),
          call("/v1/households/rename", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            version: 1,
            label: "New Name",
          }),
          call("/v1/households/members/move-adult", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            personId: PERSON_ID,
            version: 1,
          }),
          call("/v1/households/members/add-minor", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            givenName: "Tommy",
            familyName: "Smith",
            dateOfBirth: "2015-05-10",
            guardianId: GUARDIAN_ID,
          }),
          call("/v1/households/members/add-adult", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            givenName: "Alice",
            familyName: "Smith",
          }),
          call("/v1/households/guardians/link", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            guardianId: GUARDIAN_ID,
            childId: PERSON_ID,
          }),
          call("/v1/households/guardians/unlink", {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            linkId: LINK_ID,
          }),
        ];

        for (const p of calls) {
          const res = await p;
          expect(res.status).toBe(402);
          expect(await res.text()).toBe("");
        }
      });
    });

    describe("Entitlement check on write routes (Pin 13)", () => {
      it("refuses write routes with 403 when people.households is disabled", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [],
            allocations: [],
          }),
        );

        const res = await call("/v1/households/create", { communitySlug: SLUG });
        expect(res.status).toBe(403);
        expect(await res.text()).toBe("");
      });

      it("allows household create when people.directory is disabled and people.households is enabled", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [{ key: "people.households", limit: null }],
            allocations: ["people.households"],
          }),
        );

        const res = await call("/v1/households/create", { communitySlug: SLUG });
        expect(res.status).toBe(201);
      });

      it("create and move-adult succeed when people.directory is disabled", async () => {
        const resCreate = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resCreate.status).toBe(201);

        const resMove = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resMove.status).toBe(200);
      });
    });

    describe("Permission Matrix on write routes (Pin 11)", () => {
      it("households/create: requires people.manage; refuses view or restricted.read only with 403", async () => {
        // Caller with view only
        access.holdsPermission.mockImplementation(async (_tx, _u, perm) => perm === "people.view");
        db.appendAuditEvent.mockClear();
        const resView = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resView.status).toBe(403);
        expect(await resView.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with restricted.read only
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        const resRestricted = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resRestricted.status).toBe(403);
        expect(await resRestricted.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with manage
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        db.appendAuditEvent.mockClear();
        const resManage = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resManage.status).toBe(201);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("households/rename: requires BOTH people.manage AND people.restricted.read", async () => {
        // Caller with view only
        access.holdsPermission.mockImplementation(async (_tx, _u, perm) => perm === "people.view");
        db.appendAuditEvent.mockClear();
        const resView = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resView.status).toBe(403);
        expect(await resView.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with restricted only
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        const resRestricted = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resRestricted.status).toBe(403);
        expect(await resRestricted.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with manage only -> 403 (needs restricted.read too)
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        db.appendAuditEvent.mockClear();
        const resManageOnly = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resManageOnly.status).toBe(403);
        expect(await resManageOnly.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with both manage and restricted.read
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage" || perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        const resBoth = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resBoth.status).toBe(200);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("households/rename: a family with a child is a Community Admin's, refused before the rename runs (pin 76)", async () => {
        const body = { communitySlug: SLUG, householdId: HOUSEHOLD_ID, version: 1, label: "New" };
        people.householdHasMinor.mockResolvedValue(true);

        // holdsPermission answers true for every permission, and the caller is not an admin.
        const refused = await call("/v1/households/rename", body);
        expect(refused.status).toBe(403);
        expect(await refused.text()).toBe("");
        expect(people.renameHousehold).not.toHaveBeenCalled();
        // The family is locked while it is asked about, so a child being added is counted.
        expect(people.householdHasMinor).toHaveBeenCalledWith(expect.anything(), HOUSEHOLD_ID, {
          lock: "update",
        });
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // A caller without the permissions is refused by today's gate: the family is not asked.
        access.holdsPermission.mockResolvedValue(false);
        people.householdHasMinor.mockClear();
        expect((await call("/v1/households/rename", body)).status).toBe(403);
        expect(people.householdHasMinor).not.toHaveBeenCalled();

        access.holdsPermission.mockResolvedValue(true);
        access.isCommunityAdmin.mockResolvedValue(true);
        db.appendAuditEvent.mockClear();
        expect((await call("/v1/households/rename", body)).status).toBe(200);
        expect(people.renameHousehold).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("move-adult: requires BOTH people.manage AND people.restricted.read (Pin 11)", async () => {
        // Caller with manage only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        db.appendAuditEvent.mockClear();
        const resManageOnly = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resManageOnly.status).toBe(403);
        expect(await resManageOnly.text()).toBe("");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with restricted.read only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        const resRestrictedOnly = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resRestrictedOnly.status).toBe(403);
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with BOTH -> 200
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage" || perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        const resBoth = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resBoth.status).toBe(200);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("add-minor: needs the community_admin role, whatever people permissions the caller holds (pin 74)", async () => {
        const body = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "2015-05-10",
          guardianId: GUARDIAN_ID,
        };
        // Not a Community Admin: 403 with both permissions, with one, and with neither. The denial
        // keeps its purpose.
        for (const [held, purpose] of [
          [["people.manage", "people.restricted.read"], "people.restricted.read"],
          [["people.manage"], "people.restricted.read"],
          [["people.restricted.read"], "people.person.manage"],
          [[], "people.person.manage"],
        ] as const) {
          access.holdsPermission.mockImplementation(async (_tx, _u, perm) =>
            (held as readonly string[]).includes(perm),
          );
          db.appendAuditEvent.mockClear();
          const refused = await call("/v1/households/members/add-minor", body);
          expect(refused.status, held.join()).toBe(403);
          expect(await refused.text()).toBe("");
          expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
          expect(db.appendAuditEvent).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              actorKind: "user",
              actorId: USER,
              action: "people.permission.denied",
              purpose,
              targetIds: [ORG, COMMUNITY],
            }),
          );
        }
        expect(people.addMinor).not.toHaveBeenCalled();

        // The role alone is enough.
        access.holdsPermission.mockResolvedValue(false);
        access.isCommunityAdmin.mockResolvedValue(true);
        db.appendAuditEvent.mockClear();
        const added = await call("/v1/households/members/add-minor", body);
        expect(added.status).toBe(201);
        expect(await added.json()).toEqual({ personId: PERSON_ID, linkId: LINK_ID });
        expect(access.isCommunityAdmin).toHaveBeenLastCalledWith(expect.anything(), USER);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("guardians/link: an adult target needs BOTH people.manage AND people.restricted.read; a child's link is a Community Admin's (Pin 11, pin 75)", async () => {
        // Link with manage only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        people.linkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resManageOnly = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resManageOnly.status).toBe(403);
        expect(await resManageOnly.text()).toBe("");
        expect(people.linkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Link with restricted only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        people.linkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resRestrictedOnly = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resRestrictedOnly.status).toBe(403);
        expect(await resRestrictedOnly.text()).toBe("");
        expect(people.linkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Link with view only -> 403
        access.holdsPermission.mockImplementation(async (_tx, _u, perm) => perm === "people.view");
        people.linkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resViewOnly = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resViewOnly.status).toBe(403);
        expect(await resViewOnly.text()).toBe("");
        expect(people.linkGuardian).not.toHaveBeenCalled();

        // Both -> 201
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage" || perm === "people.restricted.read",
        );
        people.linkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resBoth = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resBoth.status).toBe(201);
        expect(people.linkGuardian).toHaveBeenCalled();
        expect(db.appendAuditEvent).not.toHaveBeenCalled();

        // The same permissions and a child as the target: the 404 of a missing person.
        const body = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        };
        people.personIsMinor.mockResolvedValue(true);
        people.linkGuardian.mockClear();
        const child = await call("/v1/households/guardians/link", body);
        expect(child.status).toBe(404);
        expect(await child.text()).toBe("");
        expect(people.personIsMinor).toHaveBeenLastCalledWith(expect.anything(), PERSON_ID);
        expect(people.linkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
        people.personIsMinor.mockResolvedValue(null);
        people.linkGuardian.mockRejectedValueOnce(new PeopleError("not_found"));
        const missing = await call("/v1/households/guardians/link", body);
        expect(missing.status).toBe(404);
        expect(await missing.text()).toBe("");
        expect([...missing.headers.entries()]).toEqual([...child.headers.entries()]);

        // A Community Admin links the child on the role alone. Only the child's id is a minor here:
        // a guardian who were one is refused as a missing person (pin 134, below).
        people.personIsMinor.mockImplementation(async (_tx, id) => id === PERSON_ID);
        access.isCommunityAdmin.mockResolvedValue(true);
        access.holdsPermission.mockResolvedValue(false);
        people.linkGuardian.mockClear();
        const admin = await call("/v1/households/guardians/link", body);
        expect(admin.status).toBe(201);
        expect(await admin.json()).toEqual({ linkId: LINK_ID });
        expect(people.linkGuardian).toHaveBeenCalledTimes(1);

        // The role adds nothing to an adult target.
        people.personIsMinor.mockResolvedValue(false);
        people.linkGuardian.mockClear();
        expect((await call("/v1/households/guardians/link", body)).status).toBe(403);
        expect(people.linkGuardian).not.toHaveBeenCalled();
      });

      it("guardians/link: a guardian who is a child gets the 404 of a missing guardian, whoever asks, and the permission gate still comes first (checkpoint 2, L4, pin 134)", async () => {
        const body = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        };
        const link = () => call("/v1/households/guardians/link", body);
        const permitted = async (_tx: unknown, _userId: string, perm: string) =>
          perm === "people.manage" || perm === "people.restricted.read";

        for (const [who, isAdmin] of [
          ["a permitted caller who is not a Community Admin", false],
          ["a Community Admin", true],
        ] as const) {
          access.isCommunityAdmin.mockResolvedValue(isAdmin);
          access.holdsPermission.mockImplementation(permitted);

          // The guardian is the child here, and the target child is an adult's id, so the child
          // gate cannot be what answers.
          people.personIsMinor.mockImplementation(async (_tx, id) => id === GUARDIAN_ID);
          people.linkGuardian.mockClear();
          const asChild = await link();
          expect(asChild.status, who).toBe(404);
          expect(await asChild.text(), who).toBe("");
          expect(people.linkGuardian, who).not.toHaveBeenCalled();

          // A guardian who does not exist: the module answers not_found.
          people.personIsMinor.mockImplementation(async () => null);
          people.linkGuardian.mockRejectedValueOnce(new PeopleError("not_found"));
          const asMissing = await link();
          expect(asMissing.status, who).toBe(404);
          expect(await asMissing.text(), who).toBe("");
          expect([...asChild.headers.entries()], who).toEqual([...asMissing.headers.entries()]);
        }

        // A caller without the permissions is refused first, whoever the guardian is.
        access.isCommunityAdmin.mockResolvedValue(false);
        access.holdsPermission.mockResolvedValue(false);
        people.personIsMinor.mockImplementation(async (_tx, id) => id === GUARDIAN_ID);
        people.linkGuardian.mockClear();
        const refused = await link();
        expect(refused.status).toBe(403);
        expect(people.linkGuardian).not.toHaveBeenCalled();
      });

      it("guardians/unlink: an adult target needs BOTH people.manage AND people.restricted.read; a child's link is a Community Admin's (Pin 11)", async () => {
        // Unlink with manage only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        people.unlinkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resManageOnly = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resManageOnly.status).toBe(403);
        expect(await resManageOnly.text()).toBe("");
        expect(people.unlinkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Unlink with restricted only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        people.unlinkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resRestrictedOnly = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resRestrictedOnly.status).toBe(403);
        expect(await resRestrictedOnly.text()).toBe("");
        expect(people.unlinkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Unlink with view only -> 403
        access.holdsPermission.mockImplementation(async (_tx, _u, perm) => perm === "people.view");
        people.unlinkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resViewOnly = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resViewOnly.status).toBe(403);
        expect(await resViewOnly.text()).toBe("");
        expect(people.unlinkGuardian).not.toHaveBeenCalled();

        // Both -> 200
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage" || perm === "people.restricted.read",
        );
        people.unlinkGuardian.mockClear();
        db.appendAuditEvent.mockClear();
        const resBoth = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resBoth.status).toBe(200);
        expect(people.unlinkGuardian).toHaveBeenCalled();

        // The same permissions and a child's link: the 404 of a missing link.
        const body = { communitySlug: SLUG, householdId: HOUSEHOLD_ID, linkId: LINK_ID };
        people.guardianLinkChildIsMinor.mockResolvedValue(true);
        people.unlinkGuardian.mockClear();
        const child = await call("/v1/households/guardians/unlink", body);
        expect(child.status).toBe(404);
        expect(await child.text()).toBe("");
        expect(people.guardianLinkChildIsMinor).toHaveBeenLastCalledWith(expect.anything(), {
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(people.unlinkGuardian).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
        people.guardianLinkChildIsMinor.mockResolvedValue(null);
        people.unlinkGuardian.mockRejectedValueOnce(new PeopleError("not_found"));
        const missing = await call("/v1/households/guardians/unlink", body);
        expect(missing.status).toBe(404);
        expect(await missing.text()).toBe("");
        expect([...missing.headers.entries()]).toEqual([...child.headers.entries()]);

        // A Community Admin unlinks on the role alone.
        people.guardianLinkChildIsMinor.mockResolvedValue(true);
        access.isCommunityAdmin.mockResolvedValue(true);
        access.holdsPermission.mockResolvedValue(false);
        people.unlinkGuardian.mockClear();
        const admin = await call("/v1/households/guardians/unlink", body);
        expect(admin.status).toBe(200);
        expect(await admin.json()).toEqual({});
        expect(people.unlinkGuardian).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });
    });

    describe("Argument forwarding and response integrity for household routes (finding 3)", () => {
      it("forwards token to readSession", async () => {
        identity.readSession.mockClear();
        await call(
          "/v1/households/list",
          { communitySlug: SLUG },
          "Bearer custom-bearer-token-123",
        );
        expect(identity.readSession).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            accessToken: "custom-bearer-token-123",
            now: FIXED_NOW,
          }),
        );
      });

      it("forwards cursor and limit to listHouseholds and passes includeRestricted", async () => {
        access.holdsPermission.mockImplementation(async (_tx, _u, perm) => perm === "people.view");
        people.listHouseholds.mockClear();
        await call("/v1/households/list", {
          communitySlug: SLUG,
          cursor: "token-abc-999",
          limit: 17,
        });
        expect(people.listHouseholds).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            cursor: "token-abc-999",
            limit: 17,
            includeRestricted: false,
            actorUserId: USER,
          }),
        );

        // When cursor and limit omitted
        people.listHouseholds.mockClear();
        await call("/v1/households/list", { communitySlug: SLUG });
        const lastCallArgs = people.listHouseholds.mock.calls[0]?.[3] as Record<string, unknown>;
        expect(lastCallArgs.cursor).toBeNull();
        expect(lastCallArgs.limit).toBeUndefined();
      });

      it("forwards arguments to readHouseholdDetail and returns the detail result in the response body", async () => {
        const mockDetail = {
          householdId: HOUSEHOLD_ID,
          version: 3,
          label: "Unique Detail Label",
          adults: [],
          guardians: [],
        };
        people.readHouseholdDetail.mockResolvedValueOnce(mockDetail);
        access.holdsPermission.mockResolvedValue(true);

        const res = await call("/v1/households/read", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(mockDetail);
        expect(people.readHouseholdDetail).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            householdId: HOUSEHOLD_ID,
            includeRestricted: true,
            childView: "presence",
            actorUserId: USER,
          }),
        );
      });

      it("forwards arguments to createHousehold including label", async () => {
        people.createHousehold.mockClear();
        const res = await call("/v1/households/create", {
          communitySlug: SLUG,
          label: "The Great Family",
        });
        expect(res.status).toBe(201);
        expect(people.createHousehold).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            now: FIXED_NOW,
            label: "The Great Family",
            actorUserId: USER,
          }),
        );

        // Without label
        people.createHousehold.mockClear();
        const resNoLabel = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resNoLabel.status).toBe(201);
        expect(people.createHousehold).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            now: FIXED_NOW,
            label: null,
            actorUserId: USER,
          }),
        );
      });

      it("forwards arguments to renameHousehold including householdId, version, and label", async () => {
        people.renameHousehold.mockClear();
        const res = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 9,
          label: "Renamed Title",
        });
        expect(res.status).toBe(200);
        expect(people.renameHousehold).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            householdId: HOUSEHOLD_ID,
            label: "Renamed Title",
            version: 9,
            actorUserId: USER,
          }),
        );
      });

      it("forwards arguments to moveAdult including personId, householdId, and version", async () => {
        people.moveAdult.mockClear();
        const res = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 4,
        });
        expect(res.status).toBe(200);
        expect(people.moveAdult).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            personId: PERSON_ID,
            householdId: HOUSEHOLD_ID,
            version: 4,
            actorUserId: USER,
          }),
        );
      });

      it("forwards arguments to addMinor with full rights and without rights", async () => {
        // Only a Community Admin reaches addMinor.
        access.isCommunityAdmin.mockResolvedValue(true);
        people.addMinor.mockClear();
        const resPartial = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "2015-05-10",
          guardianId: GUARDIAN_ID,
          rights: { pickup: true },
        });
        expect(resPartial.status).toBe(400);
        expect(people.addMinor).not.toHaveBeenCalled();

        people.addMinor.mockClear();
        const fullRights = { consent: false, pickup: true, view: false, manage: true };
        const resWithRights = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "2015-05-10",
          guardianId: GUARDIAN_ID,
          rights: fullRights,
        });
        expect(resWithRights.status).toBe(201);
        expect(people.addMinor).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          expect.objectContaining({
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            givenName: "Tommy",
            familyName: "Smith",
            dateOfBirth: "2015-05-10",
            guardianId: GUARDIAN_ID,
            rights: fullRights,
            actorUserId: USER,
          }),
        );

        // Without rights
        people.addMinor.mockClear();
        const resNoRights = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Alice",
          familyName: "Brown",
          dateOfBirth: "2016-07-20",
          guardianId: GUARDIAN_ID,
        });
        expect(resNoRights.status).toBe(201);
        const noRightsCall = people.addMinor.mock.calls[0]?.[3] as Record<string, unknown>;
        expect(noRightsCall.rights).toBeUndefined();
        expect(noRightsCall.givenName).toBe("Alice");
        expect(noRightsCall.familyName).toBe("Brown");
        expect(noRightsCall.dateOfBirth).toBe("2016-07-20");
        expect(noRightsCall.householdId).toBe(HOUSEHOLD_ID);
        expect(noRightsCall.guardianId).toBe(GUARDIAN_ID);
        expect(noRightsCall.actorUserId).toBe(USER);
      });

      it("forwards arguments to linkGuardian with default rights when omitted", async () => {
        people.linkGuardian.mockClear();
        const res = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(res.status).toBe(201);
        expect(people.linkGuardian).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            guardianPersonId: GUARDIAN_ID,
            childPersonId: PERSON_ID,
            consent: true,
            pickup: false,
            view: true,
            manage: false,
            actorUserId: USER,
          }),
        );
      });

      it("rejects partial rights on link and forwards a full rights object", async () => {
        people.linkGuardian.mockClear();
        const resPartial = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
          rights: { view: true },
        });
        expect(resPartial.status).toBe(400);
        expect(people.linkGuardian).not.toHaveBeenCalled();

        people.linkGuardian.mockClear();
        const res = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
          rights: { consent: false, pickup: false, view: true, manage: false },
        });
        expect(res.status).toBe(201);
        expect(people.linkGuardian).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            guardianPersonId: GUARDIAN_ID,
            childPersonId: PERSON_ID,
            consent: false,
            pickup: false,
            view: true,
            manage: false,
            actorUserId: USER,
          }),
        );
      });

      it("forwards arguments to unlinkGuardian including householdId, linkId, and actorUserId", async () => {
        people.unlinkGuardian.mockClear();
        const res = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(res.status).toBe(200);
        expect(people.unlinkGuardian).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            linkId: LINK_ID,
            actorUserId: USER,
          }),
        );
      });
    });

    describe("Status mapping for write routes (Pin 15)", () => {
      it("maps rename stale version to 409 and not found to 404", async () => {
        people.renameHousehold.mockRejectedValueOnce(new PeopleError("conflict"));
        const resConflict = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resConflict.status).toBe(409);
        expect(await resConflict.text()).toBe("");

        people.renameHousehold.mockRejectedValueOnce(new PeopleError("not_found"));
        const resNotFound = await call("/v1/households/rename", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          version: 1,
          label: "New",
        });
        expect(resNotFound.status).toBe(404);
        expect(await resNotFound.text()).toBe("");
      });

      it("maps move-adult guardian links to 409 and a minor to the 404 of a missing person (checkpoint 2, L4, pin 133)", async () => {
        people.moveAdult.mockRejectedValueOnce(new PeopleError("adult_cannot_move_with_links"));
        const resLinks = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resLinks.status).toBe(409);
        expect(await resLinks.text()).toBe("");

        // A child's id is not confirmed to a caller who guesses it: the answer, headers included, is
        // the one for a person that does not exist.
        people.moveAdult.mockRejectedValueOnce(new PeopleError("minor_not_movable"));
        const resMinor = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        people.moveAdult.mockRejectedValueOnce(new PeopleError("not_found"));
        const resMissing = await call("/v1/households/members/move-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          personId: PERSON_ID,
          version: 1,
        });
        expect(resMinor.status).toBe(404);
        expect(await resMinor.text()).toBe("");
        expect(resMissing.status).toBe(404);
        expect([...resMinor.headers.entries()]).toEqual([...resMissing.headers.entries()]);
      });

      it("maps add-minor adult dob to 400 and invalid guardian to 400", async () => {
        // Only a Community Admin reaches addMinor.
        access.isCommunityAdmin.mockResolvedValue(true);
        people.addMinor.mockRejectedValueOnce(new PeopleError("invalid_date"));
        const resDob = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "1990-01-01",
          guardianId: GUARDIAN_ID,
        });
        expect(resDob.status).toBe(400);
        expect(await resDob.text()).toBe("");

        people.addMinor.mockRejectedValueOnce(new PeopleError("invalid_guardian"));
        const resGuardian = await call("/v1/households/members/add-minor", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Tommy",
          familyName: "Smith",
          dateOfBirth: "2015-05-10",
          guardianId: GUARDIAN_ID,
        });
        expect(resGuardian.status).toBe(400);
        expect(await resGuardian.text()).toBe("");
      });

      it("maps link duplicate to 409 and invalid guardian to 400", async () => {
        people.linkGuardian.mockRejectedValueOnce(new PeopleError("duplicate_guardian_link"));
        const resDup = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resDup.status).toBe(409);
        expect(await resDup.text()).toBe("");

        people.linkGuardian.mockRejectedValueOnce(new PeopleError("invalid_guardian"));
        const resGuardian = await call("/v1/households/guardians/link", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          guardianId: GUARDIAN_ID,
          childId: PERSON_ID,
        });
        expect(resGuardian.status).toBe(400);
        expect(await resGuardian.text()).toBe("");
      });

      it("maps unlink last guardian to 409 and not found to 404", async () => {
        people.unlinkGuardian.mockRejectedValueOnce(new PeopleError("last_guardian"));
        const resLast = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resLast.status).toBe(409);
        expect(await resLast.text()).toBe("");

        people.unlinkGuardian.mockRejectedValueOnce(new PeopleError("not_found"));
        const resNotFound = await call("/v1/households/guardians/unlink", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          linkId: LINK_ID,
        });
        expect(resNotFound.status).toBe(404);
        expect(await resNotFound.text()).toBe("");
      });

      it.each([
        ["conflict", 409],
        ["duplicate_guardian_link", 409],
        ["last_guardian", 409],
        ["adult_cannot_move_with_links", 409],
        ["not_found", 404],
        ["invalid_input", 400],
        ["invalid_guardian", 400],
        ["minor_not_movable", 404],
        ["invalid_date", 400],
        ["invalid_name", 400],
        ["invalid_declaration", 400],
        ["household_required", 400],
      ] as const)(
        "maps PeopleError code '%s' to HTTP %d with empty body (finding 5)",
        async (code, expectedStatus) => {
          people.createHousehold.mockRejectedValueOnce(new PeopleError(code as never));
          const res = await call("/v1/households/create", { communitySlug: SLUG });
          expect(res.status).toBe(expectedStatus);
          expect(await res.text()).toBe("");
        },
      );

      it("returns HTTP 500 with empty body on unmapped PeopleError or plain Error (finding 5)", async () => {
        // Plain Error
        people.createHousehold.mockRejectedValueOnce(new Error("unexpected db failure"));
        const resPlain = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resPlain.status).toBe(500);
        expect(await resPlain.text()).toBe("");

        // Unmapped PeopleError
        people.createHousehold.mockRejectedValueOnce(new PeopleError("unknown_code" as never));
        const resUnmapped = await call("/v1/households/create", { communitySlug: SLUG });
        expect(resUnmapped.status).toBe(500);
        expect(await resUnmapped.text()).toBe("");
      });

      it("rejects non-JSON content-type with 400 and empty body (finding 6)", async () => {
        const targetRoute = route("/v1/households/create");
        const context: RouteContext = {
          pattern: targetRoute.pattern,
          billing: targetRoute.billing,
        };
        const rawReq = new Request("http://127.0.0.1/v1/households/create", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "x-community-hub-hostname": API_HOSTNAME,
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({ communitySlug: SLUG }),
        });
        const res = await withRequest({ requestId: REQUEST_ID }, async () =>
          targetRoute.handle(rawReq, context),
        );
        expect(res.status).toBe(400);
        expect(await res.text()).toBe("");
      });
    });

    describe("households/members/add-adult (Task 3)", () => {
      it("add-adult: refuses 403 when people.households is disabled", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [{ key: "people.directory", limit: null }],
            allocations: ["people.directory"],
          }),
        );

        const res = await call("/v1/households/members/add-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Alice",
          familyName: "Smith",
        });
        expect(res.status).toBe(403);
        expect(await res.text()).toBe("");
      });

      it("add-adult: refuses 403 before billing when people.directory is disabled", async () => {
        billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
        const guardLog = vi.fn();

        const res = await call(
          "/v1/households/members/add-adult",
          {
            communitySlug: SLUG,
            householdId: HOUSEHOLD_ID,
            givenName: "Alice",
            familyName: "Smith",
          },
          undefined,
          API_HOSTNAME,
          makeDeps({ guardLog }),
        );

        expect(res.status).toBe(403);
        expect(await res.text()).toBe("");
        expect(guardLog).not.toHaveBeenCalled();
      });

      it("add-adult: refuses 403 when the people.directory snapshot read throws", async () => {
        entitlements.readSnapshot
          .mockResolvedValueOnce(createSnapshot())
          .mockRejectedValueOnce(new Error("entitlement storage offline"));
        billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
        const guardLog = vi.fn();

        try {
          const res = await call(
            "/v1/households/members/add-adult",
            {
              communitySlug: SLUG,
              householdId: HOUSEHOLD_ID,
              givenName: "Alice",
              familyName: "Smith",
            },
            undefined,
            API_HOSTNAME,
            makeDeps({ guardLog }),
          );

          expect(res.status).toBe(403);
          expect(await res.text()).toBe("");
          expect(people.addAdult).not.toHaveBeenCalled();
          expect(guardLog).toHaveBeenCalledWith("entitlement_guard_failed", expect.anything());
          expect(guardLog).not.toHaveBeenCalledWith("billing_write_blocked", expect.anything());
        } finally {
          billing.assertWritable.mockReset();
          billing.assertWritable.mockResolvedValue("ok");
        }
      });

      it("add-adult: requires BOTH people.manage AND people.restricted.read", async () => {
        const directorySnapshot = createSnapshot({
          planEntitlements: [
            { key: "people.households", limit: null },
            { key: "people.directory", limit: null },
          ],
          allocations: ["people.households", "people.directory"],
        });
        entitlements.readSnapshot.mockResolvedValue(directorySnapshot);

        const body = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Alice",
          familyName: "Smith",
        };

        // Caller with manage only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage",
        );
        db.appendAuditEvent.mockClear();
        people.addAdult.mockClear();
        const resManageOnly = await call("/v1/households/members/add-adult", body);
        expect(resManageOnly.status).toBe(403);
        expect(await resManageOnly.text()).toBe("");
        expect(people.addAdult).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.restricted.read",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with restricted.read only -> 403
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        people.addAdult.mockClear();
        const resRestrictedOnly = await call("/v1/households/members/add-adult", body);
        expect(resRestrictedOnly.status).toBe(403);
        expect(await resRestrictedOnly.text()).toBe("");
        expect(people.addAdult).not.toHaveBeenCalled();
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
        expect(db.appendAuditEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            actorKind: "user",
            actorId: USER,
            action: "people.permission.denied",
            purpose: "people.person.manage",
            targetIds: [ORG, COMMUNITY],
          }),
        );

        // Caller with BOTH -> 201
        access.holdsPermission.mockImplementation(
          async (_tx, _u, perm) => perm === "people.manage" || perm === "people.restricted.read",
        );
        db.appendAuditEvent.mockClear();
        people.addAdult.mockClear();
        const resBoth = await call("/v1/households/members/add-adult", body);
        expect(resBoth.status).toBe(201);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      });

      it("add-adult: the 201 body is exactly the personId", async () => {
        const directorySnapshot = createSnapshot({
          planEntitlements: [
            { key: "people.households", limit: null },
            { key: "people.directory", limit: null },
          ],
          allocations: ["people.households", "people.directory"],
        });
        entitlements.readSnapshot.mockResolvedValue(directorySnapshot);
        access.holdsPermission.mockResolvedValue(true);

        const res = await call("/v1/households/members/add-adult", {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Diana",
          familyName: "Prince",
          email: "diana@example.test",
          phone: "+61412555123",
          dateOfBirth: "1990-01-01",
        });

        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ personId: PERSON_ID });
      });

      it("add-adult: maps duplicate email and phone to 409 and invalid email, phone and name to 400", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [
              { key: "people.households", limit: null },
              { key: "people.directory", limit: null },
            ],
            allocations: ["people.households", "people.directory"],
          }),
        );

        const body = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Alice",
          familyName: "Smith",
        };

        // duplicate_email -> 409
        people.addAdult.mockRejectedValueOnce(new PeopleError("duplicate_email"));
        const resDupEmail = await call("/v1/households/members/add-adult", body);
        expect(resDupEmail.status).toBe(409);

        // duplicate_phone -> 409
        people.addAdult.mockRejectedValueOnce(new PeopleError("duplicate_phone"));
        const resDupPhone = await call("/v1/households/members/add-adult", body);
        expect(resDupPhone.status).toBe(409);

        // invalid_email -> 400
        people.addAdult.mockRejectedValueOnce(new PeopleError("invalid_email"));
        const resInvEmail = await call("/v1/households/members/add-adult", body);
        expect(resInvEmail.status).toBe(400);

        // invalid_phone -> 400
        people.addAdult.mockRejectedValueOnce(new PeopleError("invalid_phone"));
        const resInvPhone = await call("/v1/households/members/add-adult", body);
        expect(resInvPhone.status).toBe(400);

        // invalid_name -> 400
        people.addAdult.mockRejectedValueOnce(new PeopleError("invalid_name"));
        const resInvName = await call("/v1/households/members/add-adult", body);
        expect(resInvName.status).toBe(400);
      });

      it("add-adult: opens the transaction with the scope from the slug and forwards every field exactly, with nulls for omitted fields", async () => {
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [
              { key: "people.households", limit: null },
              { key: "people.directory", limit: null },
            ],
            allocations: ["people.households", "people.directory"],
          }),
        );

        people.addAdult.mockClear();
        db.withAppTransaction.mockClear();

        // 1. Full body
        const fullBody = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Alice",
          familyName: "Smith",
          email: "alice@example.test",
          phone: "+61412555101",
          dateOfBirth: "1990-01-01",
        };
        const resFull = await call("/v1/households/members/add-adult", fullBody);
        expect(resFull.status).toBe(201);

        expect(db.withAppTransaction).toHaveBeenCalledWith(
          expect.anything(),
          { orgId: ORG, communityId: COMMUNITY },
          expect.any(Function),
        );

        expect(people.addAdult).toHaveBeenCalledTimes(1);
        expect(people.addAdult).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          {
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            givenName: "Alice",
            familyName: "Smith",
            email: "alice@example.test",
            phone: "+61412555101",
            dateOfBirth: "1990-01-01",
            actorUserId: USER,
          },
        );

        // 2. Omitted optional fields
        people.addAdult.mockClear();
        db.withAppTransaction.mockClear();

        const minimalBody = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "Bob",
          familyName: "Jones",
        };
        const resMin = await call("/v1/households/members/add-adult", minimalBody);
        expect(resMin.status).toBe(201);

        expect(people.addAdult).toHaveBeenCalledTimes(1);
        expect(people.addAdult).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          KEY_ARN,
          {
            now: FIXED_NOW,
            householdId: HOUSEHOLD_ID,
            givenName: "Bob",
            familyName: "Jones",
            email: null,
            phone: null,
            dateOfBirth: null,
            actorUserId: USER,
          },
        );
      });

      it("add-adult: refusals have empty bodies and the logs carry no field value", async () => {
        const guardLogCalls: [string, unknown][] = [];
        const guardLog = (message: string, fields: unknown) => {
          guardLogCalls.push([message, fields]);
        };
        const bound = makeDeps({ guardLog });

        const sensitiveBody = {
          communitySlug: SLUG,
          householdId: HOUSEHOLD_ID,
          givenName: "SensitiveGiven",
          familyName: "SensitiveFamily",
          email: "sensitive@example.test",
          phone: "+61412555101",
          dateOfBirth: "1990-01-01",
        };

        // 1. 403: permission missing
        access.holdsPermission.mockImplementation(async () => false);
        entitlements.readSnapshot.mockResolvedValue(
          createSnapshot({
            planEntitlements: [
              { key: "people.households", limit: null },
              { key: "people.directory", limit: null },
            ],
            allocations: ["people.households", "people.directory"],
          }),
        );
        const res403 = await call(
          "/v1/households/members/add-adult",
          sensitiveBody,
          undefined,
          API_HOSTNAME,
          bound,
        );
        expect(res403.status).toBe(403);
        expect(await res403.text()).toBe("");

        // 2. 402: read_only billing
        access.holdsPermission.mockImplementation(async () => true);
        billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
        const res402 = await call(
          "/v1/households/members/add-adult",
          sensitiveBody,
          undefined,
          API_HOSTNAME,
          bound,
        );
        expect(res402.status).toBe(402);
        expect(await res402.text()).toBe("");

        // 3. 409: duplicate_email
        billing.assertWritable.mockResolvedValue("ok");
        people.addAdult.mockRejectedValueOnce(new PeopleError("duplicate_email"));
        const res409 = await call(
          "/v1/households/members/add-adult",
          sensitiveBody,
          undefined,
          API_HOSTNAME,
          bound,
        );
        expect(res409.status).toBe(409);
        expect(await res409.text()).toBe("");

        // 4. 400: invalid_name
        people.addAdult.mockRejectedValueOnce(new PeopleError("invalid_name"));
        const res400 = await call(
          "/v1/households/members/add-adult",
          sensitiveBody,
          undefined,
          API_HOSTNAME,
          bound,
        );
        expect(res400.status).toBe(400);
        expect(await res400.text()).toBe("");

        const allLogged = [...logCalls, ...guardLogCalls].map((c) => JSON.stringify(c));
        for (const logLine of allLogged) {
          expect(logLine).not.toContain("SensitiveGiven");
          expect(logLine).not.toContain("SensitiveFamily");
          expect(logLine).not.toContain("sensitive@example.test");
          expect(logLine).not.toContain("+61412555101");
          expect(logLine).not.toContain("1990-01-01");
        }
      });
    });
  });

  describe("child write routes and the child read (family records: children, Task 7)", () => {
    const CHILD_ROUTES = [
      "/v1/households/members/minor/update",
      "/v1/households/members/minor/move",
      "/v1/households/members/minor/delete",
      "/v1/households/members/minor/restore",
    ] as const;

    function childBody(pathName: string): Record<string, unknown> {
      const base = { communitySlug: SLUG, personId: PERSON_ID, version: 1 };
      if (pathName.endsWith("/update")) {
        return { ...base, familyName: "Wexcombe" };
      }
      if (pathName.endsWith("/move")) {
        return { ...base, targetHouseholdId: TARGET_HOUSEHOLD_ID, guardianId: GUARDIAN_ID };
      }
      return base;
    }

    function repositoryCalls(): number {
      return [people.updateMinor, people.moveMinor, people.hideMinor, people.restoreMinor].reduce(
        (total, fn) => total + fn.mock.calls.length,
        0,
      );
    }

    it("registers the four child routes as tenant writes on billing write", () => {
      const routes = householdRoutes(makeDeps());
      for (const pathName of CHILD_ROUTES) {
        const found = routes.find((r) => r.pattern === pathName);
        expect(found?.method, pathName).toBe("POST");
        expect(found?.surface, pathName).toBe("tenant");
        expect(found?.billing, pathName).toBe("write");
      }
    });

    it("pin 39: a non-admin gets 403 and a people.permission.denied row naming the community, before any lookup", async () => {
      access.isCommunityAdmin.mockResolvedValue(false);
      for (const pathName of CHILD_ROUTES) {
        const res = await call(pathName, childBody(pathName));
        expect(res.status, pathName).toBe(403);
        expect(await res.text(), pathName).toBe("");
        expect(db.appendAuditEvent).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "people.permission.denied",
            targetIds: [ORG, COMMUNITY],
          }),
        );
      }
      expect(repositoryCalls()).toBe(0);
    });

    it("pin 41a: the child routes refuse 403 when people.households is not in the plan, and reach no repository", async () => {
      entitlements.readSnapshot.mockResolvedValue(
        createSnapshot({
          planEntitlements: [{ key: "people.directory", limit: null }],
          allocations: ["people.directory"],
        }),
      );
      access.isCommunityAdmin.mockResolvedValue(true);
      for (const pathName of CHILD_ROUTES) {
        const res = await call(pathName, childBody(pathName));
        expect(res.status, pathName).toBe(403);
        expect(await res.text(), pathName).toBe("");
      }
      expect(repositoryCalls()).toBe(0);
    });

    it("pin 41b: each child write answers 402 on billing read-only, and reaches no repository", async () => {
      access.isCommunityAdmin.mockResolvedValue(true);
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      for (const pathName of CHILD_ROUTES) {
        const res = await call(pathName, childBody(pathName));
        expect(res.status, pathName).toBe(402);
      }
      expect(repositoryCalls()).toBe(0);
    });

    it("pin 42: every child route answers no-store, on a success and on a refusal", async () => {
      access.isCommunityAdmin.mockResolvedValue(true);
      for (const pathName of CHILD_ROUTES) {
        const ok = await call(pathName, childBody(pathName));
        expect(ok.status, pathName).toBe(200);
        expect(ok.headers.get("cache-control"), pathName).toBe("no-store");

        access.isCommunityAdmin.mockResolvedValueOnce(false);
        const refused = await call(pathName, childBody(pathName));
        expect(refused.status, pathName).toBe(403);
        expect(refused.headers.get("cache-control"), pathName).toBe("no-store");
      }
    });

    it("pin 43: deletedChildren rides on the household read for a Community Admin only, and the hidden-child wording on delete", async () => {
      const deleted = [
        {
          personId: PERSON_ID,
          version: 4,
          deletedAt: DELETED_CHILD_AT,
          purgeAfter: new Date(DELETED_CHILD_AT.getTime() + 720 * 60 * 60 * 1000),
        },
      ];
      people.listDeletedChildren.mockResolvedValue(deleted);
      const readBody = { communitySlug: SLUG, householdId: HOUSEHOLD_ID };

      access.isCommunityAdmin.mockResolvedValue(true);
      const admin = await call("/v1/households/read", readBody);
      expect(admin.status).toBe(200);
      expect(((await admin.json()) as { deletedChildren?: unknown }).deletedChildren).toEqual([
        {
          personId: PERSON_ID,
          version: 4,
          deletedAt: "2026-10-30T12:00:00.000Z",
          purgeAfter: "2026-11-29T12:00:00.000Z",
        },
      ]);

      access.isCommunityAdmin.mockResolvedValue(false);
      const other = await call("/v1/households/read", readBody);
      expect(other.status).toBe(200);
      expect(Object.keys((await other.json()) as object)).not.toContain("deletedChildren");

      const deleteBody = { communitySlug: SLUG, householdId: HOUSEHOLD_ID, version: 1 };
      people.hideHousehold.mockRejectedValue(new PeopleError("household_has_children"));

      access.isCommunityAdmin.mockResolvedValue(true);
      const adminDelete = await call("/v1/households/delete", deleteBody);
      expect(adminDelete.status).toBe(409);
      expect(await adminDelete.json()).toEqual({
        code: "household_has_children",
        hiddenChild: true,
      });

      people.listDeletedChildren.mockResolvedValue([]);
      const adminNoHidden = await call("/v1/households/delete", deleteBody);
      expect(await adminNoHidden.json()).toEqual({ code: "household_has_children" });

      people.listDeletedChildren.mockResolvedValue(deleted);
      access.isCommunityAdmin.mockResolvedValue(false);
      const nonAdminDelete = await call("/v1/households/delete", deleteBody);
      expect(nonAdminDelete.status).toBe(409);
      expect(await nonAdminDelete.json()).toEqual({ code: "household_has_children" });
    });

    it("pin 45: the sweeps run after a child delete, a child restore and a household read that answers 200, and not after a refusal", async () => {
      access.isCommunityAdmin.mockResolvedValue(true);
      const sweptBy = [
        "/v1/households/members/minor/delete",
        "/v1/households/members/minor/restore",
        "/v1/households/read",
      ] as const;
      for (const pathName of sweptBy) {
        sweeps.households.mockClear();
        sweeps.contacts.mockClear();
        const body =
          pathName === "/v1/households/read"
            ? { communitySlug: SLUG, householdId: HOUSEHOLD_ID }
            : childBody(pathName);
        const res = await call(pathName, body);
        expect(res.status, pathName).toBe(200);
        expect(sweeps.households, pathName).toHaveBeenCalledTimes(1);
        expect(sweeps.contacts, pathName).toHaveBeenCalledTimes(1);
      }

      access.isCommunityAdmin.mockResolvedValue(false);
      sweeps.households.mockClear();
      sweeps.contacts.mockClear();
      const refused = await call(
        "/v1/households/members/minor/delete",
        childBody("/v1/households/members/minor/delete"),
      );
      expect(refused.status).toBe(403);
      expect(sweeps.households).not.toHaveBeenCalled();
      expect(sweeps.contacts).not.toHaveBeenCalled();
    });

    it("FU-72 the household routes hand releaseFiles to the contact sweep, which runs after a 200", async () => {
      access.isCommunityAdmin.mockResolvedValue(true);
      const releaseFiles = () => ({ releaseFiles: () => Promise.resolve(0) });
      sweeps.contacts.mockClear();
      const res = await call(
        "/v1/households/read",
        { communitySlug: SLUG, householdId: HOUSEHOLD_ID },
        undefined,
        API_HOSTNAME,
        makeDeps({ releaseFiles: releaseFiles as HouseholdDeps["releaseFiles"] }),
      );
      expect(res.status).toBe(200);
      expect(sweeps.contacts).toHaveBeenCalledTimes(1);
      const sweepDeps = (sweeps.contacts.mock.calls as unknown[][])[0]?.[0] as
        { releaseFiles?: unknown } | undefined;
      expect(sweepDeps?.releaseFiles).toBe(releaseFiles);
    });

    it("pin 59: statusForMinorWrites answers the six codes as JSON, not_found as an empty 404, and every other code as statusForHouseholds does", async () => {
      const coded = [
        ["same_household", 422],
        ["invalid_guardian", 422],
        ["invalid_date", 422],
        ["label_contains_child_name", 422],
        ["duplicate_contact", 409],
        ["version_conflict", 409],
      ] as const;
      for (const [code, status] of coded) {
        const res = statusForMinorWrites(new PeopleError(code));
        expect(res?.status, code).toBe(status);
        expect(await res?.json(), code).toEqual({ code });
      }

      const missing = statusForMinorWrites(new PeopleError("not_found"));
      expect(missing?.status).toBe(404);
      expect(await missing?.text()).toBe("");

      for (const code of [
        "invalid_input",
        "household_has_children",
        "conflict",
        "minor_not_movable",
        "duplicate_email",
      ] as const) {
        const mine = statusForMinorWrites(new PeopleError(code));
        const theirs = statusForHouseholds(new PeopleError(code));
        expect(mine?.status, code).toBe(theirs?.status);
        expect(await mine?.text(), code).toBe(await theirs?.text());
      }
    });

    it("pin 59: add-minor still answers an invalid_date with an empty 400", async () => {
      access.isCommunityAdmin.mockResolvedValue(true);
      people.addMinor.mockRejectedValueOnce(new PeopleError("invalid_date"));
      const res = await call("/v1/households/members/add-minor", {
        communitySlug: SLUG,
        householdId: HOUSEHOLD_ID,
        givenName: "Ada",
        familyName: "Smith",
        dateOfBirth: "2019-05-05",
        guardianId: GUARDIAN_ID,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    });
  });

  describe("statusForHouseholds error mapping", () => {
    it("maps household_has_children to 409 with JSON { code }", async () => {
      const res = statusForHouseholds(new PeopleError("household_has_children"));
      expect(res).toBeDefined();
      expect(res?.status).toBe(409);
      expect(await res?.json()).toEqual({ code: "household_has_children" });
    });
  });
});
