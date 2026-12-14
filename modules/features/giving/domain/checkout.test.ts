import { describe, expect, it } from "vitest";

import { checkCheckout, CheckoutRefusal, type CheckoutCampaign } from "./checkout.js";

const TODAY = "2026-12-14";

const campaign: CheckoutCampaign = {
  status: "active",
  goalCents: null,
  startDate: null,
  endDate: null,
  allowRecurring: false,
  splitNames: ["Tiles", "Bells"],
};

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof CheckoutRefusal ? error.code : String(error);
  }
  return "none";
}

const gift = { amountCents: 5000, frequency: "once" as const, splits: undefined };

describe("checkCheckout", () => {
  it("passes a plain gift and returns no splits", () => {
    expect(checkCheckout(campaign, true, gift, TODAY)).toBeNull();
  });

  it("refuses a campaign that is inactive, not started or ended, before it looks at payments", () => {
    for (const closed of [
      { ...campaign, status: "inactive" as const },
      { ...campaign, startDate: "2026-12-15" },
      { ...campaign, endDate: "2026-12-13" },
    ]) {
      expect(code(() => checkCheckout(closed, false, gift, TODAY))).toBe("campaign_closed");
    }
    expect(
      checkCheckout({ ...campaign, startDate: TODAY, endDate: TODAY }, true, gift, TODAY),
    ).toBeNull();
  });

  it("refuses when payments are not ready, before it looks at the amount", () => {
    expect(code(() => checkCheckout(campaign, false, { ...gift, amountCents: 1 }, TODAY))).toBe(
      "payments_not_ready",
    );
  });

  it("holds the amount to A$1 through A$100,000", () => {
    for (const amountCents of [99, 0, -5, 10_000_001, 50.5]) {
      expect(code(() => checkCheckout(campaign, true, { ...gift, amountCents }, TODAY))).toBe(
        "amount_out_of_range",
      );
    }
    for (const amountCents of [100, 10_000_000]) {
      expect(checkCheckout(campaign, true, { ...gift, amountCents }, TODAY)).toBeNull();
    }
  });

  it("allows a recurring frequency only when the campaign does", () => {
    for (const frequency of ["week", "month", "year"] as const) {
      expect(code(() => checkCheckout(campaign, true, { ...gift, frequency }, TODAY))).toBe(
        "recurring_not_allowed",
      );
      expect(
        checkCheckout({ ...campaign, allowRecurring: true }, true, { ...gift, frequency }, TODAY),
      ).toBeNull();
    }
  });

  it("needs splits to name the campaign's own splits, once each, and to add up", () => {
    const ok = [
      { name: "Tiles", cents: 3000 },
      { name: "Bells", cents: 2000 },
    ];
    expect(checkCheckout(campaign, true, { ...gift, splits: ok }, TODAY)).toEqual(ok);
    const bad = [
      [{ name: "Roof", cents: 5000 }],
      [{ name: "Tiles", cents: 4999 }],
      [{ name: "Tiles", cents: 5001 }],
      [
        { name: "Tiles", cents: 2500 },
        { name: "Tiles", cents: 2500 },
      ],
      [
        { name: "Tiles", cents: 5001 },
        { name: "Bells", cents: -1 },
      ],
    ];
    for (const splits of bad) {
      expect(code(() => checkCheckout(campaign, true, { ...gift, splits }, TODAY))).toBe(
        "splits_invalid",
      );
    }
  });
});
