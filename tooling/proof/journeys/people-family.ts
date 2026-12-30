import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { confirmWithAuthenticator } from "./lib/sign-in.js";
import {
  emergencyContacts,
  guardianNames,
  householdLabels,
  minorBirthDate,
  minorNames,
} from "./lib/synthetic.js";

// The route the admin posts when a guardian or Community Admin presses View on a minor.
export const MINOR_VIEW_PATH = "/v1/people/minors/view";

const STEP_MS = 30_000;

export async function createHousehold(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: "Create household", exact: true }).click();
  await page.getByLabel("Household name (optional)", { exact: true }).fill(label);
  await page.getByRole("button", { name: "Save household", exact: true }).click();
  await page.getByRole("heading", { name: "Household Details" }).waitFor({ timeout: STEP_MS });
}

async function addGuardian(page: Page, tryId: string): Promise<string> {
  const { given, family } = guardianNames(tryId);
  await page.getByRole("button", { name: "Add adult", exact: true }).click();
  await page.getByRole("button", { name: "Create new adult", exact: true }).click();
  await page.getByLabel("Given name", { exact: true }).fill(given);
  await page.getByLabel("Family name", { exact: true }).fill(family);
  await page.getByRole("button", { name: "Save adult", exact: true }).click();
  await page.getByRole("heading", { name: "Household Details" }).waitFor({ timeout: STEP_MS });
  return `${given} ${family}`;
}

async function addMinor(page: Page, tryId: string, guardian: string): Promise<void> {
  const { given, family } = minorNames(tryId);
  await page.getByRole("button", { name: "Add minor", exact: true }).click();
  await page.getByLabel("Given name", { exact: true }).fill(given);
  await page.getByLabel("Family name", { exact: true }).fill(family);
  await page.getByLabel("Date of birth", { exact: true }).fill(minorBirthDate());
  await page.getByLabel("Guardian", { exact: true }).selectOption({ label: guardian });
  await page.getByRole("button", { name: "Save minor", exact: true }).click();
  await page.getByRole("heading", { name: "Household Details" }).waitFor({ timeout: STEP_MS });
}

async function addEmergencyContacts(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Show emergency contacts", exact: true }).click();
  await page.getByRole("button", { name: "Edit emergency contacts", exact: true }).click();
  const contacts = emergencyContacts();
  for (const [index, contact] of contacts.entries()) {
    const number = index + 1;
    await page.getByRole("button", { name: "Add contact", exact: true }).click();
    await page.getByLabel(`Contact ${String(number)} name`, { exact: true }).fill(contact.name);
    await page
      .getByLabel(`Contact ${String(number)} relationship`, { exact: true })
      .selectOption({ label: contact.relationship });
    await page.getByLabel(`Contact ${String(number)} phone`, { exact: true }).fill(contact.phone);
  }
  await page.getByRole("button", { name: "Save emergency contacts", exact: true }).click();
  await page
    .getByRole("button", { name: "Edit emergency contacts", exact: true })
    .waitFor({ timeout: STEP_MS });
}

/** The minor's field is hidden. View asks for a fresh authenticator code, then shows the value. */
async function viewMinorField(page: Page, ctx: JourneyContext): Promise<void> {
  await page.getByRole("button", { name: /^View date of birth for /, exact: false }).click();
  // A run that has just signed in with its authenticator (a resume) is already fresh, and the
  // admin shows the value at once. Only a run that is not fresh gets the confirmation first.
  const confirm = page.getByRole("heading", { name: "Confirm it's you" });
  const shown = page.getByRole("button", { name: /^Hide date of birth for /, exact: false });
  await confirm.or(shown).first().waitFor({ timeout: STEP_MS });
  if (await confirm.isVisible()) {
    await confirmWithAuthenticator(page, ctx);
  }
  await shown.waitFor({ timeout: STEP_MS });
}

/**
 * The Delete family button refuses a family that has a child in it (family-status.tsx), so the
 * hide-and-restore step uses a second, empty household.
 */
async function hideAndRestoreFamily(page: Page, label: string): Promise<void> {
  await createHousehold(page, label);
  await page.getByRole("button", { name: "Delete family", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete family", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Create household", exact: true })
    .waitFor({ timeout: STEP_MS });
  await page.getByLabel("Status", { exact: true }).selectOption({ label: "Deleted" });
  const restore = page.getByRole("button", { name: `Restore ${label}`, exact: true });
  await restore.waitFor({ timeout: STEP_MS });
  await restore.click();
  await restore.waitFor({ state: "detached", timeout: STEP_MS });
  await page.getByLabel("Status", { exact: true }).selectOption({ label: "Active" });
  // A resume runs this journey a second time in the same run, so two households may share the
  // label by now. Either one is the restored family.
  await page
    .getByRole("button", { name: `View ${label}`, exact: true })
    .first()
    .waitFor({ timeout: STEP_MS });
}

/**
 * Journey 12: Family Records. A family with one adult guardian and one minor, two emergency
 * contacts, the minor's field View with a fresh second factor, then hide and restore a family.
 * The user is a Community Admin, because only a guardian or the Community Admin may view a
 * minor's details (ADR 0017).
 */
export const peopleFamily: Journey = {
  name: "people-family",
  order: 12,
  needs: "billing-checkout",
  identity: "family",
  role: "community_admin",
  emailCodeBudget: 1,
  // View first asks the API for the minor's field with no fresh second factor, and the API
  // answers 403 fresh_required. That is the product asking for the confirmation, not a failure.
  allow: {
    console: [{ path: MINOR_VIEW_PATH, status: 403 }],
    requests: [{ path: MINOR_VIEW_PATH, status: 403, method: "POST" }],
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const labels = householdLabels(ctx.tryId);
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { label: "Family Records" });
    await openNavScreen(page, undefined, "Family Records");
    await page.getByRole("heading", { name: "Family Records" }).waitFor({ timeout: STEP_MS });

    await createHousehold(page, labels.main);
    const guardian = await addGuardian(page, ctx.tryId);
    await addMinor(page, ctx.tryId, guardian);
    await addEmergencyContacts(page);
    await ctx.checkScreens(page);

    await viewMinorField(page, ctx);
    await ctx.checkScreens(page);

    await page.getByRole("button", { name: "Back to list", exact: true }).click();
    await page
      .getByRole("button", { name: "Create household", exact: true })
      .waitFor({ timeout: STEP_MS });
    await hideAndRestoreFamily(page, labels.spare);
    await ctx.checkScreens(page);
  },
};
