import type { Journey } from "../src/journey.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { massTimesText } from "./lib/synthetic.js";

const STEP_MS = 30_000;

/** Journey 11: Mass Times. Edit and save, go away and back through the nav, see the saved text. */
export const engagementMassTimes: Journey = {
  name: "engagement-mass-times",
  order: 11,
  needs: "billing-checkout",
  identity: "masstimes",
  role: "community_admin",
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const text = massTimesText(ctx.runId);
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Engagement", label: "Mass Times" });
    await openNavScreen(page, "Engagement", "Mass Times");
    await page.getByRole("heading", { name: "Mass Times" }).waitFor({ timeout: STEP_MS });

    // The schedule editor is a contenteditable with this label. The sidebar's Community picker is
    // a plain textbox that comes earlier on the page, so an unnamed textbox would pick that.
    // It is read-only while the screen says "Loading..." and while the plan and community settle,
    // and a fill on it then fails. So wait for the message to go, and for the editor to be
    // contenteditable.
    await page
      .getByText("Loading...", { exact: true })
      .waitFor({ state: "detached", timeout: STEP_MS });
    const editor = page
      .getByRole("textbox", { name: "Schedule Content", exact: true })
      .and(page.locator('[contenteditable="true"]'));
    await editor.waitFor({ timeout: STEP_MS });
    await editor.fill(text);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved" }).waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);

    await openNavScreen(page, undefined, "Dashboard");
    await openNavScreen(page, "Engagement", "Mass Times");
    await page.getByText(text, { exact: false }).waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);
  },
};
