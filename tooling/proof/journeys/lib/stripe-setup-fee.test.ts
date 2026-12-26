import { describe, expect, it } from "vitest";

import { fakePage } from "./fake-page.js";
import { assertStripeSetupFee } from "./stripe.js";

const TEST_URL = "https://checkout.stripe.com/c/pay/cs_test_a1B2c3";
// The form is in the page here, so the fee line is looked up on the page itself.
const FRAME = 'css(iframe[title="Secure embedded form frame"])';
const LINE = 'text("Setup fee",exact) > filter(undefined)';
const IN_FRAME = `frame(iframe[title="Secure embedded form frame"]) > ${LINE}`;

function checkout(lines: number) {
  const fake = fakePage({ counts: { [FRAME]: 0, [LINE]: lines } });
  fake.setUrl(TEST_URL);
  return fake;
}

describe("the setup fee on Stripe's test Checkout", () => {
  it("passes when the fee is on the page once", async () => {
    await expect(assertStripeSetupFee(checkout(1).page)).resolves.toBeUndefined();
  });

  it.each([0, 2])("fails when it is there %i times", async (lines) => {
    await expect(assertStripeSetupFee(checkout(lines).page)).rejects.toThrow("setup fee");
  });

  it.each([
    ["beside the frame", { [LINE]: 1, [IN_FRAME]: 0 }],
    ["inside the frame", { [LINE]: 0, [IN_FRAME]: 1 }],
  ])("finds the fee %s", async (_where, counts) => {
    const fake = fakePage({ counts: { [FRAME]: 1, ...counts } });
    fake.setUrl(TEST_URL);
    await expect(assertStripeSetupFee(fake.page)).resolves.toBeUndefined();
  });

  it("fails when the frame and the page both show a fee line", async () => {
    const fake = fakePage({ counts: { [FRAME]: 1, [LINE]: 1, [IN_FRAME]: 1 } });
    fake.setUrl(TEST_URL);
    await expect(assertStripeSetupFee(fake.page)).rejects.toThrow("setup fee");
  });

  it("reads nothing on a page that is not a test-mode session", async () => {
    const fake = checkout(1);
    fake.setUrl("https://checkout.stripe.com/c/pay/cs_live_a1B2c3");
    await expect(assertStripeSetupFee(fake.page)).rejects.toThrow("not a Stripe test-mode session");
    expect(fake.log).toEqual([]);
  });
});
