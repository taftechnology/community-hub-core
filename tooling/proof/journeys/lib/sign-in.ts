import type { Page } from "@playwright/test";

import { captureBackupCodes, captureTotpStart } from "../../src/capture.js";
import { readMessage } from "../../src/inbox.js";
import type { JourneyContext } from "../../src/journey.js";
import { goToScreen } from "../../src/screens.js";

// Steps shared by the sign-in journeys. Every value read (email code, TOTP code, backup code) goes
// from the inbox, the store or the clock straight into a field. Nothing is returned for printing.

const STEP_TIMEOUT_MS = 30_000;

// The shell's top-right control when nobody is signed in. Its visible text is "Sign in", but the
// admin gives the link the accessible name below (apps/admin/src/shell-layout.tsx, renderLink).
const SIGN_IN_LINK = "Sign in to your account";

/**
 * From the signed-out admin root, opens the sign-in form by clicking the shell's "Sign in" link.
 * That is an in-app move, so it needs no deep link. An invitation link does not need this: the
 * admin sends a visitor holding an invitation straight to the sign-in form.
 */
export async function openSignIn(page: Page): Promise<void> {
  await page.getByRole("link", { name: SIGN_IN_LINK, exact: true }).click();
  await page.getByLabel("Email", { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

/** Email, "Send code", the code from the inbox, "Verify". Counts one email-code start. */
export async function signInWithEmailCode(page: Page, ctx: JourneyContext): Promise<void> {
  ctx.startEmailCode();
  await page.getByLabel("Email", { exact: true }).fill(ctx.email);
  await page.getByRole("button", { name: "Send code", exact: true }).click();
  const code = await readMessage(ctx.inbox, { recipient: ctx.email, kind: "sign-in" });
  await page.getByLabel("Code", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
}

/** The first-owner step: the set-up code the owner typed at the hidden prompt. */
export async function enterSetupCode(page: Page, ctx: JourneyContext): Promise<void> {
  const code = ctx.store.getSecret(ctx.email, "setupCode");
  if (code === undefined) {
    throw new Error("no set-up code was given for this identity");
  }
  await page.getByLabel("Set-up code").fill(code);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/** Set up two-step sign-in with an authenticator app, and keep the backup codes in the store. */
export async function setUpAuthenticator(page: Page, ctx: JourneyContext): Promise<void> {
  await page
    .getByRole("heading", { name: "Set up two-step sign-in" })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await captureTotpStart(page, ctx.store, ctx.email, async () => {
    await page.getByRole("button", { name: "Use an authenticator app", exact: true }).click();
  });
  const secret = ctx.store.getSecret(ctx.email, "totpSecret");
  if (secret === undefined) {
    throw new Error("the set-up response gave no authenticator secret");
  }
  const code = await ctx.totp.next(ctx.email, secret);
  await page.getByLabel("Authenticator code").fill(code);
  await captureBackupCodes(page, ctx.store, ctx.email, async () => {
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
  });
  await page.getByLabel("I have saved these codes").check();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/** A fresh authenticator code into the current "Authenticator code" field, then "Confirm". */
export async function confirmWithAuthenticator(page: Page, ctx: JourneyContext): Promise<void> {
  const secret = ctx.store.getSecret(ctx.email, "totpSecret");
  if (secret === undefined) {
    throw new Error("no authenticator secret for this identity");
  }
  await page.getByLabel("Authenticator code").fill(await ctx.totp.next(ctx.email, secret));
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
}

/** After the email code, the second-factor step: an authenticator code. */
export async function secondFactorWithAuthenticator(
  page: Page,
  ctx: JourneyContext,
): Promise<void> {
  await page
    .getByRole("heading", { name: "Confirm it's you" })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await confirmWithAuthenticator(page, ctx);
}

/** After the email code, the second-factor step: a passkey from the virtual authenticator. */
export async function secondFactorWithPasskey(page: Page): Promise<void> {
  await page
    .getByRole("heading", { name: "Confirm it's you" })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.getByRole("button", { name: "Use a passkey", exact: true }).click();
}

/** After the email code, the second-factor step: one saved backup code. Each works once. */
export async function secondFactorWithBackupCode(page: Page, ctx: JourneyContext): Promise<void> {
  await page
    .getByRole("heading", { name: "Confirm it's you" })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  const code = ctx.store.takeBackupCode(ctx.email);
  if (code === undefined) {
    throw new Error("no backup code is left for this identity");
  }
  await page.getByRole("button", { name: "Use a backup code", exact: true }).click();
  await page.getByLabel("Backup code").fill(code);
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await page
    .getByRole("heading", { name: "You used a backup code" })
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/**
 * Signs out. The admin ends a session by loading `/sign-in` afresh (apps/admin/src/sign-out.ts).
 * The hosted admin answers that path with the app, as it does every page path, so the step waits
 * for the address and then for the sign-in form, and the next step signs in on it. It opens
 * nothing itself: a second navigation here would hide a `/sign-in` that fails to load.
 */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/sign-in", { timeout: STEP_TIMEOUT_MS });
  await page.getByLabel("Email", { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

/** Settings screens sit under a collapsible "Settings" group in the nav. */
export async function openSettingsScreen(page: Page, label: string): Promise<void> {
  const item = page.locator("nav").getByText(label, { exact: true });
  if (!(await item.isVisible())) {
    await page.locator("nav").getByText("Settings", { exact: true }).click();
  }
  await goToScreen(page, label);
}
