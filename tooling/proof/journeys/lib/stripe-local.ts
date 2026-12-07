import type { Page } from "@playwright/test";

import { isLocalName } from "../../src/local-names.js";

// The local rehearsal's stand-in for Stripe Checkout. It is a page on `checkout.localhost` with a
// Pay button and no card fields, so there is no card to type and nothing to send anywhere. The
// same discipline as the staging guard applies: the page must be shown to be the local one before
// anything is clicked, and the redirect is refused for any other address.

class NotLocalCheckout extends Error {
  constructor() {
    super("the Checkout page is not the local rehearsal's test session");
    this.name = "NotLocalCheckout";
  }
}

/** The fake's own session path: `/pay/cs_test_local_` and sixteen lower-case hex digits. */
const LOCAL_PATH = /^\/pay\/cs_test_local_[0-9a-f]{16}$/;

/** `https://checkout.localhost/pay/cs_test_local_<16 hex>`, no user, no port. Nothing else. */
export function isLocalCheckoutUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "checkout.localhost" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    LOCAL_PATH.test(url.pathname)
  );
}

/** Throws without quoting the address. */
export function assertLocalCheckoutUrl(raw: string): void {
  if (!isLocalCheckoutUrl(raw)) {
    throw new NotLocalCheckout();
  }
}

/** The part of Playwright's `Route` this uses, so a test can give it a fake. */
export interface LocalCheckoutRoute {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(): Promise<void>;
}

/**
 * The checkout request may only go to a `.localhost` name. The local browser cannot read the
 * answer before the page follows it (Playwright's own fetch does not use the browser's name
 * rules), so the address is checked when the page lands, by {@link assertLocalCheckoutUrl}.
 */
export async function handleLocalCheckoutRoute(route: LocalCheckoutRoute): Promise<void> {
  let host: string;
  try {
    host = new URL(route.request().url()).hostname;
  } catch {
    await route.abort();
    return;
  }
  if (!isLocalName(host)) {
    await route.abort();
    return;
  }
  await route.continue();
}

/** Call before clicking "Start subscription". */
export async function guardLocalCheckoutRoute(page: Page): Promise<void> {
  await page.route("**/v1/billing/checkout", (route) =>
    handleLocalCheckoutRoute(route as unknown as LocalCheckoutRoute),
  );
}

/** Proves the page is the local test session, then clicks Pay. */
export async function payLocally(page: Page): Promise<void> {
  assertLocalCheckoutUrl(page.url());
  await page.getByRole("button", { name: "Pay", exact: true }).click();
}
