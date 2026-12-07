import { addVirtualPasskey } from "../src/passkey.js";
import type { Journey } from "../src/journey.js";
import { SIGN_OUT_403 } from "./lib/sign-out-403.js";
import { openSettingsScreen } from "./lib/sign-in.js";
import { startAsInvitee } from "./lib/invitee.js";
import {
  confirmWithAuthenticator,
  secondFactorWithPasskey,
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
  allow: { console: [SIGN_OUT_403.console], requests: [SIGN_OUT_403.request] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    // A resume brings the passkey saved by the run it resumes.
    const passkey = await addVirtualPasskey(page, ctx.store.getPasskeys(ctx.email));
    try {
      await startAsInvitee(page, ctx);
      await ctx.checkScreens(page);

      await openSettingsScreen(page, "Security");
      await page.getByRole("button", { name: "Add a passkey", exact: true }).click();
      await page.getByRole("heading", { name: "Confirm it's you" }).waitFor({ timeout: 30_000 });
      await confirmWithAuthenticator(page, ctx);
      await page
        .getByRole("list", { name: "Your passkeys", exact: true })
        .waitFor({ timeout: 30_000 });
      await ctx.checkScreens(page);

      await signOut(page, ctx);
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
