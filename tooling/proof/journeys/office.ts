import type { Page, Response } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { reminderMail } from "../src/reminder-inbox.js";
import { openAdmin } from "../src/screens.js";
import { newTargetContext } from "../src/target.js";
import { setCommunity } from "./lib/community.js";
import { readerAddress } from "./lib/forms-data.js";
import { inviteUser } from "./lib/invite.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { openSettingsScreen } from "./lib/sign-in.js";
import { bulletinFile, minorBirthDate, minorNames, volunteerNames } from "./lib/synthetic.js";

const STEP_MS = 30_000;

const RECORD_DOCS_PATH = "/v1/records/documents/add";
const VOLUNTEER_DOCS_PATH = "/v1/volunteers/documents/add";
const CREATE_PATH = "/v1/volunteers/create";
const STATUS_PATH = "/v1/volunteers/status";
/** What staff are refused, asked of the service with their own sign-in. */
const LIST_PATHS = ["/v1/records/list", "/v1/volunteers/list"];

/** `apps/admin/src/record-documents.tsx`. */
const BOX = "These documents hold no child's details";
const BOX_ERROR = "Tick the box to confirm before adding documents.";
/** `apps/admin/src/volunteers-api.ts` and `volunteer-page.tsx`. */
const UNDER_AGE = "Volunteers must be 18 or over. A person under 18 can't be added here.";
const BLOCKED =
  "To approve, record a cleared, current check of a kind that covers children: " +
  "Working With Children Check, Blue Card, Ochre Card or Working with Vulnerable People.";
const LOOKED_UP = "I looked this up on the state's official service today or on the date above.";
const NO_ACCESS = "You do not have access to this page.";

const DEFAULT_ZONE = "Australia/Sydney";
/** Far enough apart that one of them is always within four hours of noon. */
const ZONES = [DEFAULT_ZONE, "Asia/Dubai", "Europe/London", "America/New_York", "Pacific/Honolulu"];

/**
 * The time zone where it is nearest noon, so that the reminders, which go only from 8:00 community
 * time, can go now, and midnight cannot pass during the journey. `today` is today there, and `soon`
 * is twenty days on.
 */
export function officeZone(now: Date): { zone: string; today: string; soon: string } {
  const fromNoon = (zone: string) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
    return Math.abs(part("hour") * 60 + part("minute") - 12 * 60);
  };
  const zone = ZONES.reduce((best, next) => (fromNoon(next) < fromNoon(best) ? next : best));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now);
  const soon = new Date(Date.parse(today) + 20 * 86_400_000).toISOString().slice(0, 10);
  return { zone, today, soon };
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function see(page: Page, value: string): Promise<void> {
  await page.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
}

/** The answer to the POST that `act` makes the screen send. */
async function answerTo(page: Page, path: string, act: () => Promise<void>): Promise<Response> {
  const answered = page.waitForResponse(
    (response: Response) => response.url().endsWith(path) && response.request().method() === "POST",
    { timeout: STEP_MS },
  );
  // If the act fails first, that failure is the one to report.
  answered.catch(() => undefined);
  await act();
  return answered;
}

/** Sends the screen's own request with `change` made to its body, and gives the service's answer. */
async function sentChanged(
  page: Page,
  path: string,
  change: (body: Record<string, unknown>) => void,
  act: () => Promise<void>,
): Promise<Response> {
  const pattern = `**${path}`;
  await page.route(pattern, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    change(body);
    await route.continue({ postData: JSON.stringify(body) });
  });
  try {
    return await answerTo(page, path, act);
  } finally {
    await page.unroute(pattern);
  }
}

/** A refusal by the service: its status and, where it gives one, its code. */
async function refusal(response: Response, expected: string, what: string): Promise<void> {
  const answered = response.status();
  const body = (await response.json().catch(() => undefined)) as { code?: unknown } | undefined;
  const code = typeof body?.code === "string" ? ` ${body.code}` : "";
  const got = `${String(answered)}${answered === 409 ? code : ""}`;
  if (got !== expected) {
    throw new Error(`${what} answered ${got}`);
  }
}

async function setTimeZone(page: Page, ctx: JourneyContext, zone: string): Promise<void> {
  await openSettingsScreen(page, "General Settings");
  await button(page, "Add details").or(button(page, "Edit details")).first().click();
  const form = page.locator("form").filter({
    has: page.getByLabel("Physical address", { exact: true }),
  });
  await form.getByLabel("Site Title", { exact: true }).fill(`Proof community ${ctx.tryId}`);
  await form.getByLabel("Physical address", { exact: true }).fill("1 Proof Street");
  await form.getByLabel("Time zone", { exact: true }).selectOption(zone);
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await button(page, "Edit details").waitFor({ timeout: STEP_MS });
}

/**
 * The documents added first with the box empty, then with it ticked but left out of the request,
 * neither of which may keep anything, and then as a person would.
 */
async function addDocument(page: Page, ctx: JourneyContext, path: string): Promise<void> {
  const { name, bytes } = bulletinFile(ctx.tryId);
  const file = { name, mimeType: "application/pdf", buffer: Buffer.from(bytes) };
  const choose = () => page.getByLabel("Choose documents", { exact: true }).setInputFiles(file);
  const box = () => page.getByLabel(BOX, { exact: true }).check();
  const add = () => button(page, "Add documents").click();

  await choose();
  let sent = 0;
  const count = (request: { url(): string; method(): string }) => {
    if (request.url().endsWith(path) && request.method() === "POST") {
      sent += 1;
    }
  };
  page.on("request", count);
  try {
    await add();
    await see(page, BOX_ERROR);
  } finally {
    page.off("request", count);
  }
  if (sent !== 0) {
    throw new Error("a document without the tick was sent to the service");
  }
  await box();
  const refused = await sentChanged(
    page,
    path,
    (body) => {
      delete body.noChildDetails;
    },
    add,
  );
  await refusal(refused, "400", "a document without the tick");
  // The form empties its chooser and unticks the box once it has the refusal.
  await see(page, "Check what you entered and try again.");
  await choose();
  await box();
  await add();
  await status(page, "1 document added.");
}

async function deleteFromList(
  page: Page,
  what: { screen: string; name: string; done: string },
): Promise<void> {
  await button(page, `Actions for ${what.name}`).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await see(page, what.done);
}

/**
 * Adding a volunteer adds a contact, which deleting the volunteer keeps. It goes too, so that the
 * later journeys' emails to everyone do not count it.
 */
async function deleteContact(page: Page, name: string): Promise<void> {
  await openNavScreen(page, "Contacts & Members", "All Contacts");
  await heading(page, "All Contacts");
  await page.getByLabel("Search contacts", { exact: true }).fill(name.split(" ")[1] ?? name);
  await button(page, "Search").click();
  await button(page, `Delete ${name}`).click();
  const confirm = button(page, "Delete contact");
  await confirm.click();
  await confirm.waitFor({ state: "detached", timeout: STEP_MS });
}

/** The admin loaded afresh, whatever the failed step left on the page. */
async function freshAdmin(page: Page, ctx: JourneyContext): Promise<void> {
  await openAdmin(page, ctx.adminUrl);
  await setCommunity(page, ctx);
}

/**
 * Runs `work`, which makes a record or a volunteer, and deletes it afterwards, also when `work`
 * fails: what is left would be reminded about again.
 */
async function thenDelete(
  page: Page,
  ctx: JourneyContext,
  what: {
    screen: string;
    name: string;
    done: string;
    left: string;
    /** What else goes once it is deleted. */
    andThen?: () => Promise<void>;
  },
  work: () => Promise<void>,
): Promise<void> {
  const remove = async () => {
    await openNavScreen(page, undefined, what.screen);
    await heading(page, what.screen);
    await deleteFromList(page, what);
    await what.andThen?.();
  };
  try {
    await work();
  } catch (error) {
    try {
      await freshAdmin(page, ctx);
      await remove();
    } catch {
      // The first failure is the one to report.
      ctx.out.log(`office: ${what.left} may be left, and may be reminded about again`);
    }
    throw error;
  }
  await openNavScreen(page, undefined, "Dashboard");
  await remove();
}

/**
 * A staff member, who can manage neither screen, in a browser context of their own: no nav item,
 * each screen says no, and the service refuses their own request for each list.
 */
async function staffRefused(admin: Page, ctx: JourneyContext, email: string): Promise<void> {
  const browser = admin.context().browser();
  if (browser === null) {
    throw new Error("no browser to open the second user's context in");
  }
  const context = await newTargetContext(ctx.target, browser, "light");
  try {
    const page = await context.newPage();
    const reader: JourneyContext = {
      ...ctx,
      email,
      startEmailCode: () => ctx.startEmailCode(email),
    };
    await startAsInvitee(page, reader, { usersLoaded: true });
    await openNavScreen(page, undefined, "Dashboard");
    const read = page.waitForResponse(
      (response: Response) =>
        new URL(response.url()).pathname === "/v1/access/users/list" &&
        response.request().method() === "POST",
      { timeout: STEP_MS },
    );
    read.catch(() => undefined);
    await openSettingsScreen(page, "Users & Roles");
    let authorization: string | undefined;
    try {
      ({ authorization } = await (await read).request().allHeaders());
    } catch {
      // A request's error could quote its headers.
    }
    if (authorization === undefined) {
      throw new Error("the staff user's sign-in could not be read from their own request");
    }

    for (const screen of ["Records", "Volunteers"]) {
      if ((await page.locator("nav").getByText(screen, { exact: true }).count()) !== 0) {
        throw new Error(`staff's nav offers ${screen}`);
      }
      await openAdmin(page, ctx.adminUrl, `/${screen.toLowerCase()}`);
      await setCommunity(page, reader);
      await heading(page, screen);
      await see(page, NO_ACCESS);
      await ctx.checkScreens(page);
    }
    for (const path of LIST_PATHS) {
      let answer: { status: number; text: string };
      try {
        answer = await ctx.target.send({
          url: `${ctx.target.apiOrigin(ctx.zone)}${path}`,
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ communitySlug: ctx.communitySlug }),
        });
      } catch {
        throw new Error("the staff user's request could not be sent");
      }
      if (answer.status !== 403) {
        throw new Error(`a staff user's ${path} answered ${String(answer.status)}`);
      }
      if (answer.text !== "") {
        throw new Error(`a staff user's ${path} was refused, and the refusal carried a body`);
      }
    }
  } finally {
    await context.close();
  }
}

/** A record due today with a document: its status on the screen and its reminder. */
async function record(page: Page, ctx: JourneyContext, today: string): Promise<void> {
  const title = `Proof record ${ctx.tryId}`;
  const what = { screen: "Records", name: title, done: "Record deleted.", left: "the record" };
  await openNavScreen(page, undefined, "Records");
  await heading(page, "Records");
  await thenDelete(page, ctx, what, async () => {
    await button(page, "Add record").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Title", { exact: true }).fill(title);
    await dialog.getByLabel("Due date", { exact: true }).fill(today);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await status(page, "Record added.");
    await page
      .getByRole("table", { name: "Records", exact: true })
      .getByRole("row")
      .filter({ hasText: title })
      .getByText("Due", { exact: true })
      .waitFor({ timeout: STEP_MS });
    await ctx.checkScreens(page);

    await button(page, title).click();
    await heading(page, title);
    await addDocument(page, ctx, RECORD_DOCS_PATH);
    await ctx.checkScreens(page);
    await reminderMail(ctx.inbox).recordReminder(ctx.email, title);
  });
}

async function fillVolunteer(
  page: Page,
  person: { name: string; email: string; birthDate: string; role: string },
): Promise<void> {
  await button(page, "Add volunteer").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Full name", { exact: true }).fill(person.name);
  await dialog.getByLabel("Email", { exact: true }).fill(person.email);
  await dialog.getByLabel("Birth date", { exact: true }).fill(person.birthDate);
  await dialog.getByLabel("Hospitality", { exact: true }).check();
  await dialog.getByLabel("Role", { exact: true }).fill(person.role);
  await dialog.getByLabel("Works with children", { exact: true }).selectOption("yes");
}

/**
 * The service refuses a person under 18. The page is blanked if this fails, so that no screenshot
 * holds the made-up child's details.
 */
async function childRefused(page: Page, ctx: JourneyContext, role: string): Promise<void> {
  const child = minorNames(ctx.runId);
  try {
    await fillVolunteer(page, {
      name: `${child.given} ${child.family}`,
      email: `proof-young-${ctx.tryId}@example.test`,
      birthDate: minorBirthDate(),
      role,
    });
    const dialog = page.getByRole("dialog");
    const answer = await answerTo(page, CREATE_PATH, () =>
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    );
    await refusal(answer, "409 under_age", "a child as a volunteer");
    await see(page, UNDER_AGE);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await see(page, "No volunteers yet");
  } catch (error) {
    await page.goto("about:blank").catch(() => undefined);
    throw error;
  }
}

async function addCheck(
  page: Page,
  number: string,
  dates: { today: string; soon: string },
): Promise<void> {
  await button(page, "Add check").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("State", { exact: true }).selectOption("NSW");
  await dialog.getByLabel("Number", { exact: true }).fill(number);
  await dialog.getByLabel("Result", { exact: true }).selectOption("cleared");
  await dialog.getByLabel("Date checked", { exact: true }).fill(dates.today);
  await dialog.getByLabel("Expiry date", { exact: true }).fill(dates.soon);
  await dialog.getByLabel(LOOKED_UP, { exact: true }).check();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Check added.");
}

/**
 * An adult volunteer whose check ends in twenty days: refused approval without it, then given it, a
 * document and approval. The reminder that follows must name nobody.
 */
async function volunteer(
  page: Page,
  ctx: JourneyContext,
  dates: { today: string; soon: string },
): Promise<void> {
  const { given, family } = volunteerNames(ctx.runId);
  const name = `${given} ${family}`;
  const role = `Proof usher ${ctx.tryId}`;
  const number = `PROOF-${ctx.tryId.toUpperCase()}`;
  const what = {
    screen: "Volunteers",
    name,
    done: "Volunteer deleted.",
    left: "the volunteer",
    andThen: () => deleteContact(page, name),
  };
  await openNavScreen(page, undefined, "Volunteers");
  await heading(page, "Volunteers");
  await childRefused(page, ctx, role);

  await thenDelete(page, ctx, what, async () => {
    await fillVolunteer(page, {
      name,
      email: `proof-volunteer-${ctx.tryId}@example.test`,
      birthDate: "1980-01-28",
      role,
    });
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await status(page, "Volunteer added.");
    await button(page, name).click();
    await heading(page, name);
    await see(page, BLOCKED);
    // "Approve" is off, so the service is asked by changing what "Reject" sends.
    const refused = await sentChanged(
      page,
      STATUS_PATH,
      (body) => {
        body.status = "approved";
      },
      () => button(page, "Reject").click(),
    );
    await refusal(refused, "409 needs_check", "approval without a current check");

    await addCheck(page, number, dates);
    await addDocument(page, ctx, VOLUNTEER_DOCS_PATH);
    const before = new Date();
    await button(page, "Approve").click();
    await status(page, "Volunteer approved.");
    await see(page, "Approved");
    await ctx.checkScreens(page);

    const text = await reminderMail(ctx.inbox).volunteerReminder(ctx.email, before);
    if (!/volunteer checks? needs? attention/.test(text)) {
      throw new Error("the volunteer reminder does not say that a check needs attention");
    }
    const held = text.toLowerCase();
    if ([given, family, role, number].some((word) => held.includes(word.toLowerCase()))) {
      throw new Error("the volunteer reminder names the volunteer, their role or their check");
    }
  });
}

// The refusals asked of the service from the admin's own screens.
const REFUSED = [
  { path: RECORD_DOCS_PATH, status: 400 },
  { path: VOLUNTEER_DOCS_PATH, status: 400 },
  { path: CREATE_PATH, status: 409 },
  { path: STATUS_PATH, status: 409 },
];

/**
 * Journey 7: the parish office. A record due today takes a document and its reminder arrives. An
 * adult volunteer with a check that ends in twenty days takes a document and approval, and the
 * reminder about the check names nobody. Refused: a document without the "no child's details" tick,
 * approval without a current check, a child as a volunteer, and both screens for staff. It runs
 * early, because its reminders go to everyone who can manage the screen, and it deletes what it
 * made so that nothing is reminded about later in the run.
 */
export const office: Journey = {
  name: "office",
  order: 7,
  needs: "billing-checkout",
  identity: "office",
  role: "community_admin",
  emailCodeBudget: 2,
  allow: {
    console: REFUSED,
    requests: REFUSED.map((entry) => ({ ...entry, method: "POST" })),
  },
  timeLimitMs: 14 * 60 * 1000,
  resumeStarts({ email }) {
    return [
      { address: email, starts: 1 },
      { address: readerAddress(email), starts: 1 },
    ];
  },
  async run(page, ctx) {
    await startAsInvitee(page, ctx, { usersLoaded: true });
    const reader = readerAddress(ctx.email);
    const known =
      ctx.store.getSecret(reader, "inviteLink") !== undefined ||
      ctx.store.getSecret(reader, "totpSecret") !== undefined;
    if (!known) {
      await inviteUser(page, ctx, { email: reader, role: "staff" });
    }
    await waitForPlan(page, ctx, { label: "Records" });
    await waitForPlan(page, ctx, { label: "Volunteers" });
    await staffRefused(page, ctx, reader);

    const { zone, today, soon } = officeZone(new Date());
    try {
      await setTimeZone(page, ctx, zone);
      await record(page, ctx, today);
      await volunteer(page, ctx, { today, soon });
    } finally {
      try {
        await freshAdmin(page, ctx);
        await setTimeZone(page, ctx, DEFAULT_ZONE);
      } catch {
        ctx.out.log("office: the community's time zone could not be put back");
      }
    }
  },
};
