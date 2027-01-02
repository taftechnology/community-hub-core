import type { Page } from "@playwright/test";

import { readMessage } from "../src/inbox.js";
import type { Journey, JourneyContext } from "../src/journey.js";
import { createWatch, openAdmin } from "../src/screens.js";
import { newTargetContext } from "../src/target.js";
import { setCommunity } from "./lib/community.js";
import { publishEvent } from "./lib/events.js";
import { signInAsOwner, startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { confirmFreshSecondFactor } from "./lib/second-factor.js";
import {
  openSettingsScreen,
  secondFactorWithAuthenticator,
  signInWithEmailCode,
} from "./lib/sign-in.js";
import { eventDetails, newAddress, settingsDetails } from "./lib/synthetic.js";

const STEP_MS = 30_000;
const RETURN_TO = "/settings/general";
// No quote or apostrophe: the printed error is cut at the first one.
const NOT_RESUMABLE = "settings cannot resume after the owner changed its user: start a new run";

/** The journey's context as the user after the change of address: the codes go there. */
function asNewAddress(ctx: JourneyContext, details: Details): JourneyContext {
  return {
    ...ctx,
    email: details.newEmail,
    startEmailCode: () => ctx.startEmailCode(details.newEmail),
  };
}

type Details = ReturnType<typeof settingsDetails>;

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function text(page: Page, value: string | RegExp) {
  return page.getByText(value, { exact: true });
}

async function see(page: Page, value: string | RegExp): Promise<void> {
  await text(page, value).first().waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
}

async function communityInfo(page: Page, ctx: JourneyContext, details: Details): Promise<void> {
  await openSettingsScreen(page, "General Settings");
  await button(page, "Add details").or(button(page, "Edit details")).first().click();
  const form = page.locator("form").filter({
    has: page.getByLabel("Physical address", { exact: true }),
  });
  // Required, and empty where the community has no name from operations.
  await form.getByLabel("Site Title", { exact: true }).fill(details.siteTitle);
  await form.getByLabel("Physical address", { exact: true }).fill(details.address);
  await form.getByLabel("Time zone", { exact: true }).selectOption(details.timeZone);
  await form.getByRole("button", { name: "Save", exact: true }).click();
  // The saved view. The address alone proves nothing: a refused form still holds it as text.
  await button(page, "Edit details").waitFor({ timeout: STEP_MS });
  await see(page, details.address);
  await ctx.checkScreens(page);
}

async function eventInThatZone(page: Page, ctx: JourneyContext, details: Details): Promise<void> {
  await openNavScreen(page, "Engagement", "Events");
  await heading(page, "Events");
  await publishEvent(page, eventDetails(`settings ${ctx.tryId}`));
  await see(page, `Times in ${details.timeZone}`);
  await ctx.checkScreens(page);
}

async function dashboard(page: Page, ctx: JourneyContext): Promise<void> {
  await openNavScreen(page, undefined, "Dashboard");
  await heading(page, "Dashboard");
  // The hint shows only once the count has been answered.
  await see(page, /^\d+ starts? this month$/);
  await see(page, "Donations this week");
  await see(page, "Messages this month");
  await ctx.checkScreens(page);
}

/** From the Account menu. The screen asks the service for nothing that needs a permission. */
async function openProfile(page: Page): Promise<void> {
  await button(page, "Account").click();
  await page.getByRole("menuitem", { name: "Profile Settings", exact: true }).click();
  await heading(page, "Profile Settings");
}

async function accountName(page: Page, details: Details): Promise<void> {
  await openProfile(page);
  await page.getByLabel("Name", { exact: true }).fill(details.accountName);
  await page
    .locator("form")
    .filter({ has: page.getByLabel("Name", { exact: true }) })
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await see(page, "Saved.");
}

/** The code goes to the new address. The service may ask for the second factor again first. */
async function changeEmail(page: Page, ctx: JourneyContext, details: Details): Promise<void> {
  await button(page, "Change email").click();
  await page.getByLabel("New email", { exact: true }).fill(details.newEmail);
  ctx.startEmailCode(details.newEmail);
  await button(page, "Send code").click();
  const check = page.getByRole("heading", { name: "Confirm it's you", exact: true });
  const code = page.getByLabel("Code", { exact: true });
  await check.or(code).first().waitFor({ timeout: STEP_MS });
  if (await check.isVisible()) {
    await confirmFreshSecondFactor(page, ctx);
  }
  await code.fill(
    await readMessage(ctx.inbox, { recipient: details.newEmail, kind: "email-change" }),
  );
  await button(page, "Confirm email").click();
  await page
    .getByText(`Your sign-in email is now ${details.newEmail}.`)
    .waitFor({ timeout: STEP_MS });
  // Kept under the new address too, so that a resume can sign in with it.
  const secret = ctx.store.getSecret(ctx.email, "totpSecret");
  if (secret !== undefined) {
    ctx.store.setSecret(details.newEmail, "totpSecret", secret);
  }
  await ctx.checkScreens(page);
}

/** Ends every session, then asks for a staff page signed out and signs in to be taken to it. */
async function signOutEverywhereAndReturn(
  page: Page,
  ctx: JourneyContext,
  details: Details,
  resumed: boolean,
): Promise<void> {
  await button(page, "Sign out of all devices").click();
  await button(page, "Sign out everywhere").click();
  await page.waitForURL((url) => url.pathname === "/sign-in", { timeout: STEP_MS });
  await see(page, "You've been signed out on every device.");

  await openAdmin(page, ctx.adminUrl, RETURN_TO);
  await page.waitForURL((url) => url.pathname === "/sign-in", { timeout: STEP_MS });
  // The new address signs in; the authenticator is still this identity's.
  const user = asNewAddress(ctx, details);
  await signInWithEmailCode(page, user);
  // A code is good once, and the harness counts that by address: stay with the address this run
  // has already used codes under.
  await secondFactorWithAuthenticator(page, resumed ? user : ctx);
  await page.waitForURL((url) => url.pathname === RETURN_TO, { timeout: STEP_MS });
  await setCommunity(page, ctx);
  await see(page, details.address);
}

/** Users & Roles as the user, which asks the service for the roles each time it is opened. */
async function openUsersAndRoles(page: Page): Promise<void> {
  await openSettingsScreen(page, "Users & Roles");
}

/**
 * The owner's side, in a second browser context. Every change is to the journey's own user, found
 * by its new address, so a failure part-way leaves the owner as they were.
 */
async function managedByOwner(
  user: Page,
  owner: Page,
  ctx: JourneyContext,
  details: Details,
): Promise<void> {
  const who = details.newEmail;
  await signInAsOwner(owner, {
    ...ctx,
    email: ctx.ownerEmail,
    startEmailCode: () => ctx.startEmailCode(ctx.ownerEmail),
  });
  await openSettingsScreen(owner, "Users & Roles");

  const listed = owner
    .getByRole("list", { name: "Users", exact: true })
    .getByRole("listitem")
    .filter({ hasText: who });
  const grants = owner.getByRole("listitem").filter({ hasText: who });
  // The button's name says whose role it is: "Revoke Staff from <name>".
  const revoke = (role: string) =>
    owner.getByRole("button", { name: `Revoke ${role} from ${details.accountName}`, exact: true });
  const grant = (role: string) =>
    grants.filter({ has: text(owner, role) }).filter({ has: revoke(role) });
  const shows = async (value: string | RegExp) =>
    listed.getByText(value, { exact: true }).waitFor({ timeout: STEP_MS });

  // The account name the user saved in Profile is what the owner sees.
  await listed.getByText(details.accountName, { exact: true }).waitFor({ timeout: STEP_MS });

  // Staff is added and Community Admin taken away. From here the user cannot do this journey again.
  ctx.store.markRoleChanged(ctx.email);
  const form = owner.locator("form").filter({ has: button(owner, "Grant") });
  await form.getByLabel("User", { exact: true }).selectOption({ label: details.accountName });
  await form.getByLabel("Role", { exact: true }).fill("staff");
  await form.getByRole("button", { name: "Grant", exact: true }).click();
  await grant("Staff").waitFor({ timeout: STEP_MS });
  await revoke("Community Admin").click();
  await shows("Roles: Staff");
  await grant("Staff")
    .getByText(/^Last sign-in: \d/)
    .waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(owner);

  // As Staff the user can still open the screen, so only the deactivation can refuse the next one.
  await openUsersAndRoles(user);
  await user.getByRole("list", { name: "Users", exact: true }).waitFor({ timeout: STEP_MS });
  // Not the Dashboard: this tab still holds the permissions of before the role change.
  await openProfile(user);

  const choose = async (item: string) => {
    await button(owner, `Actions for ${who}`).click();
    await owner.getByRole("menuitem", { name: item, exact: true }).click();
  };
  await choose("Deactivate");
  await button(owner, "Deactivate").click();
  await see(owner, `${who} deactivated.`);
  await shows("Inactive");

  await openUsersAndRoles(user);
  await see(user, "You cannot manage roles");

  await choose("Reactivate");
  await see(owner, `${who} reactivated.`);
  await shows("Active");

  await choose("Remove from organisation");
  await confirmFreshSecondFactor(owner, ctx, ctx.ownerEmail);
  await button(owner, "Remove").click();
  await see(owner, `${who} removed from the organisation.`);
  await listed.waitFor({ state: "detached", timeout: STEP_MS });
}

async function asOwner(user: Page, ctx: JourneyContext, details: Details): Promise<void> {
  const browser = user.context().browser();
  if (browser === null) {
    throw new Error("no browser to open the owner's context in");
  }
  const context = await newTargetContext(ctx.target, browser, "light");
  try {
    const owner = await context.newPage();
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(owner);
    await managedByOwner(user, owner, ctx, details);
    const { console, requests } = watch.counts();
    ctx.checks.ownerConsole = console;
    ctx.checks.ownerRequests = requests;
  } finally {
    await context.close();
  }
}

const REFUSED = [
  // The service may ask for the second factor again before it sends the change-of-address code.
  { path: "/v1/account/email/start", status: 403, method: "POST" },
  // The deactivated user's next request.
  { path: "/v1/access/grants/list", status: 403, method: "POST" },
];

/**
 * Journey 12: a staff user's own settings, and the owner managing that user. Three email codes for
 * the user (the invitation, the sign-in that returns to a page, the new address) and one for the
 * owner. The order lets signing out of all devices serve as the sign-out before that return.
 * A resume after the change of address signs in with the new one and skips the invitation and the
 * change. A resume after the owner changed the role stops at once: a new run is needed.
 */
export const settings: Journey = {
  name: "settings",
  order: 13,
  needs: "billing-checkout",
  identity: "settings",
  role: "community_admin",
  emailCodeBudget: 4,
  ownerStarts: 1,
  resumeStarts({ email, ownerEmail, store }) {
    if (store.roleChanged(email)) {
      return [];
    }
    const changed = store.getSecret(newAddress(email), "totpSecret") !== undefined;
    return [
      ...(changed ? [] : [{ address: email, starts: 1 }]),
      { address: newAddress(email), starts: 2 },
      { address: ownerEmail, starts: 1 },
    ];
  },
  allow: {
    console: REFUSED.map(({ path, status }) => ({ path, status })),
    requests: REFUSED,
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const details = settingsDetails(ctx.runId, ctx.email);
    if (ctx.store.roleChanged(ctx.email)) {
      throw new Error(NOT_RESUMABLE);
    }
    const resumed = ctx.store.getSecret(details.newEmail, "totpSecret") !== undefined;
    if (resumed) {
      await signInAsOwner(page, asNewAddress(ctx, details));
    } else {
      await startAsInvitee(page, ctx);
    }
    await waitForPlan(page, ctx, { group: "Engagement", label: "Events" });
    await communityInfo(page, ctx, details);
    await eventInThatZone(page, ctx, details);
    await dashboard(page, ctx);
    await accountName(page, details);
    if (!resumed) {
      await changeEmail(page, ctx, details);
    }
    await signOutEverywhereAndReturn(page, ctx, details, resumed);
    await asOwner(page, ctx, details);
  },
};
