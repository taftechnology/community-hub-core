import { describe, expect, it } from "vitest";

import {
  acceptInvitationBody,
  acceptInvitationResponse,
  ACCESS_ERROR_CODES,
  accessErrorBody,
  bootstrapOwnerBody,
  CAPABILITIES_ALLOW_LIST,
  capabilitiesBody,
  capabilitiesResponse,
  createCustomRoleBody,
  createInvitationBody,
  createInvitationResponse,
  customRoleView,
  deleteCustomRoleBody,
  grantBody,
  invitationActionBody,
  issueSetupCodeRequest,
  issueSetupCodeResponse,
  linkUserBody,
  listCommunitiesBody,
  listCommunitiesResponse,
  listGrantsBody,
  listInvitationsBody,
  listInvitationsResponse,
  resendInvitationResponse,
  listUsersBody,
  listUsersResponse,
  memberActionBody,
  revokeGrantBody,
  secondFactorResetRequest,
  secondFactorResetResponse,
  unlinkUserBody,
  updateCustomRoleBody,
} from "./access.js";

const USER = "00000000-0000-4000-8000-000000000002";
const PERSON = "00000000-0000-4000-8000-000000000003";
const GRANT = "00000000-0000-4000-8000-000000000004";
const CUSTOM = "00000000-0000-4000-8000-000000000005";
const ORGANISATION = "00000000-0000-4000-8000-000000000001";

describe("access bodies", () => {
  it("parses each success body", () => {
    expect(listGrantsBody.safeParse({ communitySlug: "ada" }).success).toBe(true);
    expect(bootstrapOwnerBody.safeParse({ communitySlug: "ada" }).success).toBe(true);
    expect(
      grantBody.safeParse({ communitySlug: "ada", userId: USER, roleKey: "staff" }).success,
    ).toBe(true);
    expect(
      grantBody.safeParse({ communitySlug: "ada", userId: USER, customRoleId: CUSTOM }).success,
    ).toBe(true);
    expect(
      revokeGrantBody.safeParse({
        communitySlug: "ada",
        grantId: GRANT,
        scope: "organisation",
      }).success,
    ).toBe(true);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "Choir Lead",
        description: "Leads the parish choir",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(true);
    expect(
      deleteCustomRoleBody.safeParse({ communitySlug: "ada", customRoleId: CUSTOM }).success,
    ).toBe(true);
    expect(
      linkUserBody.safeParse({ communitySlug: "ada", userId: USER, personId: PERSON }).success,
    ).toBe(true);
    expect(unlinkUserBody.safeParse({ communitySlug: "ada", userId: USER }).success).toBe(true);
  });

  it("rejects an organisation id and a grant that sets both role fields", () => {
    expect(
      listGrantsBody.safeParse({ communitySlug: "ada", organisationId: ORGANISATION }).success,
    ).toBe(false);
    expect(
      grantBody.safeParse({
        communitySlug: "ada",
        userId: USER,
        roleKey: "staff",
        customRoleId: CUSTOM,
      }).success,
    ).toBe(false);
    expect(
      grantBody.safeParse({
        communitySlug: "ada",
        userId: USER,
        roleKey: "staff",
        organisationId: ORGANISATION,
      }).success,
    ).toBe(false);
  });

  describe("capabilities schemas (pin 17)", () => {
    it("parses valid capabilities request body with communitySlug only", () => {
      expect(capabilitiesBody.safeParse({ communitySlug: "ada" }).success).toBe(true);
    });

    it("strictly rejects extra keys or non-slug fields in capabilities request", () => {
      expect(capabilitiesBody.safeParse({ communitySlug: "ada", extra: "forbidden" }).success).toBe(
        false,
      );
      expect(
        capabilitiesBody.safeParse({ communitySlug: "ada", permissions: ["people.view"] }).success,
      ).toBe(false);
      expect(
        capabilitiesBody.safeParse({ communitySlug: "ada", orgId: ORGANISATION }).success,
      ).toBe(false);
    });

    it("capabilities response requires people.delete", () => {
      const permissions = {
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": true,
        "service_times.manage": true,
        "people.delete": true,
        "bulletins.manage": true,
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
      };
      const entitlements = {
        "people.directory": true,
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
      };
      const roles = { communityAdmin: false, orgOwner: false, orgAdmin: false };
      const userId = "00000000-0000-4000-8000-000000000002";
      expect(
        capabilitiesResponse.safeParse({
          userId,
          permissions,
          entitlements,
          roles,
          suspended: false,
          supportRequests: false,
          hasPlan: true,
        }).success,
      ).toBe(true);
      expect(CAPABILITIES_ALLOW_LIST.permissions).toContain("people.delete");

      const without: Record<string, boolean> = { ...permissions };
      delete without["people.delete"];
      expect(
        capabilitiesResponse.safeParse({
          userId,
          permissions: without,
          entitlements,
          roles,
          suspended: false,
          supportRequests: false,
          hasPlan: true,
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          userId,
          permissions: { ...permissions, "people.delete": "yes" },
          entitlements,
          roles,
          suspended: false,
          supportRequests: false,
          hasPlan: true,
        }).success,
      ).toBe(false);
    });

    it("capabilities response carries suspended as a required boolean (spec D3)", () => {
      const base = {
        userId: "00000000-0000-4000-8000-000000000002",
        permissions: {
          "people.view": true,
          "people.manage": false,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": false,
          "bulletins.manage": true,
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
        },
        entitlements: {
          "people.directory": true,
          "people.households": false,
          "module.engagement": true,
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
        },
        roles: { communityAdmin: true, orgOwner: false, orgAdmin: false },
      };
      const withSupport = { ...base, supportRequests: false, hasPlan: true };
      expect(capabilitiesResponse.safeParse({ ...withSupport, suspended: true }).success).toBe(
        true,
      );
      expect(capabilitiesResponse.safeParse({ ...withSupport, suspended: false }).success).toBe(
        true,
      );
      expect(capabilitiesResponse.safeParse(withSupport).success).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...withSupport, suspended: "yes" }).success).toBe(
        false,
      );
      expect(capabilitiesResponse.safeParse({ ...withSupport, suspended: null }).success).toBe(
        false,
      );
    });

    it("capabilities response carries supportRequests as a required boolean", () => {
      const base = {
        userId: "00000000-0000-4000-8000-000000000002",
        permissions: {
          "people.view": true,
          "people.manage": false,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": false,
          "bulletins.manage": true,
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
        },
        entitlements: {
          "people.directory": true,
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
        },
        roles: { communityAdmin: true, orgOwner: false, orgAdmin: false },
        suspended: false,
      };
      const rest = { ...base, hasPlan: true };
      expect(capabilitiesResponse.safeParse({ ...rest, supportRequests: true }).success).toBe(true);
      expect(capabilitiesResponse.safeParse({ ...rest, supportRequests: false }).success).toBe(
        true,
      );
      expect(capabilitiesResponse.safeParse(base).success).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...base, supportRequests: "true" }).success).toBe(
        false,
      );
      expect(capabilitiesResponse.safeParse({ ...base, supportRequests: null }).success).toBe(
        false,
      );
    });

    it("capabilities response carries hasPlan as a required boolean", () => {
      const base = {
        userId: "00000000-0000-4000-8000-000000000002",
        permissions: Object.fromEntries(
          CAPABILITIES_ALLOW_LIST.permissions.map((key) => [key, false]),
        ),
        entitlements: Object.fromEntries(
          CAPABILITIES_ALLOW_LIST.entitlements.map((key) => [key, false]),
        ),
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
      };
      expect(capabilitiesResponse.safeParse({ ...base, hasPlan: true }).success).toBe(true);
      expect(capabilitiesResponse.safeParse({ ...base, hasPlan: false }).success).toBe(true);
      expect(capabilitiesResponse.safeParse(base).success).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...base, hasPlan: "true" }).success).toBe(false);
    });

    it("capabilities response carries supportSession only as a named community, and nothing else", () => {
      const base = {
        userId: "00000000-0000-4000-8000-000000000002",
        permissions: Object.fromEntries(
          CAPABILITIES_ALLOW_LIST.permissions.map((key) => [key, false]),
        ),
        entitlements: Object.fromEntries(
          CAPABILITIES_ALLOW_LIST.entitlements.map((key) => [key, false]),
        ),
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };
      expect(capabilitiesResponse.safeParse(base).success).toBe(true);
      expect(
        capabilitiesResponse.safeParse({ ...base, supportSession: { communityName: "St Brigid" } })
          .success,
      ).toBe(true);
      for (const supportSession of [{}, { communityName: "" }, { communityName: "A", extra: 1 }]) {
        expect(capabilitiesResponse.safeParse({ ...base, supportSession }).success).toBe(false);
      }
    });

    it("matches the allow-list exactly and rejects unknown keys in response", () => {
      const validResponse = {
        userId: "00000000-0000-4000-8000-000000000002",
        permissions: {
          "people.view": true,
          "people.manage": false,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": false,
          "bulletins.manage": true,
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
        },
        entitlements: {
          "people.directory": true,
          "people.households": false,
          "module.engagement": true,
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
        },
        roles: { communityAdmin: true, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };

      const parsed = capabilitiesResponse.safeParse(validResponse);
      expect(parsed.success).toBe(true);

      // Verify constant allow-list contents
      expect(new Set(CAPABILITIES_ALLOW_LIST.permissions)).toEqual(
        new Set([
          "people.view",
          "people.manage",
          "people.restricted.read",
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
        ]),
      );
      expect(new Set(CAPABILITIES_ALLOW_LIST.entitlements)).toEqual(
        new Set([
          "people.directory",
          "people.households",
          "module.engagement",
          "groups.basic",
          "module.giving",
          "module.forms",
          "module.records",
          "module.volunteers",
          "module.membership",
          "module.commerce",
          "website.jellycube",
          "communications.email",
          "communications.push",
        ]),
      );
      expect([...CAPABILITIES_ALLOW_LIST.permissions]).toEqual([
        "people.view",
        "people.manage",
        "people.restricted.read",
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
      expect([...CAPABILITIES_ALLOW_LIST.entitlements]).toEqual([
        "people.directory",
        "people.households",
        "module.engagement",
        "groups.basic",
        "module.giving",
        "module.forms",
        "module.records",
        "module.volunteers",
        "module.membership",
        "module.commerce",
        "website.jellycube",
        "communications.email",
        "communications.push",
      ]);

      // Verify schema shape matches allow-list
      expect(Object.keys(capabilitiesResponse.shape.permissions.shape).sort()).toEqual(
        [...CAPABILITIES_ALLOW_LIST.permissions].sort(),
      );
      expect(Object.keys(capabilitiesResponse.shape.entitlements.shape).sort()).toEqual(
        [...CAPABILITIES_ALLOW_LIST.entitlements].sort(),
      );

      // Unknown permission key rejected
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: {
            ...validResponse.permissions,
            "people.unknown": true,
          },
        }).success,
      ).toBe(false);

      // Unknown entitlement key rejected
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          entitlements: {
            ...validResponse.entitlements,
            "people.billing": true,
          },
        }).success,
      ).toBe(false);

      // Missing permission key rejected
      const missingPerm = { ...validResponse.permissions };
      delete (missingPerm as Record<string, boolean>)["people.view"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: missingPerm,
        }).success,
      ).toBe(false);

      const missingBulletinsPerm = { ...validResponse.permissions };
      delete (missingBulletinsPerm as Record<string, boolean>)["bulletins.manage"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: missingBulletinsPerm,
        }).success,
      ).toBe(false);

      const missingServiceTimesPerm = { ...validResponse.permissions };
      delete (missingServiceTimesPerm as Record<string, boolean>)["service_times.manage"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: missingServiceTimesPerm,
        }).success,
      ).toBe(false);

      // Missing entitlement key rejected
      const missingEnt = { ...validResponse.entitlements };
      delete (missingEnt as Record<string, boolean>)["people.directory"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          entitlements: missingEnt,
        }).success,
      ).toBe(false);

      const missingEngagementEnt = { ...validResponse.entitlements };
      delete (missingEngagementEnt as Record<string, boolean>)["module.engagement"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          entitlements: missingEngagementEnt,
        }).success,
      ).toBe(false);

      const missingGroupsManagePerm = { ...validResponse.permissions };
      delete (missingGroupsManagePerm as Record<string, boolean>)["groups.manage"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: missingGroupsManagePerm,
        }).success,
      ).toBe(false);

      const missingGroupsExportPerm = { ...validResponse.permissions };
      delete (missingGroupsExportPerm as Record<string, boolean>)["groups.export"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: missingGroupsExportPerm,
        }).success,
      ).toBe(false);

      const missingGroupsBasicEnt = { ...validResponse.entitlements };
      delete (missingGroupsBasicEnt as Record<string, boolean>)["groups.basic"];
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          entitlements: missingGroupsBasicEnt,
        }).success,
      ).toBe(false);

      // Unknown groups keys rejected strictly
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          permissions: {
            ...validResponse.permissions,
            "groups.unknown": true,
          },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          entitlements: {
            ...validResponse.entitlements,
            "groups.extra": true,
          },
        }).success,
      ).toBe(false);

      // The caller's own user id is required, and is a uuid
      const withoutUserId: Record<string, unknown> = { ...validResponse };
      delete withoutUserId.userId;
      expect(capabilitiesResponse.safeParse(withoutUserId).success).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...validResponse, userId: "" }).success).toBe(false);
      expect(
        capabilitiesResponse.safeParse({ ...validResponse, userId: "not-a-uuid" }).success,
      ).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...validResponse, userId: null }).success).toBe(
        false,
      );

      // The role flags are required booleans, and nothing else sits beside them
      const withoutRoles: Record<string, unknown> = { ...validResponse };
      delete withoutRoles.roles;
      expect(capabilitiesResponse.safeParse(withoutRoles).success).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          roles: { communityAdmin: "yes", orgOwner: false, orgAdmin: false },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          roles: { communityAdmin: true, orgOwner: "yes", orgAdmin: false },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          roles: { communityAdmin: true, orgOwner: false, orgAdmin: "yes" },
        }).success,
      ).toBe(false);
      expect(capabilitiesResponse.safeParse({ ...validResponse, roles: {} }).success).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          roles: { communityAdmin: true },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          roles: { communityAdmin: true, orgOwner: true, orgAdmin: false, extraRole: true },
        }).success,
      ).toBe(false);
      expect(Object.keys(capabilitiesResponse.shape.roles.shape).sort()).toEqual([
        "communityAdmin",
        "orgAdmin",
        "orgOwner",
      ]);

      // Outer .strict() rejects top-level unknown keys (finding 3)
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          extra: "forbidden",
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...validResponse,
          orgId: ORGANISATION,
        }).success,
      ).toBe(false);
    });

    it("capabilities response carries the five giving permissions and module.giving, each required (Giving)", () => {
      const keys = [
        "giving.view",
        "giving.manage",
        "giving.refund",
        "giving.export",
        "giving.settings",
      ];
      const base = {
        userId: USER,
        permissions: Object.fromEntries(
          [
            "people.view",
            "people.manage",
            "people.restricted.read",
            "service_times.manage",
            "people.delete",
            "bulletins.manage",
            "groups.manage",
            "groups.export",
            "notices.manage",
            "notices.approve",
            "events.manage",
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
            ...keys,
          ].map((key) => [key, key === "giving.refund"]),
        ),
        entitlements: {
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
        },
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };
      const parsed = capabilitiesResponse.safeParse(base);
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.permissions["giving.refund"]).toBe(true);
      expect(parsed.success && parsed.data.entitlements["module.giving"]).toBe(true);
      for (const key of keys) {
        const missing: Record<string, boolean> = { ...base.permissions };
        delete missing[key];
        expect(capabilitiesResponse.safeParse({ ...base, permissions: missing }).success, key).toBe(
          false,
        );
        expect(CAPABILITIES_ALLOW_LIST.permissions).toContain(key);
      }
      const noEntitlement: Record<string, boolean> = { ...base.entitlements };
      delete noEntitlement["module.giving"];
      expect(capabilitiesResponse.safeParse({ ...base, entitlements: noEntitlement }).success).toBe(
        false,
      );
      expect(CAPABILITIES_ALLOW_LIST.entitlements).toContain("module.giving");
    });

    it("capabilities response carries the three forms permissions and module.forms, each required (Forms)", () => {
      const keys = ["forms.manage", "enquiries.view", "enquiries.export"];
      const base = {
        userId: USER,
        permissions: Object.fromEntries(
          [
            "people.view",
            "people.manage",
            "people.restricted.read",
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
            ...keys,
          ].map((key) => [key, key === "enquiries.view"]),
        ),
        entitlements: {
          "people.directory": false,
          "people.households": false,
          "module.engagement": false,
          "groups.basic": false,
          "module.giving": false,
          "module.forms": true,
          "module.records": true,
          "module.volunteers": true,
          "module.membership": true,
          "module.commerce": true,
          "website.jellycube": true,
          "communications.email": false,
          "communications.push": false,
        },
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };
      const parsed = capabilitiesResponse.safeParse(base);
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.permissions["enquiries.view"]).toBe(true);
      expect(parsed.success && parsed.data.entitlements["module.forms"]).toBe(true);
      for (const key of keys) {
        const missing: Record<string, boolean> = { ...base.permissions };
        delete missing[key];
        expect(capabilitiesResponse.safeParse({ ...base, permissions: missing }).success, key).toBe(
          false,
        );
        expect(CAPABILITIES_ALLOW_LIST.permissions).toContain(key);
      }
      const noEntitlement: Record<string, boolean> = { ...base.entitlements };
      delete noEntitlement["module.forms"];
      expect(capabilitiesResponse.safeParse({ ...base, entitlements: noEntitlement }).success).toBe(
        false,
      );
      expect(CAPABILITIES_ALLOW_LIST.entitlements).toContain("module.forms");
    });

    it("capabilities response parses both notice permissions and refuses one missing either (pin 13)", () => {
      const base = {
        userId: USER,
        permissions: {
          "people.view": false,
          "people.manage": false,
          "people.restricted.read": false,
          "service_times.manage": false,
          "people.delete": false,
          "bulletins.manage": false,
          "groups.manage": false,
          "groups.export": false,
          "notices.manage": true,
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
        },
        entitlements: {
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
        },
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };
      const parsed = capabilitiesResponse.safeParse(base);
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.permissions["notices.manage"]).toBe(true);
      expect(parsed.success && parsed.data.permissions["notices.approve"]).toBe(false);

      for (const key of ["notices.manage", "notices.approve"]) {
        const missing: Record<string, boolean> = { ...base.permissions };
        delete missing[key];
        expect(capabilitiesResponse.safeParse({ ...base, permissions: missing }).success, key).toBe(
          false,
        );
        expect(
          capabilitiesResponse.safeParse({
            ...base,
            permissions: { ...base.permissions, [key]: "true" },
          }).success,
          key,
        ).toBe(false);
      }
      expect(CAPABILITIES_ALLOW_LIST.permissions).toContain("notices.manage");
      expect(CAPABILITIES_ALLOW_LIST.permissions).toContain("notices.approve");
    });

    it("capabilities response accepts groups keys and stays strict", () => {
      const base = {
        userId: USER,
        permissions: {
          "people.view": false,
          "people.manage": false,
          "people.restricted.read": false,
          "service_times.manage": false,
          "people.delete": false,
          "bulletins.manage": false,
          "groups.manage": true,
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
        },
        entitlements: {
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
        },
        roles: { communityAdmin: true, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };

      expect(capabilitiesResponse.safeParse(base).success).toBe(true);
      expect(
        capabilitiesResponse.safeParse({
          ...base,
          permissions: { ...base.permissions, "groups.manage": "yes" },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...base,
          permissions: { ...base.permissions, "groups.export": 1 },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...base,
          entitlements: { ...base.entitlements, "groups.basic": "true" },
        }).success,
      ).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...base,
          permissions: { ...base.permissions, "groups.view": true },
        }).success,
      ).toBe(false);
    });

    it("pin 18: capabilities response parses events.manage and refuses one missing it", () => {
      const base = {
        userId: USER,
        permissions: {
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
        },
        entitlements: {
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
        },
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      };
      const parsed = capabilitiesResponse.safeParse(base);
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.permissions["events.manage"]).toBe(true);

      const missing: Record<string, boolean> = { ...base.permissions };
      delete missing["events.manage"];
      expect(capabilitiesResponse.safeParse({ ...base, permissions: missing }).success).toBe(false);
      expect(
        capabilitiesResponse.safeParse({
          ...base,
          permissions: { ...base.permissions, "events.manage": "true" },
        }).success,
      ).toBe(false);
      expect(CAPABILITIES_ALLOW_LIST.permissions).toContain("events.manage");
    });
  });

  describe("listUsersBody (pin 4)", () => {
    it("parses valid body with communitySlug only", () => {
      expect(listUsersBody.safeParse({ communitySlug: "parish" }).success).toBe(true);
    });

    it("rejects missing or invalid communitySlug", () => {
      expect(listUsersBody.safeParse({}).success).toBe(false);
      expect(listUsersBody.safeParse({ communitySlug: "" }).success).toBe(false);
      expect(listUsersBody.safeParse({ communitySlug: 123 }).success).toBe(false);
    });

    it("rejects extra keys such as userIds", () => {
      expect(listUsersBody.safeParse({ communitySlug: "parish", userIds: [USER] }).success).toBe(
        false,
      );
      expect(listUsersBody.safeParse({ communitySlug: "parish", extra: "forbidden" }).success).toBe(
        false,
      );
    });
  });

  describe("listUsersResponse", () => {
    const LAST_SIGN_IN = "2026-12-07T01:02:03.000Z";
    const fullUser = {
      userId: USER,
      personId: PERSON,
      name: { given: "Morgan", family: "Finch" },
      email: "morgan@example.com",
      accountName: null,
      phone: "+61491570006",
      minor: false,
      awaitingSetupCode: false,
      appOnly: false,
      lastSignedInAt: LAST_SIGN_IN,
      status: "active",
    };

    it("requires appOnly on every row, as a boolean", () => {
      const without = Object.fromEntries(
        Object.entries(fullUser).filter(([key]) => key !== "appOnly"),
      );
      for (const user of [without, { ...fullUser, appOnly: null }]) {
        expect(listUsersResponse.safeParse({ phoneVisible: true, users: [user] }).success).toBe(
          false,
        );
      }
      expect(
        listUsersResponse.safeParse({ phoneVisible: true, users: [{ ...fullUser, appOnly: true }] })
          .success,
      ).toBe(true);
    });

    it("parses valid full response", () => {
      const res = {
        phoneVisible: true,
        users: [fullUser],
      };
      expect(listUsersResponse.safeParse(res).success).toBe(true);
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, awaitingSetupCode: true, status: "deactivated" }],
        }).success,
      ).toBe(true);
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, status: null }],
        }).success,
      ).toBe(true);
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, status: "suspended" }],
        }).success,
      ).toBe(false);
    });

    it("parses each null case in the spec's table", () => {
      // 1. User with no link (unlinked user): personId null, name null, phone null, minor false
      const unlinkedUser = {
        userId: USER,
        personId: null,
        name: null,
        email: "morgan@example.com",
        accountName: null,
        phone: null,
        minor: false,
        awaitingSetupCode: true,
        appOnly: false,
        lastSignedInAt: null,
        status: "active",
      };
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [unlinkedUser],
        }).success,
      ).toBe(true);

      // 2. User id with no sign-in account: email null
      const noAccountUser = {
        userId: USER,
        personId: PERSON,
        name: { given: "Morgan", family: "Finch" },
        email: null,
        accountName: null,
        phone: "+61491570006",
        minor: false,
        awaitingSetupCode: false,
        appOnly: false,
        lastSignedInAt: LAST_SIGN_IN,
        status: "active",
      };
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [noAccountUser],
        }).success,
      ).toBe(true);

      // 3. Minor-linked user: name null, email null, phone null, minor true
      const minorUser = {
        userId: USER,
        personId: PERSON,
        name: null,
        email: null,
        accountName: null,
        phone: null,
        minor: true,
        awaitingSetupCode: false,
        appOnly: false,
        lastSignedInAt: null,
        status: "deactivated",
      };
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [minorUser],
        }).success,
      ).toBe(true);

      // 4. Caller lacks people.view or person has no phone: phone null, phoneVisible false
      const noPhoneUser = {
        userId: USER,
        personId: PERSON,
        name: { given: "Morgan", family: "Finch" },
        email: "morgan@example.com",
        accountName: null,
        phone: null,
        minor: false,
        awaitingSetupCode: false,
        appOnly: false,
        lastSignedInAt: LAST_SIGN_IN,
        status: null,
      };
      expect(
        listUsersResponse.safeParse({
          phoneVisible: false,
          users: [noPhoneUser],
        }).success,
      ).toBe(true);

      // 5. Empty user list
      expect(
        listUsersResponse.safeParse({
          phoneVisible: false,
          users: [],
        }).success,
      ).toBe(true);
    });

    it("rejects a missing key at either level", () => {
      const keys: (keyof typeof fullUser)[] = [
        "userId",
        "personId",
        "name",
        "email",
        "accountName",
        "phone",
        "minor",
        "awaitingSetupCode",
        "lastSignedInAt",
        "status",
      ];
      for (const key of keys) {
        const { [key]: _, ...rest } = fullUser;
        void _;
        expect(
          listUsersResponse.safeParse({
            phoneVisible: true,
            users: [rest],
          }).success,
        ).toBe(false);
      }

      expect(
        listUsersResponse.safeParse({
          users: [fullUser],
        }).success,
      ).toBe(false);

      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
        }).success,
      ).toBe(false);
    });

    it("rejects an extra key at both levels", () => {
      // Top-level extra key
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [fullUser],
          extra: "forbidden",
        }).success,
      ).toBe(false);

      // User-level extra key
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [
            {
              ...fullUser,
              extra: "forbidden",
            },
          ],
        }).success,
      ).toBe(false);

      // Name-level extra key
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [
            {
              ...fullUser,
              name: {
                given: "Morgan",
                family: "Finch",
                extra: "forbidden",
              },
            },
          ],
        }).success,
      ).toBe(false);
    });

    it("rejects invalid types", () => {
      // invalid userId
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, userId: "not-a-uuid" }],
        }).success,
      ).toBe(false);

      // invalid personId
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, personId: "not-a-uuid" }],
        }).success,
      ).toBe(false);

      // invalid minor (not boolean)
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, minor: "false" }],
        }).success,
      ).toBe(false);

      // invalid phoneVisible (not boolean)
      expect(
        listUsersResponse.safeParse({
          phoneVisible: "true",
          users: [fullUser],
        }).success,
      ).toBe(false);

      // null userId
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, userId: null }],
        }).success,
      ).toBe(false);

      // null minor
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, minor: null }],
        }).success,
      ).toBe(false);

      // invalid awaitingSetupCode
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, awaitingSetupCode: "true" }],
        }).success,
      ).toBe(false);
      expect(
        listUsersResponse.safeParse({
          phoneVisible: true,
          users: [{ ...fullUser, awaitingSetupCode: null }],
        }).success,
      ).toBe(false);
    });

    it("lastSignedInAt is an ISO instant or null, and nothing else", () => {
      for (const value of [LAST_SIGN_IN, "2026-12-07T11:02:03+10:00", null]) {
        expect(
          listUsersResponse.safeParse({
            phoneVisible: true,
            users: [{ ...fullUser, lastSignedInAt: value }],
          }).success,
        ).toBe(true);
      }
      for (const value of ["", "7/12/2026", "2026-12-07", 1796000000000, true, undefined]) {
        expect(
          listUsersResponse.safeParse({
            phoneVisible: true,
            users: [{ ...fullUser, lastSignedInAt: value }],
          }).success,
        ).toBe(false);
      }
    });

    it("accountName is a string or null, and nothing else", () => {
      for (const value of ["Morgan Finch", "", null]) {
        expect(
          listUsersResponse.safeParse({
            phoneVisible: true,
            users: [{ ...fullUser, accountName: value }],
          }).success,
        ).toBe(true);
      }
      for (const value of [1, true, {}, [], undefined]) {
        expect(
          listUsersResponse.safeParse({
            phoneVisible: true,
            users: [{ ...fullUser, accountName: value }],
          }).success,
        ).toBe(false);
      }
    });
  });

  describe("invitation schemas (Task 1)", () => {
    describe("createInvitationBody", () => {
      it("accepts valid inputs with roleKey only, customRoleId only, or personId only", () => {
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            roleKey: "community_admin",
          }).success,
        ).toBe(true);

        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            customRoleId: CUSTOM,
          }).success,
        ).toBe(true);

        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            personId: PERSON,
          }).success,
        ).toBe(true);
      });

      it("accepts valid inputs with both role and personId", () => {
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            roleKey: "community_admin",
            personId: PERSON,
          }).success,
        ).toBe(true);

        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            customRoleId: CUSTOM,
            personId: PERSON,
          }).success,
        ).toBe(true);
      });

      it("rejects neither role nor contact", () => {
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
          }).success,
        ).toBe(false);
      });

      it("rejects both roleKey and customRoleId", () => {
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            roleKey: "community_admin",
            customRoleId: CUSTOM,
          }).success,
        ).toBe(false);

        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            roleKey: "community_admin",
            customRoleId: CUSTOM,
            personId: PERSON,
          }).success,
        ).toBe(false);
      });

      it("enforces email validation and length limits", () => {
        // "alex@" rejected
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@",
            roleKey: "community_admin",
          }).success,
        ).toBe(false);

        // 254-char email accepted
        const valid254 = `${"a".repeat(241)}@example.test`;
        expect(valid254.length).toBe(254);
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: valid254,
            roleKey: "community_admin",
          }).success,
        ).toBe(true);

        // 255-char email rejected
        const invalid255 = `${"a".repeat(242)}@example.test`;
        expect(invalid255.length).toBe(255);
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: invalid255,
            roleKey: "community_admin",
          }).success,
        ).toBe(false);
      });

      it("strictly rejects extra keys", () => {
        expect(
          createInvitationBody.safeParse({
            communitySlug: "ada",
            email: "alex@example.test",
            roleKey: "community_admin",
            extra: "forbidden",
          }).success,
        ).toBe(false);
      });
    });

    describe("createInvitationResponse", () => {
      const valid = { invitationId: GRANT, code: "x".repeat(19) };

      it("parses valid response", () => {
        expect(createInvitationResponse.safeParse(valid).success).toBe(true);
      });

      it("strictly rejects extra keys", () => {
        expect(createInvitationResponse.safeParse({ ...valid, extra: "forbidden" }).success).toBe(
          false,
        );
      });

      it("rejects invalid invitationId", () => {
        expect(
          createInvitationResponse.safeParse({ ...valid, invitationId: "not-a-uuid" }).success,
        ).toBe(false);
      });

      it("rejects a missing or empty code", () => {
        expect(createInvitationResponse.safeParse({ invitationId: GRANT }).success).toBe(false);
        expect(createInvitationResponse.safeParse({ ...valid, code: "" }).success).toBe(false);
      });
    });

    describe("resendInvitationResponse", () => {
      it("takes exactly a code", () => {
        const code = "x".repeat(19);
        expect(resendInvitationResponse.safeParse({ code }).success).toBe(true);
        expect(resendInvitationResponse.safeParse({}).success).toBe(false);
        expect(resendInvitationResponse.safeParse({ code: "" }).success).toBe(false);
        expect(resendInvitationResponse.safeParse({ code, extra: "forbidden" }).success).toBe(
          false,
        );
      });
    });

    describe("listInvitationsBody", () => {
      it("parses valid body", () => {
        expect(listInvitationsBody.safeParse({ communitySlug: "ada" }).success).toBe(true);
      });

      it("strictly rejects extra keys", () => {
        expect(
          listInvitationsBody.safeParse({ communitySlug: "ada", extra: "forbidden" }).success,
        ).toBe(false);
      });

      it("rejects invalid communitySlug", () => {
        expect(listInvitationsBody.safeParse({}).success).toBe(false);
        expect(listInvitationsBody.safeParse({ communitySlug: "" }).success).toBe(false);
      });
    });

    describe("listInvitationsResponse", () => {
      const validItem = {
        id: "00000000-0000-4000-8000-000000000010",
        email: "alex@example.test",
        roleKey: "community_admin",
        customRoleId: null,
        linksContact: true,
        expiresAt: "2026-11-21T00:00:00.000Z",
        canResend: true,
      };

      it("parses valid response with items including nullable email", () => {
        expect(
          listInvitationsResponse.safeParse({
            invitations: [
              validItem,
              {
                id: "00000000-0000-4000-8000-000000000011",
                email: "sam@example.test",
                roleKey: null,
                customRoleId: CUSTOM,
                linksContact: false,
                expiresAt: "2026-11-21T00:00:00.000Z",
                canResend: false,
              },
              {
                id: "00000000-0000-4000-8000-000000000012",
                email: null,
                roleKey: null,
                customRoleId: null,
                linksContact: false,
                expiresAt: "2026-11-21T00:00:00.000Z",
                canResend: false,
              },
            ],
          }).success,
        ).toBe(true);
      });

      it("parses empty invitations array", () => {
        expect(listInvitationsResponse.safeParse({ invitations: [] }).success).toBe(true);
      });

      it("strictly rejects extra keys at top level and item level", () => {
        expect(
          listInvitationsResponse.safeParse({
            invitations: [validItem],
            extra: "forbidden",
          }).success,
        ).toBe(false);

        expect(
          listInvitationsResponse.safeParse({
            invitations: [{ ...validItem, extra: "forbidden" }],
          }).success,
        ).toBe(false);
      });

      it("rejects missing or invalid fields in item", () => {
        expect(
          listInvitationsResponse.safeParse({
            invitations: [{ ...validItem, linksContact: "true" }],
          }).success,
        ).toBe(false);

        expect(
          listInvitationsResponse.safeParse({
            invitations: [{ ...validItem, canResend: undefined }],
          }).success,
        ).toBe(false);

        expect(
          listInvitationsResponse.safeParse({
            invitations: [{ ...validItem, id: "not-a-uuid" }],
          }).success,
        ).toBe(false);

        const { linksContact: _, ...withoutLinksContact } = validItem;
        void _;
        expect(
          listInvitationsResponse.safeParse({
            invitations: [withoutLinksContact],
          }).success,
        ).toBe(false);

        const { email: omittedEmail, ...withoutEmail } = validItem;
        void omittedEmail;
        expect(
          listInvitationsResponse.safeParse({
            invitations: [withoutEmail],
          }).success,
        ).toBe(false);

        const { roleKey: omittedRoleKey, ...withoutRoleKey } = validItem;
        void omittedRoleKey;
        expect(
          listInvitationsResponse.safeParse({
            invitations: [withoutRoleKey],
          }).success,
        ).toBe(false);

        const { customRoleId: omittedCustomRoleId, ...withoutCustomRoleId } = validItem;
        void omittedCustomRoleId;
        expect(
          listInvitationsResponse.safeParse({
            invitations: [withoutCustomRoleId],
          }).success,
        ).toBe(false);
      });
    });

    describe("invitationActionBody", () => {
      it("parses valid body", () => {
        expect(
          invitationActionBody.safeParse({
            communitySlug: "ada",
            invitationId: GRANT,
          }).success,
        ).toBe(true);
      });

      it("strictly rejects extra keys", () => {
        expect(
          invitationActionBody.safeParse({
            communitySlug: "ada",
            invitationId: GRANT,
            extra: "forbidden",
          }).success,
        ).toBe(false);
      });

      it("rejects invalid invitationId or missing fields", () => {
        expect(
          invitationActionBody.safeParse({
            communitySlug: "ada",
            invitationId: "not-a-uuid",
          }).success,
        ).toBe(false);

        expect(invitationActionBody.safeParse({ communitySlug: "ada" }).success).toBe(false);
      });
    });

    describe("acceptInvitationBody", () => {
      const code = "x".repeat(19);

      it("parses valid token of at most 120 characters", () => {
        expect(acceptInvitationBody.safeParse({ token: "v1.valid-token", code }).success).toBe(
          true,
        );
        expect(acceptInvitationBody.safeParse({ token: "a".repeat(120), code }).success).toBe(true);
      });

      it("needs a code of 1 to 64 characters", () => {
        const token = "v1.valid-token";
        expect(acceptInvitationBody.safeParse({ token }).success).toBe(false);
        expect(acceptInvitationBody.safeParse({ token, code: "" }).success).toBe(false);
        expect(acceptInvitationBody.safeParse({ token, code: "x".repeat(64) }).success).toBe(true);
        expect(acceptInvitationBody.safeParse({ token, code: "x".repeat(65) }).success).toBe(false);
      });

      it("rejects token exceeding 120 characters", () => {
        expect(acceptInvitationBody.safeParse({ token: "a".repeat(121), code }).success).toBe(
          false,
        );
      });

      it("strictly rejects extra keys", () => {
        expect(
          acceptInvitationBody.safeParse({
            token: "v1.valid-token",
            code,
            extra: "forbidden",
          }).success,
        ).toBe(false);
      });

      it("rejects invalid types or missing token", () => {
        expect(acceptInvitationBody.safeParse({}).success).toBe(false);
        expect(acceptInvitationBody.safeParse({ token: 12345 }).success).toBe(false);
      });
    });

    describe("acceptInvitationResponse", () => {
      it("parses valid response", () => {
        expect(acceptInvitationResponse.safeParse({ communitySlug: "ada" }).success).toBe(true);
      });

      it("strictly rejects extra keys", () => {
        expect(
          acceptInvitationResponse.safeParse({
            communitySlug: "ada",
            extra: "forbidden",
          }).success,
        ).toBe(false);
      });

      it("rejects empty or missing communitySlug", () => {
        expect(acceptInvitationResponse.safeParse({}).success).toBe(false);
        expect(acceptInvitationResponse.safeParse({ communitySlug: "" }).success).toBe(false);
      });
    });

    describe("accessErrorBody", () => {
      const allowedCodes = [
        "user_not_member",
        "wrong_address",
        "role_not_found",
        "person_not_found",
        "invitation_invalid",
        "invitation_not_found",
        "already_invited",
        "too_many",
        "person_linked",
        "invitation_void",
        "person_minor",
        "invitation_code_invalid",
      ] as const;

      it("parses each of the 12 error codes", () => {
        for (const code of allowedCodes) {
          expect(accessErrorBody.safeParse({ error: code }).success).toBe(true);
        }
      });

      it("has exactly the plan's codes", () => {
        expect([...ACCESS_ERROR_CODES].sort()).toEqual([...allowedCodes].sort());
        expect([...accessErrorBody.shape.error.options].sort()).toEqual([...allowedCodes].sort());
      });

      it("strictly rejects extra keys", () => {
        expect(
          accessErrorBody.safeParse({
            error: "user_not_member",
            extra: "forbidden",
          }).success,
        ).toBe(false);
      });

      it("rejects unknown error codes", () => {
        expect(accessErrorBody.safeParse({ error: "not_found" }).success).toBe(false);
        expect(accessErrorBody.safeParse({ error: "unknown_error" }).success).toBe(false);
        expect(accessErrorBody.safeParse({}).success).toBe(false);
      });
    });
  });

  describe("secondFactorResetRequest", () => {
    it("parses valid communitySlug and userId", () => {
      expect(
        secondFactorResetRequest.safeParse({ communitySlug: "ada", userId: USER }).success,
      ).toBe(true);
    });

    it("rejects missing, empty, or non-UUID fields and strictly rejects extra keys", () => {
      expect(secondFactorResetRequest.safeParse({}).success).toBe(false);
      expect(secondFactorResetRequest.safeParse({ communitySlug: "", userId: USER }).success).toBe(
        false,
      );
      expect(
        secondFactorResetRequest.safeParse({ communitySlug: "ada", userId: "not-a-uuid" }).success,
      ).toBe(false);
      expect(secondFactorResetRequest.safeParse({ communitySlug: "ada" }).success).toBe(false);
      expect(secondFactorResetRequest.safeParse({ userId: USER }).success).toBe(false);
      expect(
        secondFactorResetRequest.safeParse({
          communitySlug: "ada",
          userId: USER,
          organisationId: ORGANISATION,
        }).success,
      ).toBe(false);
    });
  });

  describe("secondFactorResetResponse", () => {
    it("holds the set-up code and nothing else", () => {
      const grouped = ["ABCD", "EFGH", "IJKL", "MNOP"].join("-");
      expect(secondFactorResetResponse.safeParse({ code: grouped }).success).toBe(true);
      expect(secondFactorResetResponse.safeParse({}).success).toBe(false);
      expect(secondFactorResetResponse.safeParse({ code: "" }).success).toBe(false);
      expect(secondFactorResetResponse.safeParse({ code: grouped, userId: USER }).success).toBe(
        false,
      );
    });
  });

  describe("issueSetupCodeRequest and issueSetupCodeResponse", () => {
    it("parses valid issueSetupCodeRequest and rejects invalid or extra fields", () => {
      expect(issueSetupCodeRequest.safeParse({ communitySlug: "ada", userId: USER }).success).toBe(
        true,
      );
      expect(issueSetupCodeRequest.safeParse({}).success).toBe(false);
      expect(issueSetupCodeRequest.safeParse({ communitySlug: "", userId: USER }).success).toBe(
        false,
      );
      expect(
        issueSetupCodeRequest.safeParse({ communitySlug: "ada", userId: "not-a-uuid" }).success,
      ).toBe(false);
      expect(issueSetupCodeRequest.safeParse({ communitySlug: "ada" }).success).toBe(false);
      expect(issueSetupCodeRequest.safeParse({ userId: USER }).success).toBe(false);
      expect(
        issueSetupCodeRequest.safeParse({
          communitySlug: "ada",
          userId: USER,
          organisationId: ORGANISATION,
        }).success,
      ).toBe(false);
    });

    it("parses valid issueSetupCodeResponse and rejects invalid or extra fields", () => {
      const grouped = ["ABCD", "EFGH", "IJKL", "MNOP"].join("-");
      const plain = ["ABCD", "EFGH", "IJKL", "MNOP"].join("");
      expect(issueSetupCodeResponse.safeParse({ code: grouped }).success).toBe(true);
      expect(issueSetupCodeResponse.safeParse({ code: plain }).success).toBe(true);
      expect(issueSetupCodeResponse.safeParse({}).success).toBe(false);
      expect(issueSetupCodeResponse.safeParse({ code: "" }).success).toBe(false);
      expect(issueSetupCodeResponse.safeParse({ code: 1234 }).success).toBe(false);
      expect(issueSetupCodeResponse.safeParse({ code: grouped, extra: true }).success).toBe(false);
    });
  });
});

describe("community memberships contracts", () => {
  const COMMUNITY = "00000000-0000-4000-8000-0000000000c1";

  it("b2 pin 24: the body is strict and empty, so any field is refused", () => {
    expect(listCommunitiesBody.safeParse({}).success).toBe(true);
    expect(listCommunitiesBody.safeParse({ userId: USER }).success).toBe(false);
    expect(listCommunitiesBody.safeParse({ communitySlug: "ada" }).success).toBe(false);
    expect(listCommunitiesBody.safeParse({ extra: true }).success).toBe(false);
    expect(listCommunitiesBody.safeParse(null).success).toBe(false);
    expect(listCommunitiesBody.safeParse([]).success).toBe(false);
  });

  it("parses the response and refuses a missing, extra or malformed field", () => {
    const item = { id: COMMUNITY, slug: "st-marys", label: "st-marys" };
    expect(listCommunitiesResponse.safeParse({ communities: [item] }).success).toBe(true);
    expect(listCommunitiesResponse.safeParse({ communities: [] }).success).toBe(true);
    expect(listCommunitiesResponse.safeParse({}).success).toBe(false);
    expect(listCommunitiesResponse.safeParse({ communities: [], extra: 1 }).success).toBe(false);
    expect(
      listCommunitiesResponse.safeParse({ communities: [{ ...item, extra: true }] }).success,
    ).toBe(false);
    expect(
      listCommunitiesResponse.safeParse({ communities: [{ id: COMMUNITY, slug: "x" }] }).success,
    ).toBe(false);
    expect(
      listCommunitiesResponse.safeParse({ communities: [{ ...item, id: "not-a-uuid" }] }).success,
    ).toBe(false);
    expect(listCommunitiesResponse.safeParse({ communities: [{ ...item, slug: 5 }] }).success).toBe(
      false,
    );
    expect(
      listCommunitiesResponse.safeParse({ communities: [{ ...item, label: null }] }).success,
    ).toBe(false);
  });
});

describe("custom role schemas (Task 3)", () => {
  it("createCustomRoleBody requires and trims name (1..100) and description (1..500)", () => {
    const ok = createCustomRoleBody.safeParse({
      communitySlug: "ada",
      key: "choir_lead",
      name: "  Choir Lead  ",
      description: "  Leads choir practice  ",
      permissions: ["access.users.view"],
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.name).toBe("Choir Lead");
      expect(ok.data.description).toBe("Leads choir practice");
    }

    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "   ",
        description: "Valid description",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "a".repeat(101),
        description: "Valid description",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "Choir Lead",
        description: "   ",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "Choir Lead",
        description: "a".repeat(501),
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      createCustomRoleBody.safeParse({
        communitySlug: "ada",
        key: "choir_lead",
        name: "Choir Lead",
        description: "Leads choir",
        permissions: ["access.users.view"],
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("updateCustomRoleBody validates strict shape, uuid, trimmed name and description", () => {
    const ok = updateCustomRoleBody.safeParse({
      communitySlug: "ada",
      customRoleId: CUSTOM,
      name: "  Choir Director  ",
      description: "  Directs choir and liturgy music  ",
      permissions: ["access.users.view"],
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.name).toBe("Choir Director");
      expect(ok.data.description).toBe("Directs choir and liturgy music");
    }

    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: "not-a-uuid",
        name: "Choir Director",
        description: "Directs choir",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: CUSTOM,
        name: "",
        description: "Directs choir",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: CUSTOM,
        name: "a".repeat(101),
        description: "Directs choir",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: CUSTOM,
        name: "Choir Director",
        description: "",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: CUSTOM,
        name: "Choir Director",
        description: "a".repeat(501),
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      updateCustomRoleBody.safeParse({
        communitySlug: "ada",
        customRoleId: CUSTOM,
        name: "Choir Director",
        description: "Directs choir",
        permissions: ["access.users.view"],
        extra: "forbidden",
      }).success,
    ).toBe(false);
  });

  it("customRoleView carries nullable name and description", () => {
    expect(
      customRoleView.safeParse({
        customRoleId: CUSTOM,
        key: "choir_lead",
        name: "Choir Lead",
        description: "Leads the choir",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(true);
    expect(
      customRoleView.safeParse({
        customRoleId: CUSTOM,
        key: "legacy_role",
        name: null,
        description: null,
        permissions: ["access.users.view"],
      }).success,
    ).toBe(true);
    expect(
      customRoleView.safeParse({
        customRoleId: CUSTOM,
        key: "legacy_role",
        permissions: ["access.users.view"],
      }).success,
    ).toBe(false);
    expect(
      customRoleView.safeParse({
        customRoleId: CUSTOM,
        key: "legacy_role",
        name: null,
        description: null,
        permissions: ["access.users.view"],
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("memberActionBody is strict with communitySlug and userId", () => {
    expect(memberActionBody.safeParse({ communitySlug: "ada", userId: USER }).success).toBe(true);
    expect(
      memberActionBody.safeParse({ communitySlug: "ada", userId: USER, extra: true }).success,
    ).toBe(false);
    expect(memberActionBody.safeParse({ communitySlug: "", userId: USER }).success).toBe(false);
    expect(memberActionBody.safeParse({ communitySlug: "ada", userId: "not-uuid" }).success).toBe(
      false,
    );
    expect(memberActionBody.safeParse({ communitySlug: "ada" }).success).toBe(false);
  });
});
