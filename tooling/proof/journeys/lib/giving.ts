import { isDeepStrictEqual } from "node:util";

import type { Page, Response } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { openAdmin } from "../../src/screens.js";
import { setCommunity } from "./community.js";
import type { PaymentsState } from "../../src/owner-pause.js";
import { NeedsSetUp } from "./app-member.js";
import { breathe } from "./pace.js";
import { confirmFreshSecondFactor } from "./second-factor.js";

// The staff user's steps of the giving journey. Money is read from the admin's own requests, so
// it is checked in whole cents. No error here carries a donor's name or email.

const STEP_MS = 30_000;
/** How long the settings screen may take to say payments are ready or waiting. */
const SETTINGS_MS = 15_000;
const LEDGER_MS = 3 * 60 * 1000;
const LEDGER_POLL_MS = 3_000;

export const DONATIONS_PATH = "/v1/giving/donations";
export const REFUND_PATH = `${DONATIONS_PATH}/refund`;
export const EXPORT_PATH = `${DONATIONS_PATH}/export`;
export const CANCEL_PATH = "/v1/giving/recurring/cancel";
export const ONBOARDING_PATH = "/v1/giving/settings/onboarding-link";

const READY = "Payments are ready. Your community can take gifts.";
const WAITING = "Waiting for Community Hub to finish set-up";

/** What a rehearsal's stack does for the journey. On staging the owner does it in the pause. */
export interface GivingStandIn {
  /** The operator's "Stripe emails off" record. */
  recordStripeEmailsOff(communityId: string): Promise<void>;
  /** A refund made in Stripe itself. */
  refundInStripe(sessionId: string, cents: number): Promise<void>;
}

export type GivingRun = {
  giving?: GivingStandIn;
  /** Set when `go` signed the journey's staff user in during the owner's pause, on this page. */
  signedIn?: boolean;
};

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function text(page: Page, value: string) {
  return page.getByText(value, { exact: true });
}

export async function openGiving(
  page: Page,
  ctx: JourneyContext,
  screen: "campaigns" | "donations" | "settings",
): Promise<void> {
  await openAdmin(page, ctx.adminUrl, `/giving/${screen}`);
  await setCommunity(page, ctx);
}

/** The next answer to the admin's own request to `path`, made by what `act` does. */
async function answerTo(
  page: Page,
  path: string,
  act: () => Promise<unknown>,
): Promise<{ status: number; response: Response }> {
  const answered = page.waitForResponse((response: Response) => response.url().endsWith(path), {
    timeout: STEP_MS,
  });
  // If `act` fails first, that failure is the one to report.
  answered.catch(() => undefined);
  await act();
  const response = await answered;
  return { status: response.status(), response };
}

/** Clicks, and answers the "Confirm it's you" panel if the product asks for it. */
async function thenConfirm(
  page: Page,
  ctx: JourneyContext,
  done: ReturnType<typeof text>,
): Promise<void> {
  const asked = page.getByRole("heading", { name: "Confirm it's you", exact: true });
  await asked.or(done).first().waitFor({ timeout: STEP_MS });
  if (await asked.isVisible()) {
    await confirmFreshSecondFactor(page, ctx);
  }
  await done.waitFor({ timeout: STEP_MS });
}

export async function paymentsState(page: Page, ctx: JourneyContext): Promise<PaymentsState> {
  await openGiving(page, ctx, "settings");
  const ready = text(page, READY);
  // The alert also holds its own "Warning:" label, so its words are not an element by themselves.
  const waiting = page.getByRole("alert").filter({ hasText: WAITING });
  const notStarted = button(page, "Set up payments");
  const started = button(page, "Continue set-up");
  try {
    await ready.or(waiting).or(notStarted).or(started).first().waitFor({ timeout: SETTINGS_MS });
    // A started account shows as unfinished until the admin has asked Stripe again.
    if (await started.isVisible()) {
      await ready.or(waiting).first().waitFor({ timeout: SETTINGS_MS });
    }
  } catch {
    return "giving set-up";
  }
  // The screen asks Stripe for the status as it opens: leaving before the answer would abort it.
  await breathe(page);
  if (await ready.isVisible()) {
    return "ready";
  }
  return (await waiting.isVisible()) ? "Stripe emails off" : "giving set-up";
}

/**
 * Leaves the community able to take gifts. On staging the owner did both parts during the pause,
 * and a missing one is reported. A rehearsal does both itself: Stripe's set-up through the screen
 * and the stand-in's page, then the operator's record.
 */
export async function readyToTakeGifts(
  page: Page,
  ctx: JourneyContext,
  communityId: string,
  standIn: GivingStandIn | undefined,
): Promise<void> {
  let state = await paymentsState(page, ctx);
  if (state === "giving set-up" && standIn !== undefined) {
    await button(page, "Set up payments").or(button(page, "Continue set-up")).first().click();
    const finish = button(page, "Finish set-up");
    const asked = page.getByRole("heading", { name: "Confirm it's you", exact: true });
    await asked.or(finish).first().waitFor({ timeout: STEP_MS });
    if (await asked.isVisible()) {
      await confirmFreshSecondFactor(page, ctx);
    }
    await finish.click();
    const admin = new URL(ctx.adminUrl).origin;
    await page.waitForURL((url) => url.origin === admin, { timeout: STEP_MS });
    state = await paymentsState(page, ctx);
  }
  if (state === "Stripe emails off" && standIn !== undefined) {
    await standIn.recordStripeEmailsOff(communityId);
    state = await paymentsState(page, ctx);
  }
  if (state !== "ready") {
    throw new NeedsSetUp(state);
  }
  await ctx.checkScreens(page);
}

/** Returns the new campaign's id. It is active, takes monthly gifts and has no funds. */
export async function createCampaign(
  page: Page,
  ctx: JourneyContext,
  title: string,
): Promise<string> {
  await openGiving(page, ctx, "campaigns");
  await button(page, "Create campaign").first().click();
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Description", { exact: true }).fill(`${title}.`);
  await ctx.checkScreens(page);
  const { status, response } = await answerTo(page, "/v1/giving/campaigns/create", () =>
    button(page, "Create campaign").click(),
  );
  const id = status === 200 ? ((await response.json()) as { id?: unknown }).id : undefined;
  if (typeof id !== "string") {
    throw new Error(`giving: creating the campaign answered ${String(status)}`);
  }
  return id;
}

export interface LedgerRow {
  id: string;
  campaignTitle: string;
  frequency: string;
  amountCents: number;
  refundedCents: number;
  status: string;
  receiptStatus: string;
}

export type LedgerGift = Omit<LedgerRow, "id" | "campaignTitle">;

/**
 * Reloads Donations until this campaign's gifts are exactly `wanted`, in any order. A gift
 * arrives by webhook and its receipt goes after it.
 */
export async function ledgerShows(
  page: Page,
  ctx: JourneyContext,
  title: string,
  wanted: readonly LedgerGift[],
): Promise<LedgerRow[]> {
  const sorted = (rows: readonly LedgerGift[]) =>
    rows
      .map(({ frequency, amountCents, refundedCents, status, receiptStatus }) => ({
        frequency,
        amountCents,
        refundedCents,
        status,
        receiptStatus,
      }))
      .sort((a, b) => a.frequency.localeCompare(b.frequency));
  const deadline = Date.now() + LEDGER_MS;
  for (;;) {
    // The screen being left may still be reading its list: leaving would abort that request.
    await breathe(page);
    const { status, response } = await answerTo(page, `${DONATIONS_PATH}/list`, () =>
      openGiving(page, ctx, "donations"),
    );
    if (status !== 200) {
      throw new Error(`giving: the donations list answered ${String(status)}`);
    }
    const list = (await response.json()) as { donations: LedgerRow[] };
    const rows = list.donations.filter((row) => row.campaignTitle === title);
    if (isDeepStrictEqual(sorted(rows), sorted(wanted))) {
      return rows;
    }
    if (Date.now() >= deadline) {
      // Money and status words only.
      throw new Error(`giving: the ledger holds ${JSON.stringify(sorted(rows))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LEDGER_POLL_MS));
  }
}

async function openGift(page: Page, title: string, type: "One-off" | "Monthly"): Promise<void> {
  await page
    .getByRole("table", { name: "Donations", exact: true })
    .getByRole("row")
    .filter({ hasText: title })
    .filter({ hasText: type })
    .getByRole("button")
    .first()
    .click();
  await button(page, "Back to donations").waitFor({ timeout: STEP_MS });
}

/** From the donations list: cancels the monthly gift. It spends the fresh second factor. */
export async function cancelMonthly(page: Page, ctx: JourneyContext, title: string): Promise<void> {
  await openGift(page, title, "Monthly");
  await button(page, "Cancel recurring gift").click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Cancel recurring gift", exact: true })
    .click();
  await thenConfirm(page, ctx, text(page, "The recurring gift has been cancelled."));
  await text(page, "$15.00 every month, cancelled").waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);
  await button(page, "Back to donations").click();
}

/**
 * From the donations list, straight after an action that spent the fresh second factor: the refund
 * is refused for want of one, and the same request is accepted once it is given.
 */
export async function refundOneOff(
  page: Page,
  ctx: JourneyContext,
  title: string,
  dollars: string,
): Promise<void> {
  await openGift(page, title, "One-off");
  await button(page, "Refund").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Amount to refund", { exact: true }).fill(dollars);
  const first = await answerTo(page, REFUND_PATH, () =>
    dialog.getByRole("button", { name: "Refund", exact: true }).click(),
  );
  const body: unknown = await first.response.json();
  if (first.status !== 403 || !isDeepStrictEqual(body, { error: "fresh_required" })) {
    throw new Error(
      "giving: a refund without a fresh second factor was not refused " +
        `(answered ${String(first.status)})`,
    );
  }
  const second = await answerTo(page, REFUND_PATH, () => confirmFreshSecondFactor(page, ctx));
  if (second.status !== 200) {
    throw new Error(`giving: the refund answered ${String(second.status)}`);
  }
  await text(page, "The refund has been made.").waitFor({ timeout: STEP_MS });
  await ctx.checkScreens(page);
  await button(page, "Back to donations").click();
}

/** A plain CSV reader for the export: quoted cells, doubled quotes, CRLF lines. */
export function parseCsv(csv: string): string[][] {
  const rows: string[][] = [[""]];
  let quoted = false;
  for (let i = 0; i < csv.length; i += 1) {
    const char = csv.charAt(i);
    const row = rows[rows.length - 1] as string[];
    const add = (value: string) => {
      row[row.length - 1] += value;
    };
    if (quoted) {
      if (char !== '"') {
        add(char);
      } else if (csv.charAt(i + 1) === '"') {
        add('"');
        i += 1;
      } else {
        quoted = false;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push("");
    } else if (char === "\n") {
      rows.push([""]);
    } else if (char !== "\r") {
      add(char);
    }
  }
  return rows.filter((row) => row.length > 1 || row[0] !== "");
}

/** Exports the donations and gives the file the admin downloads. */
export async function exportDonations(page: Page, ctx: JourneyContext): Promise<string> {
  await button(page, "Export CSV").waitFor({ timeout: STEP_MS });
  const csv = page.waitForResponse(
    (response: Response) => response.url().endsWith(EXPORT_PATH) && response.status() === 200,
    { timeout: LEDGER_MS },
  );
  csv.catch(() => undefined);
  await button(page, "Export CSV").click();
  await thenConfirm(page, ctx, text(page, "Your export has been downloaded."));
  return (await csv).text();
}
