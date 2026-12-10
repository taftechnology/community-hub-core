import { describe, expect, it } from "vitest";

import {
  amountInWords,
  bpsToPercent,
  formatAud,
  parseDollarsToCents,
  parsePercentToBps,
  planAmountText,
} from "./amount-words.js";

describe("amountInWords", () => {
  it.each([
    [1, "one cent"],
    [100, "one dollar"],
    [20_000, "two hundred dollars"],
    [22_050, "two hundred and twenty dollars and fifty cents"],
    [150_000, "one thousand five hundred dollars"],
    [10_000_000, "one hundred thousand dollars"],
    [100_100, "one thousand and one dollars"],
    [101, "one dollar and one cent"],
    [2_105, "twenty-one dollars and five cents"],
    [1_500, "fifteen dollars"],
    [50_000, "five hundred dollars"],
  ])("writes %i cents as %s", (cents, words) => {
    expect(amountInWords(cents)).toBe(words);
  });

  it("refuses zero, a fraction of a cent and a negative amount", () => {
    expect(() => amountInWords(0)).toThrow(RangeError);
    expect(() => amountInWords(1.5)).toThrow(RangeError);
    expect(() => amountInWords(-100)).toThrow(RangeError);
  });
});

describe("formatAud and planAmountText", () => {
  it("formats cents with a thousands separator", () => {
    expect(formatAud(20_000)).toBe("AUD 200.00");
    expect(formatAud(150_000)).toBe("AUD 1,500.00");
    expect(formatAud(1)).toBe("AUD 0.01");
    expect(formatAud(10_000_000)).toBe("AUD 100,000.00");
  });

  it("says a monthly plan 'a month' and the setup fee 'once', each plus GST when prices exclude it", () => {
    expect(planAmountText("starter", 20_000, "exclusive")).toBe("AUD 200.00 a month, plus GST");
    expect(planAmountText("growth", 50_000, "exclusive")).toBe("AUD 500.00 a month, plus GST");
    expect(planAmountText("setup_fee", 150_000, "exclusive")).toBe("AUD 1,500.00 once, plus GST");
  });

  it("says 'including GST' when prices include it", () => {
    expect(planAmountText("starter", 20_000, "inclusive")).toBe(
      "AUD 200.00 a month, including GST",
    );
    expect(planAmountText("setup_fee", 150_000, "inclusive")).toBe(
      "AUD 1,500.00 once, including GST",
    );
  });

  it("adds no GST words when the basis is not known", () => {
    expect(planAmountText("starter", 20_000)).toBe("AUD 200.00 a month");
    expect(planAmountText("starter", 20_000, undefined)).toBe("AUD 200.00 a month");
    expect(planAmountText("setup_fee", 150_000)).toBe("AUD 1,500.00 once");
  });
});

describe("parseDollarsToCents", () => {
  it("converts dollars and cents to integer cents", () => {
    expect(parseDollarsToCents("200")).toEqual({ ok: true, cents: 20_000 });
    expect(parseDollarsToCents("220.5")).toEqual({ ok: true, cents: 22_050 });
    expect(parseDollarsToCents(" 220.50 ")).toEqual({ ok: true, cents: 22_050 });
    expect(parseDollarsToCents("0.01")).toEqual({ ok: true, cents: 1 });
    expect(parseDollarsToCents("1,500.00")).toEqual({ ok: true, cents: 150_000 });
    expect(parseDollarsToCents("100000")).toEqual({ ok: true, cents: 10_000_000 });
    expect(parseDollarsToCents("19.99")).toEqual({ ok: true, cents: 1_999 });
  });

  it("refuses a third decimal place, text and an empty value as not an amount", () => {
    for (const text of ["220.505", "1.001", "", "abc", "-5", "1.2.3", "$200", "1e3", ".5", "5."]) {
      expect(parseDollarsToCents(text)).toEqual({ ok: false, reason: "format" });
    }
  });

  it("refuses zero and more than AUD 100,000 as out of range", () => {
    expect(parseDollarsToCents("0")).toEqual({ ok: false, reason: "range" });
    expect(parseDollarsToCents("0.00")).toEqual({ ok: false, reason: "range" });
    expect(parseDollarsToCents("100000.01")).toEqual({ ok: false, reason: "range" });
    expect(parseDollarsToCents("999999999")).toEqual({ ok: false, reason: "range" });
  });
});

describe("parsePercentToBps and bpsToPercent", () => {
  it("converts a percent to basis points without floating point", () => {
    expect(parsePercentToBps("10")).toEqual({ ok: true, bps: 1000 });
    expect(parsePercentToBps("7.5")).toEqual({ ok: true, bps: 750 });
    expect(parsePercentToBps("0.07")).toEqual({ ok: true, bps: 7 });
    expect(parsePercentToBps("50")).toEqual({ ok: true, bps: 5000 });
    expect(parsePercentToBps("0")).toEqual({ ok: true, bps: 0 });
  });

  it("refuses more than 50, a third decimal place and text", () => {
    for (const text of ["50.01", "51", "10.555", "", "ten", "-1", "1e1"]) {
      expect(parsePercentToBps(text)).toEqual({ ok: false });
    }
  });

  it("shows basis points as a percent", () => {
    expect(bpsToPercent(1000)).toBe("10");
    expect(bpsToPercent(1050)).toBe("10.5");
    expect(bpsToPercent(7)).toBe("0.07");
    expect(bpsToPercent(0)).toBe("0");
  });
});
