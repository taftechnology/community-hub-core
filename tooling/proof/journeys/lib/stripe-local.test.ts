import { describe, expect, it, vi } from "vitest";

import { billingCheckout } from "../billing-checkout.js";
import { createLocalTarget } from "../../src/target.js";
import { fakeContext } from "./fake-context.js";
import { fakePage } from "./fake-page.js";
import { handleLocalCheckoutRoute, type LocalCheckoutRoute } from "./stripe-local.js";

// Only the steps around the Stripe guard are replaced. The target's own guard and payment are real.
vi.mock("./invitee.js", () => ({ signInAsOwner: async () => undefined }));
vi.mock("./community.js", () => ({
  setCommunity: async () => undefined,
  openDashboardOfParish: async () => "St Proof",
  greeting: (parish: string) => parish,
}));
vi.mock("./plan.js", () => ({
  waitForActiveSubscription: async () => undefined,
  waitForPlan: async () => undefined,
}));
vi.mock("./sign-in.js", () => ({ openSettingsScreen: async () => undefined }));

const LOCAL_URL = "https://checkout.localhost/pay/cs_test_local_0123456789abcdef";
const START = 'role(button,"Start subscription",exact) > first';

function route(url: string) {
  const calls: string[] = [];
  const fake: LocalCheckoutRoute = {
    request: () => ({ url: () => url }),
    continue: async () => void calls.push("continue"),
    abort: async () => void calls.push("abort"),
  };
  return { fake, calls };
}

describe("the local checkout route guard", () => {
  it("lets a request to a .localhost name through", async () => {
    const { fake, calls } = route("https://api.localhost/v1/billing/checkout");
    await handleLocalCheckoutRoute(fake);
    expect(calls).toEqual(["continue"]);
  });

  it("aborts a request to any other name, and an address it cannot read", async () => {
    for (const bad of [
      "https://api.stripe.com/v1/billing/checkout",
      "https://api.localhost.evil.example.invalid/v1/billing/checkout",
      "not a url",
    ]) {
      const { fake, calls } = route(bad);
      await handleLocalCheckoutRoute(fake);
      expect(calls).toEqual(["abort"]);
    }
  });
});

describe("billing-checkout on the local target", () => {
  const sink = { records: () => [] };
  const fee = [{ planKeyTag: "starter" }, { planKeyTag: "setup_fee" }];
  const ctx = (lines: readonly { planKeyTag: string | null }[] = fee) =>
    fakeContext({
      target: createLocalTarget({ sink, checkoutLineItems: async () => lines }),
    });

  it("guards the route, then pays by clicking Pay on the local session", async () => {
    // Back on the admin, the menu has its modules and the panel for no plan is gone.
    const { page, log, setUrl } = fakePage({
      counts: { 'text("Choose a plan to start using Community Hub",exact)': 0 },
      onClick: { [START]: () => setUrl(LOCAL_URL) },
    });
    const original = page.waitForURL.bind(page);
    let calls = 0;
    page.waitForURL = async (matches, options) => {
      calls += 1;
      if (calls === 2) {
        return;
      }
      await original(matches, options);
    };
    await billingCheckout.run(page, ctx());
    expect(log).toContain("route **/v1/billing/checkout");
    expect(log.indexOf("route **/v1/billing/checkout")).toBeLessThan(log.indexOf(`click ${START}`));
    expect(log).toContain('click role(button,"Pay",exact)');
  });

  it("refuses a Stripe address before it clicks anything", async () => {
    const { page, log, setUrl } = fakePage({
      onClick: { [START]: () => setUrl("https://checkout.stripe.com/c/pay/cs_test_a1B2c3") },
    });
    page.waitForURL = async () => undefined;
    await expect(billingCheckout.run(page, ctx())).rejects.toThrow("not the local rehearsal");
    expect(log).not.toContain('click role(button,"Pay",exact)');
  });

  it("does not click Pay when the fake's session does not carry the setup fee once", async () => {
    for (const lines of [[{ planKeyTag: "starter" }], [...fee, { planKeyTag: "setup_fee" }]]) {
      const { page, log, setUrl } = fakePage({ onClick: { [START]: () => setUrl(LOCAL_URL) } });
      page.waitForURL = async () => undefined;
      await expect(billingCheckout.run(page, ctx(lines))).rejects.toThrow("setup fee");
      expect(log).not.toContain('click role(button,"Pay",exact)');
    }
  });
});
