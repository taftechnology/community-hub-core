import { randomUUID } from "node:crypto";

import type { Locator, Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { listMail } from "../../src/list-inbox.js";
import { openAdmin } from "../../src/screens.js";
import { createHousehold } from "../people-family.js";
import { setCommunity } from "./community.js";
import { TURNSTILE_TEST_TOKEN } from "./forms-data.js";
import { addField, createForm, deleteForm, readCommunityId, readSchema } from "./forms.js";
import { CONFIRM, useEmailedLink } from "./list-recipient.js";
import { openNavScreen } from "./nav.js";
import { waitForPlan } from "./plan.js";
import { contactNames } from "./synthetic.js";

// What a contact's own screen gathers from elsewhere: the family they are in, the forms they sent
// and their newsletter sign-up. Each is first looked for where it must not yet be.

const STEP_MS = 30_000;

/** `apps/admin/src/family-line.tsx`. */
const NO_FAMILY = "Not in a family";
const SIGNED_UP = "Signed up for the newsletter";
const NEWSLETTER = /^Newsletter: confirmed /;

export function historyData(tryId: string, journeyEmail: string) {
  const domain = journeyEmail.slice(journeyEmail.indexOf("@") + 1);
  return {
    given: "Proofhistory",
    family: contactNames(tryId).family,
    email: `proof-contacts-h-${tryId}@${domain}`,
    household: `Proof contact family ${tryId}`,
    form: { title: `Proof contact form ${tryId}` },
    nameLabel: "Proof sender name",
    emailLabel: "Proof sender email",
  };
}

type History = ReturnType<typeof historyData>;

function button(page: Page, name: string): Locator {
  return page.getByRole("button", { name, exact: true });
}

async function see(within: Page | Locator, value: string | RegExp): Promise<void> {
  await within.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
}

/** A form whose two answers are mapped to a contact, published. Returns its key. */
async function publishMappedForm(page: Page, data: History): Promise<string> {
  await openNavScreen(page, undefined, "Forms");
  await heading(page, "Forms");
  // "Create form" also shows while the list loads, and goes if the list turns out to be empty.
  await page
    .getByText("No forms yet", { exact: true })
    .or(page.getByRole("button", { name: /^Actions for / }))
    .first()
    .waitFor({ timeout: STEP_MS });
  await createForm(page);
  await page.getByLabel("Form title", { exact: true }).fill(data.form.title);
  await addField(page, "Short text", data.nameLabel);
  await page.getByLabel("Contact mapping", { exact: true }).selectOption({ label: "Full name" });
  await addField(page, "Email", data.emailLabel);
  await page.getByLabel("Contact mapping", { exact: true }).selectOption({ label: "Email" });
  await button(page, "Publish").click();
  await see(page, "Published.");
  const listed = page.waitForResponse(
    (response) => response.url().endsWith("/v1/forms/list") && response.status() === 200,
    { timeout: STEP_MS },
  );
  listed.catch(() => undefined);
  await button(page, "Back to Forms").click();
  const { forms } = (await (await listed).json()) as {
    forms?: { title?: string; slug?: string }[];
  };
  const slug = forms?.find((item) => item.title === data.form.title)?.slug;
  if (slug === undefined) {
    throw new Error("the published form is not in the list");
  }
  return slug;
}

/**
 * Call before the step that makes All Contacts read its list and its summary; the returned step
 * waits for both answers. Another page loaded before them aborts them.
 */
function watchContactList(page: Page): () => Promise<void> {
  const answered = Promise.all(
    ["/v1/people/list", "/v1/people/summary"].map((path) =>
      page.waitForResponse(
        (response) => response.url().endsWith(path) && response.status() === 200,
        { timeout: STEP_MS },
      ),
    ),
  );
  // Awaited later: a step that fails in between must not leave an unhandled rejection.
  answered.catch(() => undefined);
  return async () => {
    await answered;
  };
}

async function addContact(page: Page, data: History): Promise<void> {
  const opened = watchContactList(page);
  await openNavScreen(page, "Contacts & Members", "All Contacts");
  await heading(page, "All Contacts");
  // The first reads are let finish, so that the ones awaited below are the save's own.
  await opened();
  await button(page, "Add contact").click();
  await page.getByLabel("Given name", { exact: true }).fill(data.given);
  await page.getByLabel("Family name", { exact: true }).fill(data.family);
  await page.getByLabel("Email", { exact: true }).fill(data.email);
  const saved = watchContactList(page);
  await button(page, "Save contact").click();
  await button(page, "Save contact").waitFor({ state: "detached", timeout: STEP_MS });
  await saved();
}

/**
 * Opens the contact from a fresh load, and waits for the screen's own reads of the newsletter and
 * the activity, so that a line that isn't there is absent and not merely late.
 */
async function openContact(page: Page, ctx: JourneyContext, data: History): Promise<Locator> {
  await openAdmin(page, ctx.adminUrl, "/contacts");
  await setCommunity(page, ctx);
  await heading(page, "All Contacts");
  await page.getByLabel("Search contacts", { exact: true }).fill(data.family);
  await button(page, "Search").click();
  const read = Promise.all(
    ["/v1/newsletter/contact-status", "/v1/people/activity"].map((path) =>
      page.waitForResponse(
        (response) => response.url().endsWith(path) && response.status() === 200,
        { timeout: STEP_MS },
      ),
    ),
  );
  read.catch(() => undefined);
  await button(page, `View ${data.given} ${data.family}`).click();
  await heading(page, "Contact Details");
  await read;
  return page.getByRole("region", { name: "Activity Logs", exact: true }).first();
}

async function joinFamily(page: Page, ctx: JourneyContext, data: History): Promise<void> {
  await waitForPlan(page, ctx, { label: "Family Records" });
  await openNavScreen(page, undefined, "Family Records");
  await heading(page, "Family Records");
  await createHousehold(page, data.household);
  await button(page, "Add adult").click();
  await heading(page, "Add Adult");
  await page.getByLabel("Search adults", { exact: true }).fill(data.family);
  await button(page, "Search").click();
  await button(page, `Add to household ${data.given} ${data.family}`).click();
  await heading(page, "Household Details");
}

/** The form and the newsletter sign-up, sent as a visitor to the parish's website would. */
async function sendAsVisitor(
  ctx: JourneyContext,
  community: string,
  slug: string,
  data: History,
): Promise<void> {
  const api = ctx.target.apiOrigin(ctx.zone);
  const fields = await readSchema(ctx, community, slug);
  const post = async (path: string, body: object, status: number, what: string) => {
    const answer = await ctx.target.send({
      url: `${api}${path}`,
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (answer.status !== status) {
      throw new Error(`${what} answered ${String(answer.status)}`);
    }
  };
  await post(
    "/v1/public/forms/submissions",
    {
      community,
      form: slug,
      version: fields.version,
      token: randomUUID(),
      turnstile_token: TURNSTILE_TEST_TOKEN,
      under_18: false,
      answers: {
        [fields.key(data.nameLabel)]: `${data.given} ${data.family}`,
        [fields.key(data.emailLabel)]: data.email,
      },
    },
    201,
    "the contact's form",
  );
  await post(
    "/v1/public/newsletter/sign-ups",
    {
      community,
      first_name: data.given,
      last_name: data.family,
      email: data.email,
      under_18: false,
      turnstile_token: randomUUID(),
    },
    200,
    "the newsletter sign-up",
  );
}

export async function contactHistory(page: Page, ctx: JourneyContext): Promise<void> {
  const data = historyData(ctx.tryId, ctx.email);
  const sentLine = `Submitted form: ${data.form.title}`;
  const community = await readCommunityId(page, ctx);
  let formMade = false;
  let cleared = false;
  try {
    formMade = true;
    const slug = await publishMappedForm(page, data);
    await addContact(page, data);

    let activity = await openContact(page, ctx, data);
    await see(page, NO_FAMILY);
    if ((await activity.getByText(sentLine, { exact: true }).count()) !== 0) {
      throw new Error("the contact shows a form before one was sent");
    }

    await joinFamily(page, ctx, data);
    await sendAsVisitor(ctx, community, slug, data);
    const link = await listMail(ctx.inbox).confirmationLink(data.email);

    activity = await openContact(page, ctx, data);
    await see(page, `Member in ${data.household}`);
    await see(activity, sentLine);
    if ((await page.getByText(NEWSLETTER).count()) !== 0) {
      throw new Error("the contact shows a newsletter sign-up that was never confirmed");
    }

    await useEmailedLink(page, ctx, link, CONFIRM);
    activity = await openContact(page, ctx, data);
    await see(page, NEWSLETTER);
    await see(activity, SIGNED_UP);
    await see(activity, sentLine);
    await ctx.checkScreens(page);

    // Deleting the form deletes what the contact sent with it.
    await deleteForm(page, ctx, data.form);
    cleared = true;
  } finally {
    if (formMade && !cleared) {
      try {
        await deleteForm(page, ctx, data.form);
      } catch {
        // The first failure is the one to report.
        ctx.out.log("people-contacts: the form and what was sent with it could not be deleted");
      }
    }
  }
}
