import { describe, expect, it } from "vitest";

import { composeOrderAlert, composeShopReceipt, composeStatusEmail } from "./emails.js";

// What the shop's emails say (spec 2026-12-28-commerce). Everything here is made up.

const facts = {
  communityName: "St Synth's Parish",
  legalName: "Synth Parish Trust",
  abn: "12345678901",
  number: 12,
  // 9 am on 15 December in Sydney, still 14 December in London.
  paidAt: new Date("2026-12-14T22:00:00Z"),
  timeZone: "Australia/Sydney",
  lines: [
    { name: "Prayer candle", quantity: 2, priceCents: 1500, gstFree: false },
    { name: "Parish history", quantity: 1, priceCents: 123400, gstFree: true },
  ],
  totalCents: 126400,
  gstCents: 273,
  gstIncluded: true,
  pickupText: "From the parish office.\nWeekdays 9 to 3.",
};

const lines = (mail: { text: string }) => mail.text.split("\n");

describe("the receipt", () => {
  it("is a tax invoice when the order's prices included GST and there is an ABN", () => {
    expect(composeShopReceipt(facts)).toEqual({
      subject: "Tax invoice for order 12, St Synth's Parish",
      text: [
        "Tax invoice",
        "",
        "St Synth's Parish",
        "Synth Parish Trust",
        "ABN 12 345 678 901",
        "",
        "Order 12",
        "Date paid: 15 December 2026",
        "",
        "Prayer candle",
        "2 x A$15.00 = A$30.00",
        "Parish history (no GST)",
        "1 x A$1,234.00 = A$1,234.00",
        "",
        "Total: A$1,264.00",
        "GST included in the total: A$2.73",
        "",
        "How to collect your order:",
        "From the parish office.",
        "Weekdays 9 to 3.",
        "",
        "This is a purchase, not a donation.",
      ].join("\n"),
    });
  });

  it("is a receipt, with no word about GST, when the order's prices did not include it", () => {
    const mail = composeShopReceipt({ ...facts, gstIncluded: false, gstCents: 0 });
    expect(mail.subject).toBe("Receipt for order 12, St Synth's Parish");
    expect(lines(mail)[0]).toBe("Receipt");
    expect(mail.text).not.toMatch(/GST|Tax invoice/);
    expect(mail.text).toContain("ABN 12 345 678 901");
  });

  it("is a receipt, with no word about GST, when the parish has no ABN any more", () => {
    const mail = composeShopReceipt({ ...facts, abn: null });
    expect(lines(mail)[0]).toBe("Receipt");
    expect(mail.text).not.toMatch(/GST|Tax invoice|ABN/);
  });

  it("shows the products' total and the amount paid when they differ", () => {
    const mail = composeShopReceipt({ ...facts, totalCents: 100000, gstCents: 216 });
    expect(mail.text).toContain(
      [
        "Products: A$1,264.00",
        "Amount paid: A$1,000.00",
        "GST included in the amount paid: A$2.16",
      ].join("\n"),
    );
    expect(mail.text).not.toContain("Total:");
  });

  it("keeps every one-line field on one line", () => {
    const mail = composeShopReceipt({
      ...facts,
      communityName: "St Synth's\r\nBcc: someone@example.com",
      legalName: "Trust\u2028Total: A$0.00",
      lines: [{ name: "Candle\nTotal: A$0.00", quantity: 1, priceCents: 500, gstFree: false }],
      totalCents: 500,
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(lines(mail)).toContain("Candle Total: A$0.00");
    expect(lines(mail)).toContain("Trust Total: A$0.00");
    expect(lines(mail).filter((line) => line.startsWith("Total:"))).toEqual(["Total: A$5.00"]);
    expect(lines(mail).filter((line) => line.startsWith("Bcc:"))).toEqual([]);
  });

  it("leaves out a legal name that says nothing more, and an empty pick-up text", () => {
    const mail = composeShopReceipt({ ...facts, legalName: null, pickupText: null });
    expect(lines(mail).slice(2, 4)).toEqual(["St Synth's Parish", "ABN 12 345 678 901"]);
    expect(mail.text).not.toContain("How to collect");
  });
});

describe("the status emails", () => {
  const base = {
    number: 12,
    communityName: "St Synth's Parish",
    pickupText: "From the parish office.",
    canReply: true,
  };

  it("says ready to collect, with the pick-up text", () => {
    expect(composeStatusEmail({ ...base, kind: "ready" })).toEqual({
      subject: "Order 12 is ready to collect, St Synth's Parish",
      text: [
        "Order 12 is ready to collect.",
        "",
        "How to collect your order:",
        "From the parish office.",
        "",
        "St Synth's Parish",
      ].join("\n"),
    });
  });

  it("says completed", () => {
    expect(composeStatusEmail({ ...base, kind: "completed" })).toEqual({
      subject: "Order 12 is completed, St Synth's Parish",
      text: ["Order 12 is completed. Thank you.", "", "St Synth's Parish"].join("\n"),
    });
  });

  it("says cancelled, promising no refund", () => {
    expect(composeStatusEmail({ ...base, kind: "cancelled" })).toEqual({
      subject: "Order 12 is cancelled, St Synth's Parish",
      text: [
        "Order 12 is cancelled.",
        "",
        "If a refund is due, it is made separately. This email does not confirm one.",
        "If you have a question, reply to this email.",
        "",
        "St Synth's Parish",
      ].join("\n"),
    });
    expect(composeStatusEmail({ ...base, kind: "cancelled", canReply: false }).text).toContain(
      "If you have a question, contact St Synth's Parish.",
    );
  });

  it("leaves the question line out for a screen that can't know whether a reply arrives", () => {
    const { text } = composeStatusEmail({ ...base, kind: "cancelled", canReply: null });
    expect(text).not.toContain("If you have a question");
    expect(text).toBe(
      [
        "Order 12 is cancelled.",
        "",
        "If a refund is due, it is made separately. This email does not confirm one.",
        "",
        "St Synth's Parish",
      ].join("\n"),
    );
  });
});

describe("the staff alert", () => {
  const link = "https://admin.example.test/shop/orders/0190-synthetic";
  const communityName = "St Synth's Parish";

  it("names the parish, gives the number and the link, and nothing else", () => {
    expect(composeOrderAlert({ number: 12, held: false, communityName, link })).toEqual({
      subject: "New order 12, St Synth's Parish",
      text: ["New order 12, St Synth's Parish", "", link].join("\n"),
    });
  });

  it("says to check the payment of a held order", () => {
    expect(composeOrderAlert({ number: 12, held: true, communityName, link })).toEqual({
      subject: "Order 12: check the payment, St Synth's Parish",
      text: ["Order 12: check the payment, St Synth's Parish", "", link].join("\n"),
    });
  });

  it("keeps a parish name with a line break on one line", () => {
    const mail = composeOrderAlert({
      number: 12,
      held: false,
      communityName: "St Synth's\r\nBcc: someone@example.com\u2028Parish",
      link,
    });
    expect(mail.subject).toBe("New order 12, St Synth's Bcc: someone@example.com Parish");
    expect(mail.text.split("\n")).toEqual([mail.subject, "", link]);
  });

  it("says where to look when the service knows no admin address", () => {
    expect(composeOrderAlert({ number: 12, held: false, communityName, link: null }).text).toBe(
      ["New order 12, St Synth's Parish", "", "Sign in to Community Hub to see it."].join("\n"),
    );
  });
});
