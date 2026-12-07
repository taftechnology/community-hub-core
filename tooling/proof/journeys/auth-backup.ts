import type { Journey } from "../src/journey.js";
import { startAsInvitee } from "./lib/invitee.js";
import {
  openSettingsScreen,
  secondFactorWithBackupCode,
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
    await startAsInvitee(page, ctx);
    const before = ctx.store.backupCodesLeft(ctx.email);
    await signOut(page, ctx);
    await signInWithEmailCode(page, ctx);
    await secondFactorWithBackupCode(page, ctx);
    if (ctx.store.backupCodesLeft(ctx.email) !== before - 1) {
      throw new Error("a backup code was not used up");
    }
    // Settings -> Security says how many are left: one fewer than it started with.
    await openSettingsScreen(page, "Security");
    await page.getByText(`Unused backup codes: ${before - 1}.`).waitFor({ timeout: 30_000 });
    await ctx.checkScreens(page);
  },
};
