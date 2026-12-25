import { isDeepStrictEqual } from "node:util";

import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { publishEvent } from "./events.js";
import type { MemberAnswer, MemberClient } from "./member.js";
import { openNavScreen } from "./nav.js";
import { bulletinFile, eventDetails, massTimesText, noticeText } from "./synthetic.js";

// The steps of `app-member`: what the journey's staff user does on the admin's screens, and how
// the parishioner's answers from the app's routes are read. No error here carries a body, a name,
// an address, a session or a link: a step is named, with the status it got.

const STEP_MS = 30_000;
/** How long one search of All Contacts may take to show a new contact, and how often it is asked. */
const SEARCH_MS = 10_000;
const SEARCHES = 6;

export const NOT_AVAILABLE = {
  success: false,
  message: "This parish is not available in the app.",
};
export const UNAUTHENTICATED = { message: "Unauthenticated." };
const NO_CHECK = "Please check your answers.";
/** What the app's guest RSVP answers to a body with no bot-check token. */
export const NO_BOT_CHECK = { message: NO_CHECK, errors: { turnstile_token: [NO_CHECK] } };

/** A part of the run that the owner had to set up and did not. The journey does not pass. */
export class NeedsSetUp extends Error {
  constructor(part: string) {
    super(`needs set-up: ${part}`);
    this.name = "NeedsSetUp";
  }
}

/** The answer's JSON, when it has the expected status and, unless asked otherwise, success. */
export function accepted(step: string, answer: MemberAnswer): Record<string, unknown> {
  const body = answer.body as Record<string, unknown> | undefined;
  if (answer.status !== 200 || body === undefined || body === null) {
    throw new Error(`app-member: ${step} answered ${String(answer.status)}`);
  }
  if (body.success !== true && body.status !== "success") {
    throw new Error(`app-member: ${step} answered 200 without success`);
  }
  return body;
}

/** The answer's `data` list. */
export function listed(step: string, answer: MemberAnswer): Record<string, unknown>[] {
  const data = accepted(step, answer).data;
  if (!Array.isArray(data)) {
    throw new Error(`app-member: ${step} answered without a list`);
  }
  return data as Record<string, unknown>[];
}

/** A refusal must be the product's own: this status and this body, nothing else. */
export function refused(step: string, answer: MemberAnswer, status: number, body: unknown): void {
  if (answer.status !== status || !isDeepStrictEqual(answer.body, body)) {
    throw new Error(
      `app-member: ${step} was not refused as expected (answered ${String(answer.status)})`,
    );
  }
}

export function memberDetails(ctx: JourneyContext) {
  const family = `Proof${ctx.tryId.charAt(0).toUpperCase()}${ctx.tryId.slice(1)}`;
  return {
    // A new address each try, so it has no sign-in starts and no account from an earlier try.
    email: `proof-member-${ctx.tryId}@inbox.${ctx.zone}`,
    guestEmail: `proof-guest-${ctx.tryId}@inbox.${ctx.zone}`,
    name: `Proofmember ${family}`,
    family,
    spouse: `Proofspouse ${family}`,
    guest: `Proofguest ${family}`,
  };
}

/** A small PDF of this try's own, in ASCII, so that its bytes survive being read as text. */
export function certificateFile(tryId: string): { name: string; bytes: Buffer } {
  const { bytes } = bulletinFile(tryId);
  return {
    name: `proof-certificate-${tryId}.pdf`,
    bytes: Buffer.concat([bytes, Buffer.from(`\n% certificate ${tryId}\n`)]),
  };
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function openScreen(page: Page, group: string | undefined, label: string): Promise<void> {
  await openNavScreen(page, group, label);
  await page.getByRole("heading", { name: label, exact: true }).waitFor({ timeout: STEP_MS });
}

export interface Content {
  noticeTitle: string;
  bulletinTitle: string;
  massTimes: string;
  event: ReturnType<typeof eventDetails>;
}

export function contentFor(tryId: string): Content {
  return {
    noticeTitle: noticeText(tryId).title,
    bulletinTitle: bulletinFile(tryId).title,
    massTimes: massTimesText(tryId),
    event: eventDetails(`app ${tryId}`),
  };
}

/** A Community Admin's own notice starts as approved, so creating it is enough. */
async function createNotice(page: Page, ctx: JourneyContext): Promise<void> {
  const { title, body } = noticeText(ctx.tryId);
  await openScreen(page, "Engagement", "Notice Board");
  await button(page, "Create notice").first().click();
  await page.getByLabel("Title", { exact: true }).fill(title);
  const editor = page
    .getByRole("textbox", { name: "Description", exact: true })
    .and(page.locator('[contenteditable="true"]'));
  await editor.waitFor({ timeout: STEP_MS });
  await editor.fill(body);
  await button(page, "Create notice").click();
  await status(page, "Notice saved");
  await ctx.checkScreens(page);
}

async function publishBulletin(page: Page, ctx: JourneyContext): Promise<void> {
  const file = bulletinFile(ctx.tryId);
  await openScreen(page, "Engagement", "Bulletins");
  await button(page, "Create bulletin").first().click();
  await page.getByLabel("Title", { exact: true }).fill(file.title);
  await page
    .getByLabel("PDF file", { exact: true })
    .setInputFiles({ name: file.name, mimeType: "application/pdf", buffer: file.bytes });
  await page.getByText(`PDF ready: ${file.name}`, { exact: true }).waitFor({ timeout: STEP_MS });
  await page.getByLabel("Status", { exact: true }).selectOption({ label: "Publish" });
  await button(page, "Save").click();
  await status(page, "Bulletin saved");
  await ctx.checkScreens(page);
}

export async function deleteBulletin(page: Page, title: string): Promise<void> {
  await openScreen(page, "Engagement", "Bulletins");
  await button(page, `Delete ${title}`).click();
  await button(page, "Delete").click();
  await status(page, "Bulletin deleted");
}

async function saveMassTimes(page: Page, ctx: JourneyContext, text: string): Promise<void> {
  await openScreen(page, "Engagement", "Mass Times");
  await page
    .getByText("Loading...", { exact: true })
    .waitFor({ state: "detached", timeout: STEP_MS });
  const editor = page
    .getByRole("textbox", { name: "Schedule Content", exact: true })
    .and(page.locator('[contenteditable="true"]'));
  await editor.waitFor({ timeout: STEP_MS });
  await editor.fill(text);
  await button(page, "Save").click();
  await status(page, "Saved");
  await ctx.checkScreens(page);
}

/** The parish's own content for the app to read: an event, Mass times, a notice and a bulletin. */
export async function makeContent(
  page: Page,
  ctx: JourneyContext,
  content: Content,
): Promise<void> {
  await openNavScreen(page, "Engagement", "Events");
  await publishEvent(page, content.event, { requireRsvp: true });
  await ctx.checkScreens(page);
  await saveMassTimes(page, ctx, content.massTimes);
  await createNotice(page, ctx);
  // The bulletin last: it is public, and the journey deletes it once the app has listed it.
  await publishBulletin(page, ctx);
}

/**
 * The app's register call saves the contact after it has answered, and only an address a contact
 * holds is sent a code. So the staff user's All Contacts is searched until the new contact is on
 * it, and only then is a code asked for. This costs no email.
 */
export async function waitForContact(
  page: Page,
  member: ReturnType<typeof memberDetails>,
): Promise<void> {
  await openScreen(page, "Contacts & Members", "All Contacts");
  const search = async (term: string) => {
    await page.getByLabel("Search contacts", { exact: true }).fill(term);
    await button(page, "Search").click();
  };
  const row = button(page, `View ${member.name}`);
  for (let attempt = 1; attempt <= SEARCHES; attempt += 1) {
    await search(member.family);
    try {
      await row.waitFor({ timeout: SEARCH_MS });
      return;
    } catch {
      // Cleared, so that the next search asks the server again.
      await search("");
    }
  }
  throw new Error("app-member: the registered member never appeared in All Contacts");
}

/** Staff answer the request with a PDF, which marks it Completed. */
export async function answerCertificate(
  page: Page,
  ctx: JourneyContext,
  reference: string,
  file: ReturnType<typeof certificateFile>,
): Promise<void> {
  await openScreen(page, undefined, "Certifications");
  await page.getByLabel("Search by Ref #, Name, Email...", { exact: true }).fill(reference);
  await button(page, `Actions for ${reference}`).click();
  await page.getByRole("menuitem", { name: "Manage request", exact: true }).click();
  await page
    .getByLabel("Certificate PDF", { exact: true })
    .setInputFiles({ name: file.name, mimeType: "application/pdf", buffer: file.bytes });
  await button(page, "Upload & Mark Completed").click();
  await status(page, "Certificate uploaded and the request marked Completed.");
  await ctx.checkScreens(page);
  await button(page, "Close").click();
}

/**
 * Opens the certificate's signed link with no session, as the phone's browser does. A rehearsal's
 * bucket stand-in serves plain http on loopback; anywhere else the link must be https. The link is
 * a secret for as long as it lives, so no failure here repeats it.
 */
export async function openSignedLink(
  ctx: JourneyContext,
  url: string,
): Promise<{ status: number; bytes: Buffer }> {
  const loopback = ctx.target.name === "local" && url.startsWith("http://127.0.0.1:");
  if (!loopback && !url.startsWith("https://")) {
    throw new Error("app-member: the certificate's link is not https");
  }
  try {
    if (loopback) {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(STEP_MS),
      });
      return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
    }
    const answer = await ctx.target.send({ url, method: "GET", headers: {} });
    return { status: answer.status, bytes: Buffer.from(answer.text) };
  } catch {
    throw new Error("app-member: the certificate's link could not be opened");
  }
}

/** The second parish's own home, asked with no session: a refusal there must not be a dead route. */
export async function parishHomeAnswers(client: MemberClient, step: string): Promise<void> {
  accepted(
    step,
    await client.call("GET", "/api/mobile-app/settings", undefined, { anonymous: true }),
  );
}
