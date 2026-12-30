import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { openAdmin } from "../../src/screens.js";
import { setCommunity } from "./community.js";
import { acceptInvitation, invitationCode, openInvitation } from "./invite.js";
import {
  openSettingsScreen,
  openSignIn,
  secondFactorWithAuthenticator,
  setUpAuthenticator,
  signInWithEmailCode,
} from "./sign-in.js";

const STEP_TIMEOUT_MS = 30_000;

// What Users & Roles asks for when it opens (apps/admin/src/users-roles.tsx, invitations.tsx). Both
// invitee roles may view users and roles, so all three are asked for.
const USERS_SCREEN_CALLS = [
  "/v1/access/grants/list",
  "/v1/access/users/list",
  "/v1/access/invitations/list",
];

/** Call before the step that opens Users & Roles; the returned step waits for its answers. */
function watchUsersScreen(page: Page): () => Promise<void> {
  const answered = Promise.all(
    USERS_SCREEN_CALLS.map((path) =>
      page.waitForResponse((response) => new URL(response.url()).pathname === path, {
        timeout: STEP_TIMEOUT_MS,
      }),
    ),
  );
  // Awaited later: a step that fails in between must not leave an unhandled rejection.
  answered.catch(() => undefined);
  return async () => {
    await answered;
  };
}

/**
 * True when the signed-in admin asks this person to set up a second step, which a saved
 * authenticator secret that was never confirmed leads to.
 */
async function asksForSetUp(page: Page): Promise<boolean> {
  const setUp = page.getByRole("heading", { name: "Set up two-step sign-in", exact: true });
  await page
    .getByRole("heading", { name: "Confirm it's you", exact: true })
    .or(setUp)
    .first()
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  return (await setUp.count()) > 0;
}

/**
 * An invitee's first visit, in the order the admin enforces: open the invitation, sign in with an
 * email code, set up two-step sign-in, and only then accept with the invitation code (the "Accept
 * invitation" button is on the screen the admin shows once sign-in has finished).
 *
 * An identity with an authenticator secret was here before: a resumed run, or an earlier journey
 * that shares this staff user. With a saved link it does the same with the authenticator in place
 * of the set-up, unless that journey stopped before the authenticator was confirmed, and may find
 * it had already accepted. With none it only signs in.
 *
 * `usersLoaded` is for a journey that signs out next: it ends on Users & Roles with that screen's
 * lists answered, so signing out does not refuse or abort one.
 */
export async function startAsInvitee(
  page: Page,
  ctx: JourneyContext,
  options: {
    usersLoaded?: boolean;
    /**
     * Runs on the accept screen before the code is accepted. Answers true if it found the
     * invitation already accepted, by the run being resumed.
     */
    beforeAccept?: (resumed: boolean) => Promise<boolean>;
  } = {},
): Promise<void> {
  const setUp = ctx.store.getSecret(ctx.email, "totpSecret") !== undefined;
  if (setUp && ctx.store.getSecret(ctx.email, "inviteLink") === undefined) {
    // It set up two-step sign-in and accepted in the run being resumed, so it signs in again
    // with an email code and its saved authenticator secret.
    await signInAsOwner(page, ctx);
    if (options.usersLoaded === true) {
      const loaded = watchUsersScreen(page);
      await openSettingsScreen(page, "Users & Roles");
      await loaded();
    }
    return;
  }
  // Checked first, so a missing code does not spend an email code.
  invitationCode(ctx);
  await openInvitation(page, ctx);
  await signInWithEmailCode(page, ctx);
  if (setUp && !(await asksForSetUp(page))) {
    await secondFactorWithAuthenticator(page, ctx);
  } else {
    await setUpAuthenticator(page, ctx);
  }
  const loaded = options.usersLoaded === true ? watchUsersScreen(page) : undefined;
  let acceptedBefore = (await options.beforeAccept?.(setUp)) === true;
  if (acceptedBefore) {
    ctx.store.forgetSecret(ctx.email, "inviteLink");
    ctx.store.forgetSecret(ctx.email, "inviteCode");
  } else {
    acceptedBefore = await acceptInvitation(page, ctx, setUp);
  }
  if (acceptedBefore) {
    // The admin stays on the accept screen, saying the invitation is no longer valid.
    await openSettingsScreen(page, "Users & Roles");
  }
  // The admin moves to Users & Roles once the accept request has been answered. Picking the
  // community earlier makes its providers ask for access before this person is a member.
  await page.waitForURL((url) => url.pathname === "/settings/users", { timeout: STEP_TIMEOUT_MS });
  await setCommunity(page, ctx);
  await loaded?.();
}

/**
 * The owner signing in again, after journey 1 set up the authenticator: email code, then an
 * authenticator code. Uses one email-code start, which the journey declares.
 */
export async function signInAsOwner(page: Page, ctx: JourneyContext): Promise<void> {
  await openAdmin(page, ctx.adminUrl);
  await openSignIn(page);
  await signInWithEmailCode(page, ctx);
  await secondFactorWithAuthenticator(page, ctx);
  await page
    .getByRole("button", { name: "Account", exact: true })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await setCommunity(page, ctx);
}
