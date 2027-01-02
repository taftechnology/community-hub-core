import type { Page, Response } from "@playwright/test";

import { readMessage } from "../../src/inbox.js";
import type { JourneyContext } from "../../src/journey.js";
import { openAdmin } from "../../src/screens.js";
import { setCommunity } from "./community.js";
import { TURNSTILE_TEST_TOKEN, type FormData_ } from "./forms-data.js";
import { openNavScreen } from "./nav.js";
import { breathe } from "./pace.js";
import { keepInvitationCode } from "./invite.js";
import { confirmFreshSecondFactor } from "./second-factor.js";
import { openSettingsScreen } from "./sign-in.js";
import type { eventDetails } from "./synthetic.js";
import type { Website, WebsiteAnswer } from "./website.js";

// The steps of the forms journey: what staff do in the admin and what a visitor sends from the
// parish's website. A child's made-up name is typed by the visitor and shown to the Community Admin;
// it is never put in an error, a log or a locator whose failure message would repeat it.

const STEP_MS = 30_000;

/** A child's details are asked for here; the first answer on a used-up check is a 403. */
export const CHILD_VIEW_PATH = "/v1/enquiries/child-field/view";

const CHILD_ENQUIRY = "Child's submission";
const CHILD_HELD =
  "Child's submission. The details are held securely and can be opened only by a Community Admin.";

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

async function screen(page: Page, name: "Forms" | "Enquiries"): Promise<void> {
  await openNavScreen(page, undefined, name);
  await heading(page, name);
}

/** The JSON of the answer to the admin's own request, made by what `act` does. */
async function answerTo<T>(page: Page, path: string, act: () => Promise<void>): Promise<T> {
  const answered = page.waitForResponse(
    (response: Response) => response.url().endsWith(path) && response.status() === 200,
    { timeout: STEP_MS },
  );
  // If `act` fails first, that failure is the one to report.
  answered.catch(() => undefined);
  await act();
  return (await (await answered).json()) as T;
}

/** The community's id, which a public request names. Read from the admin's own list of them. */
export async function readCommunityId(page: Page, ctx: JourneyContext): Promise<string> {
  // A reload while the last screen is still loading would also abort its requests.
  await breathe(page);
  const list = await answerTo<{ communities?: { id?: string; slug?: string }[] }>(
    page,
    "/v1/access/communities/list",
    async () => {
      await openAdmin(page, ctx.adminUrl);
      await setCommunity(page, ctx);
    },
  );
  await breathe(page);
  const id = list.communities?.find((item) => item.slug === ctx.communitySlug)?.id;
  if (id === undefined) {
    throw new Error("the admin did not list this community");
  }
  return id;
}

/** The parish website's address, saved where staff save it: at the foot of the Forms screen. */
export async function saveWebsiteAddress(page: Page, origin: string): Promise<void> {
  await screen(page, "Forms");
  await label(page, "Website address").fill(origin);
  await button(page, "Add address").click();
  // A resumed run saved it already.
  await page
    .getByText("Website address added.", { exact: true })
    .or(page.getByText("That address is already listed.", { exact: true }))
    .first()
    .waitFor({ timeout: STEP_MS });
}

/** A community with no form of its own shows only "Install ready-made forms". */
export async function createForm(page: Page): Promise<void> {
  const create = button(page, "Create form");
  const install = button(page, "Install ready-made forms");
  await create.or(install).first().waitFor({ timeout: STEP_MS });
  if (!(await create.isVisible())) {
    await install.click();
  }
  await create.click();
  await heading(page, "New form");
}

export async function addField(page: Page, type: string, name: string): Promise<void> {
  await button(page, `Add ${type}`).click();
  await label(page, "Label").fill(name);
}

/** A choice, a question that shows only for "Yes", and a file. Published; returns the form key. */
export async function buildForm(page: Page, ctx: JourneyContext, form: FormData_): Promise<string> {
  await createForm(page);
  await label(page, "Form title").fill(form.title);
  await addField(page, "Short text", form.nameLabel);
  await addField(page, "Radio buttons", form.choiceLabel);
  await label(page, "Option 1 label").fill("Yes");
  await button(page, "Add option").click();
  await label(page, "Option 2 label").fill("No");
  await addField(page, "Short text", form.detailLabel);
  await label(page, "Show this only when").selectOption({ label: form.choiceLabel });
  await page
    .getByRole("group", { name: "Answer is one of these", exact: true })
    .getByRole("checkbox", { name: "Yes", exact: true })
    .check();
  // The file type is offered once the server has answered that it takes uploads.
  await button(page, "Save draft").click();
  await see(page, "Draft saved.");
  await addField(page, "File", form.fileLabel);
  await button(page, "Publish").click();
  await see(page, "Published.");
  await ctx.checkScreens(page);

  const list = await answerTo<{ forms?: { title?: string; slug?: string }[] }>(
    page,
    "/v1/forms/list",
    async () => {
      await button(page, "Back to Forms").click();
    },
  );
  const slug = list.forms?.find((item) => item.title === form.title)?.slug;
  if (slug === undefined) {
    throw new Error("the published form is not in the list");
  }
  await ctx.checkScreens(page);
  return slug;
}

export interface PublishedFields {
  version: number;
  key(label: string): string;
}

/** The public schema, read with no website's `Origin`, as a server would. */
export async function readSchema(
  ctx: JourneyContext,
  community: string,
  slug: string,
): Promise<PublishedFields> {
  const answer = await ctx.target.send({
    url: `${ctx.target.apiOrigin(ctx.zone)}/v1/public/forms/schema?community=${community}&form=${slug}`,
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (answer.status !== 200) {
    throw new Error(`the published form's schema answered ${String(answer.status)}`);
  }
  const schema = JSON.parse(answer.text) as {
    version: number;
    fields: { key: string; label: string }[];
  };
  return {
    version: schema.version,
    key(name) {
      const field = schema.fields.find((item) => item.label === name);
      if (field === undefined) {
        throw new Error(`the published form has no field called ${name}`);
      }
      return field.key;
    },
  };
}

function expectStatus(answer: WebsiteAnswer, status: number, what: string): unknown {
  if (answer.blocked) {
    throw new Error(`${what}: the browser handed the page no answer`);
  }
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${String(status)}, got ${String(answer.status)}`);
  }
  return answer.body;
}

/** The product's refusal: this status with no body, which a page can read. */
function expectRefused(answer: WebsiteAnswer, status: number, what: string): void {
  if (expectStatus(answer, status, what) !== undefined) {
    throw new Error(`${what}: the refusal carried a body`);
  }
}

function referenceOf(body: unknown, what: string): string {
  const reference = (body as { reference?: unknown } | undefined)?.reference;
  if (typeof reference !== "string") {
    throw new Error(`${what}: no reference came back`);
  }
  return reference;
}

export interface Sent {
  community: string;
  slug: string;
  fields: PublishedFields;
  /** A new submission token each call. */
  newToken(): string;
}

/**
 * From the saved website: an upload, the file into the bucket and the submission, all accepted. Then
 * from a website that isn't saved, the same upload request and the same submission, and from the
 * saved one a submission with no bot-check token: each refused at an address that has just accepted.
 */
export async function submitFromWebsite(
  ctx: JourneyContext,
  sites: { parish: Website; unsaved: Website },
  sent: Sent,
  form: FormData_,
  onUpload: () => void,
): Promise<string> {
  const api = ctx.target.apiOrigin(ctx.zone);
  const uploads = `${api}/v1/public/forms/uploads`;
  const submissions = `${api}/v1/public/forms/submissions`;
  const { fields } = sent;
  const request = {
    community: sent.community,
    form: sent.slug,
    version: fields.version,
    field: fields.key(form.fileLabel),
    content_type: form.file.type,
    size: form.file.bytes.length,
    turnstile_token: TURNSTILE_TEST_TOKEN,
  };
  const granted = expectStatus(await sites.parish.post(uploads, request), 200, "the upload") as {
    upload: string;
    post: { url: string; fields: Record<string, string> };
  };
  onUpload();
  const stored = await sites.parish.upload(granted.post, form.file);
  if (stored.blocked || stored.status < 200 || stored.status > 204) {
    throw new Error("the bucket did not take the file");
  }
  const submission = {
    community: sent.community,
    form: sent.slug,
    version: fields.version,
    token: sent.newToken(),
    turnstile_token: TURNSTILE_TEST_TOKEN,
    under_18: false,
    answers: {
      [fields.key(form.nameLabel)]: form.visitorName,
      [fields.key(form.choiceLabel)]: "Yes",
      [fields.key(form.detailLabel)]: form.visitorDetail,
      [fields.key(form.fileLabel)]: { upload: granted.upload, name: form.file.name },
    },
  };
  const reference = referenceOf(
    expectStatus(await sites.parish.post(submissions, submission), 201, "the submission"),
    "the submission",
  );
  expectRefused(
    await sites.unsaved.post(submissions, submission),
    404,
    "the same submission from an unsaved website",
  );
  expectRefused(
    await sites.unsaved.post(uploads, request),
    404,
    "the same upload request from an unsaved website",
  );
  const { turnstile_token: left, ...noToken } = submission;
  void left;
  expectRefused(
    await sites.parish.post(submissions, { ...noToken, token: sent.newToken() }),
    400,
    "a submission with no bot-check token",
  );
  return reference;
}

/** A child's submission from the saved website, with no file. */
export async function submitForChild(
  ctx: JourneyContext,
  parish: Website,
  sent: Sent,
  form: FormData_,
): Promise<string> {
  const { fields } = sent;
  const answer = await parish
    .post(`${ctx.target.apiOrigin(ctx.zone)}/v1/public/forms/submissions`, {
      community: sent.community,
      form: sent.slug,
      version: fields.version,
      token: sent.newToken(),
      turnstile_token: TURNSTILE_TEST_TOKEN,
      under_18: true,
      answers: {
        [fields.key(form.nameLabel)]: form.childName,
        [fields.key(form.choiceLabel)]: "Yes",
        [fields.key(form.detailLabel)]: form.childDetail,
      },
    })
    .catch(() => {
      // The failure could repeat what was sent.
      throw new Error("the child's submission could not be sent");
    });
  return referenceOf(expectStatus(answer, 201, "the child's submission"), "the child's submission");
}

/** A public RSVP from the saved website, to the event the app's list shows under this title. */
export async function rsvpFromWebsite(
  ctx: JourneyContext,
  parish: Website,
  community: string,
  event: ReturnType<typeof eventDetails>,
  form: FormData_,
): Promise<void> {
  const listed = await ctx.target.send({
    url: `https://${ctx.communitySlug}.${ctx.zone}/api/mobile-app/events`,
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (listed.status !== 200) {
    throw new Error(`the app's event list answered ${String(listed.status)}`);
  }
  const list = JSON.parse(listed.text) as { data?: { id?: unknown; title?: unknown }[] };
  const id = list.data?.find((item) => item.title === event.title)?.id;
  if (typeof id !== "string") {
    throw new Error("the published event is not in the app's list");
  }
  const answer = await parish.post(`${ctx.target.apiOrigin(ctx.zone)}/v1/public/events/rsvps`, {
    community,
    event: id,
    name: form.rsvp.name,
    email: form.rsvp.email,
    status: "attending",
    under_18: false,
    turnstile_token: TURNSTILE_TEST_TOKEN,
  });
  expectStatus(answer, 200, "the public RSVP");
}

export async function seeRsvp(
  page: Page,
  ctx: JourneyContext,
  event: ReturnType<typeof eventDetails>,
  form: FormData_,
): Promise<void> {
  await openNavScreen(page, "Engagement", "Events");
  await heading(page, "Events");
  await button(page, `RSVP report for ${event.title}`).click();
  await see(page, form.rsvp.name);
  await ctx.checkScreens(page);
}

async function openEnquiry(page: Page, reference: string): Promise<void> {
  await screen(page, "Enquiries");
  await button(page, reference).first().click();
  await heading(page, "Enquiry");
}

export async function deleteEnquiry(page: Page, reference: string): Promise<void> {
  await openEnquiry(page, reference);
  await button(page, "Delete").click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await see(page, "Enquiry deleted.");
}

/** Deletes the form, and with it every submission and the files they hold. */
export async function deleteForm(
  page: Page,
  ctx: JourneyContext,
  form: { title: string },
): Promise<void> {
  // A fresh load, so that no dialog or half-filled builder is in the way.
  await openAdmin(page, ctx.adminUrl);
  await setCommunity(page, ctx);
  await screen(page, "Forms");
  await button(page, `Actions for ${form.title}`).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await see(page, "Form deleted.");
}

/** Fetches the address the admin was handed for a file, with no session. */
async function readFile(ctx: JourneyContext, url: string): Promise<Uint8Array> {
  const local = ctx.target.name === "local" && url.startsWith("http://127.0.0.1:");
  if (!url.startsWith("https://") && !local) {
    throw new Error("the file's address is not https");
  }
  try {
    const answer = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(STEP_MS) });
    if (answer.status !== 200) {
      throw new Error("refused");
    }
    return new Uint8Array(await answer.arrayBuffer());
  } catch {
    // The address is a signed one: it is never repeated.
    throw new Error("the enquiry's file did not open");
  }
}

/** Staff open the enquiry and its file, and the file is the one the visitor sent. */
export async function openEnquiryAndFile(
  page: Page,
  ctx: JourneyContext,
  reference: string,
  form: FormData_,
): Promise<void> {
  await openEnquiry(page, reference);
  await see(page, form.visitorName);
  await see(page, form.visitorDetail);
  await see(page, `${form.file.name} (PDF, ${String(form.file.bytes.length)} bytes)`);
  await ctx.checkScreens(page);
  const link = await answerTo<{ url?: string }>(page, "/v1/enquiries/attachment/open", async () => {
    await button(page, `Open ${form.fileLabel}`).click();
  });
  const bytes = await readFile(ctx, link.url ?? "");
  if (Buffer.compare(Buffer.from(bytes), Buffer.from(form.file.bytes)) !== 0) {
    throw new Error("the enquiry's file is not the file the visitor sent");
  }
}

/** The custom role, made by the Community Admin, then an invitation that carries it. */
export async function inviteReader(
  page: Page,
  ctx: JourneyContext,
  address: string,
  form: FormData_,
): Promise<void> {
  const { reader } = form;
  await breathe(page);
  await openSettingsScreen(page, "Users & Roles");
  const create = page.locator("form").filter({ has: button(page, "Create custom role") });
  await create.getByLabel("Custom role key", { exact: true }).fill(reader.key);
  await create.getByLabel("Name", { exact: true }).fill(reader.name);
  await create.getByLabel("Description", { exact: true }).fill(reader.description);
  for (const permission of reader.permissions) {
    await create.getByRole("checkbox", { name: permission, exact: true }).check();
  }
  await button(page, "Create custom role").click();
  // The role's list shows its key. Its name is also a hidden option of the invitation form's list.
  await see(page, reader.key);

  const invite = page.locator("#invite-user");
  await invite.getByLabel("Email", { exact: true }).fill(address);
  await invite.getByLabel("Role", { exact: true }).selectOption({ label: reader.name });
  await invite.getByRole("button", { name: "Send invitation", exact: true }).click();
  await keepInvitationCode(page, ctx, address);
  await page
    .getByRole("status")
    .filter({ hasText: `Invitation sent to ${address}` })
    .waitFor({ timeout: STEP_MS });
  const fragment = await readMessage(ctx.inbox, { recipient: address, kind: "invitation" });
  ctx.store.setSecret(address, "inviteLink", fragment);
}

async function assertAbsent(page: Page, form: FormData_): Promise<void> {
  const shown =
    (await page.getByText(form.childName).count()) +
    (await page.getByText(form.childDetail).count());
  if (shown !== 0) {
    throw new Error("a child's details are on the page before they were opened");
  }
}

/**
 * The View request itself, sent with the staff user's own token. The refusal for the role is a 403
 * with no body; a 403 with a `code` is the second-factor check, which would mean the role let the
 * request through. The token stays in this function, and no failure here repeats anything.
 */
async function assertViewRefused(
  ctx: JourneyContext,
  enquiry: Response,
  fieldKey: string,
): Promise<void> {
  let answer: { status: number; text: string };
  try {
    const { authorization } = await enquiry.request().allHeaders();
    const { id } = (await enquiry.json()) as { id?: unknown };
    if (authorization === undefined || typeof id !== "string") {
      throw new Error("incomplete");
    }
    answer = await ctx.target.send({
      url: `${ctx.target.apiOrigin(ctx.zone)}${CHILD_VIEW_PATH}`,
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ communitySlug: ctx.communitySlug, submissionId: id, fieldKey }),
    });
  } catch {
    throw new Error("the staff user's View request could not be sent");
  }
  if (answer.status !== 403) {
    throw new Error(`a staff user's View of a child's answer answered ${String(answer.status)}`);
  }
  if (answer.text !== "") {
    throw new Error(
      "a staff user's View was refused with a body: it was not the role that refused",
    );
  }
}

/**
 * A staff user who reads enquiries opens the child's one, is offered nothing of the child's, and is
 * refused by the server on asking anyway.
 */
export async function childRefusedToStaff(
  page: Page,
  ctx: JourneyContext,
  reference: string,
  form: FormData_,
  fieldKey: string,
): Promise<void> {
  // The page's own request for the enquiry: it carries the token, and its answer the enquiry's id.
  const enquiry = page.waitForResponse(
    (response: Response) =>
      response.url().endsWith("/v1/enquiries/get") && response.status() === 200,
    { timeout: STEP_MS },
  );
  enquiry.catch(() => undefined);
  await openEnquiry(page, reference);
  await see(page, CHILD_HELD);
  if ((await page.getByRole("button", { name: /^(View|Download) / }).count()) !== 0) {
    throw new Error("a staff user without the Community Admin role is offered a child's details");
  }
  await assertAbsent(page, form);
  await ctx.checkScreens(page);
  await assertViewRefused(ctx, await enquiry, fieldKey);
}

/** Waits for a child's answer to show, and fails without repeating it. */
async function seeChildAnswer(page: Page, value: string): Promise<void> {
  try {
    await see(page, value);
  } catch {
    throw new Error("the child's answer was not shown");
  }
}

/**
 * The Community Admin opens two answers. The first uses up the second-factor check the session may
 * still hold from signing in, so the second must be refused until the admin confirms again.
 */
export async function openChildAsAdmin(
  page: Page,
  ctx: JourneyContext,
  reference: string,
  form: FormData_,
): Promise<void> {
  // The admin's own enquiry is still open, and the nav leaves an open enquiry as it is.
  await button(page, "Back to enquiries").click();
  await heading(page, "Enquiries");
  await page
    .getByRole("row")
    .filter({ hasText: reference })
    .getByText(CHILD_ENQUIRY, { exact: true })
    .waitFor({ timeout: STEP_MS });
  await openEnquiry(page, reference);
  const confirm = page.getByRole("heading", { name: "Confirm it's you", exact: true });
  const viewName = button(page, `View ${form.nameLabel}`);
  await viewName.waitFor({ timeout: STEP_MS });
  await assertAbsent(page, form);
  await ctx.checkScreens(page);

  await viewName.click();
  const nameShown = button(page, `Hide ${form.nameLabel}`);
  await confirm.or(nameShown).first().waitFor({ timeout: STEP_MS });
  if (await confirm.isVisible()) {
    await confirmFreshSecondFactor(page, ctx);
  }
  await nameShown.waitFor({ timeout: STEP_MS });
  await seeChildAnswer(page, form.childName);

  await button(page, `View ${form.detailLabel}`).click();
  const detailShown = button(page, `Hide ${form.detailLabel}`);
  await confirm.or(detailShown).first().waitFor({ timeout: STEP_MS });
  if (!(await confirm.isVisible())) {
    throw new Error("a child's answer was shown without a fresh second factor");
  }
  if ((await page.getByText(form.childDetail).count()) !== 0) {
    throw new Error("a child's answer is on the page before the second factor");
  }
  await confirmFreshSecondFactor(page, ctx);
  await detailShown.waitFor({ timeout: STEP_MS });
  await seeChildAnswer(page, form.childDetail);

  // Opening it deleted nothing (ADR 0035): it is still listed.
  await button(page, "Back to enquiries").click();
  await button(page, reference).first().waitFor({ timeout: STEP_MS });
}

/**
 * Prints the enquiry that is open. The browser's print window is replaced by a count, and the page
 * is looked at as it would print: the sheet, and nothing of the screen around it. The print rules
 * are a stylesheet, so a content policy that refused it would leave the whole screen.
 */
export async function printEnquiry(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen = globalThis as unknown as { print: () => void; proofPrints?: number };
    seen.proofPrints = 0;
    seen.print = () => {
      seen.proofPrints = (seen.proofPrints ?? 0) + 1;
    };
  });
  await button(page, "Print").click();
  await page.emulateMedia({ media: "print" });
  try {
    await page.getByText(/^Printed /).waitFor({ timeout: STEP_MS });
    if (await button(page, "Back to enquiries").isVisible()) {
      throw new Error("printing an enquiry would print the whole screen");
    }
  } finally {
    await page.emulateMedia({ media: null });
  }
  const prints = await page.evaluate(
    () => (globalThis as unknown as { proofPrints?: number }).proofPrints,
  );
  if (prints !== 1) {
    throw new Error("Print did not open the print window once");
  }
}
