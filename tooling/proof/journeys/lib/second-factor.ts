import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";

const STEP_TIMEOUT_MS = 30_000;

// The admin's "Confirm it's you" panel on a signed-in screen (apps/admin/src/fresh-check.tsx),
// which a child's View, a role change and a refund put up. `ctx.totp` remembers the last step used
// by each identity, sign-in included, and waits for the next one: a code is never sent twice.

/**
 * Answers the panel with an authenticator code and waits for it to close. The code is the
 * journey's own, unless `address` names another identity, such as the owner in a second context.
 */
export async function confirmFreshSecondFactor(
  page: Page,
  ctx: JourneyContext,
  address: string = ctx.email,
): Promise<void> {
  const secret = ctx.store.getSecret(address, "totpSecret");
  if (secret === undefined) {
    throw new Error("no authenticator secret for this identity");
  }
  const heading = page.getByRole("heading", { name: "Confirm it's you", exact: true });
  await heading.waitFor({ timeout: STEP_TIMEOUT_MS });
  // The field appears once the panel knows which ways this person can confirm.
  const field = page.getByLabel("Authenticator code", { exact: true });
  await field.waitFor({ timeout: STEP_TIMEOUT_MS });
  await field.fill(await ctx.totp.next(address, secret));
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await heading.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
}
