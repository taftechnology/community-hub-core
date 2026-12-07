import type { Journey } from "../src/journey.js";
import { acceptInvitation, openInvitation } from "./lib/invite.js";
import {
  openSettingsScreen,
  secondFactorWithBackupCode,
  setUpAuthenticator,
  signInWithEmailCode,
  signOut,
} from "./lib/sign-in.js";

/** Journey 3: set up TOTP, then sign in again with one backup code, which uses it up. */
export const authBackup: Journey = {
  name: "auth-backup",
  order: 3,
  identity: "backup",
  role: "staff",
  // Accept, then one sign-in with the backup code.
  emailCodeBudget: 2,
  // Signing out loads /sign-in afresh, which the hosted admin may refuse with 403.
  allow: { console: ["/sign-in"], requests: ["/sign-in"] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await openInvitation(page, ctx);
    await signInWithEmailCode(page, ctx);
    await acceptInvitation(page);
    await setUpAuthenticator(page, ctx);
    const before = ctx.store.backupCodesLeft(ctx.email);
    await signOut(page, ctx);
    await signInWithEmailCode(page, ctx);
    await secondFactorWithBackupCode(page, ctx);
    if (ctx.store.backupCodesLeft(ctx.email) !== before - 1) {
      throw new Error("a backup code was not used up");
    }
    // The screen says how many are left: one fewer than the 10 it started with.
    await openSettingsScreen(page, "Security");
    await page
      .getByText(`You have ${before - 1} backup ${before - 1 === 1 ? "code" : "codes"} left.`)
      .waitFor({ timeout: 30_000 });
    await ctx.checkScreens(page);
  },
};
