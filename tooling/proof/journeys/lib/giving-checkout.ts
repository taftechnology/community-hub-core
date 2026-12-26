import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { TURNSTILE_TEST_TOKEN } from "./forms-data.js";
import {
  isRedirect,
  isStripeTestCheckoutUrl,
  NO_REDIRECTS,
  payWithTestCard,
  type CheckoutRoute,
} from "./stripe.js";

// A gift's payment page. It is GivingJar's Checkout on the parish's own Stripe account: Stripe's
// test page on staging, and the rehearsal's GivingJar stand-in locally. Nothing is typed or
// followed until the address is proved to be the target's own.

/** The name on the made-up card, and so the donor's name on both targets. */
export const DONOR_NAME = "Proof Tester";

/** The stand-in's pay page (tooling/local-stack's giving-fake.ts). */
const LOCAL_PAY_PATH = /^\/pay\/cs_test_local_[0-9a-f]{16}$/;

const PAY_MS = 120_000;

export function isGivingCheckoutUrl(ctx: JourneyContext, raw: string): boolean {
  if (ctx.target.name !== "local") {
    return isStripeTestCheckoutUrl(raw);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "giving.localhost" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    LOCAL_PAY_PATH.test(url.pathname)
  );
}

/** Throws without quoting the address, which is as good as a key to the gift. */
export function assertGivingCheckoutUrl(ctx: JourneyContext, raw: string): void {
  if (!isGivingCheckoutUrl(ctx, raw)) {
    throw new Error("giving: the payment page is not this target's own test checkout");
  }
}

/** What a rehearsal reads from the page's own request, to send it itself. */
type PageRequest = {
  request(): { url(): string; headers(): Record<string, string>; postData(): string | null };
};

/**
 * The answer to the page's checkout request, and how to hand it to the page. Playwright's own
 * fetch runs in Node, which has none of the browser's host rules, so a rehearsal sends the request
 * through its target.
 */
async function askCheckout(ctx: JourneyContext, route: CheckoutRoute) {
  if (ctx.target.name !== "local") {
    const response = await route.fetch(NO_REDIRECTS);
    return {
      status: response.status(),
      json: () => response.json(),
      pass: () => route.fulfill({ response }),
    };
  }
  const asked = (route as CheckoutRoute & PageRequest).request();
  const answer = await ctx.target.send({
    url: asked.url(),
    method: "POST",
    headers: asked.headers(),
    body: asked.postData() ?? "",
  });
  return {
    status: answer.status,
    json: async () => JSON.parse(answer.text) as unknown,
    pass: () =>
      (route.fulfill as (options: object) => Promise<void>)({
        status: answer.status,
        contentType: "application/json",
        body: answer.text,
      }),
  };
}

/**
 * Lets the give page's checkout answer through only with this target's own test address. Anything
 * that goes wrong aborts the request: an error thrown from a route ends the whole process, and
 * would print the parish's address on its way.
 */
export async function handleGiveCheckoutRoute(
  ctx: JourneyContext,
  route: CheckoutRoute,
): Promise<void> {
  try {
    const answer = await askCheckout(ctx, route);
    if (isRedirect(answer.status)) {
      await route.abort();
      return;
    }
    // An error page need not be JSON. A started checkout must be.
    const body = (await answer.json().catch(() => undefined)) as { url?: unknown } | null;
    const url = body?.url;
    const safe =
      url === undefined
        ? answer.status !== 201
        : typeof url === "string" && isGivingCheckoutUrl(ctx, url);
    if (!safe) {
      await route.abort();
      return;
    }
    await answer.pass();
  } catch {
    await route.abort().catch(() => undefined);
  }
}

/**
 * Before the give page is opened. It guards the checkout answer and, locally, answers Turnstile's
 * script itself, so that a rehearsal reaches nothing outside this computer.
 */
export async function prepareGivePage(page: Page, ctx: JourneyContext): Promise<void> {
  await page.route("**/api/mobile-app/give/checkout", (route) =>
    handleGiveCheckoutRoute(ctx, route as unknown as CheckoutRoute),
  );
  if (ctx.target.name !== "local") {
    return;
  }
  const stub =
    "window.turnstile={render:function(_,o){setTimeout(function(){o.callback(" +
    `${JSON.stringify(TURNSTILE_TEST_TOKEN)});},0);return "local";},reset:function(){}};` +
    "window.onGiveCheck();";
  await page.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({ contentType: "text/javascript", body: stub }),
  );
}

/**
 * Pays on the payment page the browser is on, and waits to be sent back to core. Returns the
 * checkout's session id from the return address. It is a secret: the caller never prints it.
 */
export async function payOnCheckout(
  page: Page,
  ctx: JourneyContext,
  email: string,
): Promise<string> {
  assertGivingCheckoutUrl(ctx, page.url());
  const api = ctx.target.apiOrigin(ctx.zone);
  // A failure here would repeat the address, the email or what was typed.
  try {
    if (ctx.target.name === "local") {
      await page.getByLabel("Name", { exact: true }).fill(DONOR_NAME);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "Pay", exact: true }).click();
    } else {
      await payWithTestCard(page, email);
    }
    await page.waitForURL((url) => url.origin === api && url.searchParams.has("session_id"), {
      timeout: PAY_MS,
      // The app's done page opens the app at once, so its "load" is never reported.
      waitUntil: "commit",
    });
  } catch {
    throw new Error("giving: the payment did not finish on the payment page");
  }
  return new URL(page.url()).searchParams.get("session_id") ?? "";
}
