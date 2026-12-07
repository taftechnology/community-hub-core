import type { Page } from "@playwright/test";

import { readMessage } from "../../src/inbox.js";
import type { JourneyContext } from "../../src/journey.js";
import { openAdminRoot } from "../../src/screens.js";
import { openSettingsScreen } from "./sign-in.js";

const ROLE_LABELS = { staff: "Staff", community_admin: "Community Admin" } as const;

/**
 * The owner invites one staff user for each selected later journey, then reads each invitation
 * from the inbox into the store. The links stay in memory and are never printed.
 */
export async function inviteUsers(page: Page, ctx: JourneyContext): Promise<void> {
  if (ctx.invitees.length === 0) {
    return;
  }
  await openSettingsScreen(page, "Users & Roles");
  for (const invitee of ctx.invitees) {
    // The Users & Roles screen has a second "Role" field (the grant panel), so every control is
    // scoped to the "Invite user" panel.
    const panel = page.locator("#invite-user");
    await panel.getByLabel("Email", { exact: true }).fill(invitee.email);
    await panel
      .getByLabel("Role", { exact: true })
      .selectOption({ label: ROLE_LABELS[invitee.role] });
    await panel.getByRole("button", { name: "Send invitation", exact: true }).click();
    await page
      .getByRole("status")
      .filter({ hasText: `Invitation sent to ${invitee.email}` })
      .waitFor({ timeout: 30_000 });
    const fragment = await readMessage(ctx.inbox, { recipient: invitee.email, kind: "invitation" });
    ctx.store.setSecret(invitee.email, "inviteLink", fragment);
  }
}

/** Only the product's own `#invite=<token>` shape is ever set in the page. */
export function isInviteFragment(value: string): boolean {
  return /^#invite=[A-Za-z0-9._~-]+$/.test(value);
}

/**
 * Opens the admin at its root and sets the invitation fragment in the page, then reloads so the
 * admin reads it. The root path is the only one that survives a reload. The reload is a separate
 * Playwright call, so the page has finished loading again before the next step starts.
 */
export async function openInvitation(page: Page, ctx: JourneyContext): Promise<void> {
  const fragment = ctx.store.getSecret(ctx.email, "inviteLink");
  if (fragment === undefined || !isInviteFragment(fragment)) {
    throw new Error("this identity has no usable invitation");
  }
  await openAdminRoot(page, ctx.adminUrl);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, fragment);
  await page.reload({ waitUntil: "domcontentloaded" });
}

export async function acceptInvitation(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Accept invitation", exact: true }).click();
}
