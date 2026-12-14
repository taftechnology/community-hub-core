import { describe, expect, it } from "vitest";

import { formatReceiptNumber } from "./receipt-number.js";

describe("formatReceiptNumber", () => {
  it("joins the prefix and the number with a dash", () => {
    expect(formatReceiptNumber("R", 1)).toBe("R-1");
    expect(formatReceiptNumber("GIFT", 42)).toBe("GIFT-42");
  });
});
