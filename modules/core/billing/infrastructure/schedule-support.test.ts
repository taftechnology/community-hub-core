import { describe, expect, it } from "vitest";

import type { StripeSubscription } from "../domain/port.js";
import { checkSubscription } from "./schedule-support.js";

function subscription(overrides: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: "sub_1",
    customerId: "cus_1",
    status: "active",
    lookupKey: null,
    quantity: 1,
    currentPeriodEnd: new Date("2027-01-20T01:00:00Z"),
    currentPeriodStart: new Date("2026-12-20T01:00:00Z"),
    billingCycleAnchor: new Date("2026-06-20T01:00:00Z"),
    trialEnd: null,
    taxRateId: null,
    organisationIdMetadata: null,
    priceId: "price_1",
    planKeyTag: null,
    discounts: [],
    scheduleId: null,
    ...overrides,
  };
}

describe("checkSubscription", () => {
  it("accepts a subscription with no schedule and no discount", () => {
    expect(checkSubscription(subscription(), null)).toMatchObject({ ok: true, priceId: "price_1" });
  });

  it("refuses a schedule that is not the one recorded on the billing account", () => {
    expect(checkSubscription(subscription({ scheduleId: "sub_sched_x" }), null)).toEqual({
      ok: false,
      error: "stripe_schedule_foreign",
    });
    expect(checkSubscription(subscription({ scheduleId: "sub_sched_x" }), "sub_sched_1")).toEqual({
      ok: false,
      error: "stripe_schedule_foreign",
    });
  });

  it("accepts the schedule that is recorded on the billing account", () => {
    expect(
      checkSubscription(subscription({ scheduleId: "sub_sched_1" }), "sub_sched_1"),
    ).toMatchObject({ ok: true });
  });

  it("refuses a discount that is not Community Hub's", () => {
    expect(
      checkSubscription(
        subscription({ discounts: [{ couponId: "co_x", chManaged: false }] }),
        null,
      ),
    ).toEqual({ ok: false, error: "stripe_discount_foreign" });
  });

  it("is unavailable without the billing anchor", () => {
    expect(checkSubscription(subscription({ billingCycleAnchor: null }), null)).toEqual({
      ok: false,
      error: "stripe_unavailable",
    });
  });
});
