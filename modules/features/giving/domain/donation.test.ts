import { describe, expect, it } from "vitest";

import {
  buildCsv,
  centsToDollars,
  csvCell,
  donationStatus,
  receiptDisplayStatus,
} from "./donation.js";

describe("donationStatus", () => {
  const gift = { amountCents: 5000 };

  it("reads a paid gift by how much of it is refunded", () => {
    expect(donationStatus({ ...gift, status: "paid", refundedCents: 0 })).toBe("paid");
    expect(donationStatus({ ...gift, status: "paid", refundedCents: 1 })).toBe("partly_refunded");
    expect(donationStatus({ ...gift, status: "paid", refundedCents: 4999 })).toBe(
      "partly_refunded",
    );
    expect(donationStatus({ ...gift, status: "paid", refundedCents: 5000 })).toBe("refunded");
  });

  it("counts a lost dispute as refunded and passes the other statuses through", () => {
    expect(donationStatus({ ...gift, status: "dispute_lost", refundedCents: 5000 })).toBe(
      "refunded",
    );
    for (const status of ["pending", "failed", "expired", "review", "disputed"] as const) {
      expect(donationStatus({ ...gift, status, refundedCents: 0 })).toBe(status);
    }
  });
});

describe("receiptDisplayStatus", () => {
  it("shows a receipt that is waiting, or absent, as not sent", () => {
    expect(receiptDisplayStatus("sent")).toBe("sent");
    expect(receiptDisplayStatus("failed")).toBe("failed");
    expect(receiptDisplayStatus("pending")).toBe("not_sent");
    expect(receiptDisplayStatus(null)).toBe("not_sent");
  });
});

describe("centsToDollars", () => {
  it("writes two decimals and no separators", () => {
    expect(centsToDollars(0)).toBe("0.00");
    expect(centsToDollars(5)).toBe("0.05");
    expect(centsToDollars(1234567)).toBe("12345.67");
  });
});

describe("csvCell", () => {
  it("makes a value that starts like a formula into text, and quotes it", () => {
    expect(csvCell("=1+1")).toBe(`"'=1+1"`);
    expect(csvCell("+61 400")).toBe(`"'+61 400"`);
    expect(csvCell("-2")).toBe(`"'-2"`);
    expect(csvCell("@SUM(A1)")).toBe(`"'@SUM(A1)"`);
    expect(csvCell("\tcmd")).toBe(`"'\tcmd"`);
    // Leading spaces do not hide a formula from a spreadsheet.
    expect(csvCell(" =1+1")).toBe(`"' =1+1"`);
    expect(csvCell("   @SUM(A1)")).toBe(`"'   @SUM(A1)"`);
    expect(csvCell("  -2")).toBe(`"'  -2"`);
    expect(csvCell("\n+61 400")).toBe(`"'\n+61 400"`);
    expect(csvCell(" plain =text")).toBe(" plain =text");
  });

  it("quotes a comma, a quote and a line break, and leaves a plain value alone", () => {
    expect(csvCell("Roof, appeal")).toBe(`"Roof, appeal"`);
    expect(csvCell(`say "hi"`)).toBe(`"say ""hi"""`);
    expect(csvCell("a\nb")).toBe(`"a\nb"`);
    expect(csvCell("Roof appeal")).toBe("Roof appeal");
    expect(csvCell("")).toBe("");
  });
});

describe("buildCsv", () => {
  it("starts with the column set and ends with a line break", () => {
    const csv = buildCsv([
      [
        "Anonymous",
        "a@example.test",
        "Roof",
        "One-off",
        "Card",
        "50.00",
        "0.00",
        "2026-12-14",
        "Paid",
        "Sent",
        "gv_1",
      ],
    ]);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(
      "Donor,Email,Campaign,Type,Method,Amount,Refunded,Date,Status,Receipt,Reference",
    );
    expect(lines[1]).toContain("Anonymous,a@example.test,Roof,One-off,Card,50.00,0.00");
    expect(lines.at(-1)).toBe("");
  });
});
