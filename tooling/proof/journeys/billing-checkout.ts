import type { Journey } from "../src/journey.js";
import { signInAsOwner } from "./lib/invitee.js";
import { openSettingsScreen } from "./lib/sign-in.js";
import {
  assertStripeTestCheckoutUrl,
  guardCheckoutRoute,
  isStripeTestCheckoutUrl,
  payWithTestCard,
} from "./lib/stripe.js";

const STEP_MS = 30_000;
const CHECKOUT_MS = 120_000;

/**
 * Stripe test mode only. Starts a subscription on Stripe's own test Checkout page with Stripe's
 * published test card. It refuses to continue, and the redirect is aborted, unless the session is
 * a test-mode one. It runs only when named, because it changes the community's billing state.
 */
export const billingCheckout: Journey = {
  name: "billing-checkout",
  order: 9,
  identity: "owner-checkout",
  role: "owner",
  optIn: true,
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await signInAsOwner(page, ctx);
    await openSettingsScreen(page, "General Settings");
    await page.getByRole("heading", { name: "Billing" }).waitFor({ timeout: STEP_MS });
    await guardCheckoutRoute(page);
    await page.getByRole("button", { name: "Start subscription", exact: true }).first().click();
    await page.waitForURL((url) => isStripeTestCheckoutUrl(url.toString()), {
      timeout: CHECKOUT_MS,
    });
    assertStripeTestCheckoutUrl(page.url());
    await payWithTestCard(page, ctx.email);
    // Back on the admin, the state shows the new subscription.
    const origin = new URL(ctx.adminUrl).origin;
    await page.waitForURL((url) => url.origin === origin, { timeout: CHECKOUT_MS });
    await page.getByText("State", { exact: true }).waitFor({ timeout: STEP_MS });
  },
};
