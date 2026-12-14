import { describe, expect, it } from "vitest";

import {
  BUILT_IN_WORDING,
  chooseWording,
  formatAud,
  renderReceipt,
  type ReceiptInput,
} from "./receipt.js";

const base: ReceiptInput = {
  number: "R-12",
  paidAt: new Date("2026-12-14T14:30:00Z"),
  donorName: "Synthetic Donor",
  amountCents: 1234567,
  frequency: "once",
  campaignTitle: "Roof appeal",
  legalName: "Synthetic Parish Inc",
  abn: "51824753556",
  isDgr: false,
  wording: "Thank you for helping us repair the roof.",
  reference: "gv_synthetic1",
};

describe("renderReceipt", () => {
  it("prints the number, the Sydney date, the donor, the amount, the campaign, the parish and the reference", () => {
    const { subject, text } = renderReceipt(base);
    expect(subject).toBe("Your receipt R-12 from Synthetic Parish Inc");
    expect(text).toContain("Receipt R-12");
    // 14:30 UTC on the 14th is already the 15th in Sydney.
    expect(text).toContain("Date: 15 December 2026");
    expect(text).toContain("Dear Synthetic Donor,");
    expect(text).toContain("Amount: $12,345.67");
    expect(text).toContain("Campaign: Roof appeal");
    expect(text).toContain("Received by: Synthetic Parish Inc");
    expect(text).toContain("ABN: 51 824 753 556");
    expect(text).toContain("Reference: gv_synthetic1");
  });

  it("names a recurring payment's interval", () => {
    expect(renderReceipt({ ...base, frequency: "month" }).text).toContain("(monthly gift)");
    expect(renderReceipt({ ...base, frequency: "week" }).text).toContain("(weekly gift)");
    expect(renderReceipt({ ...base, frequency: "year" }).text).toContain("(yearly gift)");
    expect(renderReceipt(base).text).not.toContain("gift)");
  });

  it("claims tax deductibility only when the parish is ticked as a DGR and has an ABN", () => {
    const claim = (isDgr: boolean, abn: string | null) =>
      renderReceipt({ ...base, isDgr, abn }).text;
    expect(claim(true, "51824753556")).toContain("deductible gift recipient (DGR)");
    expect(claim(true, "51824753556")).toContain("tax deductible");
    for (const text of [claim(false, "51824753556"), claim(false, null), claim(true, null)]) {
      expect(text.toLowerCase()).not.toContain("tax deductible");
      expect(text).not.toContain("DGR");
      expect(text).toContain("Thank you for your gift.");
    }
  });

  it("leaves out the ABN line when there is no ABN", () => {
    expect(renderReceipt({ ...base, abn: null }).text).not.toContain("ABN");
  });

  it("still prints the donor's name for an anonymous gift, which is a list-only setting", () => {
    expect(renderReceipt(base).text).toContain("Synthetic Donor");
  });
});

describe("chooseWording", () => {
  it("uses the parish's own wording over the default, and the default otherwise", () => {
    const own = { useDefaultWording: false, wording: "Our own words." };
    expect(chooseWording(own, "The platform default.")).toBe("Our own words.");
    expect(chooseWording({ ...own, useDefaultWording: true }, "The platform default.")).toBe(
      "The platform default.",
    );
    expect(chooseWording({ useDefaultWording: false, wording: null }, "Default.")).toBe("Default.");
    expect(chooseWording({ useDefaultWording: true, wording: null }, null)).toBe(BUILT_IN_WORDING);
  });
});

describe("formatAud", () => {
  it("shows dollars with two decimals", () => {
    expect(formatAud(100)).toBe("$1.00");
    expect(formatAud(5)).toBe("$0.05");
    expect(formatAud(250000)).toBe("$2,500.00");
  });
});
