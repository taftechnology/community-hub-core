import { describe, expect, it } from "vitest";

import {
  COMMUNITY_DENOMINATIONS,
  COMMUNITY_INFO_FIELDS,
  communityInfoConflict,
  communityInfoFieldErrors,
  communityInfoGetBody,
  communityInfoGetResponse,
  communityInfoSaveBody,
} from "./community-info.js";

const ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    communitySlug: "synthetic-parish",
    version: null,
    siteTitle: "Synthetic Parish",
    siteDescription: null,
    denomination: null,
    missionStatement: null,
    description: null,
    physicalAddress: null,
    mailingAddress: null,
    phone: null,
    emergencyPhone: null,
    fax: null,
    generalEmail: null,
    website: null,
    timeZone: "Australia/Sydney",
    logoFileId: null,
    ...over,
  };
}

describe("community info contracts", () => {
  it("get takes a slug and nothing else", () => {
    expect(communityInfoGetBody.safeParse({ communitySlug: "a" }).success).toBe(true);
    expect(communityInfoGetBody.safeParse({ communitySlug: "a", x: 1 }).success).toBe(false);
    expect(communityInfoGetBody.safeParse({}).success).toBe(false);
  });

  it("save accepts a full body, with a null or a numbered version", () => {
    expect(communityInfoSaveBody.safeParse(body()).success).toBe(true);
    expect(communityInfoSaveBody.safeParse(body({ version: 3, logoFileId: ID })).success).toBe(
      true,
    );
  });

  it("save refuses an unknown key, a missing field and a wrong type", () => {
    expect(communityInfoSaveBody.safeParse(body({ orgId: ID })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ communityId: ID })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ updatedBy: ID })).success).toBe(false);
    for (const key of Object.keys(body())) {
      const missing = body();
      delete missing[key];
      expect(communityInfoSaveBody.safeParse(missing).success, key).toBe(false);
    }
    expect(communityInfoSaveBody.safeParse(body({ siteTitle: 5 })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ siteTitle: null })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ timeZone: null })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ version: 0 })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ version: 1.5 })).success).toBe(false);
    expect(communityInfoSaveBody.safeParse(body({ logoFileId: "nope" })).success).toBe(false);
  });

  it("leaves each field's limit and format to the domain, and only bounds the size", () => {
    expect(communityInfoSaveBody.safeParse(body({ siteTitle: "x".repeat(500) })).success).toBe(
      true,
    );
    expect(communityInfoSaveBody.safeParse(body({ description: "x".repeat(20_001) })).success).toBe(
      false,
    );
  });

  it("answers a profile or null, with the ops name", () => {
    expect(communityInfoGetResponse.safeParse({ profile: null, opsName: null }).success).toBe(true);
    expect(communityInfoGetResponse.safeParse({ profile: null, opsName: "Ops" }).success).toBe(
      true,
    );
    expect(communityInfoGetResponse.safeParse({ profile: null }).success).toBe(false);
  });

  it("names the invalid fields and the conflict", () => {
    expect(
      communityInfoFieldErrors.safeParse({ error: "invalid", fields: { siteTitle: "Enter one" } })
        .success,
    ).toBe(true);
    expect(
      communityInfoFieldErrors.safeParse({ error: "invalid", fields: { nonsense: "x" } }).success,
    ).toBe(false);
    expect(communityInfoConflict.safeParse({ error: "version_conflict" }).success).toBe(true);
  });

  it("lists the nine denominations and the fields in the panel's order", () => {
    expect(COMMUNITY_DENOMINATIONS).toHaveLength(9);
    expect(COMMUNITY_INFO_FIELDS[0]).toBe("siteTitle");
    expect(COMMUNITY_INFO_FIELDS.at(-1)).toBe("logo");
  });
});
