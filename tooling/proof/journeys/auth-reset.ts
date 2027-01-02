import type { Page, Response } from "@playwright/test";

import { captureNewBackupCodes } from "../src/capture.js";
import { registerSecretValue } from "../src/filter.js";
import type { Journey, JourneyContext } from "../src/journey.js";
import { addVirtualPasskey } from "../src/passkey.js";
import { createWatch, openAdmin } from "../src/screens.js";
import { newTargetContext } from "../src/target.js";
import { setCommunity } from "./lib/community.js";
import { inviteUser } from "./lib/invite.js";
import { startAsInvitee } from "./lib/invitee.js";
import { confirmFreshSecondFactor } from "./lib/second-factor.js";
import {
  enterSetupCode,
  openSettingsScreen,
  setUpAuthenticator,
  signInWithEmailCode,
  signOut,
} from "./lib/sign-in.js";

const STEP_MS = 30_000;

const VERIFY_PATH = "/v1/auth/second-factor/verify";
const TOTP_START_PATH = "/v1/auth/second-factor/totp/start";
const TOTP_REMOVE_PATH = "/v1/auth/second-factor/totp/remove";
const RESET_PATH = "/v1/access/second-factor/reset";

/** The admin's words (apps/admin/src/security.tsx and second-factor.tsx). */
const LAST_FACTOR = "You need at least one way to confirm it's you";
const WRONG_CODE = "That code didn't work.";

/** The code as the admin shows it: four groups of four base32 characters. */
const SHOWN_CODE = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;

// Every refusal this journey asks for, on either person's page.
const REFUSALS = [
  { path: TOTP_REMOVE_PATH, status: 409 },
  { path: VERIFY_PATH, status: 401 },
  // The admin is asked to confirm again before a reset.
  { path: RESET_PATH, status: 403 },
];
const ALLOW = {
  console: REFUSALS,
  requests: REFUSALS.map((refusal) => ({ ...refusal, method: "POST" })),
};

/** The colleague this try invites. A new address each try, so a resume invites a new person. */
export function colleagueAddress(email: string, tryId: string): string {
  return email.replace("@", `-reset-${tryId}@`);
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function heading(page: Page, name: string) {
  return page.getByRole("heading", { name, exact: true });
}

async function see(page: Page, value: string): Promise<void> {
  await page.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

function posted(page: Page, path: string): Promise<Response> {
  const answered = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === path && response.request().method() === "POST",
    { timeout: STEP_MS },
  );
  // If the step that makes the request fails first, that failure is the one to report.
  answered.catch(() => undefined);
  return answered;
}

async function signedIn(page: Page): Promise<void> {
  await button(page, "Account").waitFor({ timeout: STEP_MS });
}

/**
 * The colleague in Settings, Security: a passkey added, then removed; the authenticator app, now
 * the last factor, not removable; and a new set of backup codes. Returns one code of the old set.
 */
async function changeFactors(page: Page, user: JourneyContext): Promise<string> {
  const old = user.store.takeBackupCode(user.email);
  if (old === undefined) {
    throw new Error("set-up gave no backup code");
  }
  await openSettingsScreen(page, "Security");
  const options = posted(page, "/v1/auth/passkey/register/options");
  await button(page, "Add a passkey").click();
  await confirmFreshSecondFactor(page, user);
  const { user: named } = (await (await options).json()) as { user?: { name?: unknown } };
  if (named?.name !== user.email) {
    throw new Error("the passkey is not named by the person's own email address");
  }
  await page
    .getByRole("list", { name: "Your passkeys", exact: true })
    .waitFor({ timeout: STEP_MS });
  await user.checkScreens(page);

  await button(page, "Remove passkey 1").click();
  await page
    .getByRole("dialog", { name: "Remove this passkey?", exact: true })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await see(page, "Passkey removed.");

  await button(page, "Remove authenticator app").click();
  const removal = posted(page, TOTP_REMOVE_PATH);
  await page
    .getByRole("dialog", { name: "Remove your authenticator app?", exact: true })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  if ((await removal).status() !== 409) {
    throw new Error("the last factor could be removed");
  }
  await see(page, LAST_FACTOR);

  await captureNewBackupCodes(page, user.store, user.email, async () => {
    await button(page, "Make new backup codes").click();
  });
  await page.getByLabel("I have saved these codes").check();
  await button(page, "Continue").click();
  await see(page, "New backup codes made.");
  return old;
}

/**
 * Signs in with a backup code from before the new ones, which is refused, then with one of the new
 * ones, which shows the refusal was of the code. Ends signed out.
 */
async function oldCodeRefused(page: Page, user: JourneyContext, old: string): Promise<void> {
  await signOut(page);
  await signInWithEmailCode(page, user);
  await heading(page, "Confirm it's you").waitFor({ timeout: STEP_MS });
  await button(page, "Use a backup code").click();
  await page.getByLabel("Backup code").fill(old);
  const answered = posted(page, VERIFY_PATH);
  await button(page, "Confirm").click();
  if ((await answered).status() !== 401) {
    throw new Error("an old backup code was not refused");
  }
  await see(page, WRONG_CODE);

  const code = user.store.takeBackupCode(user.email);
  if (code === undefined) {
    throw new Error("no new backup code was kept");
  }
  await page.getByLabel("Backup code").fill(code);
  await button(page, "Confirm").click();
  await heading(page, "You used a backup code").waitFor({ timeout: STEP_MS });
  await button(page, "Continue").click();
  await signedIn(page);
  await signOut(page);
}

/** The Organisation Admin resets the colleague, and reads the set-up code from the window. */
async function reset(page: Page, ctx: JourneyContext, colleague: string): Promise<void> {
  // Loaded afresh: the list was read before the colleague had accepted.
  await openAdmin(page, ctx.adminUrl);
  await setCommunity(page, ctx);
  await openSettingsScreen(page, "Users & Roles");
  await page
    .getByRole("listitem")
    .filter({ hasText: colleague })
    .getByRole("button", { name: /^Reset two-factor for / })
    .click();
  const answered = posted(page, RESET_PATH);
  await page
    .getByRole("dialog", { name: "Reset two-factor?", exact: true })
    .getByRole("button", { name: "Reset two-factor", exact: true })
    .click();
  if ((await answered).status() === 403) {
    await confirmFreshSecondFactor(page, ctx);
  }
  const dialog = page.getByRole("dialog", { name: "Set-up code", exact: true });
  const shown = dialog.getByRole("group", { name: "Set-up code", exact: true });
  await shown.waitFor({ timeout: STEP_MS });
  const code = (await shown.innerText()).trim();
  if (!SHOWN_CODE.test(code)) {
    throw new Error("the reset showed no set-up code");
  }
  // The output filter learns it here, before anything else can fail.
  ctx.store.setSecret(colleague, "setupCode", code);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
}

/**
 * The colleague signs in after the reset. The screen asks only for the set-up code, and the service
 * refuses to start a set-up without it. With the code they set up again.
 */
async function setUpAgain(page: Page, user: JourneyContext): Promise<void> {
  const verified = posted(page, "/v1/auth/email-otp/verify");
  await signInWithEmailCode(page, user);
  const { accessToken } = (await (await verified).json()) as { accessToken?: unknown };
  if (typeof accessToken !== "string" || accessToken === "") {
    throw new Error("signing in gave no session");
  }
  registerSecretValue(accessToken);

  await heading(page, "Enter your set-up code").waitFor({ timeout: STEP_MS });
  if ((await button(page, "Use an authenticator app").count()) !== 0) {
    throw new Error("a set-up is offered without the set-up code");
  }
  // Sent by the harness, so the answer is seen whatever the screen offers. It carries no Origin,
  // and so only the session decides it.
  const start = async (): Promise<number> => {
    try {
      const answer = await user.target.send({
        url: `${user.target.authOrigin(user.zone)}${TOTP_START_PATH}`,
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: "{}",
      });
      return answer.status;
    } catch {
      // The failure may quote the request.
      throw new Error("the set-up request could not be sent");
    }
  };
  if ((await start()) !== 403) {
    throw new Error("the service did not refuse a set-up without the set-up code");
  }
  await enterSetupCode(page, user);
  await heading(page, "Set up two-step sign-in").waitFor({ timeout: STEP_MS });
  // The same request with the code entered is answered, so the refusal was for the code.
  if ((await start()) !== 200) {
    throw new Error("the service did not start a set-up with the set-up code entered");
  }
  await setUpAuthenticator(page, user);
  await signedIn(page);
}

/**
 * A second step's recovery. The journey's own Organisation Admin invites a Staff colleague. The
 * colleague changes their factors and backup codes, the admin resets them (only an owner or an
 * Organisation Admin may, ADR 0023), and they set up again with the code shown once.
 */
export const authReset: Journey = {
  name: "auth-reset",
  order: 4,
  identity: "reset",
  role: "org_admin",
  // The admin accepts. The colleague accepts, tries an old backup code, and signs in after the reset.
  emailCodeBudget: 4,
  // The colleague is new on each try, so a resume waits only for the admin's own start.
  resumeStarts: ({ email }) => [{ address: email, starts: 1 }],
  allow: ALLOW,
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await startAsInvitee(page, ctx, { usersLoaded: true });
    const colleague = colleagueAddress(ctx.email, ctx.tryId);
    await inviteUser(page, ctx, { email: colleague, role: "staff" });
    await ctx.checkScreens(page);

    const user: JourneyContext = {
      ...ctx,
      email: colleague,
      startEmailCode: () => ctx.startEmailCode(colleague),
    };
    const browser = page.context().browser();
    if (browser === null) {
      throw new Error("no browser to open the colleague's context in");
    }
    const context = await newTargetContext(ctx.target, browser, "light");
    try {
      const theirs = await context.newPage();
      const watch = createWatch(ALLOW);
      watch.attach(theirs);
      const passkey = await addVirtualPasskey(theirs, []);
      try {
        await startAsInvitee(theirs, user, { usersLoaded: true });
        const old = await changeFactors(theirs, user);
        await oldCodeRefused(theirs, user, old);
        await reset(page, ctx, colleague);
        await ctx.checkScreens(page);
        await setUpAgain(theirs, user);
        await ctx.checkScreens(theirs);
      } finally {
        await passkey.remove().catch(() => undefined);
      }
      const { console, requests } = watch.counts();
      ctx.checks.colleagueConsole = console;
      ctx.checks.colleagueRequests = requests;
    } finally {
      await context.close();
    }
  },
};
