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

/** How every answer the harness reads for the page is fetched: a redirect is never followed. */
export const NO_REDIRECTS = { maxRedirects: 0 } as const;

/** A redirect handed to the page would be followed by the browser, past every check. */
export function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The part of Playwright's `Route` this uses, so a test can give it a fake. */
export interface CheckoutRoute {
  fetch(options: typeof NO_REDIRECTS): Promise<{ status(): number; json(): Promise<unknown> }>;
  fulfill(options: { response: unknown }): Promise<void>;
  abort(): Promise<void>;
}

/**
 * Lets the checkout answer through only if its address is a test-mode session. Otherwise the
 * request is aborted, so the admin never redirects to a live session. A refusal (503, 409 and the
 * like) carries no address and passes through for the screen to show.
 */
export async function handleCheckoutRoute(route: CheckoutRoute): Promise<void> {
  let response;
  try {
    // Nothing is let out of a route: an error thrown here would end the whole process.
    response = await route.fetch(NO_REDIRECTS);
  } catch {
    await route.abort();
    return;
  }
  if (isRedirect(response.status())) {
    await route.abort();
    return;
  }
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

/** Stripe now renders the whole hosted form inside one embedded frame. */
const FORM_FRAME = 'iframe[title="Secure embedded form frame"]';

/** The submit button's whole name. Anchored, so "Pay securely with Link" never matches. */
export const SUBMIT_BUTTON_NAME = /^(Start trial|Subscribe|Pay)$/;

/**
 * Where Checkout's form is: in its embedded frame, or on the page for the older layout. The page
 * renders late, so it waits for the frame (or the card field itself) before anything else.
 */
async function checkoutForm(page: Page) {
  const frame = page.locator(FORM_FRAME);
  await frame
    .or(page.locator('input[autocomplete="cc-number"]'))
    .first()
    .waitFor({ state: "visible", timeout: 60_000 });
  return (await frame.count()) > 0 ? page.frameLocator(FORM_FRAME) : page;
}

/** The product name the console and the seed give the one-time setup fee. */
const SETUP_FEE_NAME = "Setup fee";

/**
 * Fails unless the test Checkout shows the setup fee as one line. Reads only; types nothing. The
 * order summary may be beside the form's frame or inside it, so both are counted.
 */
export async function assertStripeSetupFee(page: Page): Promise<void> {
  assertStripeTestCheckoutUrl(page.url());
  const form = await checkoutForm(page);
  const scopes = form === page ? [page] : [page, form];
  const lines = scopes.map((scope) =>
    scope.getByText(SETUP_FEE_NAME, { exact: true }).filter({ visible: true }),
  );
  // A fee that never shows leaves a count of none to the check below, which names it.
  await Promise.any(lines.map((line) => line.first().waitFor({ timeout: 30_000 }))).catch(
    () => undefined,
  );
  let count = 0;
  for (const line of lines) {
    count += await line.count();
  }
  if (count !== 1) {
    throw new Error("the sign-up does not carry the setup fee once");
  }
}

/**
 * Types the test card into Stripe's hosted Checkout, after proving the page is a test session.
 * The address check comes first, before any field is touched. Stripe renders the form in an
 * embedded frame, so the fields are looked up there, or on the page for the older layout, and are
 * found by their autocomplete attributes.
 */
export async function payWithTestCard(page: Page, email: string): Promise<void> {
  assertStripeTestCheckoutUrl(page.url());
  const card = testCardFor(new Date());
  const scope = await checkoutForm(page);
  const number = scope.locator('input[autocomplete="cc-number"]');
  await number.waitFor({ state: "visible", timeout: 60_000 });
  const emailField = scope.locator('input[autocomplete="email"]');
  if (await emailField.isVisible()) {
    await emailField.fill(email);
  }
  await number.fill(card.number);
  await scope.locator('input[autocomplete="cc-exp"]').fill(card.expiry);
  await scope.locator('input[autocomplete="cc-csc"]').fill(card.cvc);
  const holder = scope.locator('input[autocomplete="cc-name"]');
  if (await holder.isVisible()) {
    await holder.fill(card.name);
  }
  const country = scope.locator('select[autocomplete~="country"]');
  if (await country.isVisible()) {
    await country.selectOption("AU");
  }
  const postcode = scope.locator('input[autocomplete~="postal-code"]');
  if (await postcode.isVisible()) {
    await postcode.fill(card.postcode);
  }
  // Chosen by priority, not by page order: Stripe's Link button comes before the form's own submit.
  let submit = scope.getByRole("button", { name: SUBMIT_BUTTON_NAME });
  for (const id of ["payment-form-submit-button", "hosted-payment-submit-button"]) {
    const byId = scope.getByTestId(id);
    if ((await byId.count()) > 0) {
      submit = byId;
      break;
    }
  }
  await submit.first().click();
}
