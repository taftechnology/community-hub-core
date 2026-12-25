import { describe, expect, it, vi } from "vitest";

import { stagingTarget } from "../../src/target.js";
import { fakeContext } from "./fake-context.js";
import {
  assertGivingCheckoutUrl,
  handleGiveCheckoutRoute,
  isGivingCheckoutUrl,
  prepareGivePage,
} from "./giving-checkout.js";
import { donorMail } from "./giving-mail.js";

const staging = fakeContext();
const local = fakeContext({ target: { ...stagingTarget, name: "local" } });
const STRIPE = "https://checkout.stripe.com/c/pay/cs_test_abc123";
const STAND_IN = "https://giving.localhost/pay/cs_test_local_0123456789abcdef";

describe("a gift's payment page", () => {
  it("is Stripe's own test checkout on staging, and never a live one", () => {
    expect(isGivingCheckoutUrl(staging, STRIPE)).toBe(true);
    for (const url of [
      STRIPE.replace("cs_test_", "cs_live_"),
      STRIPE.replace("checkout.stripe.com", "checkout.stripe.com.example"),
      STAND_IN,
      "not an address",
    ]) {
      expect(isGivingCheckoutUrl(staging, url), url).toBe(false);
      expect(() => assertGivingCheckoutUrl(staging, url)).toThrow(/^giving: the payment page/);
    }
  });

  it("is the stand-in's pay page locally, and nothing else", () => {
    expect(isGivingCheckoutUrl(local, STAND_IN)).toBe(true);
    for (const url of [
      STRIPE,
      STAND_IN.replace("giving.localhost", "checkout.localhost"),
      STAND_IN.replace("https:", "http:"),
      STAND_IN.replace("cs_test_local_", "cs_live_local_"),
    ]) {
      expect(isGivingCheckoutUrl(local, url), url).toBe(false);
    }
  });

  it.each([
    ["a test address", 201, STRIPE, "fulfill"],
    ["a live address", 201, STRIPE.replace("cs_test_", "cs_live_"), "abort"],
    ["no address", 201, undefined, "abort"],
    ["a refusal", 409, undefined, "fulfill"],
  ])(
    "lets the give page's checkout through for %s only if safe",
    async (_name, status, url, to) => {
      const done: string[] = [];
      await handleGiveCheckoutRoute(staging, {
        fetch: async () => ({ status: () => status, json: async () => ({ url }) }),
        fulfill: async () => void done.push("fulfill"),
        abort: async () => void done.push("abort"),
      });
      expect(done).toEqual([to]);
    },
  );

  it("answers Turnstile's script itself in a rehearsal only", async () => {
    const route = vi.fn<(pattern: string) => Promise<void>>(async () => undefined);
    await prepareGivePage({ route } as never, staging);
    expect(route.mock.calls.map(([pattern]) => pattern)).toEqual([
      "**/api/mobile-app/give/checkout",
    ]);
    route.mockClear();
    await prepareGivePage({ route } as never, local);
    expect(route.mock.calls.map(([pattern]) => pattern)).toContain(
      "https://challenges.cloudflare.com/**",
    );
  });
});

describe("the donor's mail in a rehearsal", () => {
  const source = (sink: object) => ({ sink, now: () => 0, sleep: async () => undefined }) as never;

  it("is read from the sink's receipts", async () => {
    const mail = await donorMail(
      source({ givingReceipts: () => [{ subject: "s", text: "t" }] }),
      "a@b",
      1,
    );
    expect(mail).toEqual([{ subject: "s", text: "t", fromCore: true }]);
  });

  it("fails plainly when the sink keeps no text", async () => {
    await expect(donorMail(source({}), "a@b", 1)).rejects.toThrow("does not keep");
  });
});
