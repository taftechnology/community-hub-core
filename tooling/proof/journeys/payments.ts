import { isDeepStrictEqual } from "node:util";

import type { Page, Response } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { openAdmin } from "../src/screens.js";
import { follow } from "./giving.js";
import { setCommunity } from "./lib/community.js";
import { TURNSTILE_TEST_TOKEN } from "./lib/forms-data.js";
import { readCommunityId, saveWebsiteAddress } from "./lib/forms.js";
import { payOnCheckout } from "./lib/giving-checkout.js";
import { readMail } from "./lib/giving-mail.js";
import { ONBOARDING_PATH, readyToTakeGifts, type GivingRun } from "./lib/giving.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { breathe } from "./lib/pace.js";
import { waitForPlan } from "./lib/plan.js";
import { confirmFreshSecondFactor } from "./lib/second-factor.js";
import { openWebsite, websiteOrigin, type Website, type WebsiteAnswer } from "./lib/website.js";
import { addPlan, deleteContact, memberAction, openMembership, PRICE } from "./membership.js";
import { confirmDelete, openProducts } from "./shop.js";

// Payments from the parish's website, each paid on the target's own test checkout: a membership,
// then two products. The membership becomes active, the order becomes New, both receipts arrive,
// and so does the staff alert once it is turned on. Staff refund part of the order and then the
// rest. Seen refused: an order from a website that isn't saved, and a refund without a fresh
// second factor. The order stays, as a shop's records do; the rest is taken away again.

const STEP_MS = 30_000;
/** The receipts and the alert go from a timer each minute. */
const MAIL_MS = 3 * 60 * 1000;
const PAID_MS = 3 * 60 * 1000;
const POLL_MS = 3_000;
/** How often the order is opened again for what a refund left on it. */
const ORDER_READS = 5;

const PLAN_CENTS = Number(PRICE) * 100;
const PLAN_AMOUNT = `A$${PRICE}.00`;
const ITEM_PRICES = [
  { price: "12.50", cents: 1250 },
  { price: "7.00", cents: 700 },
] as const;
const TOTAL_CENTS = 1950;
const TOTAL = "A$19.50";
const PART_CENTS = 500;
const PART_DOLLARS = "5.00";
const PICKUP = "Collect it from the parish office.";

const ALERT_READ = "/v1/shop/orders/alert/read";
const ALERT_SAVE = "/v1/shop/orders/alert/save";
const READ_PATH = "/v1/shop/orders/read";
const REFUND_PATH = "/v1/shop/orders/refund";

function made(ctx: JourneyContext) {
  const id = ctx.tryId;
  return {
    plan: `Proof dues ${id}`,
    items: ITEM_PRICES.map((item, at) => ({
      ...item,
      name: `Proof ${at === 0 ? "candle" : "card"} ${id}`,
    })),
    member: { given: "Proofjoiner", family: `Proofpay${id}` },
    joiner: `proof-joiner-${id}@inbox.${ctx.zone}`,
    buyer: `proof-buyer-${id}@inbox.${ctx.zone}`,
  };
}

type Made = ReturnType<typeof made>;

const memberName = (what: Made) => `${what.member.given} ${what.member.family}`;

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function dialog(page: Page) {
  return page.getByRole("dialog");
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function tab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
}

/** The next answer to the admin's own request to `path`, made by what `act` does. */
async function answerTo(
  page: Page,
  path: string,
  act: () => Promise<unknown>,
): Promise<{ status: number; body: unknown }> {
  const answered = page.waitForResponse((response: Response) => response.url().endsWith(path), {
    timeout: STEP_MS,
  });
  // If `act` fails first, that failure is the one to report.
  answered.catch(() => undefined);
  await act();
  const response = await answered;
  return { status: response.status(), body: (await response.json()) as unknown };
}

function api(ctx: JourneyContext): string {
  return `${ctx.target.apiOrigin(ctx.zone)}/v1/public`;
}

/** The body of a public read from the parish website, which holds a session id in its address. */
async function publicRead(parish: Website, url: string, what: string): Promise<unknown> {
  const answer = await parish.get(url);
  if (answer.blocked || answer.status !== 200) {
    throw new Error(
      `payments: ${what} answered ${answer.blocked ? "nothing" : String(answer.status)}`,
    );
  }
  return answer.body;
}

/** Reads until `read` gives something, or the time is up. */
async function until<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + PAID_MS;
  for (;;) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`payments: ${what} was not seen in time`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Opens Membership and gives today's date where the community is: an annual plan starts on a day. */
async function membershipToday(page: Page): Promise<string> {
  const answer = await answerTo(page, "/v1/memberships/list", () => openMembership(page));
  const zone = (answer.body as { timeZone?: unknown }).timeZone;
  if (answer.status !== 200 || typeof zone !== "string") {
    throw new Error(`payments: the members list answered ${String(answer.status)}`);
  }
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
}

async function addShop(page: Page, ctx: JourneyContext, what: Made, done: Done): Promise<void> {
  await breathe(page);
  await openProducts(page);
  await tab(page, "Settings");
  await page.getByLabel("How buyers collect their order", { exact: true }).fill(PICKUP);
  await button(page, "Save").click();
  await status(page, "Pick-up text saved.");
  await tab(page, "Products");
  for (const item of what.items) {
    await button(page, "Add product").click();
    const form = dialog(page);
    await form.getByLabel("Name", { exact: true }).fill(item.name);
    await form.getByLabel("Price in A$", { exact: true }).fill(item.price);
    await form.getByLabel("Status", { exact: true }).selectOption({ label: "Active" });
    done.items.push(item.name);
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await status(page, "Product added.");
  }
  await ctx.checkScreens(page);
}

/** Opens Orders and says whether the signed-in person is told about new orders. */
async function openOrders(page: Page): Promise<boolean> {
  // A screen still reading its list is not left: that would abort the request.
  await breathe(page);
  const answer = await answerTo(page, ALERT_READ, () =>
    openNavScreen(page, "E-commerce", "Orders"),
  );
  const on = (answer.body as { on?: unknown }).on;
  if (answer.status !== 200 || typeof on !== "boolean") {
    throw new Error(`payments: the order alert setting answered ${String(answer.status)}`);
  }
  return on;
}

async function switchAlert(page: Page): Promise<void> {
  const answer = await answerTo(page, ALERT_SAVE, () =>
    page.getByRole("switch", { name: "Tell me about new orders", exact: true }).click(),
  );
  if (answer.status !== 200) {
    throw new Error(`payments: saving the order alert answered ${String(answer.status)}`);
  }
}

/** The alert is off until someone asks for it. A resumed run may find its own left on. */
async function turnAlertOn(page: Page, ctx: JourneyContext, done: Done): Promise<void> {
  const on = await openOrders(page);
  done.alert = true;
  if (on && ctx.tryId === ctx.runId) {
    throw new Error("payments: the order alert is on before anyone turned it on");
  }
  if (!on) {
    await switchAlert(page);
  }
}

interface Catalogue {
  plan: string;
  products: { id: string; name: string }[];
}

/** What the website lists, once the shop takes orders. */
async function listed(
  ctx: JourneyContext,
  parish: Website,
  community: string,
  what: Made,
): Promise<Catalogue> {
  const plans = (await publicRead(
    parish,
    `${api(ctx)}/memberships/plans?community=${community}`,
    "the plans on the parish website",
  )) as { plans?: { id: string; name: string }[] };
  const plan = plans.plans?.find((item) => item.name === what.plan)?.id;
  if (plan === undefined) {
    throw new Error("payments: the parish website does not list the plan");
  }
  const shop = (await publicRead(
    parish,
    `${api(ctx)}/shop/products?community=${community}`,
    "the products on the parish website",
  )) as { buying?: unknown; products?: { id: string; name: string }[] };
  if (shop.buying !== true) {
    throw new Error("payments: the shop on the parish website is not taking orders");
  }
  const products = what.items.map((item) => {
    const found = shop.products?.find((product) => product.name === item.name);
    if (found === undefined) {
      throw new Error("payments: the parish website does not list a product");
    }
    return found;
  });
  return { plan, products };
}

function orderRequest(community: string, catalogue: Catalogue, what: Made) {
  return {
    community,
    turnstile_token: TURNSTILE_TEST_TOKEN,
    items: catalogue.products.map((product) => ({ productId: product.id, quantity: 1 })),
    expectedTotalCents: TOTAL_CENTS,
    name: "Proof Buyer",
    email: what.buyer,
    adult: true,
    return_path: "/proof-shop-return",
  };
}

/** Posts from the website, pays on the page it is sent to, and returns the checkout's session. */
async function pay(
  page: Page,
  ctx: JourneyContext,
  parish: Website,
  request: { url: string; body: unknown; email: string; what: string },
): Promise<string> {
  const answer = await parish.post(request.url, request.body);
  const url = answer.blocked ? undefined : (answer.body as { url?: unknown } | undefined)?.url;
  if (answer.blocked || answer.status !== 201 || typeof url !== "string") {
    // The names of the refused fields only, never what they held.
    const fields = answer.blocked
      ? undefined
      : (answer.body as { fields?: unknown } | undefined)?.fields;
    throw new Error(
      `payments: the ${request.what} on the parish website gave no payment page ` +
        `(answered ${answer.blocked ? "nothing" : String(answer.status)}` +
        `${Array.isArray(fields) ? `: ${fields.join(", ")}` : ""})`,
    );
  }
  const paying = await page.context().newPage();
  try {
    await follow(paying, ctx, url);
    // A secret, as the whole address is.
    return await payOnCheckout(paying, ctx, request.email);
  } finally {
    await paying.close();
  }
}

async function joinAndPay(
  page: Page,
  ctx: JourneyContext,
  parish: Website,
  join: { community: string; plan: string; startsOn: string; what: Made },
): Promise<void> {
  const { community, what } = join;
  const session = await pay(page, ctx, parish, {
    url: `${api(ctx)}/memberships/join`,
    body: {
      community,
      plan_id: join.plan,
      starts_on: join.startsOn,
      name: memberName(what),
      email: what.joiner,
      phone: "0491570006",
      adult: true,
      return_path: "/proof-join-return",
      turnstile_token: TURNSTILE_TEST_TOKEN,
    },
    email: what.joiner,
    what: "join",
  });
  const url = `${api(ctx)}/memberships/join/${encodeURIComponent(session)}?community=${community}`;
  await until("the membership payment", async () => {
    const body = (await publicRead(parish, url, "the membership payment")) as {
      status?: unknown;
    };
    if (body.status === "pending") {
      return undefined;
    }
    const wanted = { status: "paid", amountCents: PLAN_CENTS, planName: what.plan };
    if (!isDeepStrictEqual(body, wanted)) {
      throw new Error("payments: the membership payment is not what was asked");
    }
    return body;
  });
}

/** Returns the new order's number. */
async function buyAndPay(
  page: Page,
  ctx: JourneyContext,
  parish: Website,
  order: { community: string; catalogue: Catalogue; what: Made },
): Promise<number> {
  const { community, what } = order;
  const session = await pay(page, ctx, parish, {
    url: `${api(ctx)}/shop/checkout`,
    body: orderRequest(community, order.catalogue, what),
    email: what.buyer,
    what: "checkout",
  });
  const url = `${api(ctx)}/shop/orders/${encodeURIComponent(session)}?community=${community}`;
  return until("the order payment", async () => {
    const body = (await publicRead(parish, url, "the order payment")) as {
      state?: unknown;
      number?: unknown;
      totalCents?: unknown;
    };
    if (body.state === "confirming") {
      return undefined;
    }
    if (body.state !== "paid" || body.totalCents !== TOTAL_CENTS) {
      throw new Error("payments: the order payment is not what was asked");
    }
    if (typeof body.number !== "number") {
      throw new Error("payments: the paid order has no number");
    }
    return body.number;
  });
}

async function memberIsActive(page: Page, ctx: JourneyContext, what: Made): Promise<void> {
  await openMembership(page);
  const row = page
    .getByRole("row")
    .filter({ hasText: memberName(what) })
    // The status' own words: "Inactive" holds "active" too.
    .filter({ has: page.getByText("Active", { exact: true }) })
    .first();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await breathe(page);
    await tab(page, "Plans");
    await breathe(page);
    await tab(page, "Members");
    try {
      await row.waitFor({ timeout: STEP_MS / 3 });
      await ctx.checkScreens(page);
      return;
    } catch {
      // Read again.
    }
  }
  throw new Error("payments: the membership is not active");
}

/** Opens the order until it holds the whole payment, `refundedCents` of it given back. */
async function orderHolds(
  page: Page,
  ctx: JourneyContext,
  number: number,
  refundedCents: number,
): Promise<void> {
  const wanted = {
    status: "new",
    totalCents: TOTAL_CENTS,
    takenCents: TOTAL_CENTS,
    refundedCents,
    refundableCents: TOTAL_CENTS - refundedCents,
  };
  let held: unknown;
  for (let attempt = 0; attempt < ORDER_READS; attempt += 1) {
    if (attempt > 0) {
      await page.waitForTimeout(POLL_MS);
    }
    await openOrders(page);
    const answer = await answerTo(page, READ_PATH, () =>
      page.getByRole("link", { name: `Order ${String(number)}`, exact: true }).click(),
    );
    const order = (
      answer.body as {
        order?: {
          status?: unknown;
          totalCents?: unknown;
          payment?: { takenCents?: unknown; refundedCents?: unknown; refundableCents?: unknown };
        };
      }
    ).order;
    held = {
      status: order?.status,
      totalCents: order?.totalCents,
      takenCents: order?.payment?.takenCents,
      refundedCents: order?.payment?.refundedCents,
      refundableCents: order?.payment?.refundableCents,
    };
    if (answer.status === 200 && isDeepStrictEqual(held, wanted)) {
      await ctx.checkScreens(page);
      return;
    }
  }
  // Money and status words only.
  throw new Error(`payments: the order does not hold its money: ${JSON.stringify(held)}`);
}

/**
 * Refunds from the open order. The service asks for a fresh second factor; `spent` says the last
 * one has been used, so the refund must be refused until another is given.
 */
async function refund(
  page: Page,
  ctx: JourneyContext,
  what: { choose: () => Promise<void>; spent: boolean; totalRefunded: number; status: string },
): Promise<void> {
  await button(page, "Refund").click();
  await what.choose();
  let answer = await answerTo(page, REFUND_PATH, () =>
    dialog(page).getByRole("button", { name: "Refund", exact: true }).click(),
  );
  const refused =
    answer.status === 403 && isDeepStrictEqual(answer.body, { error: "fresh_required" });
  if (what.spent && !refused) {
    throw new Error(
      "payments: a refund without a fresh second factor was not refused " +
        `(answered ${String(answer.status)})`,
    );
  }
  if (refused) {
    answer = await answerTo(page, REFUND_PATH, () => confirmFreshSecondFactor(page, ctx));
  }
  const wanted = { refundedCents: what.totalRefunded, status: what.status };
  if (answer.status !== 200 || !isDeepStrictEqual(answer.body, wanted)) {
    throw new Error(`payments: the refund answered ${String(answer.status)}, not as asked`);
  }
  await status(page, "Refunded.");
}

async function refundInTwo(page: Page, ctx: JourneyContext, number: number): Promise<void> {
  await refund(page, ctx, {
    async choose() {
      await dialog(page).getByLabel("Part of it", { exact: true }).click();
      await dialog(page).getByLabel("Amount to refund in A$", { exact: true }).fill(PART_DOLLARS);
    },
    spent: false,
    totalRefunded: PART_CENTS,
    status: "partly_refunded",
  });
  await orderHolds(page, ctx, number, PART_CENTS);
  // The first refund used the second factor, so the rest has to be refused.
  await refund(page, ctx, {
    async choose() {
      await dialog(page).getByLabel("All of what is left, A$14.50", { exact: true }).click();
    },
    spent: true,
    totalRefunded: TOTAL_CENTS,
    status: "refunded",
  });
  await orderHolds(page, ctx, number, TOTAL_CENTS);
}

/** Waits for each email, sent by the product to its address and saying its amount. */
async function awaitMail(
  ctx: JourneyContext,
  wanted: readonly { to: string; subject: string; line?: string; what: string }[],
): Promise<void> {
  const source = ctx.inbox;
  const started = source.now();
  for (const mail of wanted) {
    for (;;) {
      const found = (await readMail(source, mail.to)).some(
        (item) =>
          item.fromCore &&
          item.subject.startsWith(mail.subject) &&
          (mail.line === undefined || item.text.split(/\r?\n/).includes(mail.line)),
      );
      if (found) {
        break;
      }
      if (source.now() - started >= MAIL_MS) {
        throw new Error(`payments: ${mail.what} did not arrive`);
      }
      await source.sleep(POLL_MS);
    }
  }
}

interface Done {
  alert: boolean;
  plan: boolean;
  member: boolean;
  items: string[];
}

/**
 * Turns the alert off again and takes away the products, the membership, the plan and the member's
 * contact. Each part is tried whatever the others do, and the first failure is reported.
 */
async function cleanUp(page: Page, what: Made, done: Done): Promise<void> {
  const steps: (() => Promise<void>)[] = [];
  if (done.alert) {
    steps.push(async () => {
      if (await openOrders(page)) {
        await switchAlert(page);
      }
    });
  }
  for (const item of done.items) {
    steps.push(async () => {
      await openProducts(page);
      await tab(page, "Products");
      await button(page, `Delete ${item}`).click();
      await confirmDelete(page);
      await status(page, "Product deleted.");
    });
  }
  if (done.member) {
    steps.push(async () => {
      await openMembership(page);
      await tab(page, "Members");
      await memberAction(page, new RegExp(`^Actions for ${memberName(what)}, `), "Delete");
      await confirmDelete(page);
      await status(page, "Membership deleted.");
    });
  }
  if (done.plan) {
    steps.push(async () => {
      await openMembership(page);
      await tab(page, "Plans");
      await button(page, `Delete ${what.plan}`).click();
      await confirmDelete(page);
      await status(page, "Plan deleted.");
    });
  }
  if (done.member) {
    steps.push(() => deleteContact(page, what.member));
  }

  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await breathe(page);
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

async function prove(
  page: Page,
  ctx: JourneyContext,
  community: string,
  what: Made,
  done: Done,
): Promise<void> {
  const startsOn = await membershipToday(page);
  done.plan = true;
  await addPlan(page, what);
  await addShop(page, ctx, what, done);
  await turnAlertOn(page, ctx, done);

  const parishPage = await page.context().newPage();
  const unsavedPage = await page.context().newPage();
  let number: number;
  try {
    const parish = await openWebsite(parishPage, ctx);
    const unsaved = await openWebsite(unsavedPage, ctx, websiteOrigin(ctx, "unsaved-website"));
    const catalogue = await listed(ctx, parish, community, what);
    const taken: WebsiteAnswer = await unsaved.post(
      `${api(ctx)}/shop/checkout`,
      orderRequest(community, catalogue, what),
    );
    if (taken.blocked || taken.status !== 404 || taken.body !== undefined) {
      throw new Error(
        "payments: an order from an unsaved website was not refused " +
          `(answered ${taken.blocked ? "nothing" : String(taken.status)})`,
      );
    }
    await joinAndPay(page, ctx, parish, { community, plan: catalogue.plan, startsOn, what });
    done.member = true;
    number = await buyAndPay(page, ctx, parish, { community, catalogue, what });
  } finally {
    await parishPage.close();
    await unsavedPage.close();
  }

  await memberIsActive(page, ctx, what);
  await awaitMail(ctx, [
    {
      to: what.joiner,
      subject: "Receipt for your membership, ",
      line: `Amount: ${PLAN_AMOUNT}`,
      what: "the membership receipt",
    },
    {
      to: what.buyer,
      subject: `Receipt for order ${String(number)}, `,
      line: `Total: ${TOTAL}`,
      what: "the order receipt",
    },
    { to: ctx.email, subject: `New order ${String(number)}, `, what: "the new order alert" },
  ]);
  await orderHolds(page, ctx, number, 0);
  await refundInTwo(page, ctx, number);
}

// The refund refusal is the one to be seen. The other is the set-up asking for the second
// factor, which `--only payments` meets when `giving` has not done it.
const REFUSED = [REFUND_PATH, ONBOARDING_PATH].map((path) => ({ path, status: 403 }));

/** Run by the Community Admin the office journey invited, set up for gifts as `giving` does. */
export const payments: Journey = {
  name: "payments",
  order: 12,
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
    const { giving: standIn, signedIn } = ctx as JourneyContext & GivingRun;
    // Only a rehearsal ever does the owner's part itself.
    const local = ctx.target.name === "local" ? standIn : undefined;
    const what = made(ctx);

    // `go` signs this user in itself when the owner needs Stripe's set-up started.
    if (signedIn !== true) {
      await startAsInvitee(page, ctx);
    }
    await waitForPlan(page, ctx, { group: "Giving", label: "Campaigns" });
    await waitForPlan(page, ctx, { label: "Membership" });
    await waitForPlan(page, ctx, { group: "E-commerce", label: "Products" });
    const community = await readCommunityId(page, ctx);
    await readyToTakeGifts(page, ctx, community, local);
    await saveWebsiteAddress(page, websiteOrigin(ctx));

    const done: Done = { alert: false, plan: false, member: false, items: [] };
    try {
      await prove(page, ctx, community, what, done);
    } catch (error) {
      try {
        await openAdmin(page, ctx.adminUrl);
        await setCommunity(page, ctx);
        await cleanUp(page, what, done);
      } catch {
        // The first failure is the one to report.
        ctx.out.log("payments: what this journey made may be left");
      }
      // The failure picture shows no order, no buyer and no payment page.
      await page.goto("about:blank").catch(() => undefined);
      throw error;
    }
    await cleanUp(page, what, done);
  },
};
