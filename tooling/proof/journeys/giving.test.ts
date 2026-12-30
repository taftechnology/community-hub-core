import { Buffer } from "node:buffer";

import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ confirms: 0 }));

vi.mock("../src/inbox.js", async (original) => ({
  ...(await original<typeof import("../src/inbox.js")>()),
  readMessage: async () => "123456",
}));
const invited = vi.hoisted(() => ({ count: 0 }));

vi.mock("./lib/invitee.js", () => ({
  startAsInvitee: async () => void (invited.count += 1),
}));
vi.mock("./lib/plan.js", () => ({ waitForPlan: async () => undefined }));
vi.mock("./lib/community.js", () => ({ setCommunity: async () => undefined }));
vi.mock("./lib/forms.js", () => ({
  readCommunityId: async () => "00000000-0000-4000-8000-000000000001",
  saveWebsiteAddress: async () => undefined,
}));
vi.mock("./lib/app-member.js", async (original) => ({
  ...(await original<typeof import("./lib/app-member.js")>()),
  waitForContact: async () => undefined,
}));
vi.mock("./lib/second-factor.js", () => ({
  confirmFreshSecondFactor: async () => {
    seen.confirms += 1;
  },
}));
vi.mock("./lib/stripe.js", async (original) => ({
  ...(await original<typeof import("./lib/stripe.js")>()),
  payWithTestCard: async (page: { pay(): void }) => page.pay(),
}));

import type { InboxDeps } from "../src/inbox.js";
import { createLimiter } from "../src/limits.js";
import { stagingTarget, type SendRequest } from "../src/target.js";
import { donorDetails, giving } from "./giving.js";
import { fakeContext, FAKE_SLUG } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";
import { parseCsv, readyToTakeGifts } from "./lib/giving.js";

const ZONE = "staging.example.test";
const API = stagingTarget.apiOrigin(ZONE);
const PARISH = `https://${FAKE_SLUG}.${ZONE}`;
const CAMPAIGN = "00000000-0000-4000-8000-000000000003";
const TITLE = "Proof appeal abcdefgh";
const SESSION = "cs_test_secretSession123";
const TEST_URL = `https://checkout.stripe.com/c/pay/${SESSION}`;
const STAND_IN_URL = "https://giving.localhost/pay/cs_test_local_0123456789abcdef";
const LIVE_URL = "https://checkout.stripe.com/c/pay/cs_live_secretSession123";
const READY = 'text("Payments are ready. Your community can take gifts.",exact)';
const REFUND_PATH = "/v1/giving/donations/refund";

interface Setup {
  websiteUrl?: string;
  /** What the unsaved website's gift is answered with. */
  unsaved?: { status: number; body?: unknown };
  /** What the first refund is answered with. */
  firstRefund?: { status: number; body: unknown };
  csvStatus?: string;
  historyAmount?: number;
  extraMail?: boolean;
  local?: boolean;
  /** What the public status route says about the one-time gift. */
  gift?: Record<string, unknown>;
  admin?: FakeOptions;
}

interface Row {
  frequency: "once" | "month";
  amountCents: number;
  refundedCents: number;
  status: string;
}

function receipt(donor: string, amount: string): string {
  return [
    `From: no-reply@mail.${ZONE}`,
    `To: ${donor}`,
    "Subject: Your receipt GIV-1 from Your parish",
    `Authentication-Results: x; dkim=pass header.d=mail.${ZONE}; dmarc=pass`,
    "X-SES-Spam-Verdict: PASS",
    "X-SES-Virus-Verdict: PASS",
    "Content-Type: text/plain",
    "",
    "Receipt GIV-1",
    "",
    "Dear Proof Tester,",
    "",
    `Amount: ${amount}`,
    `Campaign: ${TITLE}`,
  ].join("\r\n");
}

function setup(options: Setup = {}) {
  const sent: string[] = [];
  const posts: { origin: string; body: Record<string, unknown> }[] = [];
  const visited: string[] = [];
  const lines: string[] = [];
  const rows: Row[] = [];
  let refunds = 0;
  seen.confirms = 0;
  const checkoutUrl = options.local === true ? STAND_IN_URL : TEST_URL;
  const stripeRefunds: [string, number][] = [];

  const donor = () => donorDetails(ctx).email;

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const origin = websiteUrl;
    posts.push({ origin, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    expect(url).toBe(`${API}/v1/public/giving/checkouts`);
    const reply = origin.startsWith("https://unsaved-website.")
      ? (options.unsaved ?? { status: 404 })
      : { status: 201, body: { url: options.websiteUrl ?? checkoutUrl } };
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
    });
  });
  let websiteUrl = "";

  const paid = (frequency: Row["frequency"], amountCents: number) =>
    rows.push({ frequency, amountCents, refundedCents: 0, status: "paid" });

  /** A tab of its own: the parish website, the payment page or the give page. */
  function tab(): Page {
    let url = "about:blank";
    const act = { fill: async () => undefined, click: async () => undefined };
    const pay = () => {
      const first = rows.length === 0;
      paid(first ? "once" : "month", first ? 2500 : 1500);
      url = `${API}/proof-gift-return?session_id=${SESSION}`;
    };
    return {
      route: async () => undefined,
      close: async () => undefined,
      context: () => ({ grantPermissions: async () => undefined }),
      goto: async (to: string) => {
        visited.push(to);
        url = to.startsWith(`${PARISH}/api/mobile-app/give?`) ? checkoutUrl : to;
      },
      url: () => url,
      evaluate: async (run: (arg: unknown) => unknown, arg: unknown) => {
        websiteUrl = new URL(url).origin;
        return run(arg);
      },
      waitForURL: async (matches: (value: URL) => boolean) => {
        if (!matches(new URL(url))) {
          throw new Error("never got there");
        }
      },
      getByLabel: () => act,
      // The stand-in's button. On staging the mocked card helper calls `pay`.
      getByRole: (_role: string, { name }: { name: string }) =>
        name === "Pay" ? { click: async () => pay() } : act,
      pay,
    } as unknown as Page;
  }

  const csv = () =>
    [
      "Donor,Email,Campaign,Type,Method,Amount,Refunded,Date,Status,Receipt,Reference",
      ...rows.map((row) =>
        [
          "Proof Tester",
          donor(),
          TITLE,
          row.frequency === "once" ? "One-off" : "Monthly",
          "Card",
          (row.amountCents / 100).toFixed(2),
          (row.refundedCents / 100).toFixed(2),
          "2026-12-25",
          row.status === "paid" ? (options.csvStatus ?? "Paid") : "Partly refunded",
          "Sent",
          "ref",
        ].join(","),
      ),
    ].join("\r\n") + "\r\n";

  function answer(path: string): { status: number; json: () => unknown; text: () => string } {
    let status = 200;
    let body: unknown = {};
    if (path.endsWith("/campaigns/create")) {
      body = { id: CAMPAIGN };
    } else if (path.endsWith("/donations/list")) {
      body = {
        donations: rows.map((row) => ({
          id: "d",
          campaignTitle: TITLE,
          receiptStatus: "sent",
          ...row,
        })),
      };
    } else if (path === REFUND_PATH) {
      refunds += 1;
      if (refunds === 1) {
        const first = options.firstRefund ?? { status: 403, body: { error: "fresh_required" } };
        ({ status, body } = first);
      } else {
        const row = rows.find((item) => item.frequency === "once") as Row;
        row.refundedCents = 500;
        row.status = "partly_refunded";
      }
    }
    return { status, json: () => body, text: () => csv() };
  }

  const { page: admin, log } = fakePage(options.admin);
  Object.assign(admin, {
    waitForResponse: async (matches: (value: unknown) => boolean) => {
      // The request is made by what the journey does next.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const paths = [
        "/v1/giving/campaigns/create",
        "/v1/giving/donations/list",
        REFUND_PATH,
        "/v1/giving/donations/export",
      ];
      const path = paths.find((item) =>
        matches({ url: () => `${API}${item}`, status: () => 200 }),
      ) as string;
      const found = answer(path);
      return {
        url: () => `${API}${path}`,
        status: () => found.status,
        json: async () => found.json(),
        text: async () => found.text(),
      };
    },
    context: () => ({ newPage: async () => tab() }),
  });

  const history = () =>
    rows.map((row) => ({
      cause: TITLE,
      amount: options.historyAmount ?? row.amountCents - row.refundedCents,
      currency: "aud",
      payment_type: row.frequency === "once" ? "one_time" : "recurring",
      status: "completed",
    }));

  const send = async (request: SendRequest) => {
    const url = new URL(request.url);
    sent.push(`${request.method} ${url.pathname}`);
    const json = (body: unknown) => ({ status: 200, text: JSON.stringify(body) });
    if (url.pathname.startsWith("/v1/public/giving/checkouts/")) {
      return json({
        status: "paid",
        amount_cents: 2500,
        campaign_title: TITLE,
        frequency: "once",
        ...options.gift,
      });
    }
    switch (url.pathname) {
      case "/api/mobile/auth/verify-otp":
        return json({ token: "fake-member-token" });
      case "/api/mobile-app/campaigns":
        return json({ success: true, data: [{ id: CAMPAIGN }] });
      case "/api/mobile-app/donation":
        return json({ status: "success", url: `${PARISH}/api/mobile-app/give?c=${CAMPAIGN}` });
      case "/api/mobile-app/donation-history": {
        const items = history();
        const total = items.reduce((sum, item) => sum + item.amount, 0);
        return json({
          status: "success",
          data: { history: items, stats: { currentYear: total / 100, lastYear: 0 } },
        });
      }
      default:
        return json({ status: "success" });
    }
  };

  const mail = () => [
    receipt(donor(), "$25.00"),
    receipt(donor(), "$15.00 (monthly gift)"),
    ...(options.extraMail === true
      ? [`From: receipts@stripe.example\r\nTo: ${donor()}\r\nSubject: Your receipt\r\n\r\nPaid`]
      : []),
  ];
  const inbox: InboxDeps = {
    zone: ZONE,
    now: () => 0,
    sleep: async () => undefined,
    list: async () => mail().map((_, i) => ({ key: String(i), lastModified: new Date(i) })),
    read: async (key) => mail()[Number(key)] as string,
    remove: async () => undefined,
  };

  const starts: string[] = [];
  const ctx = fakeContext({
    target: { ...stagingTarget, name: options.local === true ? "local" : "staging", send },
    inbox:
      options.local === true
        ? ({
            sink: {
              givingReceipts: () =>
                mail().map((raw) => ({
                  subject: "Your receipt GIV-1 from Your parish",
                  text: raw,
                })),
            },
            now: () => 0,
            sleep: async () => undefined,
          } as never)
        : inbox,
    limiter: createLimiter(),
    out: { log: (line: string) => lines.push(line) } as unknown as ReturnType<
      typeof fakeContext
    >["out"],
    startEmailCode: (address) => starts.push(address ?? "own"),
  });

  if (options.local === true) {
    Object.assign(ctx, {
      giving: {
        recordStripeEmailsOff: async () => undefined,
        refundInStripe: async (session: string, cents: number) => {
          stripeRefunds.push([session, cents]);
          const row = rows.find((item) => item.frequency === "month") as Row;
          row.refundedCents = cents;
          row.status = "partly_refunded";
        },
      },
    });
  }

  return {
    stripeRefunds,
    ctx,
    admin,
    log,
    sent,
    posts,
    visited,
    lines,
    starts,
    run: () => giving.run(admin, ctx),
  };
}

async function failure(run: () => Promise<void>): Promise<string> {
  const error = await run().then(
    () => new Error("the journey passed"),
    (caught: unknown) => caught as Error,
  );
  for (const secret of [SESSION, "proof-donor", "fake-member-token", "Proof Tester"]) {
    expect(error.message).not.toContain(secret);
  }
  return error.message;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("giving", () => {
  it("runs before the daily hold, after the plan is assigned, with one email code for staff and one for the donor", () => {
    expect(giving).toMatchObject({
      name: "giving",
      order: 11,
      needs: "billing-checkout",
      role: "community_admin",
      emailCodeBudget: 2,
    });
    expect(giving.resumeStarts?.({ email: "a", ownerEmail: "o", store: {} as never })).toEqual([
      { address: "a", starts: 1 },
    ]);
  });

  it("gives twice, checks the money everywhere, and sees both refusals beside an accepted request", async () => {
    const run = setup();
    await run.run();

    const [saved, unsaved] = run.posts;
    expect(saved?.origin).toBe(`https://parish-website.${ZONE}`);
    expect(unsaved?.origin).toBe(`https://unsaved-website.${ZONE}`);
    expect(unsaved?.body).toEqual(saved?.body);
    expect(saved?.body).toMatchObject({
      campaign: CAMPAIGN,
      amount_cents: 2500,
      frequency: "once",
    });
    expect(run.sent).toContain(`GET /v1/public/giving/checkouts/${SESSION}`);
    expect(run.sent).toContain("POST /api/mobile-app/donation");
    expect(run.starts).toEqual([donorDetails(run.ctx).email]);
    // The cancellation and the export each ask for the factor here, and the refund once.
    expect(seen.confirms).toBe(3);
    expect(run.lines.join("\n")).toContain("step 10, refund the monthly gift of $15.00");
    expect(run.lines.join("\n")).not.toContain(SESSION);
  });

  it("has the stand-in refund the second gift in a rehearsal, and sees it in the ledger", async () => {
    const run = setup({ local: true });
    await run.run();
    expect(run.stripeRefunds).toEqual([[SESSION, 500]]);
    expect(run.lines.join("\n")).not.toContain("step 10");
  });

  it("does not sign in again on the page go signed in on", async () => {
    const run = setup();
    Object.assign(run.ctx, { signedIn: true });
    invited.count = 0;
    await run.run();
    expect(invited.count).toBe(0);
  });

  it("refuses a rehearsal that gave no stand-in", async () => {
    const run = setup();
    run.ctx.target = { ...run.ctx.target, name: "local" };
    await expect(run.run()).rejects.toThrow("gave the journey no stand-in");
  });

  it.each<[string, Record<string, unknown>]>([
    ["amount", { amount_cents: 2400 }],
    ["campaign", { campaign_title: "Another appeal" }],
    ["frequency", { frequency: "month" }],
  ])("fails when the gift is paid with a wrong %s", async (_name, gift) => {
    const run = setup({ gift });
    expect(await failure(run.run)).toContain("the gift's status answered 200, not paid");
  });

  it("fails at the deadline when the gift stays pending", async () => {
    vi.useFakeTimers();
    const run = setup({ gift: { status: "pending" } });
    let message: string | undefined;
    const failed = failure(run.run).then((text) => (message = text));
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(message).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    await failed;
    expect(message).toContain("the gift's status answered 200, not paid");
  });

  it("fails when a website that isn't saved is given a checkout", async () => {
    const run = setup({ unsaved: { status: 201, body: { url: TEST_URL } } });
    expect(await failure(run.run)).toContain("isn't saved was not refused (answered 201)");
  });

  it("fails when the unsaved website's refusal is not the product's bare 404", async () => {
    const run = setup({ unsaved: { status: 404, body: { error: "not_found" } } });
    expect(await failure(run.run)).toContain("was not refused");
  });

  it("fails when a refund without a fresh second factor is accepted", async () => {
    const run = setup({ firstRefund: { status: 200, body: { refunded: true } } });
    expect(await failure(run.run)).toContain("was not refused (answered 200)");
  });

  it("fails when the refund is refused for another reason", async () => {
    const run = setup({ firstRefund: { status: 403, body: { error: "recovery_session" } } });
    expect(await failure(run.run)).toContain("was not refused (answered 403)");
  });

  it("never opens a live checkout address", async () => {
    const run = setup({ websiteUrl: LIVE_URL });
    expect(await failure(run.run)).toContain("not this target's own test checkout");
    expect(run.visited).not.toContain(LIVE_URL);
  });

  it("fails when anything but core's receipts reaches the donor", async () => {
    const run = setup({ extraMail: true });
    expect(await failure(run.run)).toContain("something other than core's two receipts");
  });

  it("fails on a wrong word in the export", async () => {
    const run = setup({ csvStatus: "Pending" });
    expect(await failure(run.run)).toContain("the export does not hold");
  });

  it("fails on a wrong amount in the app's history", async () => {
    const run = setup({ historyAmount: 2500 });
    expect(await failure(run.run)).toContain("the app's history does not hold");
  });
});

describe("the owner's part of giving", () => {
  const ctx = () => fakeContext({ target: { ...stagingTarget, name: "local" } });

  it("reports a missing set-up and a missing record by name", async () => {
    const noSetUp = fakePage({ rejectWaitFor: (target) => target.includes(READY) });
    await expect(readyToTakeGifts(noSetUp.page, ctx(), "c", undefined)).rejects.toThrow(
      "needs set-up: giving set-up",
    );
    const waiting = fakePage({ visible: { [READY]: false } });
    await expect(readyToTakeGifts(waiting.page, ctx(), "c", undefined)).rejects.toThrow(
      "needs set-up: Stripe emails off",
    );
  });

  it("records Stripe's emails as off in a rehearsal, and then sees payments ready", async () => {
    const visible = { [READY]: false };
    const { page } = fakePage({ visible });
    const recorded: string[] = [];
    await readyToTakeGifts(page, ctx(), "community-1", {
      recordStripeEmailsOff: async (id) => {
        recorded.push(id);
        visible[READY] = true;
      },
      refundInStripe: async () => undefined,
    });
    expect(recorded).toEqual(["community-1"]);
  });
});

describe("parseCsv", () => {
  it("reads quoted cells, doubled quotes and CRLF lines", () => {
    const csv = Buffer.from('a,"b, ""c""",\r\n1,2,3\r\n').toString();
    expect(parseCsv(csv)).toEqual([
      ["a", 'b, "c"', ""],
      ["1", "2", "3"],
    ]);
  });
});
