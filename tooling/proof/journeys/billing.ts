import type { Page } from "@playwright/test";

import type { Journey } from "../src/journey.js";
import { signInAsOwner } from "./lib/invitee.js";
import { openSettingsScreen } from "./lib/sign-in.js";

const STEP_MS = 30_000;
const BANNER = "Read-only until billing is settled";

async function openBilling(page: Page): Promise<void> {
  await openSettingsScreen(page, "General Settings");
  await page.getByRole("heading", { name: "Billing" }).waitFor({ timeout: STEP_MS });
}

/**
 * Journey 4: General Settings shows the community's billing state. It runs as the owner, who holds
 * the billing permissions and who signed in and set up two-step sign-in in journey 1. It changes
 * nothing. The run's organisation is self-serve by now (the runner waits for that), so the state
 * is "No active subscription".
 */
export const billing: Journey = {
  name: "billing",
  order: 4,
  identity: "owner-billing",
  role: "owner",
  needsSelfServe: true,
  // One more sign-in for the owner.
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await signInAsOwner(page, ctx);
    await openBilling(page);
    // A community with no billing account is on invoice, and the screen then shows only
    // "Billing is handled by invoice." with no State row. Any other state shows the row.
    await page
      .getByText("State", { exact: true })
      .or(page.getByText("Billing is handled by invoice.", { exact: true }))
      .first()
      .waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);
  },
};

/**
 * Journey 5. A self-serve community with no subscription is read-only: Users & Roles and Module
 * Toggles say so and show no write control. Inviting and accepting are writes, which such a
 * community refuses, so this uses the owner, and the invitations were sent and taken before the
 * run's organisation was made self-serve.
 */
export const billingReadonly: Journey = {
  name: "billing-readonly",
  order: 5,
  identity: "owner-readonly",
  role: "owner",
  needsSelfServe: true,
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await signInAsOwner(page, ctx);
    await openBilling(page);
    await page
      .getByText(/No active subscription|Read-only/)
      .first()
      .waitFor({ timeout: STEP_MS });

    await openSettingsScreen(page, "Users & Roles");
    await page.getByText(BANNER, { exact: true }).waitFor({ timeout: STEP_MS });
    if ((await page.getByRole("button", { name: "Send invitation", exact: true }).count()) > 0) {
      throw new Error("a write control is showing on Users & Roles while read-only");
    }
    await ctx.checkScreens(page);

    await openSettingsScreen(page, "Module Toggles");
    await page.getByText(BANNER, { exact: true }).waitFor({ timeout: STEP_MS });
    if ((await page.getByRole("switch").count()) > 0) {
      throw new Error("a write control is showing on Module Toggles while read-only");
    }
    await ctx.checkScreens(page);
  },
};
