import { describe, expect, it } from "vitest";

import {
  checkSetupFeeForm,
  checkSpecialForm,
  EMPTY_SPECIAL_FORM,
  sydneyToday,
  type SpecialForm,
} from "./special-pricing-form.js";
import {
  SETUP_FEE_AMOUNT_INVALID,
  SETUP_FEE_REASON_INVALID,
  SPECIAL_AMOUNT_INVALID,
  SPECIAL_DATE_INVALID,
  SPECIAL_FULL_TOO_LONG,
  SPECIAL_LABEL_INVALID,
  SPECIAL_MONTHS_INVALID,
  SPECIAL_PERCENT_INVALID,
} from "./messages.js";

const context = { listPriceMinor: 20_000, today: "2026-12-15" };
const good: SpecialForm = {
  ...EMPTY_SPECIAL_FORM,
  percent: "20",
  months: "6",
  label: "Partner discount",
};

const message = (form: SpecialForm) => {
  const result = checkSpecialForm(form, context);
  return result.ok ? undefined : result.message;
};

describe("special pricing form rules", () => {
  it("builds the fields the API takes", () => {
    expect(checkSpecialForm(good, context)).toEqual({
      ok: true,
      fields: {
        kind: "percent_off",
        percentOff: 20,
        amountMinor: null,
        duration: "months",
        durationMonths: 6,
        starts: "next_invoice",
        startsOn: null,
        reason: "partner",
        invoiceLabel: "Partner discount",
      },
    });
  });

  it("refuses a percentage that is not a whole number from 1 to 100", () => {
    for (const percent of ["", "0", "101", "10.5", "-5", "abc"]) {
      expect(message({ ...good, percent })).toBe(SPECIAL_PERCENT_INVALID);
    }
  });

  it("refuses an amount that is not under the list price (amount off and custom price)", () => {
    for (const kind of ["amount_off", "custom_price"] as const) {
      for (const amount of ["", "0", "200", "200.01", "1.234", "-1"]) {
        expect(message({ ...good, kind, amount })).toBe(SPECIAL_AMOUNT_INVALID);
      }
      const ok = checkSpecialForm({ ...good, kind, amount: "199.99" }, context);
      expect(ok.ok && ok.fields.amountMinor).toBe(19_999);
    }
  });

  it("refuses months outside 2 to 36", () => {
    for (const months of ["", "1", "37", "2.5", "x"]) {
      expect(message({ ...good, months })).toBe(SPECIAL_MONTHS_INVALID);
    }
  });

  it("S3: 100 percent off lasts at most 12 months", () => {
    const full = { ...good, percent: "100" };
    expect(message({ ...full, duration: "forever" })).toBe(SPECIAL_FULL_TOO_LONG);
    expect(message({ ...full, months: "13" })).toBe(SPECIAL_FULL_TOO_LONG);
    expect(message({ ...full, months: "12" })).toBeUndefined();
    expect(message({ ...full, duration: "once" })).toBeUndefined();
    // Not a full discount: any length is fine.
    expect(message({ ...good, percent: "99", duration: "forever" })).toBeUndefined();
    expect(
      message({ ...good, kind: "amount_off", amount: "199.99", duration: "forever" }),
    ).toBeUndefined();
  });

  it("the start date is from tomorrow to a year ahead, in Sydney", () => {
    const dated = (startsOn: string) => message({ ...good, starts: "on_date", startsOn });
    expect(dated("2026-12-15")).toBe(SPECIAL_DATE_INVALID);
    expect(dated("2026-12-16")).toBeUndefined();
    expect(dated("2027-12-15")).toBeUndefined();
    expect(dated("2027-12-16")).toBe(SPECIAL_DATE_INVALID);
    expect(dated("2026-02-30")).toBe(SPECIAL_DATE_INVALID);
    expect(dated("")).toBe(SPECIAL_DATE_INVALID);
  });

  it("S11: the invoice name is letters, numbers and spaces, 1 to 40 characters", () => {
    for (const label of ["", "a".repeat(41), "50% off", "Partner-discount", "A\nB", "Café"]) {
      expect(message({ ...good, label })).toBe(SPECIAL_LABEL_INVALID);
    }
    expect(message({ ...good, label: "a".repeat(40) })).toBeUndefined();
    expect(message({ ...good, label: "Partner 2027" })).toBeUndefined();
  });

  it("works out today in Sydney, not UTC", () => {
    // 14:30 UTC on the 15th is 1:30 am on the 16th in Sydney.
    expect(sydneyToday(new Date("2026-12-15T14:30:00Z"))).toBe("2026-12-16");
  });
});

describe("setup fee form rules", () => {
  it("clear needs nothing, waive and reduce need a reason", () => {
    expect(checkSetupFeeForm({ mode: "clear", amount: "", reason: "" }, 150_000)).toEqual({
      ok: true,
      fields: { mode: "clear", amountMinor: null, reason: null },
    });
    const noReason = checkSetupFeeForm({ mode: "waive", amount: "", reason: "" }, 150_000);
    expect(noReason).toEqual({ ok: false, message: SETUP_FEE_REASON_INVALID });
    expect(checkSetupFeeForm({ mode: "waive", amount: "", reason: "hardship" }, 150_000)).toEqual({
      ok: true,
      fields: { mode: "waive", amountMinor: null, reason: "hardship" },
    });
  });

  it("reduce is more than zero and less than the list fee", () => {
    const reduce = (amount: string) =>
      checkSetupFeeForm({ mode: "reduce", amount, reason: "partner" }, 150_000);
    for (const amount of ["", "0", "1500", "1500.01", "x"]) {
      expect(reduce(amount)).toEqual({ ok: false, message: SETUP_FEE_AMOUNT_INVALID });
    }
    expect(reduce("750.50")).toEqual({
      ok: true,
      fields: { mode: "reduce", amountMinor: 75_050, reason: "partner" },
    });
  });
});
