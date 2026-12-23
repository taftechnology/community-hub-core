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
import { createCampaignRepository, type CampaignInput } from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { recordStripeEmailsOff, registerGivingAccount } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { CLOCK, REQUEST_ID, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { compatGivingRoutes, type AppGivingDeps, type AppGivingPayDeps } from "./giving-routes.js";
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
const routes = (siteKey: string | undefined) =>
  compatGivingRoutes(h.compatDeps, { home, siteKey }, {} as AppGivingPayDeps);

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
});
