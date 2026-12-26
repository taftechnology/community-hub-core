import { describe, expect, it } from "vitest";

import { selectJourneys } from "../src/runner.js";
import { JOURNEYS } from "./index.js";
import {
  assertStripeTestCheckoutUrl,
  checkoutBodyIsTest,
  handleCheckoutRoute,
  isStripeTestCheckoutUrl,
  payWithTestCard,
  STRIPE_TEST_CARD_NUMBER,
  SUBMIT_BUTTON_NAME,
  testCardFor,
  type CheckoutRoute,
} from "./lib/stripe.js";

describe("the billing journeys in the default run", () => {
  it("run by default, and a People journey named alone brings billing-checkout, not billing-readonly", () => {
    expect(selectJourneys(JOURNEYS).map((j) => j.name)).toContain("billing-checkout");
    expect(selectJourneys(JOURNEYS, "people-contacts").map((j) => j.name)).toEqual([
      "auth-owner",
      "billing-checkout",
      "people-contacts",
    ]);
    expect(selectJourneys(JOURNEYS, "billing-readonly").map((j) => j.name)).toEqual([
      "auth-owner",
      "billing-readonly",
    ]);
  });
});

describe("Stripe test mode only", () => {
  const TEST_URL =
    "https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4#fidkdWxOYHwnPyd1blpxYHZxWjA0";

  it("accepts a test-mode Checkout page on Stripe's own host", () => {
    expect(isStripeTestCheckoutUrl(TEST_URL)).toBe(true);
    expect(() => assertStripeTestCheckoutUrl(TEST_URL)).not.toThrow();
    expect(isStripeTestCheckoutUrl("https://checkout.stripe.com/pay/cs_test_a1B2")).toBe(true);
  });

  it("accepts the /g/pay/ shape Stripe returns now, with and without a fragment", () => {
    expect(isStripeTestCheckoutUrl("https://checkout.stripe.com/g/pay/cs_test_abc123")).toBe(true);
    expect(
      isStripeTestCheckoutUrl("https://checkout.stripe.com/g/pay/cs_test_abc123#fidkdWxOYHwn"),
    ).toBe(true);
    expect(isStripeTestCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_abc123")).toBe(true);
  });

  it("refuses a bad first segment, extra segments and a live /g/ session", () => {
    for (const bad of [
      "https://checkout.stripe.com/g/pay/cs_live_abc123",
      "https://checkout.stripe.com/gg/pay/cs_test_abc123",
      "https://checkout.stripe.com/1/pay/cs_test_abc123",
      "https://checkout.stripe.com/G/pay/cs_test_abc123",
      "https://checkout.stripe.com/g/x/pay/cs_test_abc123",
      "https://checkout.stripe.com/g/pay/cs_test_abc123/extra",
      "https://checkout.stripe.com/g/pay/",
    ]) {
      expect(isStripeTestCheckoutUrl(bad)).toBe(false);
    }
  });

  it("refuses a live session, another host, http, a look-alike host and a bare path", () => {
    for (const bad of [
      "https://checkout.stripe.com/c/pay/cs_live_a1B2c3D4",
      "http://checkout.stripe.com/c/pay/cs_test_a1B2c3D4",
      "https://checkout.stripe.com.evil.example.invalid/c/pay/cs_test_a1B2",
      "https://evil.example.invalid/c/pay/cs_test_a1B2",
      "https://user@checkout.stripe.com/c/pay/cs_test_a1B2",
      "https://checkout.stripe.com:8443/c/pay/cs_test_a1B2",
      "https://checkout.stripe.com/c/pay/",
      "https://checkout.stripe.com/c/pay/xcs_test_a1B2",
      "https://billing.stripe.com/p/session/test_abc",
      "not a url",
      "",
    ]) {
      expect(isStripeTestCheckoutUrl(bad)).toBe(false);
      expect(() => assertStripeTestCheckoutUrl(bad)).toThrow();
    }
  });

  it("never quotes the address in the refusal", () => {
    try {
      assertStripeTestCheckoutUrl("https://checkout.stripe.com/c/pay/cs_live_secretsecret");
      throw new Error("did not refuse");
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("cs_live");
      expect(String((error as Error).message)).not.toContain("stripe.com");
    }
  });

  it("reads the service's answer: only a test-mode Checkout url passes", () => {
    expect(checkoutBodyIsTest({ url: TEST_URL })).toBe(true);
    expect(checkoutBodyIsTest({ url: "https://checkout.stripe.com/c/pay/cs_live_abc" })).toBe(
      false,
    );
    for (const odd of [null, undefined, "x", 1, [], {}, { url: 1 }, { url: "" }]) {
      expect(checkoutBodyIsTest(odd)).toBe(false);
    }
  });

  it("aborts the redirect when the session is not test mode, and lets a test one through", async () => {
    function fakeRoute(body: unknown, status = 200) {
      const calls: string[] = [];
      const route: CheckoutRoute = {
        async fetch(options) {
          // A redirect is never followed on the page's behalf.
          expect(options).toEqual({ maxRedirects: 0 });
          calls.push("fetch");
          return {
            status: () => status,
            json: async () => {
              if (body === "throw") {
                throw new Error("not json");
              }
              return body;
            },
          };
        },
        async fulfill() {
          calls.push("fulfill");
        },
        async abort() {
          calls.push("abort");
        },
      };
      return { route, calls };
    }
    const live = fakeRoute({ url: "https://checkout.stripe.com/c/pay/cs_live_abc" });
    await handleCheckoutRoute(live.route);
    expect(live.calls).toEqual(["fetch", "abort"]);

    const odd = fakeRoute("throw");
    await handleCheckoutRoute(odd.route);
    expect(odd.calls).toEqual(["fetch", "abort"]);

    const refused = fakeRoute({ url: TEST_URL }, 503);
    await handleCheckoutRoute(refused.route);
    expect(refused.calls).toEqual(["fetch", "fulfill"]);

    const ok = fakeRoute({ url: TEST_URL });
    await handleCheckoutRoute(ok.route);
    expect(ok.calls).toEqual(["fetch", "fulfill"]);

    const redirect = fakeRoute({}, 302);
    await handleCheckoutRoute(redirect.route);
    expect(redirect.calls).toEqual(["fetch", "abort"]);
  });

  const FRAME = 'iframe[title="Secure embedded form frame"]';
  const NUMBER = 'input[autocomplete="cc-number"]';

  // The form's buttons in page order: Stripe's Link button comes before the form's own submit.
  const BUTTONS = [
    { id: "link", name: "Pay securely with Link" },
    { id: "submit", name: "Start trial" },
  ];

  function fakePage(url: string, options: { frame?: boolean; submitTestId?: string | null } = {}) {
    const hasFrame = options.frame ?? true;
    const submitTestId =
      options.submitTestId === undefined ? "payment-form-submit-button" : options.submitTestId;
    const calls: string[] = [];
    const fills: string[] = [];
    function makeScope(scope: string) {
      function makeLocator(name: string, ids: string[] = [name]): Record<string, unknown> {
        const label = `${scope}:${name}`;
        const locator: Record<string, unknown> = {
          ids,
          fill: async (value: string) => {
            calls.push(`fill:${label}`);
            fills.push(value);
          },
          click: async () => void calls.push(`click:${scope}:${ids[0] ?? "nothing"}`),
          waitFor: async () => void calls.push(`waitFor:${label}`),
          selectOption: async () => void calls.push(`selectOption:${label}`),
          isVisible: async () => true,
          count: async () => (name === FRAME ? (hasFrame ? 1 : 0) : ids.length),
          // Like Playwright: the union, in page order.
          or: (other: { ids: string[] }) =>
            makeLocator(
              name,
              [...new Set([...ids, ...other.ids])].sort(
                (x, y) =>
                  BUTTONS.findIndex((bt) => bt.id === x) - BUTTONS.findIndex((bt) => bt.id === y),
              ),
            ),
          first: () => makeLocator(name, ids.slice(0, 1)),
        };
        return locator;
      }
      return {
        locator: (selector: string) => makeLocator(selector),
        getByTestId: (id: string) =>
          makeLocator(`testid:${id}`, id === submitTestId ? ["submit"] : []),
        getByRole: (_role: string, opts: { name: RegExp }) =>
          makeLocator(
            "role",
            BUTTONS.filter((bt) => opts.name.test(bt.name)).map((bt) => bt.id),
          ),
        getByLabel: (text: unknown) => makeLocator(`label:${String(text)}`),
      };
    }
    const page = {
      url: () => url,
      ...makeScope("page"),
      frameLocator: (selector: string) => {
        calls.push(`frameLocator:${selector}`);
        return makeScope("frame");
      },
    };
    // Any call on the page before the URL check would show up here.
    const record = (name: string, fn: (...args: never[]) => unknown) =>
      ((...args: never[]) => (calls.push(`call:${name}`), fn(...args))) as never;
    page.locator = record("locator", page.locator) as typeof page.locator;
    page.getByTestId = record("getByTestId", page.getByTestId) as typeof page.getByTestId;
    page.getByRole = record("getByRole", page.getByRole) as typeof page.getByRole;
    page.getByLabel = record("getByLabel", page.getByLabel) as typeof page.getByLabel;
    return { page, calls, fills };
  }

  it("types no card number on a page that is not a test-mode Checkout", async () => {
    for (const url of [
      "https://checkout.stripe.com/c/pay/cs_live_a1B2c3D4",
      "https://evil.example.invalid/c/pay/cs_test_a1B2",
      "https://admin.example.invalid/",
    ]) {
      const { page, calls } = fakePage(url);
      await expect(payWithTestCard(page as never, "proof@example.invalid")).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });

  function interactions(calls: string[]) {
    return calls.filter((c) => /^(waitFor|fill|click|selectOption):/.test(c));
  }

  it("waits for the form frame before touching anything else", async () => {
    const { page, calls } = fakePage(TEST_URL);
    await payWithTestCard(page as never, "proof@example.invalid");
    expect(interactions(calls)[0]).toBe(`waitFor:page:${FRAME}`);
  });

  it("fills the fields inside the embedded frame when it is there", async () => {
    const { page, calls } = fakePage(TEST_URL, { frame: true });
    await payWithTestCard(page as never, "proof@example.invalid");
    expect(calls).toContain(`frameLocator:${FRAME}`);
    expect(calls).toContain(`waitFor:frame:${NUMBER}`);
    expect(calls).toContain(`fill:frame:${NUMBER}`);
    expect(calls).toContain('fill:frame:input[autocomplete="cc-exp"]');
    expect(calls).toContain('fill:frame:input[autocomplete="cc-csc"]');
    expect(calls).toContain('selectOption:frame:select[autocomplete~="country"]');
    expect(calls).toContain("click:frame:submit");
    expect(calls.filter((c) => c.startsWith("fill:page:"))).toEqual([]);
  });

  it("fills the fields on the page for the older layout with no frame", async () => {
    const { page, calls } = fakePage(TEST_URL, { frame: false });
    await payWithTestCard(page as never, "proof@example.invalid");
    expect(calls.some((c) => c.startsWith("frameLocator:"))).toBe(false);
    expect(calls).toContain(`waitFor:page:${NUMBER}`);
    expect(calls).toContain(`fill:page:${NUMBER}`);
    expect(calls.filter((c) => c.startsWith("fill:frame:"))).toEqual([]);
  });

  it("clicks the form's own submit button by test id, never Link's button", async () => {
    const { page, calls } = fakePage(TEST_URL);
    await payWithTestCard(page as never, "proof@example.invalid");
    expect(calls.filter((c) => c.startsWith("click:"))).toEqual(["click:frame:submit"]);
  });

  it("falls back to the other test id, then to the button's exact name", async () => {
    const hosted = fakePage(TEST_URL, { submitTestId: "hosted-payment-submit-button" });
    await payWithTestCard(hosted.page as never, "proof@example.invalid");
    expect(hosted.calls.filter((c) => c.startsWith("click:"))).toEqual(["click:frame:submit"]);
    const byName = fakePage(TEST_URL, { submitTestId: null });
    await payWithTestCard(byName.page as never, "proof@example.invalid");
    expect(byName.calls.filter((c) => c.startsWith("click:"))).toEqual(["click:frame:submit"]);
  });

  it("matches the submit button's name exactly, so Link's button never matches", () => {
    for (const ok of ["Start trial", "Subscribe", "Pay"]) {
      expect(SUBMIT_BUTTON_NAME.test(ok)).toBe(true);
    }
    for (const bad of [
      "Pay securely with Link",
      "Pay with Link",
      "Subscribe now",
      "Start trial now",
      "",
    ]) {
      expect(SUBMIT_BUTTON_NAME.test(bad)).toBe(false);
    }
  });

  it("types only Stripe's published test card on a test-mode Checkout", async () => {
    const { page, fills } = fakePage(TEST_URL);
    await payWithTestCard(page as never, "proof@example.invalid");
    expect(fills.filter((v) => /^\d{13,19}$/.test(v))).toEqual(["4242424242424242"]);
    expect(STRIPE_TEST_CARD_NUMBER).toBe("4242424242424242");
    const card = testCardFor(new Date(2026, 11, 6));
    expect(card.number).toBe("4242424242424242");
    expect(card.cvc).toBe("123");
    expect(card.expiry).toBe("12 / 29");
  });
});
