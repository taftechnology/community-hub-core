import { describe, expect, it } from "vitest";

import { isGivingAccountId, isReceiptWording, RECEIPT_WORDING_MAX } from "./giving-input.js";

describe("isGivingAccountId", () => {
  it("accepts a Stripe-style id and refuses anything that is not letters, digits and underscores", () => {
    expect(isGivingAccountId("acct_1AbC2dEf")).toBe(true);
    expect(isGivingAccountId("a".repeat(64))).toBe(true);
    expect(isGivingAccountId("a".repeat(65))).toBe(false);
    for (const bad of ["", "acct 1", "acct-1", "acct_1;", "acct_é", 5, null, undefined]) {
      expect(isGivingAccountId(bad), String(bad)).toBe(false);
    }
  });
});

describe("isReceiptWording", () => {
  it("accepts plain text up to 2,000 characters and refuses blank or longer text", () => {
    expect(isReceiptWording("Thank you for your gift.")).toBe(true);
    expect(isReceiptWording("x".repeat(RECEIPT_WORDING_MAX))).toBe(true);
    expect(isReceiptWording("x".repeat(RECEIPT_WORDING_MAX + 1))).toBe(false);
    expect(isReceiptWording("")).toBe(false);
    expect(isReceiptWording("  \n\t ")).toBe(false);
    expect(isReceiptWording(12)).toBe(false);
  });

  it("counts characters, not UTF-16 units", () => {
    expect(isReceiptWording("\u{1F64F}".repeat(RECEIPT_WORDING_MAX))).toBe(true);
    expect(isReceiptWording("\u{1F64F}".repeat(RECEIPT_WORDING_MAX + 1))).toBe(false);
  });
});
