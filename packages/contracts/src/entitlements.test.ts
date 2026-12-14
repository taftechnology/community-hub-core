import { describe, expect, it } from "vitest";

import {
  ENTITLEMENT_CATALOGUE,
  ENTITLEMENT_KEY_PATTERN,
  catalogueEntry,
  isCatalogueKey,
  listEntitlementsBody,
  toggleEntitlementBody,
} from "./entitlements.js";

describe("entitlement catalogue", () => {
  it("holds well-formed keys with unique keys and names and a description", () => {
    const keys = ENTITLEMENT_CATALOGUE.map((item) => item.key);
    const names = ENTITLEMENT_CATALOGUE.map((item) => item.name);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(names).size).toBe(names.length);
    for (const item of ENTITLEMENT_CATALOGUE) {
      expect(item.key).toMatch(ENTITLEMENT_KEY_PATTERN);
      expect(item.key.length).toBeLessThanOrEqual(64);
      expect(item.name.length).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(0);
    }
  });

  it("makes sms.monthly the only limit", () => {
    const limits = ENTITLEMENT_CATALOGUE.filter((item) => item.kind === "limit");
    expect(limits.map((item) => item.key)).toEqual(["sms.monthly"]);
  });

  it("holds the keys the code checks today", () => {
    for (const key of [
      "module.engagement",
      "module.giving",
      "people.directory",
      "people.households",
      "people.custom_fields",
      "groups.basic",
    ]) {
      expect(isCatalogueKey(key)).toBe(true);
    }
    expect(isCatalogueKey("module.not_in_catalogue")).toBe(false);
    expect(catalogueEntry("module.giving")?.name).toBe("Giving");
    expect(catalogueEntry("module.not_in_catalogue")).toBeUndefined();
  });
});

describe("entitlement bodies", () => {
  it("rejects an organisation id on the list body", () => {
    expect(
      listEntitlementsBody.safeParse({ communitySlug: "ada", organisationId: "org" }).success,
    ).toBe(false);
  });

  it("rejects a toggle body that omits enabled", () => {
    expect(
      toggleEntitlementBody.safeParse({ communitySlug: "ada", key: "people.directory" }).success,
    ).toBe(false);
  });

  it("rejects a malformed entitlement key", () => {
    expect(
      toggleEntitlementBody.safeParse({
        communitySlug: "ada",
        key: "not-a-key",
        enabled: false,
      }).success,
    ).toBe(false);
    expect(
      toggleEntitlementBody.safeParse({
        communitySlug: "ada",
        key: "people.directory",
        enabled: false,
      }).success,
    ).toBe(true);
  });
});
