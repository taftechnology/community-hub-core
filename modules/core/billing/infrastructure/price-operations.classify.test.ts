import { describe, expect, it } from "vitest";
import { BillingUnavailable, type BillingErrorCode } from "../domain/port.js";
import { classifyStripeError } from "./price-operations.js";

describe("classifyStripeError", () => {
  it("treats an idempotency conflict as an unknown outcome", () => {
    expect(classifyStripeError(new BillingUnavailable("STRIPE_IDEMPOTENCY"))).toBe(
      "stripe_unknown",
    );
  });

  it("keeps definite refusals as stripe_failed", () => {
    const refusals: BillingErrorCode[] = [
      "BILLING_KEY_UNAVAILABLE",
      "BILLING_KEY_MODE_MISMATCH",
      "STRIPE_AUTH",
      "STRIPE_RATE_LIMIT",
      "STRIPE_INVALID_REQUEST",
    ];
    for (const code of refusals) {
      expect(classifyStripeError(new BillingUnavailable(code))).toBe("stripe_failed");
    }
  });

  it("treats connection, API and unrecognised errors as unknown", () => {
    expect(classifyStripeError(new BillingUnavailable("STRIPE_CONNECTION"))).toBe("stripe_unknown");
    expect(classifyStripeError(new BillingUnavailable("STRIPE_API"))).toBe("stripe_unknown");
    expect(classifyStripeError(new Error("boom"))).toBe("stripe_unknown");
  });
});
