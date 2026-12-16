import { describe, expect, it } from "vitest";

import {
  movePhases,
  specialPhases,
  specialWindow,
  sydneyStartOfDay,
  type PhaseContext,
} from "./schedule-phases.js";

const at = (iso: string) => new Date(iso);
const iso = (date: Date | null) => (date === null ? null : date.toISOString());

// A subscription anchored on the 15th at 03:00 UTC, in its period ending 2027-02-15.
const base = {
  anchor: at("2026-12-15T03:00:00Z"),
  currentPeriodEnd: at("2027-02-15T03:00:00Z"),
  trialEnd: null,
  now: at("2027-01-20T00:00:00Z"),
} as const;

const context: PhaseContext = {
  phaseStart: at("2027-01-15T03:00:00Z"),
  quantity: 3,
  taxRateId: "txr_1",
  currentPriceId: "price_list",
  returnPriceId: "price_list",
  trialEnd: null,
};

describe("sydneyStartOfDay", () => {
  it("is 13:00 UTC the day before in summer and 14:00 in winter", () => {
    expect(iso(sydneyStartOfDay("2027-01-10"))).toBe("2027-01-09T13:00:00.000Z");
    expect(iso(sydneyStartOfDay("2027-07-10"))).toBe("2027-07-09T14:00:00.000Z");
  });

  it("is right on the days daylight saving changes", () => {
    expect(iso(sydneyStartOfDay("2027-04-04"))).toBe("2027-04-03T13:00:00.000Z");
    expect(iso(sydneyStartOfDay("2027-10-03"))).toBe("2027-10-02T14:00:00.000Z");
  });

  it("refuses a date that is not one", () => {
    expect(() => sydneyStartOfDay("tomorrow")).toThrow();
  });
});

describe("specialWindow", () => {
  it("starts a discount at the next paid invoice and ends it a month later for 'once'", () => {
    const window = specialWindow({
      ...base,
      starts: "next_invoice",
      startsOn: null,
      duration: "once",
      durationMonths: null,
    });
    expect(iso(window.startAt)).toBe("2027-02-15T03:00:00.000Z");
    expect(window.midPeriod).toBe(false);
    expect(iso(window.endAt)).toBe("2027-03-15T03:00:00.000Z");
    expect(iso(window.lastPhaseEnd)).toBe("2027-04-15T03:00:00.000Z");
  });

  it("counts N months from the first paid invoice", () => {
    const window = specialWindow({
      ...base,
      starts: "next_invoice",
      startsOn: null,
      duration: "months",
      durationMonths: 6,
    });
    expect(iso(window.endAt)).toBe("2027-08-15T03:00:00.000Z");
    expect(iso(window.lastPhaseEnd)).toBe("2027-09-15T03:00:00.000Z");
  });

  it("has no end for forever, and one period in the last phase", () => {
    const window = specialWindow({
      ...base,
      starts: "next_invoice",
      startsOn: null,
      duration: "forever",
      durationMonths: null,
    });
    expect(window.endAt).toBeNull();
    expect(iso(window.lastPhaseEnd)).toBe("2027-03-15T03:00:00.000Z");
  });

  it("starts a trial discount at the trial end (S5), never during the trial", () => {
    const window = specialWindow({
      ...base,
      trialEnd: at("2027-02-15T03:00:00Z"),
      starts: "on_date",
      startsOn: "2027-02-01",
      duration: "once",
      durationMonths: null,
    });
    expect(iso(window.startAt)).toBe("2027-02-15T03:00:00.000Z");
    expect(window.midPeriod).toBe(false);
  });

  it("starts on the operator's date inside a period, and that part period is the first month", () => {
    const window = specialWindow({
      ...base,
      starts: "on_date",
      startsOn: "2027-02-20",
      duration: "once",
      durationMonths: null,
    });
    expect(iso(window.startAt)).toBe("2027-02-19T13:00:00.000Z");
    expect(window.midPeriod).toBe(true);
    expect(iso(window.endAt)).toBe("2027-03-15T03:00:00.000Z");
  });

  it("clamps to a short month and returns to the anchor day (anchor on the 31st)", () => {
    const window = specialWindow({
      anchor: at("2026-12-31T03:00:00Z"),
      currentPeriodEnd: at("2027-01-31T03:00:00Z"),
      trialEnd: null,
      now: at("2027-01-10T00:00:00Z"),
      starts: "next_invoice",
      startsOn: null,
      duration: "months",
      durationMonths: 2,
    });
    expect(iso(window.startAt)).toBe("2027-01-31T03:00:00.000Z");
    expect(iso(window.endAt)).toBe("2027-03-31T03:00:00.000Z");
  });
});

describe("specialPhases", () => {
  it("writes three joined phases for a custom price over months, ending on the list price", () => {
    const window = specialWindow({
      ...base,
      starts: "next_invoice",
      startsOn: null,
      duration: "months",
      durationMonths: 3,
    });
    const phases = specialPhases(
      { ...context, currentPriceId: "price_list" },
      { window, discountedPriceId: "price_custom", couponId: null, now: base.now },
    );
    expect(phases.map((phase) => phase.priceId)).toEqual([
      "price_list",
      "price_custom",
      "price_list",
    ]);
    for (let i = 1; i < phases.length; i += 1) {
      expect(phases[i]?.startDate).toEqual(phases[i - 1]?.endDate);
    }
    expect(phases.every((phase) => phase.prorationBehavior === "none")).toBe(true);
    expect(phases[0]?.startDate).toEqual(context.phaseStart);
  });

  it("puts the coupon on the discounted phase only, and a trial end on phase 1", () => {
    const trialEnd = at("2027-02-15T03:00:00Z");
    const window = specialWindow({
      ...base,
      trialEnd,
      starts: "next_invoice",
      startsOn: null,
      duration: "forever",
      durationMonths: null,
    });
    const phases = specialPhases(
      { ...context, trialEnd },
      { window, discountedPriceId: "price_list", couponId: "co_1", now: base.now },
    );
    expect(phases).toHaveLength(2);
    expect(phases[0]?.couponId).toBeUndefined();
    expect(phases[0]?.trialEnd).toEqual(trialEnd);
    expect(phases[1]?.couponId).toBe("co_1");
    expect(phases[1]?.trialEnd).toBeUndefined();
  });

  it("prorates only a start inside a period", () => {
    const window = specialWindow({
      ...base,
      starts: "on_date",
      startsOn: "2027-02-20",
      duration: "forever",
      durationMonths: null,
    });
    const phases = specialPhases(context, {
      window,
      discountedPriceId: "price_list",
      couponId: "co_1",
      now: base.now,
    });
    expect(phases[1]?.prorationBehavior).toBe("create_prorations");
  });
});

describe("movePhases", () => {
  it("holds the current Price to the start, then one period on the new Price with no proration", () => {
    const phases = movePhases(context, {
      anchor: base.anchor,
      currentPeriodEnd: base.currentPeriodEnd,
      startsAt: at("2027-03-15T03:00:00Z"),
      periods: 2,
      toPriceId: "price_new",
      now: base.now,
    });
    expect(phases).toHaveLength(2);
    expect(phases[0]).toMatchObject({ priceId: "price_list", prorationBehavior: "none" });
    expect(iso(phases[0]?.endDate ?? null)).toBe("2027-03-15T03:00:00.000Z");
    expect(phases[1]).toMatchObject({ priceId: "price_new", prorationBehavior: "none" });
    expect(iso(phases[1]?.endDate ?? null)).toBe("2027-04-15T03:00:00.000Z");
  });

  it("keeps the coupon until an early end", () => {
    const phases = movePhases(context, {
      anchor: base.anchor,
      currentPeriodEnd: base.currentPeriodEnd,
      startsAt: at("2027-03-15T03:00:00Z"),
      periods: 2,
      toPriceId: "price_list",
      couponUntilStart: "co_1",
      now: base.now,
    });
    expect(phases[0]?.couponId).toBe("co_1");
    expect(phases[1]?.couponId).toBeUndefined();
  });
});
