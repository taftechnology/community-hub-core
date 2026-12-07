import { addVirtualPasskey } from "../src/passkey.js";
import type { Journey } from "../src/journey.js";
import { openSettingsScreen } from "./lib/sign-in.js";
import { acceptInvitation, openInvitation } from "./lib/invite.js";
import {
  confirmWithAuthenticator,
  secondFactorWithPasskey,
  setUpAuthenticator,
  signInWithEmailCode,
  signOut,
} from "./lib/sign-in.js";

/** Journey 2: accept an invitation, set up TOTP, add a passkey, then sign in with the passkey only. */
export const authInvitePasskey: Journey = {
  name: "auth-invite-passkey",
  order: 2,
  identity: "invite-passkey",
  role: "staff",
  // Accept, sign in, sign in with the passkey.
  emailCodeBudget: 3,
  // Signing out loads /sign-in afresh, which the hosted admin may refuse with 403.
  allow: { console: ["/sign-in"], requests: ["/sign-in"] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const passkey = await addVirtualPasskey(page);
    try {
      await openInvitation(page, ctx);
      await signInWithEmailCode(page, ctx);
      await acceptInvitation(page);
      await setUpAuthenticator(page, ctx);
      await ctx.checkScreens(page);

      await openSettingsScreen(page, "Security");
      await page.getByRole("button", { name: "Add a passkey", exact: true }).click();
      await page.getByRole("heading", { name: "Confirm it's you" }).waitFor({ timeout: 30_000 });
      await confirmWithAuthenticator(page, ctx);
      await page.getByText("Your passkeys").waitFor({ timeout: 30_000 });
      await ctx.checkScreens(page);

      await signOut(page, ctx);
      await signInWithEmailCode(page, ctx);
      await secondFactorWithPasskey(page);
      await page.getByRole("button", { name: "Account", exact: true }).waitFor({ timeout: 30_000 });
      await ctx.checkScreens(page);
    } finally {
      await passkey.remove().catch(() => undefined);
    }
  },
};
