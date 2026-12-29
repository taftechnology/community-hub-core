import { describe, expect, it } from "vitest";

import { gstOfCents, orderTotals, scaledGstCents } from "./totals.js";

const line = (priceCents: number, quantity = 1, gstFree = false) => ({
  priceCents,
  quantity,
  gstFree,
});

describe("GST in a price that includes it", () => {
  it("is one eleventh, rounded once to the nearest cent", () => {
    expect([0, 1, 5, 6, 10, 11, 16, 17, 100, 1100, 1000000].map(gstOfCents)).toEqual([
      0, 0, 0, 1, 1, 1, 1, 2, 9, 100, 90909,
    ]);
  });
});

describe("an order's totals", () => {
  it("adds prices times quantities and counts the items", () => {
    expect(orderTotals([line(1500, 3), line(250, 2)], false)).toEqual({
      totalCents: 5000,
      gstCents: 0,
      itemCount: 5,
    });
  });

  it("takes GST from the products that have it only, when prices include it", () => {
    expect(orderTotals([line(1100, 2), line(3300, 1, true)], true)).toEqual({
      totalCents: 5500,
      gstCents: 200,
      itemCount: 3,
    });
    expect(orderTotals([line(500, 1, true)], true).gstCents).toBe(0);
  });

  it("rounds the whole taxable total once, not each line", () => {
    // Each line alone would give 1 cent: 3 lines of 6 cents are 18 cents, 2 cents of GST.
    expect(orderTotals([line(6), line(6), line(6)], true).gstCents).toBe(2);
  });
});

describe("the GST of an order accepted for another amount", () => {
  it.each([
    // [gst, total, taken, scaled]
    [273, 3000, 3000, 273],
    [273, 3000, 1000, 91],
    [273, 3000, 500, 46],
    // Exactly a half goes up.
    [1, 2, 1, 1],
    [5, 100, 50, 3],
    // Just under a half goes down.
    [1, 3, 1, 0],
    // No GST stays none; more taken than asked scales up.
    [0, 3000, 1234, 0],
    [273, 3000, 6000, 546],
    // The largest order and payment stay exact.
    [909_091, 10_000_000, 99_999_999, 9_090_910],
  ])("%i of %i, %i taken", (gst, total, taken, scaled) => {
    expect(scaledGstCents(gst, total, taken)).toBe(scaled);
  });
});
