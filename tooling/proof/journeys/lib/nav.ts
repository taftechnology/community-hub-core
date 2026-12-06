import type { Page } from "@playwright/test";

import { goToScreen } from "../../src/screens.js";

/**
 * Opens a screen through the nav. A screen under a group (such as "Engagement") is reached by
 * opening the group first, only if its item is not already showing.
 */
export async function openNavScreen(
  page: Page,
  group: string | undefined,
  label: string,
): Promise<void> {
  if (group !== undefined) {
    const item = page.locator("nav").getByText(label, { exact: true });
    if (!(await item.isVisible())) {
      await page.locator("nav").getByText(group, { exact: true }).click();
    }
  }
  await goToScreen(page, label);
}
