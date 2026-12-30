import { describe, expect, it } from "vitest";

import { sydneyStartOfDay } from "../domain/schedule-phases.js";
import { asDue } from "./special-pricing-checkout.js";

const dated = { id: "a", starts: "on_date" as const, startsOn: "2027-02-10" };
const begins = sydneyStartOfDay("2027-02-10").getTime();

describe("a special price with a start date", () => {
  it("is left as it is while the date is still ahead", () => {
    expect(asDue(dated, new Date(begins - 1))).toBe(dated);
  });

  it("is from the next invoice once its Sydney date has begun", () => {
    for (const now of [begins, begins + 40 * 86_400_000]) {
      expect(asDue(dated, new Date(now))).toEqual({
        id: "a",
        starts: "next_invoice",
        startsOn: null,
      });
    }
  });

  it("leaves a price with no start date alone", () => {
    const record = { starts: "next_invoice" as const, startsOn: null };
    expect(asDue(record, new Date(begins))).toBe(record);
  });
});
