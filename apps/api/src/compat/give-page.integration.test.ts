import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import {
  createCampaignRepository,
  createPaymentsRepository,
  createRateLimiter,
  type CampaignInput,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { PaymentError, type CheckoutInput, type PaymentProvider } from "@community-hub/payments";
import { recordStripeEmailsOff, registerGivingAccount } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { givingCheckoutRoutes } from "../giving-checkout-routes.js";
import { CLOCK, REQUEST_ID, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import type { TurnstileResult } from "../turnstile.js";
import { compatGivingRoutes, type AppGivingDeps, type AppGivingPayDeps } from "./giving-routes.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE } from "./router.js";

// The app's give page and its checkout call (spec 2026-12-22-app-giving) through the real routes,
// over a real database, with a fake provider and a fake Turnstile. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;

const API_HOSTNAME = "au.api.example.test";
const PROVIDER_WORDS =
  "We couldn't open the payment page. You haven't been charged. Please try again.";
const CHECK = "Please check your gift and try again.";
const CLOSED = "This cause is no longer taking gifts. Please choose another.";
const NOT_READY = "Giving isn't available right now. Please try again later.";

const home: AppGivingDeps["home"] = {
  checkout: h.checkout,
  now: () => new Date(),
  config: { limiterKey: new Uint8Array(32).fill(7) },
  limiter: (sql) =>
    createFormsRateLimiter({
      sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
      now: () => new Date(),
    }),
};

let turnstile: TurnstileResult = "passed";
let providerError: PaymentError | undefined;
const tokens: string[] = [];
const createCalls: { account: string; input: CheckoutInput }[] = [];

const provider = {
  createCheckout: async (account: string, input: CheckoutInput) => {
    createCalls.push({ account, input });
    if (providerError !== undefined) {
      throw providerError;
    }
    const n = `${createCalls.length}${newId().slice(-8)}`;
    return { providerRef: `cs_test_app${n}`, url: `https://checkout.example.test/pay/${n}` };
  },
} as unknown as PaymentProvider;

// One instant for the checkout's limiter, so a minute boundary cannot split a count.
const pay: AppGivingPayDeps = {
  checkout: h.checkout as AppGivingPayDeps["checkout"],
  now: () => CLOCK,
  guardLog: (message, fields) => {
    h.logs.push({ message, fields });
  },
  ports: (sql) => ({
    payments: createPaymentsRepository({ sql: sql as never, now: () => CLOCK }),
    limiter: createRateLimiter({ sql: sql as never, now: () => CLOCK }),
  }),
  provider,
  verifyTurnstile: async (token) => {
    tokens.push(token);
    return turnstile;
  },
  rateLimitKey: async () => new Uint8Array(32).fill(3),
  apiHostname: API_HOSTNAME,
};

const routes = (
  siteKey: string | undefined = "synthetic-site-key",
  reads: AppGivingDeps["home"] = home,
) => [
  ...compatGivingRoutes(h.compatDeps, { home: reads, siteKey }, pay),
  ...givingCheckoutRoutes({
    ...pay,
    log: () => {},
    returnOrigin: async () => "https://parish.example.test",
  }),
];

describe("compat give page and checkout, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes(routes());
  });
  afterAll(async () => {
    await h.stop();
  });
  beforeEach(() => {
    turnstile = "passed";
    providerError = undefined;
    tokens.length = 0;
    createCalls.length = 0;
  });

  /** A community with the app listing and giving, and by default able to take gifts. */
  async function giving(
    label: string,
    options: {
      listing?: boolean;
      /** False: set up to take gifts, on a plan without giving. */
      module?: boolean;
      status?: "ready" | "in_progress";
      emailsOff?: boolean;
    } = {},
  ): Promise<W> {
    const w = await h.world(label);
    const planKey = `synth_giving_${w.orgId.replaceAll("-", "").slice(-12)}`;
    await upsertPlan(h.platform, {
      key: planKey,
      entitlements: [
        ...(options.listing === false ? [] : [{ key: "mobile.listing", limit: null }]),
        ...(options.module === false ? [] : [{ key: "module.giving", limit: null }]),
      ],
    });
    await assignPlan(h.platform, { organisationId: w.orgId, planKey, now: CLOCK });
    const accountId = `acct_synth${w.orgId.slice(-12)}`;
    await registerGivingAccount(h.platform as never, {
      providerAccountId: accountId,
      communityId: w.communityId,
      now: CLOCK,
    });
    if (options.emailsOff !== false) {
      await recordStripeEmailsOff(h.platform as never, {
        communityId: w.communityId,
        operatorUserId: newId(),
        now: CLOCK,
      });
    }
    await h.direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${accountId}, ${options.status ?? "ready"})
    `;
    return w;
  }

  async function campaign(w: W, over: Partial<CampaignInput> = {}): Promise<string> {
    const repo = createCampaignRepository({ sql: h.app, now: () => new Date() });
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.create(
        w,
        {
          title: "Roof appeal",
          description: "Synthetic appeal",
          status: "active",
          goalCents: null,
          startDate: null,
          endDate: null,
          presetAmountsCents: [],
          allowRecurring: false,
          showGoal: false,
          showRaised: false,
          splits: [],
          ...over,
        },
        { userId: newId() },
      ),
    );
    return made.id;
  }

  const SPLITS = [
    { name: "Tiles", description: "For the roof", iconFileId: null },
    { name: "Bells", description: null, iconFileId: null },
  ];

  const give = (w: W, query: string, prefix = "/api") =>
    h.call(w, "GET", `${prefix}/mobile-app/give?${query}`);
  const start = (w: W, body: unknown, prefix = "/api") =>
    h.call(w, "POST", `${prefix}/mobile-app/give/checkout`, {
      json: body,
      headers: { "content-type": "application/json" },
    });

  const gift = (campaignId: string, over: Record<string, unknown> = {}) => ({
    campaign: campaignId,
    amount_cents: 2500,
    frequency: "once",
    splits: [],
    anonymous: false,
    turnstile_token: "synthetic-token",
    ...over,
  });

  /** What the page's script would post, without the token. */
  const pageData = (html: string) =>
    JSON.parse(/<script type="application\/json" id="gift">(.*?)<\/script>/s.exec(html)![1]!) as {
      siteKey: string;
      gift: { splits: { name: string; cents: number }[] } & Record<string, unknown>;
    };

  async function written(w: W): Promise<number> {
    const rows = await h.direct<{ n: number }[]>`
      select (
        (select count(*) from app.payments where community_id = ${w.communityId}) +
        (select count(*) from app.donations where community_id = ${w.communityId}) +
        (select count(*) from app.giving_rate_limits where community_id = ${w.communityId})
      )::int as n
    `;
    return rows[0]?.n ?? -1;
  }

  async function rows(w: W) {
    return h.direct<{ splits: unknown; anonymous: boolean; frequency: string; status: string }[]>`
      select d.splits, d.anonymous, d.frequency, p.status
      from app.donations d
      join app.payments p on p.id = d.payment_id and p.community_id = d.community_id
      where d.community_id = ${w.communityId}::uuid
    `;
  }

  const splitQuery = (id: string) => `c=${id}&a=2500&f=month&s=1:1000&s=0:1500&n=1`;
  const splitCampaign = (w: W) =>
    campaign(w, { title: "Split fund", splits: SPLITS, allowRecurring: true });

  const isRefusedPage = (text: string, words: string) => {
    expect(text).toContain(words.replaceAll("'", "&#39;"));
    expect(text).toContain('href="parishhub://give?status=failed"');
    expect(text).not.toContain("<script");
    expect(text).not.toContain("Try again</button>");
  };

  // ---- the page ------------------------------------------------------------------------------

  it("shows the parish, the campaign and the gift, with the split names behind the indexes", async () => {
    const w = await giving("gp-page");
    const id = await splitCampaign(w);
    for (const prefix of ["/api", "/api/v1"]) {
      const answer = await give(w, splitQuery(id), prefix);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.headers.get("content-security-policy")).toContain("connect-src 'self' https:");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.text).toContain("Split fund");
      expect(answer.text).toContain("$25.00 every month");
      expect(pageData(answer.text)).toEqual({
        siteKey: "synthetic-site-key",
        gift: {
          campaign: id,
          amount_cents: 2500,
          frequency: "month",
          splits: [
            { name: "Bells", cents: 1000 },
            { name: "Tiles", cents: 1500 },
          ],
          anonymous: true,
        },
      });
    }
    expect(await written(w)).toBe(0);
  });

  it("shows the message page for a link it cannot read", async () => {
    const w = await giving("gp-bad");
    const id = await splitCampaign(w);
    for (const query of [
      "",
      `a=2500&f=once`,
      `c=not-an-id&a=2500&f=once`,
      `c=${id}&f=once`,
      `c=${id}&a=25.00&f=once`,
      `c=${id}&a=2500&f=daily`,
      `c=${id}&a=2500&f=once&s=0`,
      `c=${id}&a=2500&f=once&s=0:x`,
      `c=${id}&a=2500&f=once&n=yes`,
      // An index the campaign does not have, and one used twice.
      `c=${id}&a=2500&f=once&s=2:2500`,
      `c=${id}&a=2500&f=once&s=0:1000&s=0:1500`,
    ]) {
      const answer = await give(w, query);
      expect(answer.status, query).toBe(200);
      isRefusedPage(answer.text, CHECK);
    }
  });

  it("shows a refused gift's words, never a 503 and never Turnstile", async () => {
    const w = await giving("gp-refuse");
    const id = await campaign(w);
    const inactive = await campaign(w, { status: "inactive" });
    for (const [query, words] of [
      [`c=${newId()}&a=2500&f=once`, CLOSED],
      [`c=${inactive}&a=2500&f=once`, CLOSED],
      [`c=${id}&a=99&f=once`, "Please enter an amount from $1 to $100,000."],
      [`c=${id}&a=2500&f=month`, "This cause takes one-time gifts only."],
    ] as const) {
      const answer = await give(w, query);
      expect(answer.status, query).toBe(200);
      isRefusedPage(answer.text, words);
    }
    const off = await giving("gp-off", { emailsOff: false });
    isRefusedPage((await give(off, `c=${await campaign(off)}&a=2500&f=once`)).text, NOT_READY);
    h.setRoutes(routes(""));
    try {
      isRefusedPage((await give(w, `c=${id}&a=2500&f=once`)).text, NOT_READY);
    } finally {
      h.setRoutes(routes());
    }
  });

  it("answers the one 404 without both the app listing and giving, and spends no token unlisted", async () => {
    const noGiving = await giving("gp-nomod", { module: false });
    const noListing = await giving("gp-nolist", { listing: false });
    for (const w of [noGiving, noListing]) {
      const id = await campaign(w);
      tokens.length = 0;
      for (const prefix of ["/api", "/api/v1"]) {
        for (const answer of [
          await give(w, `c=${id}&a=2500&f=once`, prefix),
          await start(w, gift(id), prefix),
        ]) {
          expect(answer.status).toBe(404);
          expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
        }
      }
      if (w === noListing) {
        expect(tokens).toEqual([]);
      }
      expect(await written(w)).toBe(0);
    }
  });

  it("shows a page, never JSON, at the read limit or in an outage", async () => {
    const w = await giving("gp-outage");
    const id = await splitCampaign(w);
    const again = `https://${w.slug}.${ZONE}/api/mobile-app/give?${splitQuery(id)}`;
    const down = async (): Promise<never> => {
      throw new Error("synthetic outage");
    };
    const cases: [string, AppGivingDeps["home"], number, string][] = [
      [
        "read limit",
        { ...home, limiter: () => ({ hit: async () => false }) as never },
        429,
        TOO_MANY_MESSAGE,
      ],
      ["limiter down", { ...home, limiter: () => ({ hit: down }) as never }, 503, PROVIDER_WORDS],
      // The read of the emails switch comes before everything else.
      [
        "platform down",
        {
          ...home,
          checkout: ((role, run) =>
            role === "platform"
              ? down()
              : h.checkout(role, run)) as AppGivingDeps["home"]["checkout"],
        },
        503,
        PROVIDER_WORDS,
      ],
    ];
    try {
      for (const [name, reads, status, words] of cases) {
        h.setRoutes(routes("synthetic-site-key", reads));
        const answer = await give(w, `${splitQuery(id)}&x=%3Cscript%3Ealert(1)%3C%2Fscript%3E`);
        expect([answer.status, answer.json], name).toEqual([status, null]);
        expect(answer.headers.get("retry-after"), name).toBe(status === 429 ? "60" : null);
        expect(answer.headers.get("content-type"), name).toBe("text/html; charset=utf-8");
        expect(answer.headers.get("cache-control"), name).toBe("no-store");
        expect(answer.headers.get("content-security-policy"), name).toContain("default-src 'none'");
        expect(answer.text, name).toContain(words.replaceAll("'", "&#39;"));
        expect(answer.text, name).toContain(
          `href="${again.replaceAll("&", "&amp;")}">Try again</a>`,
        );
        expect(answer.text, name).toContain('href="parishhub://give?status=failed"');
        expect(answer.text, name).not.toContain("<script");
        expect(answer.text, name).not.toContain("alert");

        const unreadable = await give(w, "c=%3Cscript%3E");
        expect(unreadable.status, name).toBe(status);
        expect(unreadable.text, name).not.toContain("Try again</a>");
        expect(unreadable.text, name).not.toContain("<script");
      }
    } finally {
      h.setRoutes(routes());
    }
  });

  // ---- the checkout call ---------------------------------------------------------------------

  it("starts the checkout with the two return addresses and answers Stripe's url", async () => {
    const w = await giving("gp-start");
    const id = await splitCampaign(w);
    const page = pageData((await give(w, splitQuery(id))).text);
    h.logs.length = 0;
    const answer = await start(w, { ...page.gift, turnstile_token: "synthetic-token" });

    expect(answer.status, answer.text).toBe(201);
    expect(Object.keys(answer.json ?? {})).toEqual(["url"]);
    expect(answer.json?.["url"]).toMatch(/^https:\/\/checkout\.example\.test\/pay\//);
    expect(tokens).toEqual(["synthetic-token"]);
    const base = `https://${API_HOSTNAME}/v1/public/giving`;
    expect(createCalls[0]?.input).toMatchObject({
      amountMinor: 2500,
      frequency: "month",
      description: "Split fund",
      successUrl: `${base}/app-done/${w.communityId}?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${base}/app-cancelled/${w.communityId}`,
    });
    expect(await rows(w)).toEqual([
      { splits: page.gift.splits, anonymous: true, frequency: "month", status: "pending" },
    ]);
    const said = JSON.stringify(h.logs);
    expect(said).not.toContain(w.communityId);
    expect(said).not.toContain("synthetic-token");
  });

  it("takes the page's own post, whose origin is no listed website", async () => {
    const w = await giving("gp-origin");
    const id = await campaign(w);
    const answer = await h.call(w, "POST", "/api/mobile-app/give/checkout", {
      json: gift(id),
      headers: { "content-type": "application/json", origin: `https://${w.host}` },
    });
    expect(answer.status, answer.text).toBe(201);
  });

  it("keeps the names the page showed when the parish reorders its splits", async () => {
    const w = await giving("gp-order");
    const id = await splitCampaign(w);
    const page = pageData((await give(w, splitQuery(id))).text);
    await h.direct`
      update app.giving_campaigns set splits =
        (select jsonb_agg(v order by o desc) from jsonb_array_elements(splits) with ordinality t(v, o))
      where id = ${id}::uuid
    `;
    const answer = await start(w, { ...page.gift, turnstile_token: "synthetic-token" });

    expect(answer.status, answer.text).toBe(201);
    expect((await rows(w))[0]?.splits).toEqual([
      { name: "Bells", cents: 1000 },
      { name: "Tiles", cents: 1500 },
    ]);
  });

  it("refuses a split renamed after the page loaded, and writes no gift", async () => {
    const w = await giving("gp-rename");
    const id = await splitCampaign(w);
    const page = pageData((await give(w, splitQuery(id))).text);
    await h.direct`
      update app.giving_campaigns set splits = jsonb_set(splits, '{0,name}', '"Slates"')
      where id = ${id}::uuid
    `;
    const answer = await start(w, { ...page.gift, turnstile_token: "synthetic-token" });

    expect([answer.status, answer.json]).toEqual([400, { message: CHECK }]);
    expect(await rows(w)).toEqual([]);
    expect(createCalls).toEqual([]);
  });

  it("takes exactly its own fields, as JSON", async () => {
    const w = await giving("gp-strict");
    const id = await campaign(w);
    const good = gift(id);
    const noSplits = Object.fromEntries(Object.entries(good).filter(([key]) => key !== "splits"));
    for (const body of [
      { ...good, community: w.communityId },
      { ...good, donor_email: "x@example.test" },
      { ...good, return_path: "/x" },
      { ...good, campaign: "roof-appeal" },
      { ...good, splits: [{ index: 0, cents: 2500 }] },
      { ...good, amount_cents: "2500" },
      { ...good, turnstile_token: "" },
      noSplits,
      [],
    ]) {
      const answer = await start(w, body);
      expect([answer.status, answer.json], JSON.stringify(body)).toEqual([400, { message: CHECK }]);
    }
    const plain = await h.call(w, "POST", "/api/mobile-app/give/checkout", {
      raw: JSON.stringify(good),
      headers: { "content-type": "text/plain" },
    });
    expect(plain.status).toBe(415);
    expect(tokens).toEqual([]);
    expect(await written(w)).toBe(0);
  });

  it("takes no gift without a passed Turnstile check", async () => {
    const w = await giving("gp-turn");
    const id = await campaign(w);
    for (const [verdict, status, message] of [
      ["failed", 403, "Please complete the check and try again."],
      ["unavailable", 503, PROVIDER_WORDS],
    ] as const) {
      turnstile = verdict;
      const answer = await start(w, gift(id));
      expect([answer.status, answer.json]).toEqual([status, { message }]);
    }
    expect(await written(w)).toBe(0);
    expect(createCalls).toEqual([]);
  });

  it("answers a refusal and a provider failure with their words", async () => {
    const w = await giving("gp-words");
    const id = await campaign(w, { allowRecurring: true });
    const inactive = await campaign(w, { status: "inactive" });
    const closed = await start(w, gift(inactive));
    expect([closed.status, closed.json]).toEqual([409, { message: CLOSED }]);
    for (const [code, status, message] of [
      [
        "fee_not_supported",
        409,
        "Repeating gifts aren't available for this parish yet. Please give once.",
      ],
      ["account_not_ready", 409, NOT_READY],
      ["provider_unavailable", 502, PROVIDER_WORDS],
    ] as const) {
      providerError = new PaymentError(code);
      const answer = await start(w, gift(id, { frequency: "week" }));
      expect([answer.status, answer.json]).toEqual([status, { message }]);
    }
    expect((await rows(w)).map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
  });

  it("counts the app's and the website's checkouts together", async () => {
    const w = await giving("gp-limit");
    const id = await campaign(w);
    const website = () =>
      h.call({ host: API_HOSTNAME }, "POST", "/v1/public/giving/checkouts", {
        json: {
          community: w.communityId,
          campaign: id,
          amount_cents: 2500,
          frequency: "once",
          anonymous: false,
          turnstile_token: "synthetic-token",
          return_path: "/give",
        },
        headers: { "content-type": "application/json" },
      });
    for (let i = 0; i < 5; i += 1) {
      expect((await website()).status).toBe(201);
      expect((await start(w, gift(id))).status).toBe(201);
    }
    const eleventh = await start(w, gift(id));
    expect([eleventh.status, eleventh.json]).toEqual([
      429,
      { success: false, message: TOO_MANY_MESSAGE },
    ]);
    expect(eleventh.headers.get("retry-after")).toBe("60");
    expect((await website()).status).toBe(429);
  });
});
