import { describe, expect, it } from "vitest";

import { normaliseDonorEmail } from "./ledger.js";

describe("the donor email as the ledger indexes it", () => {
  it("trims and lowercases, and refuses what is not an address", () => {
    expect(normaliseDonorEmail("  Test.Donor@Example.ORG ")).toBe("test.donor@example.org");
    expect(normaliseDonorEmail(null)).toBeNull();
    expect(normaliseDonorEmail("   ")).toBeNull();
    expect(normaliseDonorEmail("not-an-address")).toBeNull();
    expect(normaliseDonorEmail(`${"a".repeat(250)}@example.org`)).toBeNull();
  });
});
