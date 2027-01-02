import type { Page } from "@playwright/test";

// What the admin's menu lists. An organisation with no plan is listed no module at all, and
// neither Module Toggles nor the Mobile app page, which would have nothing on them.

const STEP_MS = 30_000;

/** Every module the menu can list, as the top of the menu names it. */
export const MENU_MODULES = [
  "Enquiries",
  "Engagement",
  "Contacts & Members",
  "Family Records",
  "Membership",
  "Records",
  "Certifications",
  "Volunteers",
  "Forms",
  "Communication",
  "Giving",
  "E-commerce",
] as const;

/** The settings screens that go with the modules. */
const PLAN_SETTINGS = ["Module Toggles", "Mobile app"] as const;

function entry(page: Page, label: string) {
  return page.locator("nav").getByText(label, { exact: true });
}

/** Opens the Settings group, and waits for an item every owner has, so that absence means something. */
async function openSettingsGroup(page: Page): Promise<void> {
  const always = entry(page, "Users & Roles");
  if (!(await always.isVisible())) {
    await entry(page, "Settings").click();
  }
  await always.waitFor({ timeout: STEP_MS });
}

/** Call once the page shows that there is no plan: before that the menu is only still loading. */
export async function expectMenuWithoutModules(page: Page): Promise<void> {
  await openSettingsGroup(page);
  for (const label of [...MENU_MODULES, ...PLAN_SETTINGS]) {
    if ((await entry(page, label).count()) > 0) {
      throw new Error(`the menu lists ${label} with no plan`);
    }
  }
}

/**
 * The entries a plan brings back to an owner: modules listed by permission alone, one that the
 * plan has to hold, and the two settings screens.
 */
export async function expectMenuWithModules(page: Page): Promise<void> {
  for (const label of ["Enquiries", "Forms", "Records", "Contacts & Members"]) {
    await entry(page, label).first().waitFor({ timeout: STEP_MS });
  }
  await openSettingsGroup(page);
  for (const label of PLAN_SETTINGS) {
    await entry(page, label).waitFor({ timeout: STEP_MS });
  }
}
