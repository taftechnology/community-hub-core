import { describe, expect, it } from "vitest";

import { addDays, todayIn } from "./dates.js";
import { joinTerm, renewalTerm, type TermPlan } from "./term.js";

const MONTHLY: TermPlan = {
  type: "monthly",
  priceCents: 1000,
  partYearPrice: false,
  termStartMonth: null,
};
const ANNUAL: TermPlan = { ...MONTHLY, type: "annual", priceCents: 12000 };
const partYear = (termStartMonth: number, priceCents = 12000): TermPlan => ({
  type: "annual",
  priceCents,
  partYearPrice: true,
  termStartMonth,
});

describe("a term of a plan without a part-year price", () => {
  it.each([
    ["2027-01-29", "2027-02-27", "2028-01-28"],
    ["2027-01-30", "2027-02-27", "2028-01-29"],
    ["2027-01-31", "2027-02-27", "2028-01-30"],
    ["2028-01-29", "2028-02-28", "2029-01-28"],
    ["2028-01-30", "2028-02-28", "2029-01-29"],
    ["2028-01-31", "2028-02-28", "2029-01-30"],
    ["2028-02-29", "2028-03-28", "2029-02-27"],
    ["2027-02-28", "2027-03-27", "2028-02-27"],
    ["2027-03-31", "2027-04-29", "2028-03-30"],
    ["2027-12-31", "2028-01-30", "2028-12-30"],
    ["2027-03-01", "2027-03-31", "2028-02-29"],
  ])("from %s: monthly to %s, annual to %s", (startsOn, monthly, annual) => {
    for (const term of [joinTerm, renewalTerm]) {
      expect(term(MONTHLY, startsOn)).toEqual({ startsOn, endsOn: monthly, amountCents: 1000 });
      expect(term(ANNUAL, startsOn)).toEqual({ startsOn, endsOn: annual, amountCents: 12000 });
    }
  });

  it("costs nothing on a A$0 plan", () => {
    expect(joinTerm({ ...ANNUAL, priceCents: 0 }, "2027-05-05").amountCents).toBe(0);
    expect(joinTerm(partYear(7, 0), "2027-05-05").amountCents).toBe(0);
  });
});

describe("joining on a part-year price", () => {
  // The spec's worked examples: A$120, a year that starts in July.
  it.each([
    ["2026-10-15", 9000, "2027-06-30"],
    ["2027-06-15", 1000, "2027-06-30"],
    ["2027-07-15", 12000, "2028-06-30"],
  ])("joining on %s costs %i cents and ends on %s", (startsOn, amountCents, endsOn) => {
    expect(joinTerm(partYear(7), startsOn)).toEqual({ startsOn, endsOn, amountCents });
  });

  it("prices every start month against every year start, counting the start month whole", () => {
    for (let yearStart = 1; yearStart <= 12; yearStart += 1) {
      for (let month = 1; month <= 12; month += 1) {
        // Walk month by month until the month the year next starts.
        let months = 1;
        let next = (month % 12) + 1;
        let year = month === 12 ? 2028 : 2027;
        while (next !== yearStart) {
          months += 1;
          year += next === 12 ? 1 : 0;
          next = (next % 12) + 1;
        }
        const endsOn = addDays(`${year}-${String(next).padStart(2, "0")}-01`, -1);
        for (const day of ["01", "15", month === 2 ? "28" : "30"]) {
          const startsOn = `2027-${String(month).padStart(2, "0")}-${day}`;
          expect(joinTerm(partYear(yearStart), startsOn), `${startsOn} ${yearStart}`).toEqual({
            startsOn,
            endsOn,
            amountCents: months * 1000,
          });
        }
      }
    }
  });

  it.each([
    ["2027-01-29", 7, 6000, "2027-06-30"],
    ["2027-01-30", 7, 6000, "2027-06-30"],
    ["2027-01-31", 7, 6000, "2027-06-30"],
    ["2028-02-29", 3, 1000, "2028-02-29"],
    ["2027-12-31", 7, 7000, "2028-06-30"],
    ["2027-12-31", 1, 1000, "2027-12-31"],
    ["2027-01-31", 1, 12000, "2027-12-31"],
    ["2027-01-31", 2, 1000, "2027-01-31"],
  ])("from %s, a year starting in month %i", (startsOn, month, amountCents, endsOn) => {
    expect(joinTerm(partYear(month), startsOn)).toEqual({ startsOn, endsOn, amountCents });
  });

  it("rounds half a cent up", () => {
    // One month of a year: 6 cents is 0.5, 18 cents is 1.5, 5 cents is under half.
    expect(joinTerm(partYear(7, 6), "2027-06-10").amountCents).toBe(1);
    expect(joinTerm(partYear(7, 18), "2027-06-10").amountCents).toBe(2);
    expect(joinTerm(partYear(7, 5), "2027-06-10").amountCents).toBe(0);
  });

  it("renews at the full price for 12 months from the start", () => {
    expect(renewalTerm(partYear(7), "2027-07-01")).toEqual({
      startsOn: "2027-07-01",
      endsOn: "2028-06-30",
      amountCents: 12000,
    });
    expect(renewalTerm(partYear(7), "2027-10-15")).toEqual({
      startsOn: "2027-10-15",
      endsOn: "2028-10-14",
      amountCents: 12000,
    });
  });
});

describe("the community's own day", () => {
  it("differs between two time zones at the same moment", () => {
    const moment = new Date("2027-06-30T14:30:00Z");
    expect(todayIn(moment, "Australia/Sydney")).toBe("2027-07-01");
    expect(todayIn(moment, "Australia/Perth")).toBe("2027-06-30");
  });
});
