import { describe, expect, it } from "vitest";

import {
  NOTICE_DAYS,
  OPEN_MOVE_STATES,
  OPEN_SPECIAL_PRICE_STATES,
  SPECIAL_PRICE_REASONS,
  firstBillingDateAfter,
  openChange,
  sydneyDate,
  validateSpecialPrice,
  type SpecialPriceInput,
} from "./special-pricing.js";

const LIST = 20_000;

function input(overrides: Partial<SpecialPriceInput> = {}): SpecialPriceInput {
  return {
    kind: "percent_off",
    percentOff: 20,
    amountMinor: null,
    duration: "months",
    durationMonths: 6,
    starts: "next_invoice",
    startsOn: null,
    reason: "partner",
    invoiceLabel: "Partner discount",
    listPriceMinor: LIST,
    mode: "self_serve",
    today: "2026-12-15",
    ...overrides,
  };
}

function code(value: SpecialPriceInput): string {
  const result = validateSpecialPrice(value);
  return result.ok ? "ok" : result.code;
}

describe("validateSpecialPrice", () => {
  it("accepts a plain percentage off for six months", () => {
    expect(code(input())).toBe("ok");
  });

  it("S3: 100% for 13 months is refused, and 100% for 12 months is allowed", () => {
    const full = { kind: "percent_off", percentOff: 100, duration: "months" } as const;
    expect(code(input({ ...full, durationMonths: 13 }))).toBe("full_discount_too_long");
    expect(code(input({ ...full, durationMonths: 12 }))).toBe("ok");
    expect(code(input({ ...full, duration: "once", durationMonths: null }))).toBe("ok");
  });

  it("S3: 100% forever is refused", () => {
    expect(code(input({ percentOff: 100, duration: "forever", durationMonths: null }))).toBe(
      "full_discount_too_long",
    );
  });

  it("E3: a deep discount that is not exactly 100% may run forever", () => {
    expect(code(input({ percentOff: 99, duration: "forever", durationMonths: null }))).toBe("ok");
    expect(
      code(
        input({
          kind: "custom_price",
          percentOff: null,
          amountMinor: 100,
          duration: "forever",
          durationMonths: null,
        }),
      ),
    ).toBe("ok");
    expect(
      code(
        input({
          kind: "amount_off",
          percentOff: null,
          amountMinor: LIST - 1,
          duration: "forever",
          durationMonths: null,
        }),
      ),
    ).toBe("ok");
  });

  it("refuses a percentage outside 1 to 100 or a fraction", () => {
    expect(code(input({ percentOff: 0 }))).toBe("percent_invalid");
    expect(code(input({ percentOff: 101 }))).toBe("percent_invalid");
    expect(code(input({ percentOff: 12.5 }))).toBe("percent_invalid");
    expect(code(input({ percentOff: null }))).toBe("percent_invalid");
    expect(code(input({ percentOff: 20, amountMinor: 500 }))).toBe("percent_invalid");
  });

  it("refuses an amount off equal to or above the list price, or zero", () => {
    const amount = { kind: "amount_off", percentOff: null } as const;
    expect(code(input({ ...amount, amountMinor: LIST }))).toBe("amount_invalid");
    expect(code(input({ ...amount, amountMinor: LIST + 1 }))).toBe("amount_invalid");
    expect(code(input({ ...amount, amountMinor: 0 }))).toBe("amount_invalid");
    expect(code(input({ ...amount, amountMinor: 1.5 }))).toBe("amount_invalid");
    expect(code(input({ ...amount, amountMinor: LIST - 1 }))).toBe("ok");
  });

  it("refuses a custom price at or above the list price", () => {
    const custom = { kind: "custom_price", percentOff: null } as const;
    expect(code(input({ ...custom, amountMinor: LIST }))).toBe("amount_invalid");
    expect(code(input({ ...custom, amountMinor: 1 }))).toBe("ok");
  });

  it("refuses an unknown kind", () => {
    expect(code(input({ kind: "free" as never }))).toBe("kind_invalid");
  });

  it("checks the number of months: 2 to 36, and only for months", () => {
    expect(code(input({ durationMonths: 1 }))).toBe("duration_invalid");
    expect(code(input({ durationMonths: 37 }))).toBe("duration_invalid");
    expect(code(input({ durationMonths: 2 }))).toBe("ok");
    expect(code(input({ durationMonths: 36 }))).toBe("ok");
    expect(code(input({ durationMonths: null }))).toBe("duration_invalid");
    expect(code(input({ duration: "forever", durationMonths: 6 }))).toBe("duration_invalid");
    expect(code(input({ duration: "once", durationMonths: null }))).toBe("ok");
  });

  it("S11: the label is up to 40 letters, numbers and spaces", () => {
    expect(code(input({ invoiceLabel: "a@b" }))).toBe("label_invalid");
    expect(code(input({ invoiceLabel: "Partner@discount" }))).toBe("label_invalid");
    expect(code(input({ invoiceLabel: "Partner - discount" }))).toBe("label_invalid");
    expect(code(input({ invoiceLabel: "" }))).toBe("label_invalid");
    expect(code(input({ invoiceLabel: "x".repeat(41) }))).toBe("label_invalid");
    expect(code(input({ invoiceLabel: "x".repeat(40) }))).toBe("ok");
    expect(code(input({ invoiceLabel: "Parish 2027 hardship" }))).toBe("ok");
    expect(code(input({ invoiceLabel: "Partner\ndiscount" }))).toBe("label_invalid");
  });

  it("S7: the reason is one of the fixed list", () => {
    for (const reason of SPECIAL_PRICE_REASONS) {
      expect(code(input({ reason }))).toBe("ok");
    }
    expect(code(input({ reason: "because" }))).toBe("reason_invalid");
    expect(code(input({ reason: "" }))).toBe("reason_invalid");
  });

  it("S10: a date start is tomorrow or later and no more than 365 days ahead", () => {
    const dated = { starts: "on_date" } as const;
    expect(code(input({ ...dated, startsOn: "2026-12-15" }))).toBe("start_date_invalid");
    expect(code(input({ ...dated, startsOn: "2026-12-14" }))).toBe("start_date_invalid");
    expect(code(input({ ...dated, startsOn: "2026-12-16" }))).toBe("ok");
    expect(code(input({ ...dated, startsOn: "2027-12-15" }))).toBe("ok");
    expect(code(input({ ...dated, startsOn: "2027-12-16" }))).toBe("start_date_invalid");
    expect(code(input({ ...dated, startsOn: "2026-02-30" }))).toBe("start_date_invalid");
    expect(code(input({ ...dated, startsOn: null }))).toBe("start_date_invalid");
    expect(code(input({ starts: "next_invoice", startsOn: "2026-12-16" }))).toBe(
      "start_date_invalid",
    );
  });

  it("refuses special pricing on an invoiced organisation", () => {
    expect(code(input({ mode: "invoiced" }))).toBe("invoiced");
  });
});

describe("firstBillingDateAfter (S4)", () => {
  const at = (iso: string) => new Date(iso);
  const iso = (value: Date) => value.toISOString().slice(0, 10);

  it("takes the current period end when it is already 30 days away", () => {
    const result = firstBillingDateAfter(
      at("2027-01-20T01:00:00Z"),
      at("2026-12-15T02:00:00Z"),
      30,
    );
    expect(iso(result.endsAt)).toBe("2027-01-20");
    expect(result.months).toBe(1);
  });

  it("takes the next billing date when the period end is too soon", () => {
    // 30 days after 15 Dec is 14 Jan; the period ends 2 Jan, so the next billing date is 2 Feb.
    const result = firstBillingDateAfter(
      at("2027-01-02T01:00:00Z"),
      at("2026-12-15T02:00:00Z"),
      30,
    );
    expect(iso(result.endsAt)).toBe("2027-02-02");
    expect(result.months).toBe(2);
  });

  it("accepts a billing date exactly 30 days after the notice, and refuses 29", () => {
    // The notice at 10:00 Sydney on 15 Dec is 15 Dec; 30 days on is 14 Jan.
    expect(
      iso(firstBillingDateAfter(at("2027-01-14T01:00:00Z"), at("2026-12-15T00:00:00Z"), 30).endsAt),
    ).toBe("2027-01-14");
    expect(
      iso(firstBillingDateAfter(at("2027-01-13T01:00:00Z"), at("2026-12-15T00:00:00Z"), 30).endsAt),
    ).toBe("2027-02-13");
  });

  it("counts the notice day in Sydney, not UTC", () => {
    // 14:30 UTC on 14 Dec is 01:30 on 15 Dec in Sydney (UTC+11).
    const notice = at("2026-12-14T14:30:00Z");
    expect(sydneyDate(notice)).toBe("2026-12-15");
    expect(iso(firstBillingDateAfter(at("2027-01-14T01:00:00Z"), notice, 30).endsAt)).toBe(
      "2027-01-14",
    );
    expect(iso(firstBillingDateAfter(at("2027-01-13T01:00:00Z"), notice, 30).endsAt)).toBe(
      "2027-02-13",
    );
  });

  it("works across a month with 28 days", () => {
    // Anchor on the 28th: the notice on 1 Feb needs a date on or after 3 Mar.
    const result = firstBillingDateAfter(
      at("2027-02-28T01:00:00Z"),
      at("2027-02-01T02:00:00Z"),
      30,
    );
    expect(iso(result.endsAt)).toBe("2027-03-28");
    expect(result.months).toBe(2);
  });

  it("keeps the anchor on the 31st: February clamps to the 28th, March returns to the 31st", () => {
    // Period end 31 Jan (anchor 31). Notice on 20 Jan 2027: 30 days on is 19 Feb, so 28 Feb.
    const first = firstBillingDateAfter(
      at("2027-01-31T01:00:00Z"),
      at("2027-01-20T02:00:00Z"),
      30,
      31,
    );
    expect(iso(first.endsAt)).toBe("2027-02-28");
    expect(first.months).toBe(2);
    // Notice on 1 Feb: 30 days on is 3 Mar, so 31 Mar (not 28 Mar).
    const second = firstBillingDateAfter(
      at("2027-02-28T01:00:00Z"),
      at("2027-02-01T02:00:00Z"),
      30,
      31,
    );
    expect(iso(second.endsAt)).toBe("2027-03-31");
    expect(second.months).toBe(2);
  });

  it("clamps anchors on the 29th and 30th in a common year and a leap year", () => {
    // 2027 is a common year: 29 and 30 clamp to 28 Feb. 2028 is a leap year: 29 stays, 30 clamps.
    expect(
      iso(
        firstBillingDateAfter(at("2027-01-29T01:00:00Z"), at("2026-12-20T02:00:00Z"), 30, 29)
          .endsAt,
      ),
    ).toBe("2027-01-29");
    expect(
      iso(
        firstBillingDateAfter(at("2027-01-29T01:00:00Z"), at("2027-01-10T02:00:00Z"), 30, 29)
          .endsAt,
      ),
    ).toBe("2027-02-28");
    expect(
      iso(
        firstBillingDateAfter(at("2027-01-30T01:00:00Z"), at("2027-01-10T02:00:00Z"), 30, 30)
          .endsAt,
      ),
    ).toBe("2027-02-28");
    expect(
      iso(
        firstBillingDateAfter(at("2028-01-29T01:00:00Z"), at("2028-01-10T02:00:00Z"), 30, 29)
          .endsAt,
      ),
    ).toBe("2028-02-29");
    expect(
      iso(
        firstBillingDateAfter(at("2028-01-30T01:00:00Z"), at("2028-01-10T02:00:00Z"), 30, 30)
          .endsAt,
      ),
    ).toBe("2028-02-29");
  });

  it("rolls over a year end", () => {
    const result = firstBillingDateAfter(
      at("2026-12-20T01:00:00Z"),
      at("2026-12-15T02:00:00Z"),
      30,
    );
    expect(iso(result.endsAt)).toBe("2027-01-20");
    expect(result.months).toBe(2);
  });

  it("keeps the time of day of the period end", () => {
    const result = firstBillingDateAfter(
      at("2027-03-05T07:08:09Z"),
      at("2026-12-15T02:00:00Z"),
      30,
    );
    expect(result.endsAt.toISOString()).toBe("2027-03-05T07:08:09.000Z");
  });
});

describe("openChange", () => {
  it("lists the open states", () => {
    expect([...OPEN_SPECIAL_PRICE_STATES].sort()).toEqual(
      ["active", "ending", "scheduled", "waiting"].sort(),
    );
    expect([...OPEN_MOVE_STATES].sort()).toEqual(
      ["noticed", "noticing", "queued", "scheduled"].sort(),
    );
  });

  it("is none when nothing is open", () => {
    expect(openChange({ specialPriceStates: [], moveStates: [] })).toBeNull();
    expect(
      openChange({
        specialPriceStates: ["ended", "cancelled", "failed"],
        moveStates: ["applied", "cancelled", "failed"],
      }),
    ).toBeNull();
  });

  it("finds an open special price in each open state", () => {
    for (const state of ["waiting", "scheduled", "active", "ending"]) {
      expect(openChange({ specialPriceStates: [state], moveStates: [] })).toBe("special_price");
    }
  });

  it("finds an open move in each open state", () => {
    for (const state of ["queued", "noticing", "noticed", "scheduled"]) {
      expect(openChange({ specialPriceStates: [], moveStates: [state] })).toBe("price_move");
    }
  });

  it("answers special price first when both are open", () => {
    expect(openChange({ specialPriceStates: ["active"], moveStates: ["queued"] })).toBe(
      "special_price",
    );
  });
});

describe("notice days", () => {
  it("S4: the notice is 30 days", () => {
    expect(NOTICE_DAYS).toBe(30);
  });
});
