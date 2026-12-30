import { isDeepStrictEqual } from "node:util";

import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { accepted, listed, waitForContact } from "./lib/app-member.js";
import { TURNSTILE_TEST_TOKEN } from "./lib/forms-data.js";
import { readCommunityId, saveWebsiteAddress } from "./lib/forms.js";
import {
  assertGivingCheckoutUrl,
  DONOR_NAME,
  payOnCheckout,
  prepareGivePage,
} from "./lib/giving-checkout.js";
import { donorMail } from "./lib/giving-mail.js";
import {
  CANCEL_PATH,
  cancelMonthly,
  createCampaign,
  exportDonations,
  EXPORT_PATH,
  ledgerShows,
  ONBOARDING_PATH,
  parseCsv,
  readyToTakeGifts,
  REFUND_PATH,
  refundOneOff,
  type GivingRun,
  type LedgerGift,
} from "./lib/giving.js";
import { startAsInvitee } from "./lib/invitee.js";
import { memberClient, type MemberClient } from "./lib/member.js";
import { waitForPlan } from "./lib/plan.js";
import { openWebsite, websiteOrigin } from "./lib/website.js";

const ONE_OFF_CENTS = 2500;
const MONTHLY_CENTS = 1500;
const REFUND_CENTS = 500;
const REFUND_DOLLARS = "5.00";
const PAID_MS = 3 * 60 * 1000;
const POLL_MS = 3_000;

/** A new address each try. It is the donor's on Stripe and the member's in the app. */
export function donorDetails(ctx: JourneyContext) {
  const family = `Proof${ctx.tryId.charAt(0).toUpperCase()}${ctx.tryId.slice(1)}`;
  return {
    email: `proof-donor-${ctx.tryId}@inbox.${ctx.zone}`,
    name: `Proofdonor ${family}`,
    family,
    // What `waitForContact` also takes, and this journey does not use.
    spouse: "",
    guest: "",
    guestEmail: "",
  };
}

interface Gift {
  community: string;
  campaign: string;
  title: string;
  email: string;
}

/** The public status route, which is where the donor's return is checked. */
async function waitUntilPaid(ctx: JourneyContext, gift: Gift, session: string): Promise<void> {
  const url =
    `${ctx.target.apiOrigin(ctx.zone)}/v1/public/giving/checkouts/` +
    `${encodeURIComponent(session)}?community=${gift.community}`;
  const wanted = {
    status: "paid",
    amount_cents: ONE_OFF_CENTS,
    campaign_title: gift.title,
    frequency: "once",
  };
  const deadline = Date.now() + PAID_MS;
  for (;;) {
    let answer;
    try {
      answer = await ctx.target.send({ url, method: "GET", headers: {} });
    } catch {
      // The address holds the session.
      throw new Error("giving: the gift's status could not be read");
    }
    const body = answer.status === 200 ? (JSON.parse(answer.text) as { status?: unknown }) : {};
    if (isDeepStrictEqual(body, wanted)) {
      return;
    }
    if (answer.status !== 200 || body.status !== "pending" || Date.now() >= deadline) {
      throw new Error(`giving: the gift's status answered ${String(answer.status)}, not paid`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export async function follow(page: Page, ctx: JourneyContext, url: string): Promise<void> {
  assertGivingCheckoutUrl(ctx, url);
  try {
    await page.goto(url);
  } catch {
    throw new Error("giving: the payment page did not open");
  }
}

/**
 * The one-time gift from the parish's saved website, with the same request refused from a website
 * that isn't saved.
 */
async function giveFromWebsite(page: Page, ctx: JourneyContext, gift: Gift): Promise<void> {
  const checkouts = `${ctx.target.apiOrigin(ctx.zone)}/v1/public/giving/checkouts`;
  const request = {
    community: gift.community,
    campaign: gift.campaign,
    amount_cents: ONE_OFF_CENTS,
    frequency: "once",
    splits: [],
    anonymous: false,
    turnstile_token: TURNSTILE_TEST_TOKEN,
    // The donor comes back to core's API, not to the parish's website.
    return_path: "/proof-gift-return",
  };
  const parish = await openWebsite(await page.context().newPage(), ctx);
  const unsaved = await openWebsite(
    await page.context().newPage(),
    ctx,
    websiteOrigin(ctx, "unsaved-website"),
  );
  const made = await parish.post(checkouts, request);
  const url = made.blocked ? undefined : (made.body as { url?: unknown } | undefined)?.url;
  if (made.blocked || made.status !== 201 || typeof url !== "string") {
    throw new Error(
      `giving: the saved website's checkout answered ${made.blocked ? "nothing" : String(made.status)}`,
    );
  }
  const refused = await unsaved.post(checkouts, request);
  if (refused.blocked || refused.status !== 404 || refused.body !== undefined) {
    throw new Error(
      "giving: a gift from a website that isn't saved was not refused " +
        `(answered ${refused.blocked ? "nothing" : String(refused.status)})`,
    );
  }
  const paying = await page.context().newPage();
  await follow(paying, ctx, url);
  await waitUntilPaid(ctx, gift, await payOnCheckout(paying, ctx, gift.email));
  await paying.close();
}

/** The monthly gift, as the app makes it: its own call, then the give page. */
async function giveFromApp(
  page: Page,
  ctx: JourneyContext,
  client: MemberClient,
  gift: Gift,
): Promise<string> {
  const campaigns = listed("the campaigns", await client.call("GET", "/api/mobile-app/campaigns"));
  if (!campaigns.some((item) => item.id === gift.campaign)) {
    throw new Error("giving: the campaign is not in the app's list");
  }
  const answer = accepted(
    "the donation",
    await client.call("POST", "/api/mobile-app/donation", {
      amount: MONTHLY_CENTS,
      cause: gift.campaign,
      other_data: { is_recurring: true, frequency: "monthly" },
    }),
  );
  const link = answer.url;
  if (typeof link !== "string" || !link.startsWith(`${client.origin}/api/mobile-app/give?`)) {
    throw new Error("giving: the app was not given the parish's give page");
  }
  const giving = await page.context().newPage();
  await prepareGivePage(giving, ctx);
  try {
    await giving.goto(link);
    await giving.waitForURL((url) => url.origin !== client.origin, { timeout: PAID_MS });
  } catch {
    throw new Error("giving: the give page did not reach the payment page");
  }
  const session = await payOnCheckout(giving, ctx, gift.email);
  await giving.close();
  return session;
}

function gift(frequency: string, amountCents: number, refundedCents = 0): LedgerGift {
  return {
    frequency,
    amountCents,
    refundedCents,
    status: refundedCents === 0 ? "paid" : "partly_refunded",
    receiptStatus: "sent",
  };
}

async function checkReceipts(ctx: JourneyContext, donation: Gift): Promise<void> {
  const mail = await donorMail(ctx.inbox, donation.email, 2);
  const isReceipt = (subject: string) => /^Your receipt \S+ from /.test(subject);
  if (mail.length !== 2 || !mail.every((item) => item.fromCore && isReceipt(item.subject))) {
    throw new Error("giving: the donor was sent something other than core's two receipts");
  }
  for (const amount of ["Amount: $25.00", "Amount: $15.00 (monthly gift)"]) {
    const found = mail.some((item) => {
      const lines = item.text.split(/\r?\n/);
      return [amount, `Campaign: ${donation.title}`, `Dear ${DONOR_NAME},`].every((line) =>
        lines.includes(line),
      );
    });
    if (!found) {
      throw new Error(`giving: no receipt says "${amount}" for this campaign`);
    }
  }
}

function checkCsv(csv: string, donation: Gift): void {
  const [header, ...rows] = parseCsv(csv);
  const wantedHeader =
    "Donor,Email,Campaign,Type,Method,Amount,Refunded,Date,Status,Receipt,Reference";
  if (header?.join(",") !== wantedHeader) {
    throw new Error("giving: the export's columns are not the expected ones");
  }
  // Date and reference are the only cells this run cannot know.
  const ours = rows
    .filter((row) => row[2] === donation.title)
    .map((row) => [row[0], row[1], row[3], row[4], row[5], row[6], row[8], row[9]])
    .sort((a, b) => String(a[2]).localeCompare(String(b[2])));
  const line = (...cells: string[]) => [DONOR_NAME, donation.email, ...cells];
  const wanted = [
    line("Monthly", "Card", "15.00", "0.00", "Paid", "Sent"),
    line("One-off", "Card", "25.00", "5.00", "Partly refunded", "Sent"),
  ];
  if (!isDeepStrictEqual(ours, wanted)) {
    throw new Error("giving: the export does not hold the two gifts as expected");
  }
}

/** The member's "My giving". Amounts are net of refunds, in cents; totals are in dollars. */
async function checkHistory(
  client: MemberClient,
  title: string,
  monthlyCents: number,
): Promise<void> {
  const answer = accepted(
    "the donation history",
    await client.call("GET", "/api/mobile-app/donation-history"),
  );
  const data = answer.data as
    { history?: Record<string, unknown>[]; stats?: { currentYear?: unknown } } | undefined;
  const shown = (data?.history ?? [])
    .map(({ cause, amount, currency, payment_type, status }) => ({
      cause,
      amount,
      currency,
      payment_type,
      status,
    }))
    .sort((a, b) => String(a.payment_type).localeCompare(String(b.payment_type)));
  const item = (amount: number, payment_type: string) => ({
    cause: title,
    amount,
    currency: "aud",
    payment_type,
    status: "completed",
  });
  const oneOff = ONE_OFF_CENTS - REFUND_CENTS;
  if (
    !isDeepStrictEqual(shown, [item(oneOff, "one_time"), item(monthlyCents, "recurring")]) ||
    data?.stats?.currentYear !== (oneOff + monthlyCents) / 100
  ) {
    throw new Error("giving: the app's history does not hold the two gifts as expected");
  }
}

// Each is the product asking for the second factor, or, for the refund, the refusal to be seen.
const REFUSED = [ONBOARDING_PATH, CANCEL_PATH, REFUND_PATH, EXPORT_PATH].map((path) => ({
  path,
  status: 403,
  method: "POST",
}));

/**
 * Journey `giving`: a campaign, a one-time gift from the parish's website and a monthly gift from
 * the app's give page, each paid on the target's own test checkout. The ledger, core's receipts,
 * a cancelled monthly gift, a partial refund, the CSV export and the member's history. Seen
 * refused: a gift from a website that isn't saved, and a refund without a fresh second factor.
 * The second (monthly) gift is the one refunded in Stripe itself: here by the rehearsal's
 * stand-in, on staging by the owner afterwards. Two email codes: the staff user's sign-in and the
 * donor's sign-in to the app, without which there is no history to read.
 */
export const giving: Journey = {
  name: "giving",
  order: 11,
  needs: "billing-checkout",
  identity: "giving",
  role: "community_admin",
  emailCodeBudget: 2,
  // The donor's address is new in every try, so only the staff user's needs room on a resume.
  resumeStarts: ({ email }) => [{ address: email, starts: 1 }],
  allow: {
    console: REFUSED.map(({ path, status }) => ({ path, status })),
    requests: REFUSED,
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const { giving: standIn, signedIn } = ctx as JourneyContext & GivingRun;
    if (ctx.target.name === "local" && standIn === undefined) {
      throw new Error("giving: the rehearsal gave the journey no stand-in");
    }
    // Only a rehearsal ever does the owner's part itself.
    const local = ctx.target.name === "local" ? standIn : undefined;
    const donor = donorDetails(ctx);
    const title = `Proof appeal ${ctx.tryId}`;
    const client = memberClient(ctx, { parish: ctx.communitySlug, email: donor.email });

    // `go` signs this user in itself when the owner needs Stripe's set-up started.
    if (signedIn !== true) {
      await startAsInvitee(page, ctx);
    }
    await waitForPlan(page, ctx, { group: "Giving", label: "Campaigns" });
    const community = await readCommunityId(page, ctx);
    await readyToTakeGifts(page, ctx, community, local);
    // Saved on the Forms screen. `forms-public` has normally saved it already.
    await saveWebsiteAddress(page, websiteOrigin(ctx));
    const campaign = await createCampaign(page, ctx, title);
    const donation: Gift = { community, campaign, title, email: donor.email };

    accepted("registering", await client.register(donor.name));
    await waitForContact(page, donor);
    await client.signIn();

    await giveFromWebsite(page, ctx, donation);
    const monthlySession = await giveFromApp(page, ctx, client, donation);

    const paid = [gift("once", ONE_OFF_CENTS), gift("month", MONTHLY_CENTS)];
    await ledgerShows(page, ctx, title, paid);
    await ctx.checkScreens(page);
    await checkReceipts(ctx, donation);

    // Cancelling spends the fresh second factor, so the refund after it has to be refused.
    await cancelMonthly(page, ctx, title);
    await refundOneOff(page, ctx, title, REFUND_DOLLARS);
    const refunded = gift("once", ONE_OFF_CENTS, REFUND_CENTS);
    await ledgerShows(page, ctx, title, [refunded, gift("month", MONTHLY_CENTS)]);
    checkCsv(await exportDonations(page, ctx), donation);

    let monthlyNet = MONTHLY_CENTS;
    if (local !== undefined) {
      await local.refundInStripe(monthlySession, REFUND_CENTS);
      monthlyNet -= REFUND_CENTS;
      await ledgerShows(page, ctx, title, [refunded, gift("month", MONTHLY_CENTS, REFUND_CENTS)]);
    }
    await checkHistory(client, title, monthlyNet);
    if (local === undefined) {
      ctx.out.log(
        `giving: for the owner's step 10, refund the monthly gift of $15.00 to "${title}" ` +
          "in Stripe's test dashboard, then look in Donations",
      );
    }
  },
};
