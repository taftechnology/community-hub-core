import { describe, expect, it } from "vitest";

import { composeReceipt, type ReceiptFacts } from "./receipt.js";

const facts = (over: Partial<ReceiptFacts> = {}): ReceiptFacts => ({
  communityName: "St Synthetic's",
  legalName: "St Synthetic's Parish Incorporated",
  abn: "51824753556",
  payerName: "Payer Synth",
  invoiceNumber: 42,
  paidOn: "2027-03-10",
  planName: "Family",
  startsOn: "2027-03-10",
  endsOn: "2028-03-09",
  amountCents: 12000,
  gstIncluded: true,
  repeats: false,
  canReply: true,
  ...over,
});

describe("a membership receipt", () => {
  it("is a tax invoice with GST, for a one-off payment", () => {
    expect(composeReceipt(facts())).toEqual({
      subject: "Tax invoice for your membership, St Synthetic's",
      text: [
        "Tax invoice",
        "",
        "Payer Synth",
        "Invoice number: INV000042",
        "Date paid: 10 March 2027",
        "Plan: Family",
        "Period: from 10 March 2027 to 9 March 2028",
        "Amount: A$120.00",
        "Includes GST of A$10.91",
        "",
        "St Synthetic's Parish Incorporated",
        "ABN 51 824 753 556",
        "",
        "This is a membership fee, not a donation.",
      ].join("\n"),
    });
  });

  it("is a plain receipt without GST, and says how a monthly payment is stopped", () => {
    const monthly = facts({
      gstIncluded: false,
      repeats: true,
      endsOn: "2027-04-09",
      amountCents: 1500,
      legalName: null,
      abn: null,
    });
    expect(composeReceipt(monthly)).toEqual({
      subject: "Receipt for your membership, St Synthetic's",
      text: [
        "Receipt",
        "",
        "Payer Synth",
        "Invoice number: INV000042",
        "Date paid: 10 March 2027",
        "Plan: Family",
        "Period: from 10 March 2027 to 9 April 2027",
        "Amount: A$15.00",
        "",
        "St Synthetic's",
        "",
        "This is a membership fee, not a donation.",
        "",
        "To stop your monthly payments, reply to this email.",
      ].join("\n"),
    });
    expect(composeReceipt({ ...monthly, canReply: false }).text).toMatch(
      /\nTo stop your monthly payments, contact St Synthetic's\.$/,
    );
  });

  it("names no GST without an ABN, whatever the request says", () => {
    const { subject, text } = composeReceipt(facts({ abn: null }));
    expect(subject).toBe("Receipt for your membership, St Synthetic's");
    expect(text).not.toMatch(/GST|ABN|Tax invoice/);
  });

  it("rounds one eleventh to the cent", () => {
    for (const [amountCents, gst] of [
      [100, "A$0.09"],
      [1500, "A$1.36"],
      [12_345_600, "A$11,223.27"],
    ] as const) {
      expect(composeReceipt(facts({ amountCents })).text).toContain(`Includes GST of ${gst}\n`);
    }
  });

  it("keeps whatever staff or the payer typed to one line", () => {
    const typed = "One\r\n\tTwo Three";
    const { subject, text } = composeReceipt(
      facts({ communityName: typed, legalName: typed, payerName: typed, planName: typed }),
    );
    expect(subject).toBe("Tax invoice for your membership, One Two Three");
    expect(text.split("\n")).toHaveLength(14);
    expect(text).toContain("\nPlan: One Two Three\n");
  });
});
