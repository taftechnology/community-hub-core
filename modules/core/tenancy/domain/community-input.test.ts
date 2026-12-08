import { describe, expect, it } from "vitest";

import {
  isCommunityName,
  isCommunityTypeKey,
  isCommunityTypeLabel,
  isOrganisationName,
  isVerticalPackKey,
} from "./community-input.js";

describe("names", () => {
  it("accepts 1 to 120 characters for an organisation and a community", () => {
    for (const check of [isOrganisationName, isCommunityName]) {
      expect(check("a")).toBe(true);
      expect(check("a".repeat(120))).toBe(true);
      expect(check("")).toBe(false);
      expect(check("a".repeat(121))).toBe(false);
    }
  });

  it("counts characters the way the database does, not UTF-16 units", () => {
    expect(isCommunityName("😀".repeat(120))).toBe(true);
    expect(isCommunityName("😀".repeat(121))).toBe(false);
  });

  it("refuses a name that is not a string", () => {
    expect(isCommunityName(undefined)).toBe(false);
    expect(isOrganisationName(12)).toBe(false);
    expect(isCommunityName(null)).toBe(false);
  });
});

describe("community type key", () => {
  it("accepts a lowercase key of 2 to 32 characters starting with a letter", () => {
    expect(isCommunityTypeKey("church")).toBe(true);
    expect(isCommunityTypeKey("ab")).toBe(true);
    expect(isCommunityTypeKey("a-b-9")).toBe(true);
    expect(isCommunityTypeKey("a".repeat(32))).toBe(true);
  });

  it("refuses everything else", () => {
    expect(isCommunityTypeKey("a")).toBe(false);
    expect(isCommunityTypeKey("a".repeat(33))).toBe(false);
    expect(isCommunityTypeKey("9church")).toBe(false);
    expect(isCommunityTypeKey("-church")).toBe(false);
    expect(isCommunityTypeKey("Church")).toBe(false);
    expect(isCommunityTypeKey("church_x")).toBe(false);
    expect(isCommunityTypeKey("church\n")).toBe(false);
    expect(isCommunityTypeKey(undefined)).toBe(false);
  });
});

describe("community type label", () => {
  it("accepts 1 to 60 characters", () => {
    expect(isCommunityTypeLabel("P")).toBe(true);
    expect(isCommunityTypeLabel("a".repeat(60))).toBe(true);
    expect(isCommunityTypeLabel("")).toBe(false);
    expect(isCommunityTypeLabel("a".repeat(61))).toBe(false);
    expect(isCommunityTypeLabel(7)).toBe(false);
  });
});

describe("vertical pack", () => {
  it("accepts only a known pack", () => {
    expect(isVerticalPackKey("faith-church")).toBe(true);
    expect(isVerticalPackKey("faith-mosque")).toBe(false);
    expect(isVerticalPackKey("")).toBe(false);
    expect(isVerticalPackKey(undefined)).toBe(false);
  });
});
