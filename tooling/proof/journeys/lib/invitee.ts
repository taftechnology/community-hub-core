import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { openAdminRoot } from "../../src/screens.js";
import { setCommunity } from "./community.js";
import { acceptInvitation, openInvitation } from "./invite.js";
import {
  openSignIn,
  secondFactorWithAuthenticator,
  setUpAuthenticator,
  signInWithEmailCode,
} from "./sign-in.js";

const STEP_TIMEOUT_MS = 30_000;

/**
 * An invitee's first visit, in the order the admin enforces: open the invitation, sign in with an
 * email code, set up two-step sign-in, and only then accept (the "Accept invitation" button is on
 * the screen the admin shows once sign-in has finished).
 */
export async function startAsInvitee(page: Page, ctx: JourneyContext): Promise<void> {
  if (ctx.store.getSecret(ctx.email, "totpSecret") !== undefined) {
    // A resumed identity: it set up two-step sign-in and accepted in the run being resumed, so
    // it signs in again with an email code and its saved authenticator secret.
    await signInAsOwner(page, ctx);
    return;
  }
  await openInvitation(page, ctx);
  await signInWithEmailCode(page, ctx);
  await setUpAuthenticator(page, ctx);
  await acceptInvitation(page);
  // The admin moves to Users & Roles once the accept request has been answered. Picking the
  // community earlier makes its providers ask for access before this person is a member.
  await page.waitForURL((url) => url.pathname === "/settings/users", { timeout: STEP_TIMEOUT_MS });
  await setCommunity(page, ctx);
}

/**
 * The owner signing in again, after journey 1 set up the authenticator: email code, then an
 * authenticator code. Uses one email-code start, which the journey declares.
 */
export async function signInAsOwner(page: Page, ctx: JourneyContext): Promise<void> {
  await openAdminRoot(page, ctx.adminUrl);
  await openSignIn(page);
  await signInWithEmailCode(page, ctx);
  await secondFactorWithAuthenticator(page, ctx);
  await page
    .getByRole("button", { name: "Account", exact: true })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await setCommunity(page, ctx);
}
