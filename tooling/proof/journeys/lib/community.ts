import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";

const STEP_TIMEOUT_MS = 30_000;

/**
 * Types the run's community slug into the sidebar's community picker and presses "Set"
 * (apps/admin/src/community.tsx). The admin keeps the slug in the tab's session storage, and a
 * sign-out clears it, so a journey sets it after each sign-in that needs community data. An
 * invitation that was just accepted has already set it, so a picker that shows it is left alone.
 * The slug is typed into the page and never printed.
 */
export async function setCommunity(page: Page, ctx: JourneyContext): Promise<void> {
  // The drawer holds a second picker while the menu is open, so the first form is the sidebar's.
  const form = page
    .locator("form")
    .filter({ has: page.getByLabel("Community", { exact: true }) })
    .first();
  const field = form.getByLabel("Community", { exact: true });
  await field.waitFor({ timeout: STEP_TIMEOUT_MS });
  if ((await field.inputValue()) === ctx.communitySlug) {
    return;
  }
  await field.fill(ctx.communitySlug);
  await form.getByRole("button", { name: "Set", exact: true }).click();
}
