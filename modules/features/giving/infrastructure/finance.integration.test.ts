import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import type { DonorSealer } from "./ledger.js";
import { createFinanceRepository } from "./finance.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const appUrl = `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  appSql = createPlaintextAppSql(appUrl);
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

type Scope = { orgId: string; communityId: string };

// The week read never opens a sealed value, so its sealer refuses every call.
const unusedSealer: DonorSealer = {
  async seal() {
    throw new Error("the week read seals nothing");
  },
  async open() {
    throw new Error("the week read opens nothing");
  },
  async index() {
    throw new Error("the week read indexes nothing");
  },
};

const repo = (sql: Direct | AppSql) => createFinanceRepository({ sql, sealer: unusedSealer });

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`fin-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`fin-c-${tag}`}, 'au')`;
  return { orgId, communityId };
}

const AUTHOR = newId();

async function plantCampaign(scope: Scope, deleted = false): Promise<string> {
  const id = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, author_user_id, created_at, updated_at,
       deleted_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${id}, 'Roof fund', 'Mend the roof', ${`roof-${id}`},
       'active', ${AUTHOR}, now(), now(), ${deleted ? "2026-12-01T00:00:00Z" : null}::timestamptz)
  `;
  return id;
}

type Gift = {
  cents: number;
  createdAt: string;
  status?: string;
  refunded?: number;
  deleted?: boolean;
};

/** Plants one payment and its donation on the direct connection, under the given pair. */
async function plantGift(scope: Scope, campaignId: string, gift: Gift): Promise<void> {
  const donationId = newId();
  const paymentId = newId();
  await direct`
    insert into app.payments
      (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id,
       status, created_at, refunded_cents, review_reason)
    values
      (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`},
       'donation', ${donationId}, ${gift.cents}, 'acct_synthetic', ${gift.status ?? "paid"},
       ${gift.createdAt}::timestamptz, ${gift.refunded ?? 0},
       ${gift.status === "review" ? "synthetic review" : null})
  `;
  await direct`
    insert into app.donations
      (org_id, community_id, id, campaign_id, payment_id, frequency, deleted_at, deleted_by)
    values
      (${scope.orgId}, ${scope.communityId}, ${donationId}, ${campaignId}, ${paymentId}, 'once',
       ${gift.deleted === true ? "2026-12-02T00:00:00Z" : null}::timestamptz,
       ${gift.deleted === true ? AUTHOR : null})
  `;
}

const SYDNEY = "Australia/Sydney";

// Sydney is UTC+11 from 4 October 2026 to 4 April 2027 and UTC+10 otherwise in this file's dates.
// Wednesday 9 December 2026, 10:00 in Sydney, is 23:00 UTC on 8 December.
const WED_10AM = new Date("2026-12-08T23:00:00Z");

describe("giving finance week read", () => {
  it("dash pin 14: the week read stays in its organisation and community, even on a connection bypassing RLS", async () => {
    // Two organisations; the first holds two communities. Each pair gets one gift this week, with
    // a distinct amount, and the two mixed pairs are planted on the direct connection.
    const a1 = await makeScope();
    const a2 = { orgId: a1.orgId, communityId: newId() };
    await direct`insert into platform.communities (id, organisation_id, slug, region) values (${a2.communityId}, ${a1.orgId}, ${`fin-c2-${a2.communityId.slice(-8)}`}, 'au')`;
    const b1 = await makeScope();
    const when = "2026-12-08T22:00:00Z";
    const campaigns = {
      a1: await plantCampaign(a1),
      a2: await plantCampaign(a2),
      b1: await plantCampaign(b1),
    };
    await plantGift(a1, campaigns.a1, { cents: 100, createdAt: when });
    await plantGift(a2, campaigns.a2, { cents: 200, createdAt: when });
    await plantGift(b1, campaigns.b1, { cents: 400, createdAt: when });
    // Mixed pairs: the organisation of b1 with the community of a1, and the reverse.
    const mixedOne = { orgId: b1.orgId, communityId: a1.communityId };
    const mixedTwo = { orgId: a1.orgId, communityId: b1.communityId };
    await plantGift(mixedOne, await plantCampaign(mixedOne), {
      cents: 800,
      createdAt: when,
    });
    await plantGift(mixedTwo, await plantCampaign(mixedTwo), {
      cents: 1600,
      createdAt: when,
    });

    // Positive control: the app connection reads each own pair, and the same call on the direct
    // connection returns the same answer, so the read is correct before the mixed pairs.
    expect((await repo(appSql).week(a1, WED_10AM, SYDNEY)).thisWeekCents).toBe(100);
    expect((await repo(direct).week(a1, WED_10AM, SYDNEY)).thisWeekCents).toBe(100);

    const bypassing = repo(direct);
    expect(await bypassing.week(mixedOne, WED_10AM, SYDNEY)).toEqual({
      thisWeekCents: 800,
      lastWeekCents: 0,
    });
    expect(await bypassing.week(mixedTwo, WED_10AM, SYDNEY)).toEqual({
      thisWeekCents: 1600,
      lastWeekCents: 0,
    });
  });

  it("dash pin 18: a deleted gift, an unpaid gift and a refunded gift are counted as the plan says", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    const when = "2026-12-08T22:00:00Z";
    await plantGift(scope, campaign, { cents: 10000, createdAt: when });
    // Deleted: left out.
    await plantGift(scope, campaign, { cents: 20000, createdAt: when, deleted: true });
    // Each status other than paid: left out.
    for (const [status, cents] of [
      ["pending", 300],
      ["failed", 400],
      ["expired", 500],
      ["review", 600],
      ["disputed", 700],
      ["dispute_lost", 900],
    ] as const) {
      await plantGift(scope, campaign, { cents, createdAt: when, status });
    }
    // Partly refunded: the net, 5000 less 1200.
    await plantGift(scope, campaign, { cents: 5000, createdAt: when, refunded: 1200 });
    // Fully refunded: nothing left.
    await plantGift(scope, campaign, { cents: 6000, createdAt: when, refunded: 6000 });

    expect(await repo(direct).week(scope, WED_10AM, SYDNEY)).toEqual({
      thisWeekCents: 10000 + 3800,
      lastWeekCents: 0,
    });
  });

  it("a gift to a deleted campaign still counts", async () => {
    const scope = await makeScope();
    const gone = await plantCampaign(scope, true);
    await plantGift(scope, gone, { cents: 7000, createdAt: "2026-12-08T22:00:00Z" });
    expect(await repo(direct).week(scope, WED_10AM, SYDNEY)).toEqual({
      thisWeekCents: 7000,
      lastWeekCents: 0,
    });
  });

  it("dash pin 19: this week runs from Monday 00:00 to now, last week to the same clock time, both in Sydney", async () => {
    // now = Wednesday 9 December 2026 10:00 Sydney. This week: Monday 7 December 00:00:00 and
    // Wednesday 9 December 09:59:59. Last week: Monday 30 November 00:00:00 and Wednesday 2
    // December 09:59:59. Neither: Sunday 6 December 23:59:59, Wednesday 2 December 10:00:00 and
    // Wednesday 9 December 10:00:00.
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    await plantGift(scope, campaign, { cents: 1000, createdAt: "2026-12-06T13:00:00Z" });
    await plantGift(scope, campaign, { cents: 2000, createdAt: "2026-12-08T22:59:59Z" });
    await plantGift(scope, campaign, { cents: 4000, createdAt: "2026-11-29T13:00:00Z" });
    await plantGift(scope, campaign, { cents: 8000, createdAt: "2026-12-01T22:59:59Z" });
    await plantGift(scope, campaign, { cents: 16000, createdAt: "2026-12-06T12:59:59Z" });
    await plantGift(scope, campaign, { cents: 32000, createdAt: "2026-12-01T23:00:00Z" });
    await plantGift(scope, campaign, { cents: 64000, createdAt: "2026-12-08T23:00:00Z" });

    expect(await repo(direct).week(scope, WED_10AM, SYDNEY)).toEqual({
      thisWeekCents: 3000,
      lastWeekCents: 12000,
    });
  });

  it("dash pin 19 (Monday midnight): at exactly Monday 00:00 both totals are 0, with gifts on either side", async () => {
    // now = Monday 7 December 2026 00:00 Sydney. This week is empty by definition, and so is last
    // week, which ends at the Monday 00:00 that starts it.
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    const monday = new Date("2026-12-06T13:00:00Z");
    await plantGift(scope, campaign, { cents: 1100, createdAt: "2026-12-06T12:59:59Z" });
    await plantGift(scope, campaign, { cents: 2200, createdAt: "2026-12-06T13:00:00Z" });
    await plantGift(scope, campaign, { cents: 4400, createdAt: "2026-11-29T13:00:00Z" });
    await plantGift(scope, campaign, { cents: 8800, createdAt: "2026-11-29T12:59:59Z" });

    expect(await repo(direct).week(scope, monday, SYDNEY)).toEqual({
      thisWeekCents: 0,
      lastWeekCents: 0,
    });
  });

  it("dash pin 20: daylight saving changes move the comparison by Sydney's clock, and the skipped and repeated 02:30 read as the database reads them", async () => {
    // Each case is a fresh community, so the gifts of one case never reach another.
    // 1. now 8 April 2026 00:00 UTC: a gift at 31 March 23:30 UTC is in neither week.
    const april = await makeScope();
    const aprilCampaign = await plantCampaign(april);
    await plantGift(april, aprilCampaign, { cents: 1000, createdAt: "2026-04-07T00:00:00Z" });
    await plantGift(april, aprilCampaign, { cents: 100, createdAt: "2026-03-31T23:30:00Z" });
    expect(await repo(direct).week(april, new Date("2026-04-08T00:00:00Z"), SYDNEY)).toEqual({
      thisWeekCents: 1000,
      lastWeekCents: 0,
    });

    // 2. now 6 October 2026 23:00 UTC (Wednesday 10:00 AEDT): a gift at 29 September 23:30 UTC is
    // last week.
    const october = await makeScope();
    const octoberCampaign = await plantCampaign(october);
    await plantGift(october, octoberCampaign, { cents: 200, createdAt: "2026-09-29T23:30:00Z" });
    expect(await repo(direct).week(october, new Date("2026-10-06T23:00:00Z"), SYDNEY)).toEqual({
      thisWeekCents: 0,
      lastWeekCents: 200,
    });

    // 3. now Sunday 11 October 2026 02:30 AEDT, 10 October 15:30 UTC. Last week's same clock time,
    // 4 October 02:30, was skipped by the clock change and reads as 03:30 AEDT, 3 October 16:30 UTC.
    // A gift at 3 October 16:00 UTC is therefore last week.
    const skipped = await makeScope();
    const skippedCampaign = await plantCampaign(skipped);
    await plantGift(skipped, skippedCampaign, { cents: 300, createdAt: "2026-10-03T16:00:00Z" });
    expect(await repo(direct).week(skipped, new Date("2026-10-10T15:30:00Z"), SYDNEY)).toEqual({
      thisWeekCents: 0,
      lastWeekCents: 300,
    });

    // 4. now Sunday 12 April 2026 02:30 AEST, 11 April 16:30 UTC. Last week's same clock time is the
    // second 02:30 of 5 April, which is 4 April 16:30 UTC. A gift at 16:00 UTC is last week; one at
    // 16:45 UTC is in neither week.
    const repeated = await makeScope();
    const repeatedCampaign = await plantCampaign(repeated);
    await plantGift(repeated, repeatedCampaign, { cents: 400, createdAt: "2026-04-04T16:00:00Z" });
    await plantGift(repeated, repeatedCampaign, { cents: 500, createdAt: "2026-04-04T16:45:00Z" });
    expect(await repo(direct).week(repeated, new Date("2026-04-11T16:30:00Z"), SYDNEY)).toEqual({
      thisWeekCents: 0,
      lastWeekCents: 400,
    });
  });

  it("a zone with its own daylight-saving rule: the week starts at that zone's Monday 00:00, not a fixed offset", async () => {
    // New York moved to EDT on 8 March 2026, so Monday 9 March 00:00 is 04:00 UTC. A fixed UTC-5
    // reading would start the week an hour later, at 05:00 UTC.
    // now = Wednesday 11 March 2026 12:00 EDT, 16:00 UTC. This week starts at 04:00 UTC on 9 March.
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    await plantGift(scope, campaign, { cents: 500, createdAt: "2026-03-09T04:30:00Z" });
    await plantGift(scope, campaign, { cents: 1000, createdAt: "2026-03-09T03:30:00Z" });
    await plantGift(scope, campaign, { cents: 2000, createdAt: "2026-03-03T12:00:00Z" });

    expect(
      await repo(direct).week(scope, new Date("2026-03-11T16:00:00Z"), "America/New_York"),
    ).toEqual({ thisWeekCents: 500, lastWeekCents: 2000 });
  });

  it("refuses a zone that is not a time zone name", async () => {
    await expect(
      repo(direct).week(await makeScope(), WED_10AM, "Not/A_Zone"),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a scope that is not a UUID", async () => {
    await expect(
      repo(direct).week({ orgId: "not-a-uuid", communityId: newId() }, WED_10AM, SYDNEY),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
