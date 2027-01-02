import type { Page, Response } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { membershipMail } from "../src/membership-inbox.js";
import { openAdmin } from "../src/screens.js";
import { addAdult, addChild, createHousehold } from "./lib/children.js";
import { setCommunity } from "./lib/community.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { contactNames, guardianNames } from "./lib/synthetic.js";

// Membership: a plan, a member with a number, the welcome email in the community's own words, the
// email log and a renewal. The service itself refuses a child as a member and the same plan twice.
// The child is made in Family Records for this and deleted afterwards. Their guardian stays, with
// the family: the product keeps a child's only guardian until the deleted child is erased.

const STEP_MS = 30_000;
/** One try at the log, which the screen reads once. */
const LOG_MS = 10_000;

const CREATE_PATH = "/v1/memberships/create";

export const PRICE = "25";
const PRICE_TEXT = "A$25.00 a year";
/** The line the dialogs show once the service has priced the term; Save waits for it. */
const PRICED = /^Price A\$/;

function made(tryId: string) {
  return {
    plan: `Proof plan ${tryId}`,
    household: `Proof member family ${tryId}`,
    member: contactNames(tryId),
    guardian: guardianNames(tryId),
    subject: `Proof welcome ${tryId}`,
    words: `Proof words ${tryId}.`,
  };
}

type Made = ReturnType<typeof made>;

const fullName = (name: { given: string; family: string }) => `${name.given} ${name.family}`;

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function dialog(page: Page) {
  return page.getByRole("dialog");
}

async function see(page: Page, value: string | RegExp): Promise<void> {
  await page.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
}

async function tab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
}

async function confirmIn(page: Page, name: string): Promise<void> {
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name, exact: true })
    .click();
}

export async function openMembership(page: Page): Promise<void> {
  await openNavScreen(page, undefined, "Membership");
  await heading(page, "Membership");
}

/**
 * The status and code the service answers the create that `act` sends. With `personId`, the
 * screen's own request is sent naming that person instead: the screen never offers a child.
 */
async function createAnswer(
  page: Page,
  act: () => Promise<void>,
  personId?: string,
): Promise<{ status: number; code: unknown }> {
  const pattern = `**${CREATE_PATH}`;
  if (personId !== undefined) {
    await page.route(pattern, async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue({ postData: JSON.stringify({ ...body, personId }) });
    });
  }
  try {
    const answered = page.waitForResponse(
      (response: Response) =>
        response.url().endsWith(CREATE_PATH) && response.request().method() === "POST",
      { timeout: STEP_MS },
    );
    // If the step fails first, that failure is the one to report.
    answered.catch(() => undefined);
    await act();
    const response = await answered;
    let code: unknown;
    try {
      ({ code } = (await response.json()) as { code?: unknown });
    } catch {
      code = undefined;
    }
    return { status: response.status(), code };
  } finally {
    if (personId !== undefined) {
      await page.unroute(pattern);
    }
  }
}

function assertRefused(
  answer: { status: number; code: unknown },
  code: string,
  what: string,
): void {
  if (answer.status !== 409) {
    throw new Error(`${what} answered ${String(answer.status)}`);
  }
  if (answer.code !== code) {
    throw new Error(`${what} was refused with another code`);
  }
}

/** A family with one child, for the service to refuse. */
async function makeChild(
  page: Page,
  ctx: JourneyContext,
  what: Made,
  done: { child: boolean },
): Promise<string> {
  await openNavScreen(page, undefined, "Family Records");
  await heading(page, "Family Records");
  await createHousehold(page, what.household);
  await addAdult(page, what.guardian);
  done.child = true;
  return addChild(page, ctx.tryId);
}

export async function addPlan(page: Page, what: Pick<Made, "plan">): Promise<void> {
  await tab(page, "Plans");
  await button(page, "Add plan").click();
  const form = dialog(page);
  await form.getByLabel("Name", { exact: true }).fill(what.plan);
  await form.getByLabel(/^Price in A\$/).fill(PRICE);
  await form.getByLabel("Status", { exact: true }).selectOption({ label: "Published" });
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Plan added.");
}

/** The community's own words, so the email that arrives can be told from the product's own. */
async function writeWelcome(page: Page, what: Made): Promise<void> {
  await tab(page, "Email templates");
  await page.getByLabel("Welcome subject", { exact: true }).fill(what.subject);
  await page
    .getByLabel("Welcome text", { exact: true })
    .fill(`${what.words} Your number is {{membership_number}}.`);
  await button(page, "Save the welcome email").click();
  await status(page, "Welcome email saved.");
}

/** The plan in the dialog, priced. */
async function choosePlan(page: Page, what: Made): Promise<void> {
  await dialog(page)
    .getByLabel("Plan", { exact: true })
    .selectOption({ label: `${what.plan}, ${PRICE_TEXT}` });
  await see(page, PRICED);
}

const save = (page: Page) =>
  dialog(page).getByRole("button", { name: "Save", exact: true }).click();

/** A new contact from the dialog, refused as the child, then added as themselves. */
async function addMember(
  page: Page,
  what: Made,
  email: string,
  childId: string,
  done: Done,
): Promise<void> {
  await tab(page, "Members");
  await button(page, "Add member").click();
  const form = dialog(page);
  await form.getByRole("button", { name: "New contact", exact: true }).click();
  await form.getByLabel("Given name", { exact: true }).fill(what.member.given);
  await form.getByLabel("Family name", { exact: true }).fill(what.member.family);
  await form.getByLabel("Email", { exact: true }).fill(email);
  done.member = true;
  await form.getByRole("button", { name: "Save contact", exact: true }).click();
  await choosePlan(page, what);
  // Set before the first save: a child or a second copy the service wrongly takes is deleted too.
  done.membership = true;
  assertRefused(
    await createAnswer(page, () => save(page), childId),
    "contact_gone",
    "a child as a member",
  );
  await see(page, PRICED);
  const answer = await createAnswer(page, () => save(page));
  if (answer.status >= 300) {
    throw new Error(`adding the member answered ${String(answer.status)}`);
  }
  await status(page, "Member added.");
}

/** The number the email gives the member, after checking it says the community's own words. */
function numberIn(text: string, what: Made): string {
  if (!text.includes(what.words)) {
    throw new Error("the welcome email does not carry the community's words");
  }
  const number = /Your number is (MEM\d+)\./.exec(text)?.[1];
  if (number === undefined) {
    throw new Error("the welcome email carries no membership number");
  }
  return number;
}

/** The log reads once, and the line turns Sent just after the email leaves: it is opened again. */
async function seeSent(page: Page, what: Made): Promise<void> {
  const line = page
    .getByRole("row")
    .filter({ hasText: fullName(what.member) })
    .filter({ hasText: "Welcome" })
    .filter({ hasText: "Sent" })
    .first();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await tab(page, "Members");
    await tab(page, "Emails");
    try {
      await line.waitFor({ timeout: LOG_MS });
      return;
    } catch {
      // Read again.
    }
  }
  throw new Error("the email log does not show the welcome email as sent");
}

async function refusedTwice(page: Page, what: Made): Promise<void> {
  await tab(page, "Members");
  await button(page, "Add member").click();
  const form = dialog(page);
  await form.getByLabel("Search Contact", { exact: true }).fill(what.member.family);
  await form.getByRole("checkbox", { name: new RegExp(`^${fullName(what.member)}`) }).check();
  await choosePlan(page, what);
  assertRefused(
    await createAnswer(page, () => save(page)),
    "already_member",
    "the same plan twice",
  );
  await see(page, "This person already has this membership. Renew it instead.");
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
}

/** `member` is the row's name and number, or a pattern of the name when the number is not known. */
export async function memberAction(
  page: Page,
  member: string | RegExp,
  action: string,
): Promise<void> {
  const actions =
    typeof member === "string"
      ? button(page, `Actions for ${member}`)
      : page.getByRole("button", { name: member });
  await actions.click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

async function renew(page: Page, what: Made, member: string): Promise<void> {
  await memberAction(page, member, "Renew");
  await see(page, PRICED);
  await dialog(page).getByRole("button", { name: "Renew", exact: true }).click();
  await status(page, "Membership renewed.");
}

export async function deleteContact(
  page: Page,
  name: { given: string; family: string },
): Promise<void> {
  await openNavScreen(page, undefined, "All Contacts");
  await heading(page, "All Contacts");
  await page.getByLabel("Search contacts", { exact: true }).fill(name.family);
  await button(page, "Search").click();
  await button(page, `Delete ${fullName(name)}`).click();
  const confirm = button(page, "Delete contact");
  await confirm.click();
  await confirm.waitFor({ state: "detached", timeout: STEP_MS });
}

interface Done {
  plan: boolean;
  member: boolean;
  membership: boolean;
  child: boolean;
}

/**
 * Takes away the membership, the plan, the child and the member's contact, so no later journey
 * meets them. Each part is tried whatever the others do, and the first failure is reported.
 */
async function cleanUp(page: Page, what: Made, done: Done): Promise<void> {
  const steps: (() => Promise<void>)[] = [];
  if (done.membership) {
    steps.push(async () => {
      await openMembership(page);
      await tab(page, "Members");
      await memberAction(page, new RegExp(`^Actions for ${fullName(what.member)}, `), "Delete");
      await confirmIn(page, "Delete");
      await status(page, "Membership deleted.");
    });
  }
  if (done.plan) {
    steps.push(async () => {
      await openMembership(page);
      await tab(page, "Plans");
      await button(page, `Delete ${what.plan}`).click();
      await confirmIn(page, "Delete");
      await status(page, "Plan deleted.");
    });
  }
  if (done.child) {
    steps.push(async () => {
      await openNavScreen(page, undefined, "Family Records");
      await heading(page, "Family Records");
      await button(page, `View ${what.household}`).click();
      await heading(page, "Household Details");
      await button(page, "Delete child Child 1").click();
      await confirmIn(page, "Delete child");
      await button(page, "Delete child Child 1").waitFor({ state: "detached", timeout: STEP_MS });
    });
  }
  if (done.member) {
    steps.push(() => deleteContact(page, what.member));
  }

  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

const REFUSED = [{ path: CREATE_PATH, status: 409 }];

/** A plan, a member and their email, run by the Community Admin the office journey invited. */
export const membership: Journey = {
  name: "membership",
  order: 9,
  needs: "billing-checkout",
  identity: "office",
  role: "community_admin",
  emailCodeBudget: 1,
  allow: {
    console: REFUSED,
    requests: REFUSED.map((entry) => ({ ...entry, method: "POST" })),
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const what = made(ctx.tryId);
    const email = ctx.email.replace("@", "-member@");
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { label: "Membership" });
    await waitForPlan(page, ctx, { label: "Family Records" });

    const done: Done = {
      plan: false,
      member: false,
      membership: false,
      child: false,
    };
    try {
      const childId = await makeChild(page, ctx, what, done);
      await openMembership(page);
      done.plan = true;
      await addPlan(page, what);
      await writeWelcome(page, what);
      await addMember(page, what, email, childId, done);
      const number = numberIn(await membershipMail(ctx.inbox).words(email, what.subject), what);
      const member = `${fullName(what.member)}, ${number}`;
      await tab(page, "Members");
      await button(page, member).waitFor({ timeout: STEP_MS });
      await ctx.checkScreens(page);
      await seeSent(page, what);
      await ctx.checkScreens(page);
      await refusedTwice(page, what);
      await tab(page, "Members");
      await renew(page, what, member);
    } catch (error) {
      try {
        await openAdmin(page, ctx.adminUrl);
        await setCommunity(page, ctx);
        await cleanUp(page, what, done);
      } catch {
        // The first failure is the one to report.
        ctx.out.log("membership: what this journey made may be left");
      }
      // Whatever is left on the page may be the child's: the failure picture shows none of it.
      await page.goto("about:blank").catch(() => undefined);
      throw error;
    }
    await openNavScreen(page, undefined, "Dashboard");
    await cleanUp(page, what, done);
  },
};
