import type { Page } from "@playwright/test";

import type { Journey } from "../src/journey.js";
import { openAdmin } from "../src/screens.js";
import { setCommunity } from "./lib/community.js";
import { contactHistory } from "./lib/contact-history.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { contactNames } from "./lib/synthetic.js";

const STEP_MS = 30_000;

async function search(page: Page, term: string): Promise<void> {
  await page.getByLabel("Search contacts", { exact: true }).fill(term);
  await page.getByRole("button", { name: "Search", exact: true }).click();
}

async function chooseStatus(page: Page, label: string): Promise<void> {
  await page.getByLabel("Status", { exact: true }).selectOption({ label });
}

/**
 * Journey 11: All Contacts. Add an adult, delete, see it under Deleted, restore. Then a second adult
 * whose contact screen shows the family they are in, the form they sent and their newsletter
 * sign-up (`lib/contact-history.ts`).
 */
export const peopleContacts: Journey = {
  name: "people-contacts",
  order: 11,
  needs: "billing-checkout",
  identity: "contacts",
  role: "community_admin",
  // Accept: one sign-in.
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const { given, family } = contactNames(ctx.tryId);
    const full = `${given} ${family}`;
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Contacts & Members", label: "All Contacts" });
    await openNavScreen(page, "Contacts & Members", "All Contacts");
    await page.getByRole("heading", { name: "All Contacts" }).waitFor({ timeout: STEP_MS });

    await page.getByRole("button", { name: "Add contact", exact: true }).click();
    await page.getByLabel("Given name", { exact: true }).fill(given);
    await page.getByLabel("Family name", { exact: true }).fill(family);
    await page.getByRole("button", { name: "Save contact", exact: true }).click();
    await search(page, family);
    await page
      .getByRole("button", { name: `View ${full}`, exact: true })
      .waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);

    await page.getByRole("button", { name: `Delete ${full}`, exact: true }).click();
    const confirmDelete = page.getByRole("button", { name: "Delete contact", exact: true });
    await confirmDelete.click();
    // The dialog is modal, so while it is open the list is hidden from the page's roles and "View"
    // looks gone before the delete has answered. The dialog closes when the delete answers 200, and
    // the screen then reloads the list. Wait for that reload to say nothing matches, so the Deleted
    // list is asked for after the delete, and no earlier reload can overwrite it.
    await confirmDelete.waitFor({ state: "detached", timeout: STEP_MS });
    await page.getByText("No contacts match", { exact: true }).waitFor({ timeout: STEP_MS });

    await chooseStatus(page, "Deleted");
    await search(page, family);
    const restore = page.getByRole("button", { name: `Restore ${full}`, exact: true });
    await restore.waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);
    // The restore, and the summary the screen asks for after it, can still be in flight when the
    // last row shows. Hold them so the direct load below does not abort them.
    const answered = Promise.all(
      ["/v1/people/restore", "/v1/people/summary"].map((path) =>
        page.waitForResponse((response) => new URL(response.url()).pathname === path, {
          timeout: STEP_MS,
        }),
      ),
    );
    // If the click or the wait below throws, `answered` may reject before it is awaited. This copy
    // handles that rejection so it is never unhandled; the `await answered` below still throws.
    void answered.catch(() => undefined);
    await restore.click();
    await restore.waitFor({ state: "detached", timeout: STEP_MS });

    await chooseStatus(page, "All statuses");
    await search(page, family);
    await page
      .getByRole("button", { name: `View ${full}`, exact: true })
      .waitFor({ timeout: STEP_MS });

    // A page path loads the app, on every target: the local static server and the hosted
    // distribution both rewrite it to index.html. Open the screen directly: a reload keeps the
    // session, and the page must load clean.
    await answered;
    await openAdmin(page, ctx.adminUrl, "/contacts");
    await setCommunity(page, ctx);
    await page.getByRole("heading", { name: "All Contacts" }).waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);

    await contactHistory(page, ctx);
  },
};
