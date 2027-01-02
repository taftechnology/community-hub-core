import type { Page, Request } from "@playwright/test";

import { registerSecretValue } from "../src/filter.js";
import type { Journey, JourneyContext } from "../src/journey.js";
import { addVirtualPasskey } from "../src/passkey.js";
import { openSettingsScreen } from "./lib/sign-in.js";
import { invitationCode } from "./lib/invite.js";
import { startAsInvitee } from "./lib/invitee.js";
import {
  confirmWithAuthenticator,
  secondFactorWithPasskey,
  signInWithEmailCode,
  signOut,
} from "./lib/sign-in.js";

const STEP_MS = 30_000;
const ACCEPT_PATH = "/v1/invitations/accept";

// The admin's own words (apps/admin/src/accept-invitation.tsx). Each shows under the field and in
// the announcement region.
const NO_CODE = "Enter the invitation code.";
const WRONG_CODE =
  "That code is not valid. Check it, or ask the person who invited you for a new one.";

const pathOf = (url: string) => new URL(url).pathname;

async function said(page: Page, text: string): Promise<void> {
  await page.getByText(text, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

/**
 * The accept screen with no code, which sends nothing, then with a wrong one, which the service
 * refuses. A resume may find the invitation already accepted: the answer is then 404, and true.
 */
async function refusedWithoutItsCode(
  page: Page,
  ctx: JourneyContext,
  resumed: boolean,
): Promise<boolean> {
  const accept = page.getByRole("button", { name: "Accept invitation", exact: true });
  let sent = 0;
  const count = (request: Request): void => {
    if (pathOf(request.url()) === ACCEPT_PATH && request.method() === "POST") {
      sent += 1;
    }
  };
  page.on("request", count);
  await accept.click();
  await said(page, NO_CODE);
  page.off("request", count);
  if (sent !== 0) {
    throw new Error("the invitation was sent with no code");
  }

  // One character away from the right one, so it has the shape of a code and is never it.
  const code = invitationCode(ctx);
  const wrong = `${code.startsWith("A") ? "B" : "A"}${code.slice(1)}`;
  registerSecretValue(wrong);
  await page.getByLabel("Invitation code", { exact: true }).fill(wrong);
  const answered = page.waitForResponse(
    (response) => pathOf(response.url()) === ACCEPT_PATH && response.request().method() === "POST",
    { timeout: STEP_MS },
  );
  answered.catch(() => undefined);
  await accept.click();
  const status = (await answered).status();
  if (resumed && status === 404) {
    return true;
  }
  if (status !== 403) {
    throw new Error(`a wrong invitation code was answered ${String(status)}`);
  }
  await said(page, WRONG_CODE);
  return false;
}

/**
 * Journey 2: accept an invitation (refused without its code), set up TOTP, add a passkey, then
 * sign in with the passkey only.
 */
export const authInvitePasskey: Journey = {
  name: "auth-invite-passkey",
  order: 2,
  identity: "invite-passkey",
  role: "staff",
  // Accept, sign in, sign in with the passkey.
  emailCodeBudget: 3,
  // The refusal of the wrong invitation code.
  allow: {
    console: [{ path: ACCEPT_PATH, status: 403 }],
    requests: [{ path: ACCEPT_PATH, status: 403, method: "POST" }],
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    // A resume brings the passkey saved by the run it resumes.
    const passkey = await addVirtualPasskey(page, ctx.store.getPasskeys(ctx.email));
    try {
      await startAsInvitee(page, ctx, {
        beforeAccept: (resumed) => refusedWithoutItsCode(page, ctx, resumed),
      });
      await ctx.checkScreens(page);

      await openSettingsScreen(page, "Security");
      await page.getByRole("button", { name: "Add a passkey", exact: true }).click();
      await page.getByRole("heading", { name: "Confirm it's you" }).waitFor({ timeout: 30_000 });
      await confirmWithAuthenticator(page, ctx);
      await page
        .getByRole("list", { name: "Your passkeys", exact: true })
        .waitFor({ timeout: 30_000 });
      await ctx.checkScreens(page);

      await signOut(page);
      await signInWithEmailCode(page, ctx);
      await secondFactorWithPasskey(page);
      await page.getByRole("button", { name: "Account", exact: true }).waitFor({ timeout: 30_000 });
      await ctx.checkScreens(page);
    } finally {
      // Kept in the store, so the run's state can save it for a resume.
      await passkey
        .export()
        .then((credentials) => {
          if (credentials.length > 0) {
            ctx.store.setPasskeys(ctx.email, credentials);
          }
        })
        .catch(() => undefined);
      await passkey.remove().catch(() => undefined);
    }
  },
};
