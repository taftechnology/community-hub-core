import { beforeEach, describe, expect, it, vi } from "vitest";

import { billingCheckout } from "./billing-checkout.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage } from "./lib/fake-page.js";
import { assertStripeSetupFee, payWithTestCard } from "./lib/stripe.js";

// Only the steps around the Stripe guard are replaced. The guard and the URL check are the real ones.
vi.mock("./lib/invitee.js", () => ({ signInAsOwner: async () => undefined }));
vi.mock("./lib/community.js", () => ({ setCommunity: async () => undefined }));
vi.mock("./lib/plan.js", () => ({ waitForActiveSubscription: async () => undefined }));
vi.mock("./lib/sign-in.js", () => ({ openSettingsScreen: async () => undefined }));
vi.mock("./lib/stripe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/stripe.js")>()),
  payWithTestCard: vi.fn(async () => undefined),
  assertStripeSetupFee: vi.fn(async () => undefined),
}));

const START = 'role(button,"Start subscription",exact) > first';
const TEST_URL = "https://checkout.stripe.com/c/pay/cs_test_a1B2c3";
const LIVE_URL = "https://checkout.stripe.com/c/pay/cs_live_a1B2c3";

beforeEach(() => {
  vi.mocked(payWithTestCard).mockClear();
  vi.mocked(assertStripeSetupFee).mockClear();
});

describe("billing-checkout journey", () => {
  it("installs the checkout route guard before it clicks Start subscription", async () => {
    const { page, log, setUrl } = fakePage({ onClick: { [START]: () => setUrl(TEST_URL) } });
    // The return to the admin ends the journey.
    const original = page.waitForURL.bind(page);
    let calls = 0;
    page.waitForURL = async (matches, options) => {
      calls += 1;
      if (calls === 2) {
        log.push("waitForURL admin");
        return;
      }
      await original(matches, options);
    };
    await billingCheckout.run(page, fakeContext());
    const route = log.findIndex((entry) => entry.startsWith("route "));
    expect(route).toBeGreaterThanOrEqual(0);
    expect(log[route]).toBe("route **/v1/billing/checkout");
    expect(route).toBeLessThan(log.indexOf(`click ${START}`));
  });

  it("refuses an address that is not a test-mode session before it pays", async () => {
    const { page, setUrl } = fakePage({ onClick: { [START]: () => setUrl(LIVE_URL) } });
    // The wait is let through, so only the journey's own check stands between the page and the card.
    page.waitForURL = async () => undefined;
    await expect(billingCheckout.run(page, fakeContext())).rejects.toThrow(
      "not a Stripe test-mode session",
    );
    expect(payWithTestCard).not.toHaveBeenCalled();
  });

  it("pays on a test-mode address", async () => {
    const { page, setUrl } = fakePage({ onClick: { [START]: () => setUrl(TEST_URL) } });
    page.waitForURL = async () => undefined;
    await billingCheckout.run(page, fakeContext());
    expect(payWithTestCard).toHaveBeenCalledTimes(1);
  });

  it("checks the setup fee on the test Checkout before it pays", async () => {
    const { page, setUrl } = fakePage({ onClick: { [START]: () => setUrl(TEST_URL) } });
    page.waitForURL = async () => undefined;
    await billingCheckout.run(page, fakeContext());
    expect(assertStripeSetupFee).toHaveBeenCalledTimes(1);
    expect(vi.mocked(assertStripeSetupFee).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(payWithTestCard).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("does not pay when the sign-up does not carry the setup fee once", async () => {
    const { page, setUrl } = fakePage({ onClick: { [START]: () => setUrl(TEST_URL) } });
    page.waitForURL = async () => undefined;
    vi.mocked(assertStripeSetupFee).mockRejectedValueOnce(new Error("setup fee"));
    await expect(billingCheckout.run(page, fakeContext())).rejects.toThrow("setup fee");
    expect(payWithTestCard).not.toHaveBeenCalled();
  });
});
