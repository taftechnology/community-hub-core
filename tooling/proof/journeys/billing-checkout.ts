import { CHOOSE_A_PLAN } from "./billing.js";
import type { Journey } from "../src/journey.js";
import { signInAsOwner } from "./lib/invitee.js";
import { greeting, openDashboardOfParish, setCommunity } from "./lib/community.js";
import { expectMenuWithModules } from "./lib/menu.js";
import { breathe } from "./lib/pace.js";
import { waitForActiveSubscription, waitForPlan } from "./lib/plan.js";
import { openSettingsScreen } from "./lib/sign-in.js";

const STEP_MS = 30_000;
const CHECKOUT_MS = 120_000;

/**
 * Stripe test mode only (on the local target, the rehearsal's own test Checkout). Starts a subscription on Stripe's own test Checkout page with Stripe's
 * published test card. It refuses to continue, and the redirect is aborted, unless the session is
 * a test-mode one. It runs by default, after billing-readonly and before the People and Mass Times
 * journeys, because the plan those screens need is assigned only by Stripe's webhook after a
 * subscription starts. It then waits for the subscription to show as Active, and sees the menu
 * list the modules again and the Dashboard's panel for no plan gone.
 */
export const billingCheckout: Journey = {
  name: "billing-checkout",
  order: 6,
  identity: "owner-checkout",
  role: "owner",
  needsSelfServe: true,
  emailCodeBudget: 1,
  // Stripe's own Checkout page sometimes fails to load its logo. Only that, only there.
  allow: {
    console: [],
    requests: [{ path: "/logo.png", status: 0, method: "GET", screen: "/g/pay/:id" }],
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await signInAsOwner(page, ctx);
    await openSettingsScreen(page, "General Settings");
    await page.getByRole("heading", { name: "Billing" }).waitFor({ timeout: STEP_MS });
    const checkout = ctx.target.checkout;
    await checkout.guardCheckoutRoute(page);
    await page.getByRole("button", { name: "Start subscription", exact: true }).first().click();
    await page.waitForURL((url) => checkout.isCheckoutUrl(url.toString()), {
      timeout: CHECKOUT_MS,
    });
    checkout.assertCheckoutUrl(page.url());
    await checkout.assertSetupFee(page);
    await checkout.pay(page, ctx.email);
    // Back on the admin: the webhook, a moment later, makes the state Active and assigns the plan.
    const origin = new URL(ctx.adminUrl).origin;
    await page.waitForURL((url) => url.origin === origin, { timeout: CHECKOUT_MS });
    await setCommunity(page, ctx);
    // The admin lands on the Dashboard, which reads from the service. Leaving it before the answers
    // are in leaves them never taken in, and the page then never falls quiet for a later wait.
    await breathe(page);
    await waitForActiveSubscription(page, ctx);
    await waitForPlan(page, ctx, { label: "Records" });
    const parish = await openDashboardOfParish(page, ctx);
    await page.getByText(greeting(parish), { exact: true }).waitFor({ timeout: STEP_MS });
    await expectMenuWithModules(page);
    if ((await page.getByText(CHOOSE_A_PLAN, { exact: true }).count()) > 0) {
      throw new Error("the Dashboard still says to choose a plan");
    }
    await ctx.checkScreens(page);
  },
};
