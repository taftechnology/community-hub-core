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

  it("defaultAccess has both Notice Board keys as false", () => {
    expect(defaultAccess.permissions["notices.manage"]).toBe(false);
    expect(defaultAccess.permissions["notices.approve"]).toBe(false);
  });

  it("parseAccess reads each Notice Board key only when it is true", () => {
    const both = parseAccess({ permissions: { "notices.manage": true, "notices.approve": true } });
    expect(both.permissions["notices.manage"]).toBe(true);
    expect(both.permissions["notices.approve"]).toBe(true);
    const manageOnly = parseAccess({ permissions: { "notices.manage": true } });
    expect(manageOnly.permissions["notices.manage"]).toBe(true);
    expect(manageOnly.permissions["notices.approve"]).toBe(false);
    const approveOnly = parseAccess({ permissions: { "notices.approve": true } });
    expect(approveOnly.permissions["notices.manage"]).toBe(false);
    expect(approveOnly.permissions["notices.approve"]).toBe(true);
    const refused = parseAccess({
      permissions: { "notices.manage": "true", "notices.approve": 1 },
    });
    expect(refused.permissions["notices.manage"]).toBe(false);
    expect(refused.permissions["notices.approve"]).toBe(false);
  });

  it("an answer that omits the Notice Board keys still parses, with both false", () => {
    const parsed = parseAccess({
      permissions: { "people.view": true, "bulletins.manage": true },
      entitlements: { "module.engagement": true },
    });
    expect(parsed.permissions["people.view"]).toBe(true);
    expect(parsed.permissions["notices.manage"]).toBe(false);
    expect(parsed.permissions["notices.approve"]).toBe(false);
    expect(parseAccess(null).permissions["notices.manage"]).toBe(false);
  });
});

describe("people-access events key", () => {
  it("defaultAccess has events.manage as false", () => {
    expect(defaultAccess.permissions["events.manage"]).toBe(false);
  });

  it("parseAccess reads events.manage only when it is true", () => {
    expect(
      parseAccess({ permissions: { "events.manage": true } }).permissions["events.manage"],
    ).toBe(true);
    expect(
      parseAccess({ permissions: { "events.manage": "true" } }).permissions["events.manage"],
    ).toBe(false);
    expect(parseAccess({ permissions: { "events.manage": 1 } }).permissions["events.manage"]).toBe(
      false,
    );
  });

  it("an answer that omits events.manage still parses with events.manage false", () => {
    const parsed = parseAccess({
      permissions: { "people.view": true, "notices.manage": true },
      entitlements: { "module.engagement": true },
    });
    expect(parsed.permissions["events.manage"]).toBe(false);
    expect(parseAccess(null).permissions["events.manage"]).toBe(false);
  });
});

describe("people-access forms keys", () => {
  const PERMISSIONS = ["forms.manage", "enquiries.view", "enquiries.export"] as const;

  it("defaultAccess has the three forms permissions and module.forms as false", () => {
    for (const key of PERMISSIONS) {
      expect(defaultAccess.permissions[key], key).toBe(false);
    }
    expect(defaultAccess.entitlements["module.forms"]).toBe(false);
  });

  it("parseAccess reads each forms key only when it is true", () => {
    for (const key of PERMISSIONS) {
      expect(parseAccess({ permissions: { [key]: true } }).permissions[key], key).toBe(true);
      expect(parseAccess({ permissions: { [key]: "true" } }).permissions[key], key).toBe(false);
      expect(parseAccess({ permissions: { [key]: 1 } }).permissions[key], key).toBe(false);
    }
    expect(
      parseAccess({ entitlements: { "module.forms": true } }).entitlements["module.forms"],
    ).toBe(true);
    expect(
      parseAccess({ entitlements: { "module.forms": "true" } }).entitlements["module.forms"],
    ).toBe(false);
  });

  it("an answer that omits the forms keys still parses with them false", () => {
    const parsed = parseAccess({
      permissions: { "people.view": true },
      entitlements: { "module.engagement": true },
    });
    for (const key of PERMISSIONS) {
      expect(parsed.permissions[key], key).toBe(false);
    }
    expect(parsed.entitlements["module.forms"]).toBe(false);
  });
});

describe("people-access settings.manage", () => {
  it("is false by default and true only when the answer says true", () => {
    expect(defaultAccess.permissions["settings.manage"]).toBe(false);
    expect(
      parseAccess({ permissions: { "settings.manage": true } }).permissions["settings.manage"],
    ).toBe(true);
    expect(
      parseAccess({ permissions: { "settings.manage": "true" } }).permissions["settings.manage"],
    ).toBe(false);
    expect(parseAccess({ permissions: {} }).permissions["settings.manage"]).toBe(false);
  });
});

describe("people-access: broadcasts", () => {
  it("reads broadcasts.send and communications.email only when they are true", () => {
    const parsed = parseAccess({
      permissions: { "broadcasts.send": true },
      entitlements: { "communications.email": true },
    });
    expect(parsed.permissions["broadcasts.send"]).toBe(true);
    expect(parsed.entitlements["communications.email"]).toBe(true);
    expect(parseAccess({ permissions: {} }).permissions["broadcasts.send"]).toBe(false);
    expect(defaultAccess.permissions["broadcasts.send"]).toBe(false);
  });
});

describe("people-access: records", () => {
  it("reads records.manage and module.records only when they are true", () => {
    const parsed = parseAccess({
      permissions: { "records.manage": true },
      entitlements: { "module.records": true },
    });
    expect(parsed.permissions["records.manage"]).toBe(true);
    expect(parsed.entitlements["module.records"]).toBe(true);
    expect(parseAccess({ permissions: {} }).permissions["records.manage"]).toBe(false);
    expect(defaultAccess.entitlements["module.records"]).toBe(false);
  });
});

describe("people-access: volunteers", () => {
  it("reads volunteers.manage and module.volunteers only when they are true", () => {
    const parsed = parseAccess({
      permissions: { "volunteers.manage": true },
      entitlements: { "module.volunteers": true },
    });
    expect(parsed.permissions["volunteers.manage"]).toBe(true);
    expect(parsed.entitlements["module.volunteers"]).toBe(true);
    expect(parseAccess({ permissions: {} }).permissions["volunteers.manage"]).toBe(false);
    expect(defaultAccess.entitlements["module.volunteers"]).toBe(false);
  });
});

describe("people-access: membership", () => {
  it("reads membership.manage and module.membership only when they are true", () => {
    const parsed = parseAccess({
      permissions: { "membership.manage": true },
      entitlements: { "module.membership": true },
    });
    expect(parsed.permissions["membership.manage"]).toBe(true);
    expect(parsed.entitlements["module.membership"]).toBe(true);
    expect(parseAccess({ permissions: {} }).permissions["membership.manage"]).toBe(false);
    expect(defaultAccess.entitlements["module.membership"]).toBe(false);
  });

  it("counts an organisation as having no plan only when the answer says so", () => {
    expect(parseAccess({ hasPlan: false }).hasPlan).toBe(false);
    for (const raw of [{}, { hasPlan: true }, { hasPlan: null }, { hasPlan: "false" }]) {
      expect(parseAccess(raw).hasPlan).not.toBe(false);
    }
    expect(defaultAccess.hasPlan).not.toBe(false);
  });
});
