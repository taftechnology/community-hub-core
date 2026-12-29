import { describe, expect, it } from "vitest";

import {
  BUILT_IN_ROLE_KEYS,
  customRoleName,
  permissionDescription,
  roleLabel,
} from "./role-labels";

describe("roleLabel", () => {
  it("gives every BUILT_IN key a non-empty label", () => {
    const expectedKeys = [
      "org_owner",
      "org_admin",
      "org_billing",
      "org_auditor",
      "community_admin",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ];

    expect(BUILT_IN_ROLE_KEYS).toEqual(expectedKeys);

    for (const key of BUILT_IN_ROLE_KEYS) {
      const label = roleLabel(key);
      expect(typeof label).toBe("string");
      expect(label.trim().length).toBeGreaterThan(0);
      expect(label).not.toBe(key);
    }
  });

  it("returns the key unchanged for an unknown or custom role key", () => {
    expect(roleLabel("custom_role_key")).toBe("custom_role_key");
    expect(roleLabel("pastoral_worker")).toBe("pastoral_worker");
    expect(roleLabel("")).toBe("");
  });

  it("maps specific built-in roles to expected display labels", () => {
    expect(roleLabel("community_admin")).toBe("Community Admin");
    expect(roleLabel("org_owner")).toBe("Organisation Owner");
    expect(roleLabel("org_admin")).toBe("Organisation Admin");
    expect(roleLabel("org_billing")).toBe("Organisation Billing");
    expect(roleLabel("org_auditor")).toBe("Organisation Auditor");
    expect(roleLabel("staff")).toBe("Staff");
    expect(roleLabel("finance")).toBe("Finance");
    expect(roleLabel("safeguarding_officer")).toBe("Safeguarding Officer");
    expect(roleLabel("volunteer_coordinator")).toBe("Volunteer Coordinator");
    expect(roleLabel("content_editor")).toBe("Content Editor");
    expect(roleLabel("member")).toBe("Member");
  });
});

describe("customRoleName", () => {
  it("gives the name, or the key for a role made before roles had names", () => {
    expect(customRoleName({ key: "ministry_leader", name: "Ministry Leader" })).toBe(
      "Ministry Leader",
    );
    expect(customRoleName({ key: "usher", name: null })).toBe("usher");
    expect(customRoleName({ key: "usher" })).toBe("usher");
  });
});

describe("permissionDescription", () => {
  it("describes the two Notice Board permissions in the role editor's words", () => {
    expect(permissionDescription("notices.approve")).toBe("Approve, reject and pin notices");
    expect(permissionDescription("notices.manage")).toBe("Write and edit notices");
  });

  it("describes the volunteers.manage permission in the role editor's words", () => {
    expect(permissionDescription("volunteers.manage")).toBe(
      "Keep volunteers, their checks and documents",
    );
  });

  it("describes the membership.manage permission in the role editor's words", () => {
    expect(permissionDescription("membership.manage")).toBe(
      "Keep members, membership plans and their emails",
    );
  });

  it("describes the commerce.manage permission in the role editor's words", () => {
    expect(permissionDescription("commerce.manage")).toBe(
      "Keep the parish shop: its products, categories, settings and orders",
    );
  });

  it("describes the events.manage permission in the role editor's words", () => {
    expect(permissionDescription("events.manage")).toBe("Create, edit and delete events");
  });

  it("describes the three forms permissions in the role editor's words", () => {
    expect(permissionDescription("forms.manage")).toBe("Create, edit and delete forms");
    expect(permissionDescription("enquiries.view")).toBe("Read and delete enquiries");
    expect(permissionDescription("enquiries.export")).toBe("Download enquiries as a file");
  });

  it("describes the broadcasts.send permission in the role editor's words", () => {
    expect(permissionDescription("broadcasts.send")).toBe(
      "Send email to the community (Broadcast Messages)",
    );
  });

  it("describes the settings.manage permission in the role editor's words", () => {
    expect(permissionDescription("settings.manage")).toBe(
      "View and edit the community information",
    );
  });

  it("keeps the restricted-details description and has none for a permission that needs none", () => {
    expect(permissionDescription("people.restricted.read")).toBe("Restricted details of adults");
    expect(permissionDescription("bulletins.manage")).toBeUndefined();
  });
});
