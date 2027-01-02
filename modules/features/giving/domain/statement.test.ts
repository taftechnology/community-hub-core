import { describe, expect, it } from "vitest";

import { renderReceipt } from "./receipt.js";
import { financialYearDays, financialYearOf, renderStatement } from "./statement.js";

const input = {
  legalName: "Synthetic Parish",
  abn: "51824753556",
  isDgr: true,
  donorName: "Synthetic Donor",
  financialYear: 2026,
  madeOn: "2026-12-14",
  lines: [
    {
      receivedOn: "2026-06-30",
      campaignTitle: "Roof fund",
      method: "bank" as const,
      receiptNumber: "R-1",
      amountCents: 5000,
      refundedCents: 1000,
      donorName: null,
    },
  ],
  totalCents: 4000,
};

describe("a financial year", () => {
  it("runs from 1 July to 30 June and is named by the year it ends in", () => {
    expect(financialYearOf("2026-06-30")).toBe(2026);
    expect(financialYearOf("2026-07-01")).toBe(2027);
    expect(financialYearDays(2026)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
  });
});

describe("a statement's words", () => {
  const two = { ...input, lines: [...input.lines, ...input.lines] };

  it("lists each gift, the total, the tax sentence for a list and the warning", () => {
    const { subject, text } = renderStatement(two);
    expect(subject).toBe("Your giving statement 2025-26 from Synthetic Parish");
    expect(text).toContain("ABN: 51 824 753 556");
    expect(text).toContain("Donor: Synthetic Donor");
    expect(text).toContain(
      "30 June 2026, Roof fund, Bank transfer, Receipt R-1, $50.00, Refunded $10.00",
    );
    expect(text).toContain("Total: $40.00");
    expect(text).toContain(
      "\nSynthetic Parish is a deductible gift recipient (DGR). These gifts are tax deductible in Australia." +
        "\nIf you already have a receipt for a gift on this list, don't claim it twice.",
    );
  });

  it("speaks of one gift when there is only one", () => {
    expect(renderStatement(input).text).toContain(
      "\nSynthetic Parish is a deductible gift recipient (DGR). This gift is tax deductible in Australia." +
        "\nIf you already have a receipt for a gift on this list, don't claim it twice.",
    );
    const { text } = renderStatement({ ...input, isDgr: false });
    expect(text).toContain("\nThank you for your gift.\n");
    expect(text).not.toContain("your gifts");
  });

  it("makes no tax claim without a DGR tick and an ABN", () => {
    for (const over of [{ isDgr: false }, { abn: null }]) {
      const { text } = renderStatement({ ...two, ...over });
      expect(text).not.toContain("tax deductible");
      expect(text).toContain("Thank you for your gifts.");
    }
  });

  it("leaves a receipt's own words as they were", () => {
    const receipt = renderReceipt({
      number: "R-1",
      paidAt: new Date("2026-06-30T02:00:00Z"),
      donorName: "Synthetic Donor",
      amountCents: 5000,
      frequency: "once",
      campaignTitle: "Roof fund",
      legalName: input.legalName,
      abn: input.abn,
      isDgr: true,
      wording: "Thank you.",
      reference: "ref_synthetic",
    }).text;
    expect(receipt.split("\n").at(-1)).toBe(
      "Synthetic Parish is a deductible gift recipient (DGR). This gift is tax deductible in Australia.",
    );
  });
});
