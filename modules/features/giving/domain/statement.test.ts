import { describe, expect, it } from "vitest";

import { renderReceipt, taxSentence } from "./receipt.js";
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
  it("lists each gift, the total, the tax sentence of a receipt and the warning", () => {
    const { subject, text } = renderStatement(input);
    expect(subject).toBe("Your giving statement 2025-26 from Synthetic Parish");
    expect(text).toContain("ABN: 51 824 753 556");
    expect(text).toContain("Donor: Synthetic Donor");
    expect(text).toContain(
      "30 June 2026, Roof fund, Bank transfer, Receipt R-1, $50.00, Refunded $10.00",
    );
    expect(text).toContain("Total: $40.00");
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
    expect(receipt.split("\n").at(-1)).toBe(taxSentence(input));
    expect(text).toContain(
      `${taxSentence(input)}\nThis lists gifts you already have receipts for. Don't claim them twice.`,
    );
  });

  it("makes no tax claim without a DGR tick and an ABN", () => {
    for (const over of [{ isDgr: false }, { abn: null }]) {
      const { text } = renderStatement({ ...input, ...over });
      expect(text).not.toContain("tax deductible");
      expect(text).toContain("Thank you for your gift.");
    }
  });
});
