import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";

const STEP_TIMEOUT_MS = 30_000;

/**
 * Waits until the admin has a community to work in (apps/admin/src/community.tsx). The admin lists
 * the signed-in user's communities and chooses one itself: the asked-for one, else the kept or
 * stored one, else the first listed. A proof run's identities each belong to one community, so
 * nothing is typed or clicked here and the slug is never used or printed.
 *
 * Ready means the sidebar's navigation has links (it is empty while the list loads, comes back
 * empty, or fails), the "Loading your communities…" status is gone, and the "Your communities"
 * screen of the empty and error states is not showing. A community switcher means the identity
 * belongs to more than one community, which a proof run never sets up: the step stops rather than
 * guess which one the journey means.
 *
 * Journeys call this after each sign-in that needs community data, and after an accepted invitation.
 * The context is kept so callers stay unchanged.
 */
export async function setCommunity(page: Page, ctx: JourneyContext): Promise<void> {
  // Kept for the callers' sake; the slug in it is neither typed nor printed.
  void ctx;
  const readyLink = page
    .getByRole("navigation", { name: "Admin", exact: true })
    .getByRole("link")
    .first();
  const loading = page.getByRole("status").filter({ hasText: "Loading your communities…" });
  const stateScreen = page.getByRole("heading", { name: "Your communities", exact: true });
  const switcher = page.locator('[data-slot="switcher"]');

  try {
    await readyLink.waitFor({ timeout: STEP_TIMEOUT_MS });
    await loading.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
  } catch {
    if ((await stateScreen.count()) > 0) {
      throw new Error(emptyOrError());
    }
    throw new Error(
      "The admin did not choose a community in time: its communities never finished loading.",
    );
  }
  if ((await stateScreen.count()) > 0) {
    throw new Error(emptyOrError());
  }
  if ((await switcher.count()) > 0) {
    throw new Error(
      "The admin shows a community switcher: this identity belongs to more than one community, and a proof run's identities belong to one.",
    );
  }
}

function emptyOrError(): string {
  return "The admin shows its Your communities screen: this identity has no community yet, or its communities could not be loaded.";
}
