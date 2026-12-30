import type { Page } from "@playwright/test";

import type { Journey } from "../src/journey.js";
import { greeting, openDashboardOfParish } from "./lib/community.js";
import { signInAsOwner } from "./lib/invitee.js";
import { expectMenuWithoutModules } from "./lib/menu.js";
import { openSettingsScreen } from "./lib/sign-in.js";

const STEP_MS = 30_000;
const BANNER = "Read-only until billing is settled";
export const CHOOSE_A_PLAN = "Choose a plan to start using Community Hub";

/** The panel an owner with no plan sees, and the way it gives to choose one. */
async function followChooseAPlan(page: Page): Promise<void> {
  await page.getByText(CHOOSE_A_PLAN, { exact: true }).waitFor({ timeout: STEP_MS });
  await page.getByRole("link", { name: "Choose a plan", exact: true }).click();
  await page.getByRole("heading", { name: "Billing" }).waitFor({ timeout: STEP_MS });
  // Where a plan can be started.
  await page
    .getByRole("button", { name: "Start subscription", exact: true })
    .first()
    .waitFor({ timeout: STEP_MS });
}

/**
 * Journey 4. A self-serve community with no subscription has no plan and is read-only: the
 * Dashboard greets with the parish's name and says to choose a plan, the menu lists no module,
 * General Settings shows the billing state, and Users & Roles says it is read-only and shows no
 * write control. It runs as the owner, who holds the billing permissions and set up two-step sign-in in journey 1, because
 * inviting and accepting are writes, which such a community refuses. The invitations were sent and
 * taken before the runner's self-serve step. It changes nothing.
 */
export const billingReadonly: Journey = {
  name: "billing-readonly",
  order: 5,
  identity: "owner-readonly",
  role: "owner",
  needsSelfServe: true,
  // One more sign-in for the owner.
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await signInAsOwner(page, ctx);
    const parish = await openDashboardOfParish(page, ctx);
    await page.getByText(greeting(parish), { exact: true }).waitFor({ timeout: STEP_MS });
    await page.getByText(CHOOSE_A_PLAN, { exact: true }).waitFor({ timeout: STEP_MS });
    await expectMenuWithoutModules(page);
    await ctx.checkScreens(page);

    await followChooseAPlan(page);
    await page.getByText("State", { exact: true }).first().waitFor({ timeout: STEP_MS });
    await page
      .getByText(/No active subscription|Read-only/)
      .first()
      .waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);

    await openSettingsScreen(page, "Users & Roles");
    await page.getByText(BANNER, { exact: true }).waitFor({ timeout: STEP_MS });
    if ((await page.getByRole("button", { name: "Send invitation", exact: true }).count()) > 0) {
      throw new Error("a write control is showing on Users & Roles while read-only");
    }
    await ctx.checkScreens(page);
  },
};
