import { describe, expect, it } from "vitest";

import { defaultAccess, parseAccess } from "./people-access";

describe("people-access", () => {
  it("defaultAccess has service_times.manage and module.engagement as false", () => {
    expect(defaultAccess.permissions["service_times.manage"]).toBe(false);
    expect(defaultAccess.entitlements["module.engagement"]).toBe(false);
  });

  it("parseAccess parses true booleans for service_times.manage and module.engagement", () => {
    const raw = {
      permissions: {
        "service_times.manage": true,
      },
      entitlements: {
        "module.engagement": true,
      },
    };
    const parsed = parseAccess(raw);
    expect(parsed.permissions["service_times.manage"]).toBe(true);
    expect(parsed.entitlements["module.engagement"]).toBe(true);
  });

  it("parseAccess treats non-boolean values as false", () => {
    const raw = {
      permissions: {
        "service_times.manage": "true",
      },
      entitlements: {
        "module.engagement": 1,
      },
    };
    const parsed = parseAccess(raw);
    expect(parsed.permissions["service_times.manage"]).toBe(false);
    expect(parsed.entitlements["module.engagement"]).toBe(false);
  });

  it("defaultAccess has people.delete as false", () => {
    expect(defaultAccess.permissions["people.delete"]).toBe(false);
  });

  it("parseAccess reads people.delete only when it is true", () => {
    expect(
      parseAccess({ permissions: { "people.delete": true } }).permissions["people.delete"],
    ).toBe(true);
    expect(
      parseAccess({ permissions: { "people.delete": "true" } }).permissions["people.delete"],
    ).toBe(false);
    expect(parseAccess({ permissions: {} }).permissions["people.delete"]).toBe(false);
    expect(parseAccess(null).permissions["people.delete"]).toBe(false);
  });

  it("defaultAccess is not a Community Admin, and parseAccess reads the role only when it is true", () => {
    expect(defaultAccess.roles.communityAdmin).toBe(false);
    expect(parseAccess({ roles: { communityAdmin: true } }).roles.communityAdmin).toBe(true);
    expect(parseAccess({ roles: { communityAdmin: "true" } }).roles.communityAdmin).toBe(false);
    expect(parseAccess({ roles: {} }).roles.communityAdmin).toBe(false);
    // An answer from before the service named the role, or with the keys alone, is not an admin.
    expect(
      parseAccess({ permissions: { "people.restricted.read": true }, entitlements: {} }).roles
        .communityAdmin,
    ).toBe(false);
    expect(parseAccess(null).roles.communityAdmin).toBe(false);
  });

  it("reads the caller's own user id and the organisation roles, and fails closed when they are missing", () => {
    const id = "00000000-0000-4000-8000-000000000002";
    expect(defaultAccess.userId).toBeNull();
    expect(defaultAccess.roles.orgOwner).toBe(false);
    expect(defaultAccess.roles.orgAdmin).toBe(false);

    const parsed = parseAccess({
      userId: id,
      roles: { communityAdmin: false, orgOwner: true, orgAdmin: true },
    });
    expect(parsed.userId).toBe(id);
    expect(parsed.roles).toEqual({ communityAdmin: false, orgOwner: true, orgAdmin: true });

    for (const bad of [undefined, null, "", 42, {}]) {
      expect(parseAccess({ userId: bad }).userId).toBeNull();
    }
    expect(parseAccess({ roles: { orgOwner: "true", orgAdmin: 1 } }).roles).toEqual({
      communityAdmin: false,
      orgOwner: false,
      orgAdmin: false,
    });
    expect(parseAccess({ roles: {} }).roles.orgOwner).toBe(false);
    expect(parseAccess(null).userId).toBeNull();
  });
});

describe("people-access groups keys", () => {
  it("defaultAccess holds no groups key, and parseAccess reads each only when it is true", () => {
    expect(defaultAccess.permissions["groups.manage"]).toBe(false);
    expect(defaultAccess.permissions["groups.export"]).toBe(false);
    expect(defaultAccess.entitlements["groups.basic"]).toBe(false);

    const parsed = parseAccess({
      permissions: { "groups.manage": true, "groups.export": true },
      entitlements: { "groups.basic": true },
    });
    expect(parsed.permissions["groups.manage"]).toBe(true);
    expect(parsed.permissions["groups.export"]).toBe(true);
    expect(parsed.entitlements["groups.basic"]).toBe(true);

    const refused = parseAccess({
      permissions: { "groups.manage": "true", "groups.export": 1 },
      entitlements: { "groups.basic": "yes" },
    });
    expect(refused.permissions["groups.manage"]).toBe(false);
    expect(refused.permissions["groups.export"]).toBe(false);
    expect(refused.entitlements["groups.basic"]).toBe(false);
    expect(parseAccess({}).entitlements["groups.basic"]).toBe(false);
  });

  it("defaultAccess is not suspended, and parseAccess reads suspended only when it is true", () => {
    expect(defaultAccess.suspended).toBe(false);
    expect(parseAccess({ suspended: true }).suspended).toBe(true);
    expect(parseAccess({ suspended: "true" }).suspended).toBe(false);
    expect(parseAccess({}).suspended).toBe(false);
  });

  it("reads supportRequests only when it is true, and an answer without it is off", () => {
    expect(defaultAccess.supportRequests).toBe(false);
    expect(parseAccess({ supportRequests: true }).supportRequests).toBe(true);
    expect(parseAccess({ supportRequests: "true" }).supportRequests).toBe(false);
    expect(parseAccess({ supportRequests: 1 }).supportRequests).toBe(false);
    expect(parseAccess({ suspended: false }).supportRequests).toBe(false);
    expect(parseAccess(null).supportRequests).toBe(false);
  });
});
