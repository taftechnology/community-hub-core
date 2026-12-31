import { describe, expect, it } from "vitest";
import { catalogue } from "@community-hub/policy";

import { AccessError } from "./error.js";
import {
  assertCustomRoleCapacity,
  CATALOGUE_PERMISSIONS,
  parseCustomRoleKey,
  parsePermissionList,
  parseRoleDescription,
  parseRoleName,
} from "./role.js";

describe("custom role keys", () => {
  it("accepts a lower-case key", () => {
    expect(parseCustomRoleKey("choir_lead")).toBe("choir_lead");
  });

  it("rejects a built-in key, a platform key, and a key outside the pattern", () => {
    for (const key of ["Org_Owner", "org_owner", "platform_admin", "A", "has space"]) {
      expect(() => parseCustomRoleKey(key), key).toThrow(AccessError);
      try {
        parseCustomRoleKey(key);
      } catch (error) {
        expect(error, key).toBeInstanceOf(AccessError);
        expect(error, key).toMatchObject({ code: "invalid_role" });
      }
    }
  });
});

describe("permission lists", () => {
  it("equals the policy catalogue in order", () => {
    expect(CATALOGUE_PERMISSIONS).toEqual(catalogue());
  });

  it("ends with the Notice Board and Events permissions, the five Giving permissions, then the three Forms permissions, settings.manage, certifications.manage, broadcasts.send, records.manage, volunteers.manage, membership.manage, commerce.manage, people.pastoral_notes and the two website permissions, the same sequence as the policy catalogue", () => {
    expect(CATALOGUE_PERMISSIONS.slice(-21)).toEqual([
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
    expect(CATALOGUE_PERMISSIONS).toHaveLength(35);
  });

  it("a custom role may hold any subset of the three forms permissions", () => {
    expect(parsePermissionList(["forms.manage", "enquiries.view", "enquiries.export"])).toEqual([
      "forms.manage",
      "enquiries.view",
      "enquiries.export",
    ]);
    expect(parsePermissionList(["enquiries.export"])).toEqual(["enquiries.export"]);
  });

  it("a custom role may hold certifications.manage", () => {
    expect(parsePermissionList(["certifications.manage"])).toEqual(["certifications.manage"]);
  });

  it("a custom role may hold commerce.manage", () => {
    expect(parsePermissionList(["commerce.manage"])).toEqual(["commerce.manage"]);
  });

  it("a custom role may hold either website permission", () => {
    expect(parsePermissionList(["website.edit"])).toEqual(["website.edit"]);
    expect(parsePermissionList(["website.manage"])).toEqual(["website.manage"]);
  });

  it("a custom role may hold people.pastoral_notes", () => {
    expect(parsePermissionList(["people.pastoral_notes"])).toEqual(["people.pastoral_notes"]);
  });

  it("a custom role may hold membership.manage", () => {
    expect(parsePermissionList(["membership.manage"])).toEqual(["membership.manage"]);
  });

  it("a custom role may hold volunteers.manage", () => {
    expect(parsePermissionList(["volunteers.manage"])).toEqual(["volunteers.manage"]);
  });

  it("a custom role may hold records.manage", () => {
    expect(parsePermissionList(["records.manage"])).toEqual(["records.manage"]);
  });

  it("a custom role may hold settings.manage", () => {
    expect(parsePermissionList(["settings.manage"])).toEqual(["settings.manage"]);
  });

  it("pin 18: CATALOGUE_PERMISSIONS includes events.manage and parsePermissionList accepts it", () => {
    expect(CATALOGUE_PERMISSIONS).toContain("events.manage");
    expect(parsePermissionList(["events.manage"])).toEqual(["events.manage"]);
  });

  it("returns a catalogue subset including people.view, people.manage and service_times.manage", () => {
    expect(parsePermissionList(["access.users.view", "people.restricted.read"])).toEqual([
      "access.users.view",
      "people.restricted.read",
    ]);
    expect(parsePermissionList(["people.view", "people.manage"])).toEqual([
      "people.view",
      "people.manage",
    ]);
    expect(parsePermissionList(["service_times.manage"])).toEqual(["service_times.manage"]);
    expect(parsePermissionList(["people.delete"])).toEqual(["people.delete"]);
    expect(parsePermissionList(["bulletins.manage"])).toEqual(["bulletins.manage"]);
    expect(parsePermissionList(["groups.manage", "groups.export"])).toEqual([
      "groups.manage",
      "groups.export",
    ]);
    expect(parsePermissionList(["groups.export"])).toEqual(["groups.export"]);
    expect(parsePermissionList(["giving.view", "giving.refund", "giving.settings"])).toEqual([
      "giving.view",
      "giving.refund",
      "giving.settings",
    ]);
    expect(parsePermissionList(["notices.manage", "notices.approve"])).toEqual([
      "notices.manage",
      "notices.approve",
    ]);
  });

  it("rejects an empty list, a duplicate, and a string outside the catalogue", () => {
    for (const permissions of [[], ["access.users.view", "access.users.view"], ["giving.delete"]]) {
      expect(() => parsePermissionList(permissions)).toThrow(AccessError);
      try {
        parsePermissionList(permissions);
      } catch (error) {
        expect(error).toBeInstanceOf(AccessError);
        expect(error).toMatchObject({ code: "invalid_permission" });
      }
    }
  });
});

describe("custom role capacity", () => {
  it("allows nineteen and refuses twenty", () => {
    expect(assertCustomRoleCapacity(19)).toBeUndefined();
    expect(() => assertCustomRoleCapacity(20)).toThrow(AccessError);
    try {
      assertCustomRoleCapacity(20);
    } catch (error) {
      expect(error).toBeInstanceOf(AccessError);
      expect(error).toMatchObject({ code: "limit_reached" });
    }
  });
});

describe("custom role name and description", () => {
  it("trims and accepts valid role names (1..100) and rejects empty or >100 as invalid_name", () => {
    expect(parseRoleName("  Choir Lead  ")).toBe("Choir Lead");
    expect(parseRoleName("A")).toBe("A");
    expect(parseRoleName("a".repeat(100))).toBe("a".repeat(100));

    for (const bad of ["", "   ", "\t\n", "a".repeat(101)]) {
      expect(() => parseRoleName(bad), bad).toThrow(AccessError);
      try {
        parseRoleName(bad);
      } catch (error) {
        expect(error, bad).toBeInstanceOf(AccessError);
        expect(error, bad).toMatchObject({ code: "invalid_name" });
      }
    }
  });

  it("trims and accepts valid role descriptions (1..500) and rejects empty or >500 as invalid_description", () => {
    expect(parseRoleDescription("  Leads the choir  ")).toBe("Leads the choir");
    expect(parseRoleDescription("X")).toBe("X");
    expect(parseRoleDescription("a".repeat(500))).toBe("a".repeat(500));

    for (const bad of ["", "   ", "\t\n", "a".repeat(501)]) {
      expect(() => parseRoleDescription(bad), bad).toThrow(AccessError);
      try {
        parseRoleDescription(bad);
      } catch (error) {
        expect(error, bad).toBeInstanceOf(AccessError);
        expect(error, bad).toMatchObject({ code: "invalid_description" });
      }
    }
  });
});
