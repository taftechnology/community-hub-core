import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { GivingError } from "../domain/error.js";
import { readDonorHistoryIn, type DonorHistoryInput } from "./donor-history.js";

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

async function makeScope(orgId?: string): Promise<Scope> {
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  const org = orgId ?? newId();
  if (orgId === undefined) {
    await direct`insert into platform.organisations (id, slug, region, kind) values (${org}, ${`dh-o-${tag}`}, 'au', 'implicit')`;
  }
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${org}, ${`dh-c-${tag}`}, 'au')`;
  return { orgId: org, communityId };
}

const AUTHOR = newId();
const MINE = new Uint8Array(32).fill(7);
const THEIRS = new Uint8Array(32).fill(9);
const SYDNEY = "Australia/Sydney";
// 5 January 2027 in Sydney and in UTC.
const NOW = new Date("2027-01-05T02:00:00Z");

async function plantCampaign(scope: Scope, title = "Roof fund", deleted = false): Promise<string> {
  const id = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, author_user_id, created_at,
       updated_at, deleted_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${id}, ${title}, 'Mend the roof', ${`roof-${id}`},
       'active', ${AUTHOR}, now(), now(), ${deleted ? "2026-12-01T00:00:00Z" : null}::timestamptz)
  `;
  return id;
}

type Gift = {
  cents?: number;
  createdAt?: string;
  settledAt?: string | null;
  status?: string;
  refunded?: number;
  deleted?: boolean;
  anonymous?: boolean;
  frequency?: string;
  /** null: no donor stored. */
  bidx?: Uint8Array | null;
};

async function plantGift(scope: Scope, campaignId: string, gift: Gift = {}): Promise<string> {
  const donationId = newId();
  const paymentId = newId();
  const createdAt = gift.createdAt ?? "2026-12-10T00:00:00Z";
  const bidx = gift.bidx === undefined ? MINE : gift.bidx;
  // Not real ciphertext: nothing in this read may open or select it.
  const sealed = bidx === null ? null : new Uint8Array(16).fill(1);
  await direct`
    insert into app.payments
      (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id,
       status, created_at, settled_at, refunded_cents, review_reason)
    values
      (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`},
       'donation', ${donationId}, ${gift.cents ?? 1000}, 'acct_synthetic', ${gift.status ?? "paid"},
       ${createdAt}::timestamptz, ${gift.settledAt ?? null}::timestamptz, ${gift.refunded ?? 0},
       ${gift.status === "review" ? "synthetic review" : null})
  `;
  await direct`
    insert into app.donations
      (org_id, community_id, id, campaign_id, payment_id, frequency, anonymous, donor_name,
       donor_email, donor_email_bidx, deleted_at, deleted_by)
    values
      (${scope.orgId}, ${scope.communityId}, ${donationId}, ${campaignId}, ${paymentId},
       ${gift.frequency ?? "once"}, ${gift.anonymous ?? false}, ${sealed}, ${sealed}, ${bidx},
       ${gift.deleted === true ? "2026-12-12T00:00:00Z" : null}::timestamptz,
       ${gift.deleted === true ? AUTHOR : null})
  `;
  return donationId;
}

const base: DonorHistoryInput = {
  emailBidx: MINE,
  personId: null,
  timeZone: SYDNEY,
  now: NOW,
  limit: 500,
};

const read = (scope: Scope, input: Partial<DonorHistoryInput> = {}) =>
  withAppTransaction(appSql, scope, (tx) => readDonorHistoryIn(tx, scope, { ...base, ...input }));

describe("a donor's own gift history", () => {
  it("shows each paid-at-some-point status, a part refund and an anonymous gift", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`;
    const paid = await plantGift(scope, campaign, { cents: 1000, createdAt: at(7) });
    const part = await plantGift(scope, campaign, {
      cents: 5000,
      refunded: 1200,
      createdAt: at(6),
      frequency: "month",
    });
    const full = await plantGift(scope, campaign, {
      cents: 2000,
      refunded: 2000,
      createdAt: at(5),
    });
    const review = await plantGift(scope, campaign, {
      cents: 300,
      status: "review",
      createdAt: at(4),
    });
    const disputed = await plantGift(scope, campaign, {
      cents: 400,
      status: "disputed",
      createdAt: at(3),
    });
    const lost = await plantGift(scope, campaign, {
      cents: 500,
      status: "dispute_lost",
      createdAt: at(2),
    });
    const anonymous = await plantGift(scope, campaign, {
      cents: 600,
      anonymous: true,
      createdAt: at(1),
    });

    const history = await read(scope);
    expect(history.gifts.map((g) => [g.id, g.status, g.amountCents, g.frequency])).toEqual([
      [paid, "completed", 1000, "once"],
      [part, "completed", 3800, "month"],
      [full, "refunded", 2000, "once"],
      [review, "processing", 300, "once"],
      [disputed, "processing", 400, "once"],
      [lost, "refunded", 500, "once"],
      [anonymous, "completed", 600, "once"],
    ]);
    expect(history.gifts[0]).toEqual({
      id: paid,
      campaignTitle: "Roof fund",
      frequency: "once",
      status: "completed",
      amountCents: 1000,
      donatedAt: new Date(at(7)),
    });
    // Only completed gifts, net of refunds: 1000 + 3800 + 600.
    expect(history.currentYearCents).toBe(0);
    expect(history.lastYearCents).toBe(5400);
  });

  it("leaves out deleted, pending, failed and expired gifts, and another donor's", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    const kept = await plantGift(scope, campaign, { cents: 1000 });
    await plantGift(scope, campaign, { cents: 2000, deleted: true });
    for (const status of ["pending", "failed", "expired"]) {
      await plantGift(scope, campaign, { cents: 3000, status });
    }
    await plantGift(scope, campaign, { cents: 4000, bidx: THEIRS });
    await plantGift(scope, campaign, { cents: 5000, bidx: null });
    const history = await read(scope);
    expect(history.gifts.map((g) => g.id)).toEqual([kept]);
    expect(history.lastYearCents).toBe(1000);
  });

  it("stays in its organisation and community, even on a connection bypassing RLS", async () => {
    const a1 = await makeScope();
    const a2 = await makeScope(a1.orgId);
    const b1 = await makeScope();
    const mine = await plantGift(a1, await plantCampaign(a1), { cents: 100 });
    await plantGift(a2, await plantCampaign(a2), { cents: 200 });
    await plantGift(b1, await plantCampaign(b1), { cents: 400 });
    // Mixed pairs: the organisation of one with the community of the other.
    const mixedOne = { orgId: b1.orgId, communityId: a1.communityId };
    const mixedTwo = { orgId: a1.orgId, communityId: b1.communityId };
    await plantGift(mixedOne, await plantCampaign(mixedOne), { cents: 800 });
    await plantGift(mixedTwo, await plantCampaign(mixedTwo), { cents: 1600 });

    const viaRls = await read(a1);
    const bypassing = await direct.begin((tx) =>
      readDonorHistoryIn(tx as unknown as Parameters<typeof readDonorHistoryIn>[0], a1, base),
    );
    for (const history of [viaRls, bypassing]) {
      expect(history.gifts.map((g) => g.id)).toEqual([mine]);
      expect(history.lastYearCents).toBe(100);
    }
  });

  it("splits the years at midnight on 1 January in the parish's zone", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    // Midnight starting 2027 in Sydney is 13:00 UTC on 31 December 2026.
    await plantGift(scope, campaign, { cents: 100, createdAt: "2026-12-31T12:59:59Z" });
    await plantGift(scope, campaign, { cents: 200, createdAt: "2026-12-31T13:00:00Z" });
    // And the start of 2026 in Sydney: the year before last is in neither total.
    await plantGift(scope, campaign, { cents: 400, createdAt: "2025-12-31T12:59:59Z" });
    await plantGift(scope, campaign, { cents: 800, createdAt: "2025-12-31T13:00:00Z" });

    expect(await read(scope)).toMatchObject({ currentYearCents: 200, lastYearCents: 900 });
    expect(await read(scope, { timeZone: "UTC" })).toMatchObject({
      currentYearCents: 0,
      lastYearCents: 100 + 200,
    });
    // "This year" is the zone's year of `now`: 00:30 on 1 January 2027 in Sydney.
    expect(await read(scope, { now: new Date("2026-12-31T13:30:00Z") })).toMatchObject({
      currentYearCents: 200,
      lastYearCents: 900,
    });
  });

  it("dates a gift by when it was paid, else when it was started", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    const settled = await plantGift(scope, campaign, {
      cents: 100,
      createdAt: "2026-12-31T12:00:00Z",
      settledAt: "2026-12-31T14:00:00Z",
    });
    const unsettled = await plantGift(scope, campaign, {
      cents: 200,
      createdAt: "2026-12-31T13:30:00Z",
    });
    const history = await read(scope);
    expect(history.gifts.map((g) => [g.id, g.donatedAt.toISOString()])).toEqual([
      [settled, "2026-12-31T14:00:00.000Z"],
      [unsettled, "2026-12-31T13:30:00.000Z"],
    ]);
    expect(history).toMatchObject({ currentYearCents: 300, lastYearCents: 0 });
  });

  it("totals every match, not only the gifts listed", async () => {
    const scope = await makeScope();
    const campaign = await plantCampaign(scope);
    for (const [day, cents] of [
      [1, 100],
      [2, 200],
      [3, 400],
    ] as const) {
      await plantGift(scope, campaign, { cents, createdAt: `2027-01-0${day}T00:00:00Z` });
    }
    const history = await read(scope, { limit: 2 });
    expect(history.gifts.map((g) => g.amountCents)).toEqual([400, 200]);
    expect(history.currentYearCents).toBe(700);
  });

  it("gives no title for a deleted campaign, and nothing at all for no gifts", async () => {
    const scope = await makeScope();
    expect(await read(scope)).toEqual({ gifts: [], currentYearCents: 0, lastYearCents: 0 });
    await plantGift(scope, await plantCampaign(scope, "Gone", true));
    expect((await read(scope)).gifts.map((g) => g.campaignTitle)).toEqual([null]);
  });

  it("never selects the donor's name or email", async () => {
    const scope = await makeScope();
    await plantGift(scope, await plantCampaign(scope));
    const statements: string[] = [];
    await withAppTransaction(appSql, scope, (tx) => {
      const spy = new Proxy(tx, {
        apply(target, thisArg, args: unknown[]) {
          statements.push((args[0] as readonly string[]).join("?"));
          return Reflect.apply(target, thisArg, args) as unknown;
        },
      });
      return readDonorHistoryIn(spy, scope, base);
    });
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).not.toMatch(/donor_name|donor_email(?!_bidx)|d\.\*|select\s+\*/);
    }
  });

  it("refuses a scope, index or limit it cannot use", async () => {
    const scope = await makeScope();
    for (const input of [
      { emailBidx: new Uint8Array(3) },
      { limit: 0 },
      { limit: 1.5 },
    ] satisfies Partial<DonorHistoryInput>[]) {
      await expect(read(scope, input)).rejects.toThrow(GivingError);
    }
    await expect(
      withAppTransaction(appSql, scope, (tx) =>
        readDonorHistoryIn(tx, { orgId: "x", communityId: scope.communityId }, base),
      ),
    ).rejects.toThrow(GivingError);
  });
});
