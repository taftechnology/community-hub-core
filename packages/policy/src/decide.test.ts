import { describe, expect, it } from "vitest";

import { bundle, catalogue, decide, type DecideInput } from "./decide.js";

const viewPermissions = ["access.users.view", "access.roles.view", "entitlements.view"] as const;

function actor(
  permission: string,
  roles: Pick<DecideInput, "organisationRoleKeys" | "communityRoleKeys">,
  flags: Pick<DecideInput, "guardianView" | "personScoped"> = {
    guardianView: false,
    personScoped: false,
  },
): DecideInput {
  return {
    permission,
    organisationRoleKeys: roles.organisationRoleKeys,
    communityRoleKeys: roles.communityRoleKeys,
    customPermissions: [],
    guardianView: flags.guardianView,
    personScoped: flags.personScoped,
  };
}

const GIVING = [
  "giving.view",
  "giving.manage",
  "giving.refund",
  "giving.export",
  "giving.settings",
] as const;

const FORMS = ["forms.manage", "enquiries.view", "enquiries.export"] as const;

describe("catalogue", () => {
  it("lists the catalogue permissions in order", () => {
    expect(catalogue()).toEqual([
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
  });

  it("contains people.view and people.manage", () => {
    expect(catalogue()).toContain("people.view");
    expect(catalogue()).toContain("people.manage");
  });
});

describe("bundle", () => {
  it("returns null for a platform role", () => {
    expect(bundle("platform_admin")).toBeNull();
  });

  it("gives finance the four giving permissions and nothing else", () => {
    expect(bundle("finance")).toEqual([
      "giving.view",
      "giving.manage",
      "giving.refund",
      "giving.export",
    ]);
  });

  it("returns the spec bundles for the other built-in roles", () => {
    const all = catalogue();
    expect(bundle("org_owner")).toEqual([...all, "billing.view", "billing.manage"]);
    expect(bundle("org_admin")).toEqual([...all, "billing.view", "billing.manage"]);
    expect(bundle("community_admin")).toEqual(all);
    expect(bundle("staff")).toEqual([
      "access.users.view",
      "access.roles.view",
      "entitlements.view",
    ]);
    expect(bundle("org_billing")).toEqual([
      "access.users.view",
      "entitlements.view",
      "billing.view",
      "billing.manage",
    ]);
    expect(bundle("org_auditor")).toEqual([
      "access.users.view",
      "access.roles.view",
      "entitlements.view",
      "billing.view",
    ]);
    expect(bundle("safeguarding_officer")).toEqual(["people.restricted.read", "access.users.view"]);
    expect(bundle("volunteer_coordinator")).toEqual(["access.users.view", "volunteers.manage"]);
    expect(bundle("content_editor")).toEqual([
      "service_times.manage",
      "bulletins.manage",
      "notices.manage",
      "events.manage",
      "forms.manage",
      "website.edit",
    ]);
    expect(bundle("member")).toEqual([]);
  });

  it("grants service_times.manage to org_owner, org_admin, community_admin, content_editor", () => {
    for (const role of ["org_owner", "org_admin", "community_admin", "content_editor"]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).toContain("service_times.manage");
    }
  });

  it("grants bulletins.manage to org_owner, org_admin, community_admin and content_editor, and not to staff", () => {
    for (const role of ["org_owner", "org_admin", "community_admin", "content_editor"]) {
      expect(bundle(role) ?? [], role).toContain("bulletins.manage");
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("bulletins.manage");
    }
  });

  // Pin 14: the two Notice Board permissions in the built-in bundles.
  it("grants notices.manage and notices.approve to org_owner, org_admin and community_admin", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("notices.manage");
      expect(bundle(role) ?? [], role).toContain("notices.approve");
    }
  });

  it("gives content_editor notices.manage and not notices.approve", () => {
    expect(bundle("content_editor") ?? []).toContain("notices.manage");
    expect(bundle("content_editor") ?? []).not.toContain("notices.approve");
  });

  it("gives staff, finance and member neither notice permission", () => {
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("notices.manage");
      expect(bundle(role) ?? [], role).not.toContain("notices.approve");
    }
  });

  it("pin 19: grants events.manage to org_owner, org_admin, community_admin and content_editor, and not to staff, finance or member", () => {
    for (const role of ["org_owner", "org_admin", "community_admin", "content_editor"]) {
      expect(bundle(role) ?? [], role).toContain("events.manage");
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("events.manage");
    }
  });

  // The Giving permissions: all five for the three admin roles, four for finance, none elsewhere.
  it("grants all five giving permissions to org_owner, org_admin and community_admin", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      for (const permission of GIVING) {
        expect(bundle(role) ?? [], `${role} ${permission}`).toContain(permission);
      }
    }
  });

  it("grants finance every giving permission except giving.settings", () => {
    for (const permission of GIVING) {
      const held = (bundle("finance") ?? []).includes(permission);
      expect(held, permission).toBe(permission !== "giving.settings");
    }
  });

  it("gives staff, content_editor and the other roles no giving permission", () => {
    for (const role of [
      "staff",
      "content_editor",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      for (const permission of GIVING) {
        expect(bundle(role) ?? [], `${role} ${permission}`).not.toContain(permission);
      }
    }
  });

  // settings.manage (Community Info): the three admin roles hold it through the catalogue, and no
  // other built-in role does, content_editor included.
  it("grants settings.manage to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("settings.manage");
    }
    for (const role of [
      "staff",
      "member",
      "finance",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("settings.manage");
    }
  });

  // certifications.manage (Certifications): the three admin roles hold it through the catalogue,
  // and no other built-in role does, staff and content_editor included.
  it("grants certifications.manage to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("certifications.manage");
    }
    for (const role of [
      "staff",
      "member",
      "finance",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("certifications.manage");
    }
  });

  // membership.manage (Membership): the three admin roles, and no other built-in role.
  it("grants membership.manage to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("membership.manage");
    }
    for (const role of [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("membership.manage");
    }
  });

  // commerce.manage (Shop): the three admin roles, and no other built-in role.
  it("grants commerce.manage to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("commerce.manage");
    }
    for (const role of [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("commerce.manage");
    }
  });

  // The website: the three admin roles manage it, and a content editor may edit it.
  it("grants website.manage to the admin roles, and website.edit to content_editor too", () => {
    const others = [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "member",
    ];
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("website.manage");
      expect(bundle(role) ?? [], role).toContain("website.edit");
    }
    expect(bundle("content_editor")).toContain("website.edit");
    expect(bundle("content_editor")).not.toContain("website.manage");
    for (const role of others) {
      expect(bundle(role) ?? [], role).not.toContain("website.manage");
      expect(bundle(role) ?? [], role).not.toContain("website.edit");
    }
  });

  // people.pastoral_notes (ADR 0053): the three admin roles, and no other built-in role.
  it("grants people.pastoral_notes to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("people.pastoral_notes");
    }
    for (const role of [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("people.pastoral_notes");
    }
  });

  // volunteers.manage (Volunteers): the three admin roles and the volunteer coordinator.
  it("grants volunteers.manage to the admin roles and volunteer_coordinator only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin", "volunteer_coordinator"]) {
      expect(bundle(role) ?? [], role).toContain("volunteers.manage");
    }
    for (const role of [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "content_editor",
      "member",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("volunteers.manage");
    }
    expect(bundle("volunteer_coordinator")).toEqual(["access.users.view", "volunteers.manage"]);
  });

  // records.manage (Records): the three admin roles, and no other built-in role.
  it("grants records.manage to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("records.manage");
    }
    for (const role of [
      "org_billing",
      "org_auditor",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("records.manage");
    }
  });

  // broadcasts.send (Broadcast Messages): the three admin roles, and no other built-in role.
  it("grants broadcasts.send to org_owner, org_admin and community_admin only", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      expect(bundle(role) ?? [], role).toContain("broadcasts.send");
    }
    for (const role of [
      "staff",
      "member",
      "finance",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      expect(bundle(role) ?? [], role).not.toContain("broadcasts.send");
    }
  });

  // The Forms permissions (D2): all three for the three admin roles, forms.manage alone for
  // content_editor, none for every other built-in role.
  it("grants all three forms permissions to org_owner, org_admin and community_admin", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      for (const permission of FORMS) {
        expect(bundle(role) ?? [], `${role} ${permission}`).toContain(permission);
      }
    }
  });

  it("pin 16: content_editor holds forms.manage and neither enquiries permission", () => {
    expect(bundle("content_editor") ?? []).toContain("forms.manage");
    expect(bundle("content_editor") ?? []).not.toContain("enquiries.view");
    expect(bundle("content_editor") ?? []).not.toContain("enquiries.export");
  });

  it("pin 17: staff, member and every other built-in role hold none of the three forms permissions", () => {
    for (const role of [
      "staff",
      "member",
      "finance",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      for (const permission of FORMS) {
        expect(bundle(role) ?? [], `${role} ${permission}`).not.toContain(permission);
      }
    }
  });

  it("only org_owner, org_admin and community_admin hold people.delete", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).toContain("people.delete");
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).not.toContain("people.delete");
    }
  });

  it("pin 2: org_owner, org_admin and community_admin hold groups.manage; staff and other non-catalogue roles hold neither", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).toContain("groups.manage");
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).not.toContain("groups.manage");
    }
  });

  it("pin 37: org_owner, org_admin and community_admin hold groups.export; content_editor and other non-catalogue roles do not", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).toContain("groups.export");
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).not.toContain("groups.export");
    }
  });

  it("does not grant service_times.manage to other built-in roles", () => {
    for (const role of [
      "staff",
      "finance",
      "member",
      "org_billing",
      "org_auditor",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      const perms = bundle(role) ?? [];
      expect(perms, role).not.toContain("service_times.manage");
    }
  });

  it("grants people.view and people.manage to org_owner, org_admin, community_admin", () => {
    for (const role of ["org_owner", "org_admin", "community_admin"]) {
      const perms = bundle(role) ?? [];
      expect(perms).toContain("people.view");
      expect(perms).toContain("people.manage");
    }
  });

  it("does not grant people.view or people.manage to other built-in roles", () => {
    for (const role of [
      "staff",
      "member",
      "safeguarding_officer",
      "org_billing",
      "org_auditor",
      "finance",
      "volunteer_coordinator",
      "content_editor",
    ]) {
      const perms = bundle(role) ?? [];
      expect(perms).not.toContain("people.view");
      expect(perms).not.toContain("people.manage");
    }
  });
});

describe("decide", () => {
  it("decides service_times.manage for allowed and forbidden roles", () => {
    for (const role of ["org_owner", "org_admin"]) {
      expect(
        decide(
          actor("service_times.manage", {
            organisationRoleKeys: [role],
            communityRoleKeys: [],
          }),
        ),
        role,
      ).toBe(true);
    }
    for (const role of ["community_admin", "content_editor"]) {
      expect(
        decide(
          actor("service_times.manage", {
            organisationRoleKeys: [],
            communityRoleKeys: [role],
          }),
        ),
        role,
      ).toBe(true);
    }
    for (const role of ["org_billing", "org_auditor"]) {
      expect(
        decide(
          actor("service_times.manage", {
            organisationRoleKeys: [role],
            communityRoleKeys: [],
          }),
        ),
        role,
      ).toBe(false);
    }
    for (const role of [
      "staff",
      "finance",
      "member",
      "safeguarding_officer",
      "volunteer_coordinator",
    ]) {
      expect(
        decide(
          actor("service_times.manage", {
            organisationRoleKeys: [],
            communityRoleKeys: [role],
          }),
        ),
        role,
      ).toBe(false);
    }
  });

  it("allows org_billing billing.manage", () => {
    expect(
      decide(
        actor("billing.manage", {
          organisationRoleKeys: ["org_billing"],
          communityRoleKeys: [],
        }),
      ),
    ).toBe(true);
  });

  it("lets community_admin decide enquiries.view (the child View and attachment check ask for it, Task 19)", () => {
    expect(
      decide(
        actor("enquiries.view", {
          organisationRoleKeys: [],
          communityRoleKeys: ["community_admin"],
        }),
      ),
    ).toBe(true);
  });

  it("denies every community role both billing permissions", () => {
    const communityRoles = [
      "community_admin",
      "staff",
      "finance",
      "safeguarding_officer",
      "volunteer_coordinator",
      "content_editor",
      "member",
    ];
    for (const role of communityRoles) {
      for (const permission of ["billing.view", "billing.manage"]) {
        expect(
          decide(
            actor(permission, {
              organisationRoleKeys: [],
              communityRoleKeys: [role],
            }),
          ),
        ).toBe(false);
      }
    }
  });

  it("denies community_admin and member billing.manage", () => {
    expect(
      decide(
        actor("billing.manage", {
          organisationRoleKeys: [],
          communityRoleKeys: ["community_admin"],
        }),
      ),
    ).toBe(false);
    expect(
      decide(
        actor("billing.manage", {
          organisationRoleKeys: [],
          communityRoleKeys: ["member"],
        }),
      ),
    ).toBe(false);
  });
  it("allows an organisation owner every catalogue permission", () => {
    for (const permission of catalogue()) {
      expect(
        decide(
          actor(permission, {
            organisationRoleKeys: ["org_owner"],
            communityRoleKeys: [],
          }),
        ),
      ).toBe(true);
    }
  });

  it("allows staff the view permissions and not manage", () => {
    for (const permission of catalogue()) {
      expect(
        decide(
          actor(permission, {
            organisationRoleKeys: [],
            communityRoleKeys: ["staff"],
          }),
        ),
      ).toBe(viewPermissions.includes(permission as (typeof viewPermissions)[number]));
    }
  });

  it("denies a member every catalogue permission", () => {
    for (const permission of catalogue()) {
      expect(
        decide(
          actor(permission, {
            organisationRoleKeys: [],
            communityRoleKeys: ["member"],
          }),
        ),
      ).toBe(false);
    }
  });

  it("allows a custom permission the built-in bundles do not grant", () => {
    expect(
      decide({
        permission: "access.roles.manage",
        organisationRoleKeys: [],
        communityRoleKeys: [],
        customPermissions: ["access.roles.manage"],
        guardianView: false,
        personScoped: false,
      }),
    ).toBe(true);
  });

  it("allows custom roles to select either people.view or people.manage", () => {
    for (const permission of ["people.view", "people.manage"]) {
      expect(
        decide({
          permission,
          organisationRoleKeys: [],
          communityRoleKeys: [],
          customPermissions: [permission],
          guardianView: false,
          personScoped: false,
        }),
      ).toBe(true);
    }
  });

  it("allows a person-scoped guardian the restricted read and not role management", () => {
    const flags = { guardianView: true, personScoped: true };
    const roles = { organisationRoleKeys: [], communityRoleKeys: [] };
    expect(decide(actor("people.restricted.read", roles, flags))).toBe(true);
    expect(decide(actor("access.roles.manage", roles, flags))).toBe(false);
    expect(decide(actor("entitlements.view", roles, flags))).toBe(false);
    expect(decide(actor("entitlements.manage", roles, flags))).toBe(false);
  });

  it("denies a guardian the restricted read when the call is not person-scoped", () => {
    expect(
      decide(
        actor(
          "people.restricted.read",
          { organisationRoleKeys: [], communityRoleKeys: [] },
          { guardianView: true, personScoped: false },
        ),
      ),
    ).toBe(false);
  });
});
