import type { Page, Response } from "@playwright/test";

import { confirmFreshSecondFactor } from "../journeys/lib/second-factor.js";
import { ONBOARDING_PATH, openGiving, paymentsState } from "../journeys/lib/giving.js";
import { isRedirect, NO_REDIRECTS } from "../journeys/lib/stripe.js";
import { startAsInvitee } from "../journeys/lib/invitee.js";
import { waitForPlan } from "../journeys/lib/plan.js";
import type { JourneyContext } from "./journey.js";
import type { OwnerGiving } from "./owner-pause.js";
import type { ProofTarget } from "./target.js";

// What the owner's pause does in the product and in the owner's own browser window. No address of
// Stripe's set-up is ever printed: every failure that could repeat one is replaced.

const STEP_MS = 30_000;

/** True when the second parish's own home answers as the app expects. */
export async function secondParishAnswers(
  target: ProofTarget,
  zone: string,
  slug: string,
): Promise<boolean> {
  const answer = await target.send({
    url: `https://${slug}.${zone}/api/mobile-app/settings`,
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (answer.status !== 200) {
    return false;
  }
  try {
    const body = JSON.parse(answer.text) as { success?: unknown; status?: unknown };
    return body.success === true || body.status === "success";
  } catch {
    return false;
  }
}

/** Stripe's own set-up host, and the only address the owner's window is opened on. */
export function isStripeConnectUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "connect.stripe.com" &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

export interface OwnerWindow {
  isOpen(): boolean;
  close(): Promise<void>;
}

export type OpenOwnerWindow = (url: string, adminOrigin: string) => Promise<OwnerWindow>;

/** The slice of a Playwright browser the owner's window needs. */
export interface VisibleBrowser {
  newPage(): Promise<Page>;
  on(event: "disconnected", listener: () => void): unknown;
  close(): Promise<void>;
}

/** A browser the owner can see, on Stripe's page. It closes once the page is back at the admin. */
export async function openOwnerWindow(
  url: string,
  adminOrigin: string,
  launch: () => Promise<VisibleBrowser>,
): Promise<OwnerWindow> {
  if (!isStripeConnectUrl(url)) {
    throw new Error("giving: the set-up address is not Stripe's");
  }
  const browser = await launch();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => (closing ??= browser.close().catch(() => undefined));
  try {
    browser.on("disconnected", () => void close());
    const page = await browser.newPage();
    page.on("close", () => void close());
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && frame.url().startsWith(`${adminOrigin}/`)) {
        void close();
      }
    });
    // Not the whole load: a slow page must not be closed in front of the owner.
    await page.goto(url, { waitUntil: "commit" });
  } catch {
    await close();
    throw new Error("giving: Stripe's set-up page did not open");
  }
  return { close, isOpen: () => closing === undefined };
}

/**
 * The giving journey's staff user, signed in by `go` because the owner cannot be: it reads Giving
 * settings, and starts Stripe's set-up for the owner to finish in a window of their own. The
 * headless page never leaves the admin.
 */
export async function ownerGiving(
  page: Page,
  ctx: JourneyContext,
  openWindow: OpenOwnerWindow,
): Promise<OwnerGiving> {
  await startAsInvitee(page, ctx);
  await waitForPlan(page, ctx, { group: "Giving", label: "Campaigns" });
  let link: unknown;
  let window: OwnerWindow | undefined;
  await page.route(`**${ONBOARDING_PATH}`, async (route) => {
    // An error thrown from a route ends the whole process, so nothing is let out of it.
    try {
      const response = await route.fetch(NO_REDIRECTS);
      if (isRedirect(response.status())) {
        await route.abort();
        return;
      }
      if (response.status() === 200) {
        link = ((await response.json()) as { url?: unknown }).url;
      }
      await route.fulfill({ response });
    } catch {
      await route.abort().catch(() => undefined);
    }
  });
  // "No content" leaves the page where it is, so Stripe's one-use link is not spent here.
  await page.route(
    (url) => url.hostname === "connect.stripe.com",
    (route) => route.fulfill({ status: 204 }),
  );
  return {
    state: () => paymentsState(page, ctx),
    isOpen: () => window?.isOpen() === true,
    async openSetUp() {
      if (window?.isOpen() === true) {
        return;
      }
      link = undefined;
      await openGiving(page, ctx, "settings");
      const answered = page.waitForResponse(
        (response: Response) =>
          response.url().endsWith(ONBOARDING_PATH) && response.status() === 200,
        { timeout: STEP_MS },
      );
      answered.catch(() => undefined);
      await page
        .getByRole("button", { name: "Set up payments", exact: true })
        .or(page.getByRole("button", { name: "Continue set-up", exact: true }))
        .first()
        .click();
      const asked = page.getByRole("heading", { name: "Confirm it's you", exact: true });
      await Promise.race([asked.waitFor({ timeout: STEP_MS }).catch(() => undefined), answered]);
      if (await asked.isVisible()) {
        await confirmFreshSecondFactor(page, ctx);
      }
      await answered;
      if (typeof link !== "string") {
        throw new Error("giving: the set-up was not started");
      }
      window = await openWindow(link, new URL(ctx.adminUrl).origin);
    },
    async end() {
      await window?.close();
    },
  };
}
