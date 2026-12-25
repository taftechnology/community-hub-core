import { describe, expect, it } from "vitest";

import { assertStripeTestCheckoutUrl, isStripeTestCheckoutUrl } from "./stripe.js";

describe("Stripe's test checkout, as staging's gifts use it", () => {
  it("is accepted for a test session and never for a live one", () => {
    const test = "https://checkout.stripe.com/c/pay/cs_test_abc123";
    const live = "https://checkout.stripe.com/c/pay/cs_live_abc123";
    expect(isStripeTestCheckoutUrl(test)).toBe(true);
    expect(isStripeTestCheckoutUrl(live)).toBe(false);
    expect(() => assertStripeTestCheckoutUrl(live)).toThrow();
  });
});
