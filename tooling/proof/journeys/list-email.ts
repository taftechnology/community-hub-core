import { randomUUID } from "node:crypto";

import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { listMail, type ListMail } from "../src/list-inbox.js";
import { readCommunityId } from "./lib/forms.js";
import { startAsInvitee } from "./lib/invitee.js";
import { listData, type Reader } from "./lib/list-data.js";
import { CONFIRM, UNSUBSCRIBE, useEmailedLink } from "./lib/list-recipient.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";

const STEP_MS = 30_000;
/** The sender looks for work every 10 seconds, and the history reads again as often. */
const FINISH_MS = 3 * 60 * 1000;

/** `apps/admin/src/announcement.tsx`. */
const EMAIL_SECTION = "Email this to your community";
const PUSH_SECTION = "Notify people in the app";
const PUSH_OFF = "Notifications aren't switched on yet, so nothing will be sent.";

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function openScreen(page: Page, group: string, label: string): Promise<void> {
  await openNavScreen(page, group, label);
  await page.getByRole("heading", { name: label, exact: true }).waitFor({ timeout: STEP_MS });
}

/** A group, and two new contacts made and added from its own page. */
async function makeGroup(
  page: Page,
  ctx: JourneyContext,
  name: string,
  readers: readonly Reader[],
): Promise<void> {
  const dialog = page.getByRole("dialog");
  const inDialog = (role: "button", label: string) =>
    dialog.getByRole(role, { name: label, exact: true });
  const fill = (label: string, value: string) =>
    dialog.getByLabel(label, { exact: true }).fill(value);

  await openScreen(page, "Contacts & Members", "Groups");
  await button(page, "Create group").first().click();
  await fill("Name", name);
  await inDialog("button", "Create group").click();
  await page.getByText("Group created.", { exact: true }).waitFor({ timeout: STEP_MS });
  await page.getByRole("link", { name, exact: true }).click();

  await button(page, "Add members").click();
  for (const reader of readers) {
    await inDialog("button", "Add New Contact").click();
    await fill("Given name", reader.given);
    await fill("Family name", reader.family);
    await fill("Email", reader.email);
    await inDialog("button", "Save contact").click();
  }
  await inDialog("button", "Add selected").click();
  const members = page.getByRole("table", { name: "Members", exact: true });
  for (const reader of readers) {
    await members
      .getByText(`${reader.given} ${reader.family}`, { exact: true })
      .waitFor({ timeout: STEP_MS });
  }
  await ctx.checkScreens(page);
}

/** As a website with no saved address would send it from its server: no `Origin`. */
async function signUp(ctx: JourneyContext, community: string, reader: Reader): Promise<void> {
  const answer = await ctx.target.send({
    url: `${ctx.target.apiOrigin(ctx.zone)}/v1/public/newsletter/sign-ups`,
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      community,
      first_name: reader.given,
      last_name: reader.family,
      email: reader.email,
      under_18: false,
      turnstile_token: randomUUID(),
    }),
  });
  if (answer.status !== 200) {
    throw new Error(`the newsletter sign-up answered ${String(answer.status)}`);
  }
}

/**
 * A notice, emailed to the group alone. The notification switch can't be used, because staging and
 * the rehearsal have no push keys: it shows off and disabled, and only the email is asked about.
 */
async function announce(
  page: Page,
  ctx: JourneyContext,
  data: ReturnType<typeof listData>,
): Promise<void> {
  await openScreen(page, "Engagement", "Notice Board");
  await button(page, "Create notice").first().click();
  await page.getByLabel("Title", { exact: true }).fill(data.notice);
  const editor = page
    .getByRole("textbox", { name: "Description", exact: true })
    .and(page.locator('[contenteditable="true"]'));
  await editor.waitFor({ timeout: STEP_MS });
  await editor.fill(data.noticeBody);

  const push = page.getByRole("group", { name: PUSH_SECTION, exact: true });
  // Until the service has answered, the switch of a new item shows on.
  await push.getByText(PUSH_OFF, { exact: true }).waitFor({ timeout: STEP_MS });
  await push
    .getByRole("switch")
    .and(page.locator(":disabled:not(:checked)"))
    .waitFor({ timeout: STEP_MS });

  const email = page.getByRole("group", { name: EMAIL_SECTION, exact: true });
  await email.getByRole("switch").check();
  await email.getByRole("radio", { name: "Specific groups", exact: true }).check();
  await email
    .getByRole("group", { name: "Groups", exact: true })
    .getByRole("checkbox", { name: data.group, exact: true })
    .check();
  await email
    .getByText("2 people will be emailed once, when this is first published.", { exact: true })
    .waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);
  await button(page, "Create notice").click();
  await button(page, "Email 2 people").click();
  await status(page, "Notice saved");
}

interface Expected {
  /** True for a first try: no contact of an earlier try is in "Everyone". */
  exact: boolean;
  /** The compose screen's words about who is left out (`apps/admin/src/broadcasts-compose.tsx`). */
  leftOut: string;
}

/**
 * A broadcast, which goes to everyone, and then the product's own report that the send is over:
 * the history says Sent, with nothing failed, unsure or waiting.
 */
async function broadcast(
  page: Page,
  ctx: JourneyContext,
  subject: string,
  message: string,
  expected: Expected,
): Promise<void> {
  await openScreen(page, "Communication", "Broadcast Messages");
  await button(page, "Write a message").click();
  await page.getByLabel("Subject", { exact: true }).fill(subject);
  await page.getByLabel("Message", { exact: true }).fill(message);
  // After an earlier try, its contacts are in "Everyone" too, so the numbers are not known.
  await status(
    page,
    expected.exact ? `1 person will get this. ${expected.leftOut}` : "will get this.",
  );
  await button(page, "Send message").click();
  await button(page, "Send").click();
  await status(page, "Your message is queued to send");
  const counts = expected.exact
    ? /1 person, 1 sent, 0 failed, 0 unsure, 0 not sent/
    : /[1-9]\d* sent, 0 failed, 0 unsure, 0 not sent/;
  await page
    .getByRole("row")
    .filter({ has: page.getByText(subject, { exact: true }) })
    .filter({ has: page.getByText("Sent", { exact: true }) })
    .filter({ hasText: counts })
    .waitFor({ timeout: FINISH_MS });
  await ctx.checkScreens(page);
}

/** Asked only once another recipient of the same send has its email. */
async function mustNotHave(
  mail: ListMail,
  unwanted: readonly { reader: Reader; who: string; subject?: string }[],
): Promise<void> {
  const at = await mail.firstArrived(
    unwanted.map(({ reader, subject }) => ({
      recipient: reader.email,
      ...(subject === undefined ? {} : { subject }),
    })),
  );
  if (at !== undefined) {
    throw new Error(`list email reached ${unwanted[at]?.who ?? "someone"}`);
  }
}

/**
 * Journey 6: email to a list. A group's announcement and a broadcast arrive with a link that
 * unsubscribes, the newsletter waits for its confirmation, and each refusal is judged only after
 * the product says the send is over and another recipient of it has the email. A run sends five
 * list emails: the confirmation, two announcements and two broadcasts.
 */
export const listEmail: Journey = {
  name: "list-email",
  order: 6,
  needs: "billing-checkout",
  identity: "list",
  role: "community_admin",
  emailCodeBudget: 1,
  // A second try signs in once more, and makes its own group, contacts and addresses.
  resumeStarts: ({ email }) => [{ address: email, starts: 1 }],
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const data = listData(ctx.tryId, ctx.email);
    const mail = listMail(ctx.inbox);
    const firstTry = ctx.store.getSecret(ctx.email, "totpSecret") === undefined;
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Communication", label: "Broadcast Messages" });
    const community = await readCommunityId(page, ctx);

    await makeGroup(page, ctx, data.group, [data.leaver, data.stayer]);
    await signUp(ctx, community, data.joiner);
    const confirmation = await mail.confirmationLink(data.joiner.email);

    await announce(page, ctx, data);
    const fromNotice = await mail.unsubscribeLink(data.leaver.email, data.notice);
    await mail.unsubscribeLink(data.stayer.email, data.notice);
    await useEmailedLink(page, ctx, fromNotice, UNSUBSCRIBE);

    await broadcast(page, ctx, data.broadcast, data.message, {
      exact: firstTry,
      leftOut: "1 person is left out because they unsubscribed.",
    });
    const fromBroadcast = await mail.unsubscribeLink(data.stayer.email, data.broadcast);
    await mustNotHave(mail, [
      { reader: data.leaver, who: "an unsubscribed address", subject: data.broadcast },
      { reader: data.joiner, who: "an unconfirmed newsletter address" },
    ]);

    await useEmailedLink(page, ctx, fromBroadcast, UNSUBSCRIBE);
    await useEmailedLink(page, ctx, confirmation, CONFIRM);
    await broadcast(page, ctx, data.followUp, data.message, {
      exact: firstTry,
      leftOut: "2 people are left out because they unsubscribed.",
    });
    await mail.unsubscribeLink(data.joiner.email, data.followUp);
    await mustNotHave(mail, [
      { reader: data.leaver, who: "an unsubscribed address", subject: data.followUp },
      { reader: data.stayer, who: "an unsubscribed address", subject: data.followUp },
    ]);
  },
};
