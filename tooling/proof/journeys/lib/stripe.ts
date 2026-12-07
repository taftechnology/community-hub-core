import type { Page } from "@playwright/test";

// Stripe test mode only. The billing journeys never type a card on a page they have not shown to
// be a Stripe test-mode Checkout, and they stop the redirect to anything else. The card is
// Stripe's published test card. No real card is ever used.

export const STRIPE_TEST_CARD_NUMBER = "4242424242424242";

export interface TestCard {
  number: string;
  expiry: string;
  cvc: string;
  name: string;
  postcode: string;
}

/** A future expiry, three years on. Any future date works with the test card. */
export function testCardFor(now: Date): TestCard {
  const year = String((now.getFullYear() + 3) % 100).padStart(2, "0");
  return {
    number: STRIPE_TEST_CARD_NUMBER,
    expiry: `12 / ${year}`,
    cvc: "123",
    name: "Proof Tester",
    postcode: "2000",
  };
}

class NotTestCheckout extends Error {
  constructor() {
    super("the Checkout page is not a Stripe test-mode session");
    this.name = "NotTestCheckout";
  }
}

/** `/pay/`, `/c/pay/` and `/g/pay/`: Stripe puts one lowercase letter before `pay`. */
const TEST_PATH = /^\/(?:[a-z]\/)?pay\/cs_test_[A-Za-z0-9_]+$/;

/** Stripe's own host, https, no user, no port, and a `cs_test_` session. Anything else is refused. */
export function isStripeTestCheckoutUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "checkout.stripe.com" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    TEST_PATH.test(url.pathname)
  );
}

/** Throws without quoting the address. */
export function assertStripeTestCheckoutUrl(raw: string): void {
  if (!isStripeTestCheckoutUrl(raw)) {
    throw new NotTestCheckout();
  }
}

/** What the service answers to "Start subscription": a test-mode Checkout address, or not. */
export function checkoutBodyIsTest(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "url" in body &&
    typeof body.url === "string" &&
    isStripeTestCheckoutUrl(body.url)
  );
}

/** The part of Playwright's `Route` this uses, so a test can give it a fake. */
export interface CheckoutRoute {
  fetch(): Promise<{ status(): number; json(): Promise<unknown> }>;
  fulfill(options: { response: unknown }): Promise<void>;
  abort(): Promise<void>;
}

/**
 * Lets the checkout answer through only if its address is a test-mode session. Otherwise the
 * request is aborted, so the admin never redirects to a live session. A refusal (503, 409 and the
 * like) carries no address and passes through for the screen to show.
 */
export async function handleCheckoutRoute(route: CheckoutRoute): Promise<void> {
  const response = await route.fetch();
  if (response.status() !== 200) {
    await route.fulfill({ response });
    return;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    await route.abort();
    return;
  }
  if (!checkoutBodyIsTest(body)) {
    await route.abort();
    return;
  }
  await route.fulfill({ response });
}

/** Call before clicking "Start subscription". */
export async function guardCheckoutRoute(page: Page): Promise<void> {
  await page.route("**/v1/billing/checkout", (route) =>
    handleCheckoutRoute(route as unknown as CheckoutRoute),
  );
}

/**
 * Types the test card into Stripe's hosted Checkout, after proving the page is a test session.
 * The address check comes first, before any field is touched. Checkout's card inputs have
 * placeholders, not labels, so each field is found by its stable id or its placeholder.
 */
export async function payWithTestCard(page: Page, email: string): Promise<void> {
  assertStripeTestCheckoutUrl(page.url());
  const card = testCardFor(new Date());
  const cardNumber = page.locator("#cardNumber").or(page.getByPlaceholder(/^Card number$/i));
  // The page renders late, so wait for the card field before looking at the others.
  await cardNumber.waitFor({ state: "visible", timeout: 60_000 });
  const emailField = page.locator("#email").or(page.getByLabel("Email", { exact: true }));
  if (await emailField.isVisible()) {
    await emailField.fill(email);
  }
  await cardNumber.fill(card.number);
  await page
    .locator("#cardExpiry")
    .or(page.getByPlaceholder(/^MM \/ YY$/i))
    .fill(card.expiry);
  await page
    .locator("#cardCvc")
    .or(page.getByPlaceholder(/^(Security code|CVC)$/i))
    .fill(card.cvc);
  const holder = page
    .locator("#billingName")
    .or(page.getByPlaceholder(/^(First and last name|Name on card)$/i));
  if (await holder.isVisible()) {
    await holder.fill(card.name);
  }
  const country = page.locator("#billingCountry");
  if (await country.isVisible()) {
    await country.selectOption("AU");
  }
  const postcode = page.locator("#billingPostalCode");
  if (await postcode.isVisible()) {
    await postcode.fill(card.postcode);
  }
  await page
    .getByTestId("hosted-payment-submit-button")
    .or(page.getByRole("button", { name: /^(Start trial|Subscribe|Pay)/i }))
    .first()
    .click();
}
