import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import {
  createCampaignRepository,
  DONOR_EMAIL_PURPOSE,
  normaliseDonorEmail,
  type CampaignInput,
} from "@community-hub/giving";
import { plantManualGift } from "@community-hub/giving/testing";
import { withRequest } from "@community-hub/kernel";
import { readSession } from "@community-hub/identity";
import { recordStripeEmailsOff, registerGivingAccount } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createSessionWithoutRecord } from "../../../../modules/core/identity/infrastructure/session.js";
import { createDonorSealer } from "../giving-donor-sealer.js";
import {
  CLOCK,
  KEY_ARN,
  REQUEST_ID,
  ZONE,
  createCompatHarness,
} from "../test-support/compat-harness.js";
import { compatAuthRoutes, DEACTIVATED_MESSAGE } from "./auth-routes.js";
import {
  compatGivingHistoryRoutes,
  compatGivingRoutes,
  type AppGivingDeps,
  type AppGivingPayDeps,
} from "./giving-routes.js";
import { NOT_AVAILABLE_MESSAGE } from "./router.js";

// The app's campaign list and donation call (spec 2026-12-22-app-giving) through the real routes,
// over a real database. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;

const CLOSED = "This cause is no longer taking gifts. Please choose another.";
const NOT_READY = "Giving isn't available right now. Please try again later.";
const AMOUNT = "Please enter an amount from $1 to $100,000.";
const ONE_TIME = "This cause takes one-time gifts only.";
const FORTNIGHTLY = "Fortnightly gifts aren't available. Please choose weekly, monthly or yearly.";
const CHECK = "Please check your gift and try again.";

// What the app sends as the donor, none of which may go anywhere.
const NAME = "Sentinel" + " Donorname";
const EMAIL = "donor.sentinel@" + "example.test";
const PHONE = "0491570" + "156";
const REDIRECT = "parishhub-sentinel://give?status=success";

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

// The checkout behind the give page is never reached here (give-page.integration.test.ts).
const routes = (siteKey: string | undefined) => [
  ...compatAuthRoutes(h.compatDeps, h.handlers),
  ...compatGivingRoutes(h.compatDeps, { home, siteKey }, {} as AppGivingPayDeps),
  ...compatGivingHistoryRoutes(h.compatDeps, h.handlers),
];

describe("compat giving routes, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes(routes("synthetic-site-key"));
  });
  afterAll(async () => {
    await h.stop();
  });

  /** A community with the app listing and giving, and by default able to take gifts. */
  async function giving(
    label: string,
    options: {
      listing?: boolean;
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
        { key: "module.giving", limit: null },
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

  const list = (w: W, prefix = "/api") => h.call(w, "GET", `${prefix}/mobile-app/campaigns`);
  const donate = (w: W, body: unknown, prefix = "/api") =>
    h.call(w, "POST", `${prefix}/mobile-app/donation`, { json: body });

  /** The body `submitDonation` in the installed app builds; dollars become cents there. */
  function appBody(
    cause: string,
    gift: {
      cents?: number;
      frequency?: string | null;
      splits?: { name: string; cents: number }[] | null;
      anonymous?: boolean;
    } = {},
  ) {
    const frequency = gift.frequency ?? null;
    const isRecurring = frequency !== null;
    return {
      name: gift.anonymous === true ? "Anonymous" : NAME,
      email: EMAIL,
      // The app leaves the phone out of an anonymous gift.
      ...(gift.anonymous === true ? {} : { phone: PHONE }),
      amount: gift.cents ?? 2500,
      payment_type: isRecurring ? "recurring" : "one_time",
      cause,
      redirect_url: REDIRECT,
      other_data: {
        is_recurring: isRecurring,
        frequency,
        // The list gives a split no id, so the app's `id` is undefined and is not sent.
        split_details:
          gift.splits === undefined || gift.splits === null
            ? null
            : gift.splits.map((s) => ({ name: s.name, amount: s.cents })),
      },
    };
  }

  const link = (w: W, query: string) => `https://${w.slug}.${ZONE}/api/mobile-app/give?${query}`;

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

  // ---- the campaign list ---------------------------------------------------------------------

  it("lists open campaigns in Laravel's shape, with splits, presets and recurring", async () => {
    const w = await giving("gv-list");
    const plain = await campaign(w, { title: "Altar flowers" });
    const full = await campaign(w, {
      title: "Bell tower",
      presetAmountsCents: [2500, 5000, 1050],
      allowRecurring: true,
      goalCents: 500_000,
      showGoal: true,
      showRaised: true,
      splits: SPLITS,
    });
    const answer = await list(w);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.json).toEqual({
      success: true,
      data: [
        {
          id: plain,
          title: "Altar flowers",
          description: "Synthetic appeal",
          is_recurring: false,
          splits: [],
          donation_amounts: [5, 10, 15, 20],
        },
        {
          id: full,
          title: "Bell tower",
          description: "Synthetic appeal",
          is_recurring: true,
          splits: [
            { name: "Tiles", icon: null, description: "For the roof" },
            { name: "Bells", icon: null, description: null },
          ],
          donation_amounts: [25, 50, 10.5],
        },
      ],
    });
    expect((await list(w, "/api/v1")).json).toEqual(answer.json);
  });

  it("leaves out an inactive campaign that reached its goal and lists an active one that did", async () => {
    const w = await giving("gv-goal");
    const reached = async (title: string, status: "active" | "inactive") => {
      const id = await campaign(w, { title, status, goalCents: 1000 });
      const paymentId = newId();
      const donationId = newId();
      await h.direct`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents,
           provider_account_id, status, created_at)
        values (${w.orgId}, ${w.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`},
                'donation', ${donationId}, 1000, 'acct_synthetic', 'paid', now())
      `;
      await h.direct`
        insert into app.donations
          (org_id, community_id, id, campaign_id, payment_id, frequency)
        values (${w.orgId}, ${w.communityId}, ${donationId}, ${id}, ${paymentId}, 'once')
      `;
      return id;
    };
    await reached("Closed and full", "inactive");
    const open = await reached("Open and full", "active");
    const data = (await list(w)).json?.["data"] as { id: string }[];
    expect(data.map((c) => c.id)).toEqual([open]);
  });

  it("lists nothing while the parish cannot take a gift", async () => {
    for (const options of [{ status: "in_progress" as const }, { emailsOff: false }]) {
      const w = await giving(`gv-nr-${options.status === undefined ? "off" : "status"}`, options);
      await campaign(w);
      expect((await list(w)).json).toEqual({ success: true, data: [] });
    }
  });

  // ---- the donation call ---------------------------------------------------------------------

  it("answers each of the app's bodies with the give page's link, and writes nothing", async () => {
    const w = await giving("gv-donate");
    const id = await campaign(w, { allowRecurring: true });
    const split = await campaign(w, { title: "Split fund", splits: SPLITS });
    const cases: [unknown, string][] = [
      [appBody(id), `c=${id}&a=2500&f=once`],
      [appBody(id, { frequency: "weekly" }), `c=${id}&a=2500&f=week`],
      [appBody(id, { frequency: "monthly" }), `c=${id}&a=2500&f=month`],
      [appBody(id, { frequency: "yearly" }), `c=${id}&a=2500&f=year`],
      // Sent in another order than the campaign's: the index is the campaign's.
      [
        appBody(split, {
          cents: 2500,
          splits: [
            { name: "Bells", cents: 1000 },
            { name: "Tiles", cents: 1500 },
          ],
        }),
        `c=${split}&a=2500&f=once&s=1:1000&s=0:1500`,
      ],
      [appBody(id, { anonymous: true }), `c=${id}&a=2500&f=once&n=1`],
    ];
    for (const [body, query] of cases) {
      const answer = await donate(w, body);
      expect(answer.status).toBe(200);
      // Exactly these keys: a `donation` key would make the app send the donor's details on.
      expect(answer.json).toEqual({ status: "success", url: link(w, query) });
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    const v1 = await donate(w, appBody(id), "/api/v1");
    expect(v1.json).toEqual({ status: "success", url: link(w, `c=${id}&a=2500&f=once`) });
    expect(await written(w)).toBe(0);
  });

  it("keeps the donor's name, email, phone and redirect_url out of every row, line and answer", async () => {
    const w = await giving("gv-private");
    const id = await campaign(w);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    h.logs.length = 0;
    const good = await donate(w, appBody(id));
    const bad = await donate(w, appBody(id, { cents: 1 }));
    const said = JSON.stringify([h.logs, spies.flatMap((s) => s.mock.calls), good.text, bad.text]);
    spies.forEach((s) => s.mockRestore());
    expect(h.logs.length).toBeGreaterThan(0);
    for (const secret of [NAME, EMAIL, PHONE, "sentinel"]) {
      expect(said).not.toContain(secret);
    }
    expect(good.json).toEqual({ status: "success", url: link(w, `c=${id}&a=2500&f=once`) });
    expect(await written(w)).toBe(0);
  });

  it("refuses a gift with a 200 and the words for its cause", async () => {
    const w = await giving("gv-refuse");
    const id = await campaign(w);
    const split = await campaign(w, { title: "Split fund", splits: SPLITS, allowRecurring: true });
    const inactive = await campaign(w, { status: "inactive" });
    const ended = await campaign(w, { endDate: "2020-01-01" });
    const elsewhere = await campaign(await giving("gv-other"));
    const good = appBody(id);
    const weird = (over: Record<string, unknown>) => ({
      ...good,
      other_data: { ...good.other_data, ...over },
    });
    const cases: [unknown, string][] = [
      [appBody(newId()), CLOSED],
      [appBody("roof-appeal"), CLOSED],
      [appBody(elsewhere), CLOSED],
      [appBody(inactive), CLOSED],
      [appBody(ended), CLOSED],
      [appBody(id, { cents: 99 }), AMOUNT],
      [appBody(id, { cents: 10_000_001 }), AMOUNT],
      [appBody(id, { frequency: "monthly" }), ONE_TIME],
      [appBody(split, { frequency: "fortnightly" }), FORTNIGHTLY],
      [appBody(split, { splits: [{ name: "Tiles", cents: 100 }] }), CHECK],
      [appBody(split, { splits: [{ name: "Organ", cents: 2500 }] }), CHECK],
      [weird({ is_recurring: true, frequency: "daily" }), CHECK],
      [weird({ split_details: "all" }), CHECK],
      [weird({ split_details: [{ name: "Tiles" }] }), CHECK],
      [{ ...good, amount: "2500" }, CHECK],
      [{ ...good, amount: null }, CHECK],
      [{ ...good, cause: 12 }, CHECK],
      [{ ...good, other_data: null }, CHECK],
      [[], CHECK],
    ];
    for (const [body, reason] of cases) {
      const answer = await donate(w, body);
      expect([answer.status, answer.json]).toEqual([200, { status: "failed", reason }]);
    }
    const unreadable = await h.call(w, "POST", "/api/mobile-app/donation", { raw: "{" });
    expect(unreadable.json).toEqual({ status: "failed", reason: CHECK });
    expect(await written(w)).toBe(0);
  });

  it("says giving is not available when payments or the give page are not set up", async () => {
    for (const options of [{ status: "in_progress" as const }, { emailsOff: false }]) {
      const w = await giving(`gv-pay-${options.status === undefined ? "off" : "status"}`, options);
      const id = await campaign(w);
      expect((await donate(w, appBody(id))).json).toEqual({ status: "failed", reason: NOT_READY });
    }
    const w = await giving("gv-nokey");
    const id = await campaign(w);
    for (const siteKey of [undefined, ""]) {
      h.setRoutes(routes(siteKey));
      try {
        expect((await donate(w, appBody(id))).json).toEqual({
          status: "failed",
          reason: NOT_READY,
        });
      } finally {
        h.setRoutes(routes("synthetic-site-key"));
      }
    }
  });

  it("answers the one 404 without both the app listing and giving", async () => {
    // The listing and other modules, but not giving: with a campaign that would otherwise list.
    const noGiving = await h.world("gv-nomod");
    const noListing = await giving("gv-nolist", { listing: false });
    const unknown = { host: `gv-nobody.${ZONE}` };
    for (const w of [noGiving, noListing]) {
      const id = await campaign(w);
      for (const prefix of ["/api", "/api/v1"]) {
        for (const answer of [
          await list(w, prefix),
          await donate(w, appBody(id), prefix),
          await donate(w, {}, prefix),
        ]) {
          expect(answer.status).toBe(404);
          expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
        }
      }
    }
    const answer = await h.call(unknown, "GET", "/api/mobile-app/campaigns");
    expect(answer.status).toBe(404);
  });

  // ---- the donation history ------------------------------------------------------------------

  const sealer = createDonorSealer({ kms: () => h.kms, keyArn: KEY_ARN });

  async function member(w: W, email = h.address()) {
    const personId = await h.contact(w, { email });
    const { token, userId } = await h.signIn(w, email);
    return { email, personId, userId, auth: { authorization: `Bearer ${token}` } };
  }

  /** A donation as the ledger leaves it, indexed by the composition root's own sealer. */
  async function gift(
    w: W,
    email: string,
    campaignId: string,
    over: {
      cents?: number;
      status?: "paid" | "review" | "refunded" | "pending";
      frequency?: "once" | "month";
      at?: string;
    } = {},
  ): Promise<string> {
    const value = normaliseDonorEmail(email) ?? "";
    const index = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(h.app, w, (tx) =>
        sealer.index(tx, { purpose: DONOR_EMAIL_PURPOSE, value }),
      ),
    );
    const paymentId = newId();
    const donationId = newId();
    const cents = over.cents ?? 2500;
    const at = over.at ?? new Date().toISOString();
    await h.direct`
      insert into app.payments
        (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, refunded_cents,
         provider_account_id, status, created_at, settled_at, review_reason)
      values (${w.orgId}, ${w.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`},
              'donation', ${donationId}, ${cents}, ${over.status === "refunded" ? cents : 0},
              'acct_synthetic', ${over.status === "refunded" ? "paid" : (over.status ?? "paid")}, ${at}, ${at},
              ${over.status === "review" ? "synthetic review" : null})
    `;
    await h.direct`
      insert into app.donations
        (org_id, community_id, id, campaign_id, payment_id, frequency, donor_email, donor_email_bidx)
      values (${w.orgId}, ${w.communityId}, ${donationId}, ${campaignId}, ${paymentId},
              ${over.frequency ?? "once"}, ${Buffer.from("sealed")}, ${Buffer.from(index)})
    `;
    return donationId;
  }

  const history = (w: W, headers: Record<string, string>, query = "", prefix = "/api") =>
    h.call(w, "GET", `${prefix}/mobile-app/donation-history${query}`, { headers });

  const NOTHING = {
    status: "success",
    data: { history: [], stats: { currentYear: 0, lastYear: 0 } },
  };

  it("leaves out a gift linked to another contact, under both prefixes", async () => {
    const w = await giving("gv-linked");
    const me = await member(w);
    const spouse = await h.contact(w, { email: h.address() });
    const fund = await campaign(w, { title: "Roof fund" });
    const online = await gift(w, me.email, fund, { cents: 1000 });
    const theirs = await gift(w, me.email, fund, { cents: 7000 });
    await h.direct`update app.donations set person_id = ${spouse} where id = ${theirs}::uuid`;
    const value = normaliseDonorEmail(me.email) ?? "";
    const index = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(h.app, w, (tx) =>
        sealer.index(tx, { purpose: DONOR_EMAIL_PURPOSE, value }),
      ),
    );
    const byHand = async (cents: number, personId?: string) =>
      (
        await plantManualGift(h.direct, w, {
          campaignId: fund,
          cents,
          donorEmail: Buffer.from("sealed"),
          emailBidx: index,
          ...(personId === undefined ? {} : { personId }),
        })
      ).donationId;
    const unlinked = await byHand(200);
    const mine = await byHand(300, me.personId);
    await byHand(400, spouse);
    for (const prefix of ["/api", "/api/v1"]) {
      const answer = await history(w, me.auth, "", prefix);
      expect(answer.status, prefix).toBe(200);
      const { data } = answer.json as {
        data: { history: { id: string }[]; stats: { currentYear: number } };
      };
      expect(data.history.map((g) => g.id).sort(), prefix).toEqual([online, unlinked, mine].sort());
      expect(data.stats.currentYear, prefix).toBe(15);
    }
  });

  it("answers the member's own gifts in Laravel's shape, newest first, with year totals", async () => {
    const w = await giving("gv-hist");
    const me = await member(w);
    const kept = await campaign(w, { title: "Bell tower" });
    const gone = await campaign(w, { title: "Old appeal" });
    await h.direct`update app.giving_campaigns set deleted_at = now() where id = ${gone}::uuid`;
    const year = Number(
      new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric" }).format(
        new Date(),
      ),
    );
    const last = String(year - 1);
    const first = await gift(w, me.email, kept, {
      cents: 1050,
      frequency: "month",
      at: `${String(year)}-06-01T01:02:03.456Z`,
    });
    const refunded = await gift(w, me.email, kept, {
      status: "refunded",
      at: `${last}-06-02T00:00:00.000Z`,
    });
    const deleted = await gift(w, me.email, gone, {
      cents: 4000,
      status: "review",
      at: `${last}-06-01T00:00:00.000Z`,
    });
    const old = await gift(w, me.email, kept, { cents: 3000, at: `${last}-05-01T00:00:00.000Z` });
    await gift(w, me.email, kept, { status: "pending" });
    await gift(w, h.address(), kept, { cents: 9900 });

    const answer = await history(w, me.auth);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const item = (
      id: string,
      cause: string,
      amount: number,
      type: string,
      status: string,
      at: string,
    ) => ({
      id,
      cause,
      amount,
      currency: "aud",
      payment_type: type,
      status,
      donated_at: at,
      name: null,
      email: null,
      phone: null,
      donation_categories: null,
      other_data: null,
    });
    expect(answer.json).toEqual({
      status: "success",
      data: {
        history: [
          item(
            first,
            "Bell tower",
            1050,
            "recurring",
            "completed",
            `${String(year)}-06-01T01:02:03.456000Z`,
          ),
          item(
            refunded,
            "Bell tower",
            2500,
            "one_time",
            "refunded",
            `${last}-06-02T00:00:00.000000Z`,
          ),
          item(
            deleted,
            "Deleted campaign",
            4000,
            "one_time",
            "processing",
            `${last}-06-01T00:00:00.000000Z`,
          ),
          item(old, "Bell tower", 3000, "one_time", "completed", `${last}-05-01T00:00:00.000000Z`),
        ],
        stats: { currentYear: 10.5, lastYear: 30 },
      },
    });
    expect((await history(w, me.auth, "", "/api/v1")).json).toEqual(answer.json);
  });

  it("answers an empty list and zeros to a member who has given nothing", async () => {
    const w = await giving("gv-none");
    const me = await member(w);
    expect((await history(w, me.auth)).json).toEqual(NOTHING);
  });

  it("goes by the account's own address, not the query's or the contact's", async () => {
    const w = await giving("gv-own");
    const me = await member(w);
    const other = h.address();
    await gift(w, other, await campaign(w));
    expect((await history(w, me.auth, `?email=${encodeURIComponent(other)}`)).json).toEqual(
      NOTHING,
    );
    await h.direct`update app.persons set email = ${other} where id = ${me.personId}::uuid`;
    expect((await history(w, me.auth)).json).toEqual(NOTHING);
  });

  it("matches the ledger's index for an address typed with capitals and spaces", async () => {
    const w = await giving("gv-caps");
    const me = await member(w);
    await gift(w, `  ${me.email.toUpperCase()} `, await campaign(w));
    const data = (await history(w, me.auth)).json?.["data"] as { history: unknown[] };
    expect(data.history).toHaveLength(1);
  });

  it("is one community's: another community's session answers 401", async () => {
    const a = await giving("gv-ca");
    const b = await giving("gv-cb");
    const email = h.address();
    const inA = await member(a, email);
    const inB = await member(b, email);
    expect(inB.userId).toBe(inA.userId);
    await gift(b, email, await campaign(b));
    for (const headers of [{}, { authorization: "Bearer not-a-token" }, inA.auth]) {
      const answer = await history(b, headers as Record<string, string>);
      expect([answer.status, answer.json]).toEqual([401, { message: "Unauthenticated." }]);
    }
    expect((await history(a, inA.auth)).json).toEqual(NOTHING);
  });

  it("refuses every other kind of session as it refuses no token", async () => {
    const w = await giving("gv-kinds");
    const me = await member(w);
    const given = await gift(w, me.email, await campaign(w));
    const anonymous = await history(w, {});
    expect([anonymous.status, anonymous.json]).toEqual([401, { message: "Unauthenticated." }]);

    for (const kind of ["tenant", "operator", "enrolment", "second_factor", "support"] as const) {
      // A support session is made from an operator one, bound to this community.
      const made = kind === "support" ? "operator" : kind;
      const now = new Date();
      const session = await createSessionWithoutRecord(h.identity, h.kms, KEY_ARN, {
        userId: me.userId,
        kind: made,
        now,
        ...(made === "tenant" ? { factor: "otp_totp" as const } : {}),
        ...(made === "operator"
          ? { absoluteExpiresAt: new Date(now.getTime() + 60 * 60_000) }
          : {}),
      } as Parameters<typeof createSessionWithoutRecord>[3]);
      if (kind === "support") {
        const changed = await h.direct`
          update identity.sessions
          set kind = 'support', support_org_id = ${w.orgId}::uuid,
            support_community_id = ${w.communityId}::uuid, operator_family = ${newId()}::uuid
          where user_id = ${me.userId}::uuid and kind = 'operator'
            and access_expires_at = (
              select max(access_expires_at) from identity.sessions
              where user_id = ${me.userId}::uuid and kind = 'operator'
            )
          returning id
        `;
        expect(changed).toHaveLength(1);
      }
      // The session is live and of this kind, so the refusal is not for an expired token.
      expect(
        await readSession(h.identity, h.kms, KEY_ARN, {
          accessToken: session.accessToken,
          now: new Date(),
          kinds: [kind],
        }),
      ).toMatchObject({ userId: me.userId });
      const answer = await history(w, { authorization: `Bearer ${session.accessToken}` });
      expect([kind, answer.status, answer.json]).toEqual([kind, 401, anonymous.json]);
    }

    const own = await history(w, me.auth);
    expect(own.status).toBe(200);
    expect(own.json).toMatchObject({ data: { history: [{ id: given }] } });
  });

  it("answers 403 for a deactivated member and 401 for one who is now a minor", async () => {
    const w = await giving("gv-who");
    const off = await member(w);
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${off.userId}::uuid
    `;
    const blocked = await history(w, off.auth);
    expect([blocked.status, blocked.json]).toEqual([
      403,
      { success: false, message: DEACTIVATED_MESSAGE },
    ]);

    const child = await member(w);
    await gift(w, child.email, await campaign(w));
    const householdId = newId();
    const blob = Buffer.from("0123456789abcdef0123456789abcdef");
    await h.direct`
      insert into app.households (id, org_id, community_id)
      values (${householdId}, ${w.orgId}, ${w.communityId})
    `;
    await h.direct`
      update app.persons
      set is_minor = true, age_basis = 'unknown', household_id = ${householdId}::uuid,
          given_name = null, family_name = null,
          given_name_restricted = ${blob}, family_name_restricted = ${blob}
      where id = ${child.personId}::uuid and org_id = ${w.orgId}::uuid
    `;
    const minor = await history(w, child.auth);
    expect([minor.status, minor.json]).toEqual([401, { message: "Unauthenticated." }]);
  });

  it("answers 429 after 30 reads a minute by one account", async () => {
    const w = await giving("gv-limit");
    const me = await member(w);
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      statuses.push((await history(w, me.auth)).status);
    }
    expect(statuses.slice(0, 30)).toEqual(Array<number>(30).fill(200));
    expect(statuses[30]).toBe(429);
    const another = await member(w);
    expect((await history(w, another.auth)).status).toBe(200);
  });

  it("answers the one 404 for history without giving", async () => {
    const w = await h.world("gv-hist-nomod");
    const me = await member(w);
    const answer = await history(w, me.auth);
    expect([answer.status, answer.json]).toEqual([
      404,
      { success: false, message: NOT_AVAILABLE_MESSAGE },
    ]);
  });
});
