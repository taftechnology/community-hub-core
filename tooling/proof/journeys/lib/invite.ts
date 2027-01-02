import type { Page } from "@playwright/test";

import { readMessage } from "../../src/inbox.js";
import type { InviteeRole, JourneyContext } from "../../src/journey.js";
import { openAdmin } from "../../src/screens.js";
import { openSettingsScreen } from "./sign-in.js";

const ACCEPT_TIMEOUT_MS = 30_000;

const ROLE_LABELS = {
  staff: "Staff",
  community_admin: "Community Admin",
  org_admin: "Organisation Admin",
} as const;

/** The code as the admin shows it: four groups of four base32 characters. */
const SHOWN_CODE = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;

/**
 * Reads the invitation code from the dialog that a sent invitation opens, keeps it in the store,
 * and closes the dialog. Call it before anything else on the page: the page behind the dialog is
 * hidden from the accessibility tree while it is open.
 */
export async function keepInvitationCode(
  page: Page,
  ctx: JourneyContext,
  address: string,
): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Invitation code", exact: true });
  const shown = dialog.getByRole("group", { name: "Invitation code", exact: true });
  await shown.waitFor({ timeout: 30_000 });
  const code = (await shown.innerText()).trim();
  if (!SHOWN_CODE.test(code)) {
    throw new Error("the invitation dialog showed no code");
  }
  ctx.store.setSecret(address, "inviteCode", code);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
}

/**
 * The owner invites one staff user for each selected later journey, then reads each invitation
 * from the inbox into the store. Its code is read from the dialog. Links and codes are never printed.
 */
export async function inviteUsers(page: Page, ctx: JourneyContext): Promise<void> {
  if (ctx.invitees.length === 0) {
    return;
  }
  await openSettingsScreen(page, "Users & Roles");
  for (const invitee of ctx.invitees) {
    await inviteUser(page, ctx, invitee);
  }
}

/** One invitation from Users & Roles, which must be open: its code and link go into the store. */
export async function inviteUser(
  page: Page,
  ctx: JourneyContext,
  invitee: { email: string; role: InviteeRole },
): Promise<void> {
  // The Users & Roles screen has a second "Role" field (the grant panel), so every control is
  // scoped to the "Invite user" panel.
  const panel = page.locator("#invite-user");
  await panel.getByLabel("Email", { exact: true }).fill(invitee.email);
  await panel
    .getByLabel("Role", { exact: true })
    .selectOption({ label: ROLE_LABELS[invitee.role] });
  await panel.getByRole("button", { name: "Send invitation", exact: true }).click();
  await keepInvitationCode(page, ctx, invitee.email);
  await page
    .getByRole("status")
    .filter({ hasText: `Invitation sent to ${invitee.email}` })
    .waitFor({ timeout: 30_000 });
  const fragment = await readMessage(ctx.inbox, { recipient: invitee.email, kind: "invitation" });
  ctx.store.setSecret(invitee.email, "inviteLink", fragment);
}

/** Only the product's own `#invite=<token>` shape is ever set in the page. */
export function isInviteFragment(value: string): boolean {
  return /^#invite=[A-Za-z0-9._~-]+$/.test(value);
}

/**
 * Opens the admin at its root with the invitation fragment, in one navigation. A reload after
 * setting the fragment landed milliseconds after the app started its dynamic import of the shell
 * and aborted that request. The app reads the fragment on load and removes it from the address
 * bar itself. Call it on a fresh page: from the root with no fragment, a fragment-only navigation
 * would not load the app again.
 */
export async function openInvitation(page: Page, ctx: JourneyContext): Promise<void> {
  const fragment = ctx.store.getSecret(ctx.email, "inviteLink");
  if (fragment === undefined || !isInviteFragment(fragment)) {
    throw new Error("this identity has no usable invitation");
  }
  await openAdmin(page, ctx.adminUrl, "/", fragment);
}

/** The code that came with this identity's invitation. The message holds no address or code. */
export function invitationCode(ctx: JourneyContext): string {
  const code = ctx.store.getSecret(ctx.email, "inviteCode");
  if (code === undefined) {
    throw new Error("this identity has no invitation code");
  }
  return code;
}

/**
 * Accepts, and waits for the answer. On success the link and the code are spent and dropped.
 *
 * `resumed` says this identity's set-up comes from the run being resumed. That run may have stopped
 * after the invitation was accepted and before the link was dropped, and the answer is then 404.
 * Answers true in that case: the invitation had been accepted before.
 */
export async function acceptInvitation(
  page: Page,
  ctx: JourneyContext,
  resumed = false,
): Promise<boolean> {
  const code = invitationCode(ctx);
  await page.getByLabel("Invitation code", { exact: true }).fill(code);
  const answered = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/v1/invitations/accept" &&
      response.request().method() === "POST",
    { timeout: ACCEPT_TIMEOUT_MS },
  );
  // Awaited below: a click that fails must not leave an unhandled rejection.
  answered.catch(() => undefined);
  await page.getByRole("button", { name: "Accept invitation", exact: true }).click();
  const response = await answered;
  const acceptedBefore = resumed && response.status() === 404;
  if (!response.ok() && !acceptedBefore) {
    throw new Error(`the accept request answered ${String(response.status())}`);
  }
  ctx.store.forgetSecret(ctx.email, "inviteLink");
  ctx.store.forgetSecret(ctx.email, "inviteCode");
  return acceptedBefore;
}
