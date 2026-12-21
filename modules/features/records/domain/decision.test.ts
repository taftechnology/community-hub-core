import { describe, expect, it } from "vitest";

import { isAdultsRequest, normaliseName, type FamilyFacts } from "./decision.js";

const FAMILY: FamilyFacts = {
  requesterIsMinor: false,
  requesterName: "Synthetic Parent",
  otherAdultNames: ["Synthetic Spouse"],
  householdHasMinor: false,
};

describe("normaliseName", () => {
  it("applies NFC, trims, collapses whitespace and folds case", () => {
    expect(normaliseName("  Éá  Synthetic \t NAME ")).toBe("éá synthetic name");
    expect(normaliseName("é")).toBe(normaliseName("é"));
  });
});

describe("isAdultsRequest", () => {
  it("is an adult's request for the requester's own name or another adult's, in a family with no minor", () => {
    expect(isAdultsRequest("synthetic   PARENT", FAMILY)).toBe(true);
    expect(isAdultsRequest("Synthetic Spouse", FAMILY)).toBe(true);
  });

  it("fails closed for a name nobody recognises", () => {
    expect(isAdultsRequest("Synthetic Stranger", FAMILY)).toBe(false);
    expect(isAdultsRequest("Synthetic", FAMILY)).toBe(false);
    expect(isAdultsRequest("", FAMILY)).toBe(false);
  });

  it("fails closed when the family has a minor, even for the requester's own name", () => {
    expect(isAdultsRequest("Synthetic Parent", { ...FAMILY, householdHasMinor: true })).toBe(false);
  });

  it("fails closed for a minor requester and for an unreadable family", () => {
    expect(isAdultsRequest("Synthetic Parent", { ...FAMILY, requesterIsMinor: true })).toBe(false);
    expect(isAdultsRequest("Synthetic Parent", null)).toBe(false);
    expect(
      isAdultsRequest("Synthetic Parent", { ...FAMILY, requesterName: null, otherAdultNames: [] }),
    ).toBe(false);
  });
});
