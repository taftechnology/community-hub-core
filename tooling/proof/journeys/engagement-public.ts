import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import {
  appHomeTitle,
  bulletinFile,
  contactNames,
  eventDetails,
  noticeText,
} from "./lib/synthetic.js";

const STEP_MS = 30_000;
/**
 * Unpublishing deletes the public copy and clears the files address's cache at once. A browser may
 * keep its own copy for an hour, which these reads do not: each is a fresh request.
 */
const REFUSE_WITHIN_MS = 5 * 60 * 1000;
const POLL_MS = 5_000;

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function fill(page: Page, label: string, value: string): Promise<void> {
  await page.getByLabel(label, { exact: true }).fill(value);
}

async function openScreen(page: Page, group: string, label: string): Promise<void> {
  await openNavScreen(page, group, label);
  await page.getByRole("heading", { name: label, exact: true }).waitFor({ timeout: STEP_MS });
}

/** Create, reject, approve, pin. A Community Admin's own notice starts as approved. */
async function notice(page: Page, ctx: JourneyContext): Promise<void> {
  const { title, body, rejectReason } = noticeText(ctx.runId);
  await openScreen(page, "Engagement", "Notice Board");
  await button(page, "Create notice").first().click();
  await fill(page, "Title", title);
  const editor = page
    .getByRole("textbox", { name: "Description", exact: true })
    .and(page.locator('[contenteditable="true"]'));
  await editor.waitFor({ timeout: STEP_MS });
  await editor.fill(body);
  await button(page, "Create notice").click();
  await status(page, "Notice saved");

  const choose = async (item: string) => {
    await button(page, `Actions for ${title}`).click();
    await page.getByRole("menuitem", { name: item, exact: true }).click();
  };
  await choose("Reject");
  await fill(page, "Reason (shown to staff)", rejectReason);
  await button(page, "Reject notice").click();
  await status(page, "Notice rejected");
  await choose("Approve");
  await status(page, "Notice approved");
  await choose("Pin");
  await status(page, "Notice pinned");
  await ctx.checkScreens(page);
}

/** The PDF's public address, as the parish app reads it: no session. */
async function publicPdfUrl(ctx: JourneyContext, title: string): Promise<string> {
  const answer = await ctx.target.send({
    url: `https://${ctx.communitySlug}.${ctx.zone}/api/mobile-app/bulletins`,
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (answer.status !== 200) {
    throw new Error(`the app's bulletin list answered ${String(answer.status)}`);
  }
  const list = JSON.parse(answer.text) as { data?: { title?: unknown; pdf_url?: unknown }[] };
  const url = list.data?.find((item) => item.title === title)?.pdf_url;
  if (typeof url !== "string") {
    throw new Error("the published bulletin is not in the app's list with a PDF");
  }
  return url;
}

/** Reads the address until it is refused, and says how long that took. */
async function waitUntilRefused(ctx: JourneyContext, url: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    const { status: code } = await ctx.target.publicFile(url);
    const took = Date.now() - started;
    if (code === 403 || code === 404) {
      ctx.out.log(
        `engagement-public: the unpublished PDF was refused after ${String(Math.round(took / 1000))} s`,
      );
      return;
    }
    if (took >= REFUSE_WITHIN_MS) {
      throw new Error("the public copy is still served after unpublishing");
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function deleteBulletin(page: Page, title: string): Promise<void> {
  await button(page, `Delete ${title}`).click();
  await button(page, "Delete").click();
  await status(page, "Bulletin deleted");
}

async function bulletin(page: Page, ctx: JourneyContext): Promise<void> {
  const file = bulletinFile(ctx.runId);
  await openScreen(page, "Engagement", "Bulletins");
  await button(page, "Create bulletin").first().click();
  await fill(page, "Title", file.title);
  await page
    .getByLabel("PDF file", { exact: true })
    .setInputFiles({ name: file.name, mimeType: "application/pdf", buffer: file.bytes });
  await page.getByText(`PDF ready: ${file.name}`, { exact: true }).waitFor({ timeout: STEP_MS });
  await page.getByLabel("Status", { exact: true }).selectOption({ label: "Publish" });

  // From the click on, the bulletin and its files may exist, so a failure deletes them.
  let deleted = false;
  try {
    await button(page, "Save").click();
    await status(page, "Bulletin saved");
    await ctx.checkScreens(page);

    const url = await publicPdfUrl(ctx, file.title);
    const published = await ctx.target.publicFile(url);
    if (published.status !== 200 || !published.text.startsWith("%PDF-")) {
      throw new Error("the published PDF did not open from the files address");
    }
    if (ctx.target.name === "local") {
      ctx.out.log(
        "engagement-public: no local files address; the public copy was read from the stand-in bucket",
      );
    }

    await page.getByRole("switch", { name: `Published ${file.title}`, exact: true }).click();
    await waitUntilRefused(ctx, url);
    await deleteBulletin(page, file.title);
    deleted = true;
  } finally {
    if (!deleted) {
      try {
        // Leave the screen and come back, so the list shows and not a half-filled form.
        await openNavScreen(page, undefined, "Dashboard");
        await openScreen(page, "Engagement", "Bulletins");
        await deleteBulletin(page, file.title);
      } catch {
        // The first failure is the one to report.
        ctx.out.log("engagement-public: the uploaded bulletin could not be deleted");
      }
    }
  }
}

/** A staff RSVP is for a contact, so one is added first. */
async function eventWithRsvp(page: Page, ctx: JourneyContext): Promise<void> {
  const { given, family } = contactNames(ctx.runId);
  const person = `${given} ${family}`;
  await openScreen(page, "Contacts & Members", "All Contacts");
  await button(page, "Add contact").click();
  await fill(page, "Given name", given);
  await fill(page, "Family name", family);
  await button(page, "Save contact").click();
  await fill(page, "Search contacts", family);
  await button(page, "Search").click();
  await button(page, `View ${person}`).waitFor({ timeout: STEP_MS });

  const event = eventDetails(ctx.runId);
  const nextStep = async (heading: string) => {
    await button(page, "Next").click();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor({ timeout: STEP_MS });
  };
  await openScreen(page, "Engagement", "Events");
  await button(page, "Create event").first().click();
  await fill(page, "Event title", event.title);
  await fill(page, "Description", event.description);
  await fill(page, "Categories", event.category);
  await page.getByLabel("Categories", { exact: true }).press("Enter");
  await nextStep("Date & Time");
  await fill(page, "Start date", event.date);
  await fill(page, "Start time", event.startTime);
  await fill(page, "End date", event.date);
  await fill(page, "End time", event.endTime);
  await nextStep("Location & Links");
  await fill(page, "Address", event.address);
  await fill(page, "City", event.city);
  await fill(page, "State", event.state);
  await fill(page, "Postcode", event.postcode);
  await nextStep("Capacity & RSVP");
  await nextStep("Publish Settings");
  await button(page, "Publish event").click();
  await status(page, "Event published.");

  await button(page, `RSVP report for ${event.title}`).click();
  await button(page, "Add RSVP").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Search Contact", { exact: true }).fill(family);
  await dialog.getByRole("checkbox", { name: person, exact: true }).check();
  await dialog.getByRole("button", { name: "Add RSVP", exact: true }).click();
  await status(page, "RSVP added.");
  await page.getByText(person, { exact: true }).first().waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);
}

async function appHome(page: Page, ctx: JourneyContext): Promise<void> {
  const title = appHomeTitle(ctx.runId);
  await openScreen(page, "Settings", "Mobile app");
  await fill(page, "Banner title", title);
  await button(page, "Save settings").click();
  await page.getByText("Mobile app settings saved.", { exact: true }).waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);

  // Away and back, so what shows is what was stored.
  await openNavScreen(page, undefined, "Dashboard");
  await openScreen(page, "Settings", "Mobile app");
  const field = page.getByLabel("Banner title", { exact: true });
  await field.waitFor({ timeout: STEP_MS });
  if ((await field.inputValue()) !== title) {
    throw new Error("the app home did not keep the saved banner title");
  }
}

/** Journey 10: what a parish publishes: a notice, a bulletin, an event and the app home. */
export const engagementPublic: Journey = {
  name: "engagement-public",
  order: 10,
  needs: "billing-checkout",
  identity: "public",
  role: "community_admin",
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Engagement", label: "Notice Board" });
    await notice(page, ctx);
    await bulletin(page, ctx);
    await eventWithRsvp(page, ctx);
    await appHome(page, ctx);
  },
};
