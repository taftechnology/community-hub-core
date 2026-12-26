import type { Page } from "@playwright/test";

import { registerSecretValue } from "../../src/filter.js";
import type { JourneyContext } from "../../src/journey.js";
import { createWatch } from "../../src/screens.js";
import { newTargetContext } from "../../src/target.js";

// The two public pages a link in an email opens, used as a recipient would: in a browser of their
// own with no sign-in. The link is a secret. It is never part of an error: whatever the browser
// says about it is replaced with fixed words.

const STEP_MS = 30_000;

export interface EmailedPage {
  path: string;
  heading: string;
  button: string;
  done: string;
}

/** `apps/api/src/unsubscribe-page.ts`. */
export const UNSUBSCRIBE: EmailedPage = {
  path: "/v1/public/unsubscribe",
  heading: "Unsubscribe from emails",
  button: "Unsubscribe",
  done: "You're unsubscribed",
};

/** `apps/api/src/newsletter-page.ts`. */
export const CONFIRM: EmailedPage = {
  path: "/v1/public/newsletter/confirm",
  heading: "Confirm your email",
  button: "Confirm",
  done: "You're confirmed",
};

/** Throws, without quoting it, unless the link is this run's API's own page with a token. */
function assertEmailedLink(ctx: JourneyContext, link: string, path: string): void {
  let url: URL | undefined;
  try {
    url = new URL(link);
  } catch {
    url = undefined;
  }
  const token = url?.searchParams.get("t") ?? "";
  registerSecretValue(token);
  if (
    url === undefined ||
    url.origin !== ctx.target.apiOrigin(ctx.zone) ||
    url.pathname !== path ||
    token === ""
  ) {
    throw new Error("the link in the email is not this API's page");
  }
}

/** Opens the link, presses its one button and waits for the page to say it is done. */
export async function useEmailedLink(
  admin: Page,
  ctx: JourneyContext,
  link: string,
  emailed: EmailedPage,
): Promise<void> {
  registerSecretValue(link);
  assertEmailedLink(ctx, link, emailed.path);
  const browser = admin.context().browser();
  if (browser === null) {
    throw new Error("no browser to open a recipient's page in");
  }
  const context = await newTargetContext(ctx.target, browser, "light");
  try {
    const page = await context.newPage();
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(page);
    const heading = (name: string) => page.getByRole("heading", { name, exact: true });
    try {
      await page.goto(link);
      await heading(emailed.heading).waitFor({ timeout: STEP_MS });
      await ctx.checkScreens(page);
      await page.getByRole("button", { name: emailed.button, exact: true }).click();
      await heading(emailed.done).waitFor({ timeout: STEP_MS });
      await ctx.checkScreens(page);
    } catch {
      throw new Error(`the page "${emailed.heading}" did not work from its emailed link`);
    }
    const { console, requests } = watch.counts();
    ctx.checks.recipientConsole = (ctx.checks.recipientConsole ?? 0) + console;
    ctx.checks.recipientRequests = (ctx.checks.recipientRequests ?? 0) + requests;
  } finally {
    await context.close();
  }
}
