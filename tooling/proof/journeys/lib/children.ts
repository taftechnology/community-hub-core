import type { Page, Response } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { createWatch } from "../../src/screens.js";
import { newTargetContext } from "../../src/target.js";
import { MINOR_VIEW_PATH } from "../people-family.js";
import { startAsInvitee } from "./invitee.js";
import { openNavScreen } from "./nav.js";
import { confirmFreshSecondFactor } from "./second-factor.js";
import { guardianNames, minorBirthDate, minorNames } from "./synthetic.js";

// The steps of the children journey. A child's made-up name and date of birth are typed by the
// Community Admin and shown to them after a View. Neither is put in an error, a log or a locator
// that is waited on, because a failure message repeats it: they are only counted.

const STEP_MS = 30_000;

/** A family has one child here, and the admin labels it so. */
const CHILD = "Child 1";

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function label(page: Page, name: string) {
  return page.getByLabel(name, { exact: true });
}

async function see(page: Page, value: string): Promise<void> {
  await page.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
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

/** Everything this try makes up, apart from the child's and the guardian's names. */
export function childrenData(tryId: string) {
  const family = `Proof${tryId.charAt(0).toUpperCase()}${tryId.slice(1)}`;
  return {
    household: `Proof children household ${tryId}`,
    moveTo: `Proof moved household ${tryId}`,
    mover: { given: "Proofmover", family },
    event: `Proof family event ${tryId}`,
    group: `Proof children group ${tryId}`,
    /** A staff user who may read restricted adult details and is not a Community Admin. */
    reader: {
      key: `household_reader_${tryId}`,
      name: `Proof household reader ${tryId}`,
      description: "Reads households. Not a Community Admin.",
      permissions: [
        "access.users.view",
        "access.roles.view",
        "entitlements.view",
        "people.view",
        "people.restricted.read",
      ],
    },
  };
}

export type ChildrenData = ReturnType<typeof childrenData>;

export async function createHousehold(page: Page, name: string): Promise<void> {
  await button(page, "Create household").click();
  await label(page, "Household name (optional)").fill(name);
  await button(page, "Save household").click();
  await heading(page, "Household Details");
}

export async function backToList(page: Page): Promise<void> {
  await button(page, "Back to list").click();
  await button(page, "Create household").waitFor({ timeout: STEP_MS });
}

export async function addAdult(
  page: Page,
  name: { given: string; family: string },
): Promise<string> {
  await button(page, "Add adult").click();
  await button(page, "Create new adult").click();
  await label(page, "Given name").fill(name.given);
  await label(page, "Family name").fill(name.family);
  await button(page, "Save adult").click();
  await heading(page, "Household Details");
  return `${name.given} ${name.family}`;
}

/** Fails, without repeating anything, if the child's given name or date of birth is on the page. */
export async function assertChildAbsent(page: Page, tryId: string): Promise<void> {
  let shown: number;
  try {
    shown =
      (await page.getByText(minorNames(tryId).given).count()) +
      (await page.getByText(minorBirthDate()).count());
  } catch {
    throw new Error("the page could not be checked for the child's details");
  }
  if (shown !== 0) {
    throw new Error("a child's details are on the page before View");
  }
}

/** Adds the child and returns its id, read from the family the admin reads back. */
export async function addChild(page: Page, tryId: string): Promise<string> {
  const { given, family } = minorNames(tryId);
  const adult = guardianNames(tryId);
  let read: Promise<Response>;
  try {
    await button(page, "Add minor").click();
    await label(page, "Given name").fill(given);
    await label(page, "Family name").fill(family);
    await label(page, "Date of birth").fill(minorBirthDate());
    await label(page, "Guardian").selectOption({ label: `${adult.given} ${adult.family}` });
    // Only now: the read that followed the last adult may still have been on its way before this.
    read = posted(page, "/v1/households/read");
    await button(page, "Save minor").click();
    await heading(page, "Household Details");
  } catch {
    // A failed fill repeats what was typed.
    throw new Error("the child could not be added");
  }
  const body = (await (await read).json()) as {
    minors?: { children?: { personId?: unknown }[] };
  };
  const id = body.minors?.children?.[0]?.personId;
  if (typeof id !== "string") {
    throw new Error("the family was not read back with its child");
  }
  return id;
}

function viewButtons(page: Page, field: string) {
  return {
    view: button(page, `View ${field} for ${CHILD}`),
    hide: button(page, `Hide ${field} for ${CHILD}`),
  };
}

function confirmHeading(page: Page) {
  return page.getByRole("heading", { name: "Confirm it's you", exact: true });
}

/**
 * The Community Admin views the date of birth, which uses up any second-factor check the session
 * still holds from signing in. The View of the name is then refused with `fresh_required`, the name
 * is not on the page, and it shows only after the confirmation.
 */
export async function viewChild(page: Page, ctx: JourneyContext): Promise<void> {
  await assertChildAbsent(page, ctx.tryId);
  const birth = viewButtons(page, "date of birth");
  await birth.view.click();
  await confirmHeading(page).or(birth.hide).first().waitFor({ timeout: STEP_MS });
  if (await confirmHeading(page).isVisible()) {
    await confirmFreshSecondFactor(page, ctx);
  }
  await birth.hide.waitFor({ timeout: STEP_MS });

  const name = viewButtons(page, "name");
  const answered = posted(page, MINOR_VIEW_PATH);
  await name.view.click();
  const answer = await answered;
  if (answer.status() !== 403) {
    throw new Error(`a View with no fresh second factor answered ${String(answer.status())}`);
  }
  const body = (await answer.json().catch(() => undefined)) as { code?: unknown } | undefined;
  if (body?.code !== "fresh_required") {
    throw new Error("a View with no fresh second factor was not refused as fresh_required");
  }
  await confirmHeading(page).waitFor({ timeout: STEP_MS });
  const { given, family } = minorNames(ctx.tryId);
  if ((await page.getByText(given).count()) !== 0) {
    throw new Error("a child's name is on the page before the second factor");
  }
  await confirmFreshSecondFactor(page, ctx);
  await name.hide.waitFor({ timeout: STEP_MS });
  if ((await page.getByText(`${given} ${family}`, { exact: true }).count()) === 0) {
    throw new Error("the child's name was not shown");
  }
  await ctx.checkScreens(page);
  await name.hide.click();
  await name.view.waitFor({ timeout: STEP_MS });
}

/**
 * The View request itself, sent with the staff user's own token. The refusal for the role is a 403
 * with no body; a 403 with a `code` is the second-factor check, which would mean the role let the
 * request through. The token stays in this function, and no failure here repeats anything.
 */
async function assertViewRefused(
  ctx: JourneyContext,
  read: Response,
  personId: string,
): Promise<void> {
  let answer: { status: number; text: string };
  try {
    const { authorization } = await read.request().allHeaders();
    if (authorization === undefined) {
      throw new Error("incomplete");
    }
    answer = await ctx.target.send({
      url: `${ctx.target.apiOrigin(ctx.zone)}${MINOR_VIEW_PATH}`,
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ communitySlug: ctx.communitySlug, personId, field: "name" }),
    });
  } catch {
    throw new Error("the staff user's View request could not be sent");
  }
  if (answer.status !== 403) {
    throw new Error(`a staff user's View of a child answered ${String(answer.status)}`);
  }
  if (answer.text !== "") {
    throw new Error(
      "a staff user's View was refused with a body: it was not the role that refused",
    );
  }
}

/**
 * A second staff user, in a browser context of its own with its problems counted, opens the family:
 * a count of children and nothing to View, and the server refuses the View asked for anyway.
 */
export async function childRefusedToSecondUser(
  admin: Page,
  reader: JourneyContext,
  family: { household: string; childId: string },
): Promise<void> {
  const browser = admin.context().browser();
  if (browser === null) {
    throw new Error("no browser to open the second user's context in");
  }
  const context = await newTargetContext(reader.target, browser, "light");
  try {
    const page = await context.newPage();
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(page);
    await startAsInvitee(page, reader);
    await openNavScreen(page, undefined, "Family Records");
    await heading(page, "Family Records");
    const read = posted(page, "/v1/households/read");
    await button(page, `View ${family.household}`).click();
    await see(page, "1 child in this family");
    if ((await page.getByRole("button", { name: /^View .+ for Child / }).count()) !== 0) {
      throw new Error("a staff user without the Community Admin role is offered a child's details");
    }
    await assertChildAbsent(page, reader.tryId);
    await reader.checkScreens(page);
    await assertViewRefused(reader, await read, family.childId);
    const { console, requests } = watch.counts();
    reader.checks.readerConsole = console;
    reader.checks.readerRequests = requests;
  } finally {
    await context.close();
  }
}

/** A family life event: added, deleted, seen under Deleted and restored. */
export async function lifeEvent(page: Page, ctx: JourneyContext, title: string): Promise<void> {
  await page.getByRole("tab", { name: "Life Events", exact: true }).click();
  await button(page, "Add life event").click();
  await label(page, "Title").fill(title);
  await button(page, "Save life event").click();
  const remove = button(page, `Delete ${title} for Family`);
  await remove.waitFor({ timeout: STEP_MS });
  await assertChildAbsent(page, ctx.tryId);
  await ctx.checkScreens(page);

  await remove.click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete life event", exact: true })
    .click();
  await see(page, "Life event deleted");

  await label(page, "Show life events").selectOption({ label: "Deleted" });
  await button(page, `Restore ${title} for Family`).waitFor({ timeout: STEP_MS });
  await assertChildAbsent(page, ctx.tryId);
  await button(page, `Restore ${title} for Family`).click();
  await see(page, "Life event restored");
  await label(page, "Show life events").selectOption({ label: "Current" });
  await remove.waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);
}

/** Moves an adult from the open family, then finds them in the family they went to. */
export async function moveAdult(
  page: Page,
  ctx: JourneyContext,
  adult: string,
  target: string,
): Promise<void> {
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  const move = button(page, `Move adult ${adult}`);
  await move.click();
  await heading(page, "Move Adult");
  await label(page, "Target household").selectOption({ label: target });
  await button(page, "Save move").click();
  await heading(page, "Household Details");
  await move.waitFor({ state: "detached", timeout: STEP_MS });
  // The family that still has the child, then the family list.
  await assertChildAbsent(page, ctx.tryId);
  await backToList(page);
  await assertChildAbsent(page, ctx.tryId);
  await button(page, `View ${target}`).click();
  await move.waitFor({ timeout: STEP_MS });
  await assertChildAbsent(page, ctx.tryId);
  await ctx.checkScreens(page);
}

export async function createGroup(page: Page, name: string): Promise<void> {
  await openNavScreen(page, "Contacts & Members", "Groups");
  await heading(page, "Groups");
  // A community with no group yet offers the button in its empty state, and otherwise at the top.
  await button(page, "Create group").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Create group", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: STEP_MS });
}

/** Contact Details: the adult joins the group there, and the groups and activity show it. */
export async function contactShowsGroupsAndActivity(
  page: Page,
  ctx: JourneyContext,
  contact: { full: string; family: string },
  group: string,
): Promise<void> {
  await openNavScreen(page, "Contacts & Members", "All Contacts");
  await heading(page, "All Contacts");
  await label(page, "Search contacts").fill(contact.family);
  await button(page, "Search").click();
  await button(page, `View ${contact.full}`).waitFor({ timeout: STEP_MS });
  await assertChildAbsent(page, ctx.tryId);
  await button(page, `View ${contact.full}`).click();
  await heading(page, "Contact Details");

  const groups = page.getByRole("region", { name: "Groups & Ministries", exact: true }).first();
  await groups.getByLabel("Add to group", { exact: true }).fill(group);
  await page.getByRole("option", { name: group, exact: true }).click();
  await groups.getByRole("button", { name: "Add", exact: true }).click();
  await groups
    .getByRole("list", { name: "Groups and ministries", exact: true })
    .getByRole("link", { name: group, exact: true })
    .waitFor({ timeout: STEP_MS });

  const activity = page.getByRole("region", { name: "Activity Logs", exact: true }).first();
  for (const entry of [`Added to group: ${group}`, "Removed from a family", "Added to a family"]) {
    await activity.getByText(entry, { exact: true }).first().waitFor({ timeout: STEP_MS });
  }
  await assertChildAbsent(page, ctx.tryId);
  await ctx.checkScreens(page);
}
