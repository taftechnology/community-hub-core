import type { Journey } from "../src/journey.js";
import {
  enterSetupCode,
  openSignIn,
  setUpAuthenticator,
  signInWithEmailCode,
} from "./lib/sign-in.js";
import { setCommunity } from "./lib/community.js";
import { assertOddPathRefused } from "./lib/odd-path.js";
import { inviteUsers } from "./lib/invite.js";
import { openAdmin } from "../src/screens.js";

/** Journey 1: the owner signs in with the set-up code, sets up TOTP, and invites every later user. */
export const authOwner: Journey = {
  name: "auth-owner",
  order: 1,
  identity: "owner",
  role: "owner",
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await assertOddPathRefused(ctx);
    await openAdmin(page, ctx.adminUrl);
    await openSignIn(page);
    await signInWithEmailCode(page, ctx);
    await enterSetupCode(page, ctx);
    await setUpAuthenticator(page, ctx);
    await setCommunity(page, ctx);
    await ctx.checkScreens(page);
    await inviteUsers(page, ctx);
    await ctx.checkScreens(page);
  },
};
