import { describe, expect, it } from "vitest";

import {
  AU_STATES,
  appDirectoryQuery,
  appCommunitiesResponse,
  legacyCommunitiesResponse,
  opsAppCreateBody,
  opsAppListingSetBody,
  opsAppUpdateBody,
} from "./app-registry.js";

const ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

const appFields = {
  ticketReference: "OPS-1234",
  name: "Synthetic App",
  aliases: ["synthetic"],
  region: "au",
  communityTypes: ["church"],
  vertical: "faith-church",
  bundleIds: { ios: "org.example.synthetic", android: "org.example.synthetic" },
  pushAppId: null,
  minSupportedVersion: "1.0.0",
};

const listing = {
  ticketReference: "OPS-1234",
  appId: ID,
  communityId: ID,
  version: null,
  status: "draft",
  featured: false,
  sortOrder: 0,
  suburb: "Synthetic Hill",
  state: "NSW",
  postcode: "2000",
  streetAddress: null,
  latitude: -33.87,
  longitude: 151.21,
  verified: false,
};

describe("app registry contracts", () => {
  it("accepts an app key and refuses one that is not", () => {
    expect(appDirectoryQuery.safeParse({ app: "parish-hub-au" }).success).toBe(true);
    for (const app of ["", "ab", "Upper", "has space", "a".repeat(41)]) {
      expect(appDirectoryQuery.safeParse({ app }).success, app).toBe(false);
    }
    expect(appDirectoryQuery.safeParse({ app: "parish-hub", extra: 1 }).success).toBe(false);
  });

  it("creates an app with a key and refuses an unknown field, a mode or a region other than au", () => {
    expect(opsAppCreateBody.safeParse({ ...appFields, key: "synthetic-au" }).success).toBe(true);
    expect(
      opsAppCreateBody.safeParse({ ...appFields, key: "synthetic-au", mode: "single" }).success,
    ).toBe(false);
    expect(
      opsAppCreateBody.safeParse({ ...appFields, key: "synthetic-au", region: "us" }).success,
    ).toBe(false);
  });

  it("updates an app with its version and no key", () => {
    expect(opsAppUpdateBody.safeParse({ ...appFields, appId: ID, version: 1 }).success).toBe(true);
    expect(
      opsAppUpdateBody.safeParse({ ...appFields, appId: ID, version: 1, key: "other-key" }).success,
    ).toBe(false);
    expect(opsAppUpdateBody.safeParse({ ...appFields, appId: ID, version: 0 }).success).toBe(false);
  });

  it("refuses a bad version string, bundle id, ticket and an empty type list", () => {
    for (const over of [
      { minSupportedVersion: "1.0" },
      { minSupportedVersion: "v1.0.0" },
      { bundleIds: { ios: "nodots" } },
      { ticketReference: "x" },
      { communityTypes: [] },
    ]) {
      expect(
        opsAppCreateBody.safeParse({ ...appFields, key: "synthetic-au", ...over }).success,
        JSON.stringify(over),
      ).toBe(false);
    }
  });

  it("accepts a listing and every state, and refuses a bad state, postcode or coordinate", () => {
    expect(opsAppListingSetBody.safeParse(listing).success).toBe(true);
    for (const state of AU_STATES) {
      expect(opsAppListingSetBody.safeParse({ ...listing, state }).success, state).toBe(true);
    }
    for (const over of [
      { state: "XX" },
      { postcode: "20000" },
      { latitude: 91 },
      { longitude: -181 },
      { sortOrder: 10_000 },
      { sortOrder: -1 },
      { status: "gone" },
      { version: 0 },
    ]) {
      expect(
        opsAppListingSetBody.safeParse({ ...listing, ...over }).success,
        JSON.stringify(over),
      ).toBe(false);
    }
  });

  it("allows nulls on a draft listing", () => {
    const empty = {
      ...listing,
      suburb: null,
      state: null,
      postcode: null,
      latitude: null,
      longitude: null,
    };
    expect(opsAppListingSetBody.safeParse(empty).success).toBe(true);
  });

  it("pins the legacy shape: address and city are strings, coordinates are strings, is_verified is 0 or 1", () => {
    const row = {
      id: ID,
      name: "Synthetic Parish",
      slug: "synthetic-parish",
      type: "Church",
      description: "",
      site_url: "https://synthetic-parish.communityhub.one",
      api_url: "https://synthetic-parish.communityhub.one",
      address: "Synthetic Hill, NSW",
      city: "Synthetic Hill",
      state: "NSW",
      country: "Australia",
      latitude: "-33.87",
      longitude: "151.21",
      is_verified: 0,
      logo: null,
      logo_url: null,
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    };
    expect(legacyCommunitiesResponse.safeParse([row]).success).toBe(true);
    expect(legacyCommunitiesResponse.safeParse([{ ...row, address: null }]).success).toBe(false);
    expect(legacyCommunitiesResponse.safeParse([{ ...row, city: null }]).success).toBe(false);
    expect(legacyCommunitiesResponse.safeParse([{ ...row, latitude: -33.87 }]).success).toBe(false);
    expect(legacyCommunitiesResponse.safeParse([{ ...row, is_verified: "1" }]).success).toBe(false);
  });

  it("the directory response refuses a field it does not name", () => {
    expect(appCommunitiesResponse.safeParse({ communities: [], total: 0 }).success).toBe(false);
    expect(appCommunitiesResponse.safeParse({ communities: [] }).success).toBe(true);
  });
});
