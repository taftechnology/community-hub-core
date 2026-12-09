import { describe, expect, it } from "vitest";
import { isAuditPurpose } from "@community-hub/kernel/module";

import accessModule from "../module.manifest.js";
import "../public/index.js";

describe("core.access manifest", () => {
  it("declares the access module and every grant column", () => {
    expect(accessModule).toEqual({
      key: "core.access",
      version: 1,
      requires: ["core.people"],
      publishes: [],
      subscribes: [],
      ports: [],
      permissions: [
        "access.users.view",
        "access.users.manage",
        "access.roles.view",
        "access.roles.manage",
      ],
      dataClasses: {
        "organisation_role_grants.id": "internal",
        "organisation_role_grants.org_id": "internal",
        "organisation_role_grants.user_id": "internal",
        "organisation_role_grants.role_key": "internal",
        "community_role_grants.id": "internal",
        "community_role_grants.org_id": "internal",
        "community_role_grants.community_id": "internal",
        "community_role_grants.user_id": "internal",
        "community_role_grants.role_key": "internal",
        "community_role_grants.custom_role_id": "internal",
        "custom_roles.id": "internal",
        "custom_roles.org_id": "internal",
        "custom_roles.community_id": "internal",
        "custom_roles.key": "internal",
        "custom_roles.name": "internal",
        "custom_roles.description": "internal",
        "custom_role_permissions.org_id": "internal",
        "custom_role_permissions.community_id": "internal",
        "custom_role_permissions.custom_role_id": "internal",
        "custom_role_permissions.permission": "internal",
        "user_links.id": "internal",
        "user_links.org_id": "internal",
        "user_links.community_id": "internal",
        "user_links.user_id": "internal",
        "user_links.person_id": "internal",
        "organisation_members.org_id": "internal",
        "organisation_members.user_id": "internal",
        "organisation_members.source": "internal",
        "organisation_members.invitation_id": "internal",
        "organisation_members.created_at": "internal",
        "organisation_members.status": "internal",
        "invitations.org_id": "internal",
        "invitations.community_id": "internal",
        "invitations.id": "internal",
        "invitations.invited_by": "internal",
        "invitations.token_hash": "internal",
        "invitations.role_key": "internal",
        "invitations.custom_role_id": "internal",
        "invitations.person_id": "internal",
        "invitations.status": "internal",
        "invitations.expires_at": "internal",
        "invitations.resend_count": "internal",
        "invitations.last_sent_at": "internal",
        "invitations.accepted_user_id": "internal",
        "invitations.closed_at": "internal",
        "invitations.created_at": "internal",
      },
    });
    expect(accessModule).not.toHaveProperty("website");
    expect(accessModule).not.toHaveProperty("entitlement");
  });

  it("the invitation route denial purposes are registered audit purposes", () => {
    expect(isAuditPurpose("access.users.manage")).toBe(true);
    expect(isAuditPurpose("access.users.view")).toBe(true);
    expect(isAuditPurpose("access.roles.manage")).toBe(true);
    expect(isAuditPurpose("access.roles.view")).toBe(true);
    expect(isAuditPurpose("people.person.view")).toBe(true);
  });
});
