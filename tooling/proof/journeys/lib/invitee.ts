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

/**
 * An invitee's first visit, in the order the admin enforces: open the invitation, sign in with an
 * email code, set up two-step sign-in, and only then accept (the "Accept invitation" button is on
 * the screen the admin shows once sign-in has finished).
 */
export async function startAsInvitee(page: Page, ctx: JourneyContext): Promise<void> {
  await openInvitation(page, ctx);
  await signInWithEmailCode(page, ctx);
  await setUpAuthenticator(page, ctx);
  await acceptInvitation(page);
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
  await page.getByRole("button", { name: "Account", exact: true }).waitFor({ timeout: 30_000 });
  await setCommunity(page, ctx);
}
