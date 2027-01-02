import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ confirms: 0, setUp: undefined as Error | undefined }));

vi.mock("./lib/invitee.js", () => ({ startAsInvitee: async () => undefined }));
vi.mock("./lib/plan.js", () => ({ waitForPlan: async () => undefined }));
vi.mock("./lib/community.js", () => ({ setCommunity: async () => undefined }));
vi.mock("./lib/forms.js", () => ({
  readCommunityId: async () => "00000000-0000-4000-8000-000000000001",
  saveWebsiteAddress: async () => undefined,
}));
vi.mock("./lib/giving.js", async (original) => ({
  ...(await original<typeof import("./lib/giving.js")>()),
  readyToTakeGifts: async () => {
    if (seen.setUp !== undefined) throw seen.setUp;
  },
}));
vi.mock("./lib/second-factor.js", () => ({
  confirmFreshSecondFactor: async () => void (seen.confirms += 1),
}));
vi.mock("./lib/stripe.js", async (original) => ({
  ...(await original<typeof import("./lib/stripe.js")>()),
  payWithTestCard: async (page: { pay(): void }) => page.pay(),
}));

import { stagingTarget } from "../src/target.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeAnswer, type FakeOptions } from "./lib/fake-page.js";
import { NeedsSetUp } from "./lib/app-member.js";
import { payments } from "./payments.js";

const ZONE = "staging.example.test";
const API = stagingTarget.apiOrigin(ZONE);
const SESSION = "cs_test_secretSession123";
const TEST_URL = `https://checkout.stripe.com/c/pay/${SESSION}`;
const LIVE_URL = "https://checkout.stripe.com/c/pay/cs_live_secretSession123";
const ADMIN_EMAIL = "proof-journey-abcdefgh@inbox.staging.example.test";
const JOINER = "proof-joiner-abcdefgh@inbox.staging.example.test";
const BUYER = "proof-buyer-abcdefgh@inbox.staging.example.test";
const PLAN = "Proof dues abcdefgh";
const ITEMS = ["Proof candle abcdefgh", "Proof card abcdefgh"];
const ALERT_READ = "/v1/shop/orders/alert/read";
const ALERT_SAVE = "/v1/shop/orders/alert/save";
const REFUND = "/v1/shop/orders/refund";
const READ = "/v1/shop/orders/read";
const SWITCH = 'click role(switch,"Tell me about new orders",exact)';

interface Mail {
  to: string;
  subject: string;
  text: string;
}

const RECEIPTS: Mail[] = [
  {
    to: JOINER,
    subject: "Receipt for your membership, Your parish",
    text: `Plan: ${PLAN}\nAmount: A$25.00`,
  },
  { to: BUYER, subject: "Receipt for order 7, Your parish", text: "Order 7\nTotal: A$19.50" },
  { to: ADMIN_EMAIL, subject: "New order 7, Your parish", text: "New order 7" },
];

const read = (refundedCents: number, more: Record<string, unknown> = {}): FakeAnswer => ({
  body: {
    order: {
      number: 7,
      status: "new",
      totalCents: 1950,
      payment: { takenCents: 1950, refundedCents, refundableCents: 1950 - refundedCents },
      ...more,
    },
  },
});

const refused: FakeAnswer = { status: 403, body: { error: "fresh_required" } };
const part: FakeAnswer = { body: { refundedCents: 500, status: "partly_refunded" } };
const whole: FakeAnswer = { body: { refundedCents: 1950, status: "refunded" } };

interface Setup {
  mail?: Mail[];
  refunds?: FakeAnswer[];
  reads?: FakeAnswer[];
  alert?: boolean;
  checkoutUrl?: string;
  unsaved?: { status: number; body?: unknown };
  join?: { status: number; body?: unknown };
  joinPaid?: Record<string, unknown>;
  orderPaid?: Record<string, unknown>;
  admin?: FakeOptions;
  runId?: string;
}

function setup(options: Setup = {}) {
  seen.confirms = 0;
  seen.setUp = undefined;
  const posts: { from: string; path: string; body: Record<string, unknown> }[] = [];
  const visited: string[] = [];
  const lines: string[] = [];
  const checkoutUrl = options.checkoutUrl ?? TEST_URL;
  let from = "";

  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

  vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
    const url = new URL(address);
    if (init.method === "GET") {
      if (url.pathname === "/v1/public/memberships/plans") {
        return json(200, { plans: [{ id: "plan-id", name: PLAN, priceCents: 2500 }] });
      }
      if (url.pathname === "/v1/public/shop/products") {
        return json(200, {
          buying: true,
          products: [
            { id: "p1", name: ITEMS[0], priceCents: 1250 },
            { id: "p2", name: ITEMS[1], priceCents: 700 },
          ],
        });
      }
      if (url.pathname === `/v1/public/memberships/join/${SESSION}`) {
        return json(200, {
          status: "paid",
          amountCents: 2500,
          planName: PLAN,
          ...options.joinPaid,
        });
      }
      expect(url.pathname).toBe(`/v1/public/shop/orders/${SESSION}`);
      return json(200, { state: "paid", number: 7, totalCents: 1950, ...options.orderPaid });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push({ from, path: url.pathname, body });
    if (from.startsWith("https://unsaved-website.")) {
      const reply = options.unsaved ?? { status: 404 };
      return json(reply.status, reply.body);
    }
    if (url.pathname === "/v1/public/memberships/join" && options.join !== undefined) {
      return json(options.join.status, options.join.body);
    }
    return json(201, { url: checkoutUrl });
  });

  /** A tab of its own: a parish website or a payment page. */
  function tab(): Page {
    let url = "about:blank";
    const pay = () => {
      url = `${API}/proof-return?session_id=${SESSION}`;
    };
    return {
      route: async () => undefined,
      close: async () => undefined,
      context: () => ({ grantPermissions: async () => undefined }),
      goto: async (to: string) => {
        visited.push(to);
        url = to;
      },
      url: () => url,
      evaluate: async (run: (arg: unknown) => unknown, arg: unknown) => {
        from = new URL(url).origin;
        return run(arg);
      },
      waitForURL: async (matches: (value: URL) => boolean) => {
        if (!matches(new URL(url))) throw new Error("never got there");
      },
      pay,
    } as unknown as Page;
  }

  const fake = fakePage({
    ...options.admin,
    answers: {
      [ALERT_READ]: [{ body: { on: options.alert ?? false } }, { body: { on: true } }],
      [ALERT_SAVE]: { body: { saved: true } },
      [READ]: options.reads ?? [read(0), read(500), read(1950)],
      [REFUND]: options.refunds ?? [part, refused, whole],
      "/v1/memberships/list": { body: { timeZone: "Pacific/Kiritimati" } },
    },
  });
  Object.assign(fake.page, { context: () => ({ newPage: async () => tab() }) });
  let clock = 0;
  const mail = options.mail ?? RECEIPTS;
  const ctx = fakeContext({
    journey: payments,
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    email: ADMIN_EMAIL,
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
    inbox: {
      zone: ZONE,
      sink: {
        records: () => [],
        givingReceipts: (to: string) => mail.filter((item) => item.to === to),
      },
      now: () => clock,
      sleep: async (ms: number) => void (clock += ms),
    } as unknown as ReturnType<typeof fakeContext>["inbox"],
  });
  return { ...fake, ctx, posts, visited, lines };
}

async function run(options: Setup = {}) {
  const made = setup(options);
  await payments.run(made.page, made.ctx);
  return made;
}

function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

const PLAN_GONE = 'waitFor role(status) > filter("Plan deleted.")';
const ITEM_GONE = `click role(button,"Delete ${ITEMS[0]}",exact)`;
const CONTACT_GONE = 'click role(button,"Delete Proofjoiner Proofpayabcdefgh",exact)';

/** The run failed, the page was blanked and what was made was deleted all the same. */
async function failsAndCleans(options: Setup, message: string) {
  const made = setup(options);
  await expect(payments.run(made.page, made.ctx)).rejects.toThrow(message);
  expect(made.log).toContain(PLAN_GONE);
  expect(made.log).toContain(ITEM_GONE);
  // The failure picture shows a blank page, never a buyer.
  expect(made.log.at(-1)).toBe("goto");
  return made;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("payments", () => {
  it("is a later journey of the shared Community Admin, right after giving", () => {
    const allowed = [REFUND, "/v1/giving/settings/onboarding-link"];
    expect(payments).toMatchObject({
      name: "payments",
      order: 12,
      needs: "billing-checkout",
      identity: "office",
      role: "community_admin",
      emailCodeBudget: 1,
      allow: {
        console: allowed.map((path) => ({ path, status: 403 })),
        requests: allowed.map((path) => ({ path, status: 403, method: "POST" })),
      },
    });
  });

  it("joins and buys on the test checkout, and refunds in two parts", async () => {
    const { log, posts, visited } = await run();

    const order = {
      community: "00000000-0000-4000-8000-000000000001",
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p2", quantity: 1 },
      ],
      expectedTotalCents: 1950,
      email: BUYER,
    };
    expect(posts.map((post) => [post.from, post.path])).toEqual([
      [`https://unsaved-website.${ZONE}`, "/v1/public/shop/checkout"],
      [`https://parish-website.${ZONE}`, "/v1/public/memberships/join"],
      [`https://parish-website.${ZONE}`, "/v1/public/shop/checkout"],
    ]);
    expect(posts[0]?.body).toMatchObject(order);
    expect(posts[2]?.body).toMatchObject(order);
    expect(posts[1]?.body).toMatchObject({
      plan_id: "plan-id",
      // Today where the community is, not on this computer.
      starts_on: new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Kiritimati" }).format(
        new Date(),
      ),
      email: JOINER,
      adult: true,
    });
    expect(visited.filter((url) => url === TEST_URL)).toHaveLength(2);
    inOrder(log, [
      SWITCH,
      'click role(link,"Order 7",exact)',
      'click role(dialog) > label("Part of it",exact)',
      'fill role(dialog) > label("Amount to refund in A$",exact)',
      'click role(dialog) > role(button,"Refund",exact)',
      'click role(dialog) > label("All of what is left, A$14.50",exact)',
      'click role(dialog) > role(button,"Refund",exact)',
      // The switch is put back, and what was made is deleted.
      SWITCH,
      ITEM_GONE,
      PLAN_GONE,
      CONTACT_GONE,
    ]);
    expect(seen.confirms).toBe(1);
  });

  it("gives the second factor for the first refund too, when it is asked", async () => {
    await run({ refunds: [refused, part, refused, whole] });
    expect(seen.confirms).toBe(2);
  });

  it("fails when a refund without a fresh second factor is taken", async () => {
    await failsAndCleans({ refunds: [part, whole] }, "was not refused (answered 200)");
  });

  it("fails when the first refund gives back another amount", async () => {
    await failsAndCleans(
      { refunds: [{ body: { refundedCents: 50, status: "partly_refunded" } }] },
      "the refund answered",
    );
  });

  it("fails when the order does not hold the refund", async () => {
    await failsAndCleans({ reads: [read(0), read(0)] }, "the order does not hold");
  });

  it("fails when the order is not New", async () => {
    await failsAndCleans({ reads: [read(0, { status: "completed" })] }, "the order does not hold");
  });

  it("fails when an order from an unsaved website is taken", async () => {
    await failsAndCleans(
      { unsaved: { status: 201, body: { url: TEST_URL } } },
      "was not refused (answered 201)",
    );
  });

  it("fails when the join is saved without a payment page", async () => {
    await failsAndCleans({ join: { status: 201, body: { saved: true } } }, "no payment page");
  });

  it("opens nothing but Stripe's own test checkout on staging", async () => {
    const made = await failsAndCleans({ checkoutUrl: LIVE_URL }, "own test checkout");
    expect(made.visited).not.toContain(LIVE_URL);
  });

  it("fails when the paid membership is for another amount", async () => {
    await failsAndCleans({ joinPaid: { amountCents: 2400 } }, "the membership payment");
  });

  it("fails when the paid order is for another amount", async () => {
    await failsAndCleans({ orderPaid: { totalCents: 1250 } }, "the order payment");
  });

  it.each([
    ["the membership receipt", 0],
    ["the order receipt", 1],
    ["the new order alert", 2],
  ])("fails when %s does not arrive", async (what, missing) => {
    await failsAndCleans(
      { mail: RECEIPTS.filter((_item, at) => at !== missing) },
      `${what} did not arrive`,
    );
  });

  it("fails when a receipt says another amount", async () => {
    const mail = RECEIPTS.map((item) => ({ ...item, text: item.text.replace("19.50", "12.50") }));
    await failsAndCleans({ mail }, "the order receipt did not arrive");
  });

  it("fails when the alert is already on in a first try", async () => {
    await failsAndCleans({ alert: true }, "the order alert is on before anyone turned it on");
  });

  it("takes an alert left on by an earlier try of the same run", async () => {
    const { log } = await run({ alert: true, runId: "ijklmnop" });
    expect(log).toContain(PLAN_GONE);
  });

  it("passes on what the owner has not set up", async () => {
    const made = setup();
    seen.setUp = new NeedsSetUp("Stripe emails off");
    await expect(payments.run(made.page, made.ctx)).rejects.toMatchObject({ name: "NeedsSetUp" });
    expect(made.posts).toEqual([]);
  });
});
