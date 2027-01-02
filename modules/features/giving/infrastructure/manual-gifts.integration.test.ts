// Every reader of `payments` and `donations` meets a gift added by hand (spec
// 2026-12-31-gifts-by-hand, plan task 2): no provider account, session or payment intent.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { plantManualGift, type ManualGiftInput } from "../public/testing.js";
import { readPublicCampaigns } from "./campaigns-projection.js";
import { createCampaignRepository } from "./campaigns.js";
import { createDonationsRepository } from "./donations.js";
import { readDonorHistoryIn } from "./donor-history.js";
import { createFinanceRepository } from "./finance.js";
import { createLedgerRepository, type DonorSealer, type LedgerEvent } from "./ledger.js";
import {
  createPaymentsRepository,
  lockUnpaidPaymentsIn,
  readMembershipPaymentBySessionIn,
  readOrderPaymentBySessionIn,
  reversedOrderPaymentsIn,
} from "./payments.js";
import {
  lockMembershipPaymentIn,
  readMembershipPaymentsIn,
  readOrderPaymentsIn,
} from "./purpose-payments.js";
import { createReceiptsRepository } from "./receipts.js";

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

// 13:00 on Monday 14 December 2026 in Sydney.
const NOW = new Date("2026-12-14T02:00:00Z");
const AT = "2026-12-14T01:00:00.000Z";
const SYDNEY = "Australia/Sydney";
const AUTHOR = newId();
const BIDX = new Uint8Array(32).fill(7);

// Not real ciphertext: a "sealed" value is its text.
const sealed = (value: string) => Buffer.from(value);
const sealer: DonorSealer = {
  seal: async (_tx, input) => sealed(input.value),
  open: async (_tx, input) => Buffer.from(input.bytes).toString(),
  index: async () => BIDX,
};

/** Every call a provider could be asked to make. A gift added by hand must make none. */
let providerCalls: string[] = [];
const asked = (name: string) => async (): Promise<never> => {
  providerCalls.push(name);
  throw new Error(`no provider call for a gift added by hand: ${name}`);
};
const provider = {
  getPayment: asked("getPayment"),
  refundPlatformFee: asked("refundPlatformFee"),
  getAccountStatus: asked("getAccountStatus"),
  refund: asked("refund"),
  cancelRecurring: asked("cancelRecurring"),
};
let mailed: { to: string }[] = [];

beforeEach(() => {
  providerCalls = [];
  mailed = [];
});

const receipts = () =>
  createReceiptsRepository({
    sql: appSql,
    now: () => NOW,
    sealer,
    mail: {
      send: async (message) => {
        mailed.push(message);
      },
    },
    defaultWording: async () => null,
  });

const donations = () =>
  createDonationsRepository({
    sql: appSql,
    now: () => NOW,
    sealer,
    provider,
    receipts: receipts(),
  });

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`mg-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`mg-c-${tag}`}, 'au')`;
  // A community with no Stripe account yet: a gift is added by hand all the same.
  await direct`
    insert into app.giving_settings (org_id, community_id, legal_name, abn)
    values (${orgId}, ${communityId}, 'Synthetic Parish', '51824753556')
  `;
  return { orgId, communityId };
}

async function plantCampaign(scope: Scope): Promise<string> {
  const id = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, goal_cents, show_raised,
       splits, author_user_id, created_at, updated_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${id}, 'Roof fund', 'Mend the roof', ${`roof-${id}`},
       'active', 100000, true,
       ${JSON.stringify([{ name: "Tiles", description: null, iconFileId: null }])}::text::jsonb,
       ${AUTHOR}, ${NOW.toISOString()}, ${NOW.toISOString()})
  `;
  return id;
}

/** A community with one campaign and one cash gift of $50 from a named donor with an email. */
async function world(over: Partial<ManualGiftInput> = {}) {
  const scope = await makeScope();
  const campaignId = await plantCampaign(scope);
  const given = await plantManualGift(direct, scope, {
    campaignId,
    at: AT,
    donorName: sealed("Synthetic Donor"),
    donorEmail: sealed("donor@example.test"),
    emailBidx: BIDX,
    ...over,
  });
  return { scope, campaignId, ...given };
}

async function contact(scope: Scope): Promise<string> {
  const id = newId();
  await direct`
    insert into app.persons
      (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
    values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic',
      'Adult')
  `;
  return id;
}

const inScope = <T>(scope: Scope, work: Parameters<typeof withAppTransaction<T>>[2]) =>
  withAppTransaction(appSql, scope, work);

const stored = async (paymentId: string) =>
  (await direct`select status, refunded_cents from app.payments where id = ${paymentId}`)[0];

describe("a gift added by hand in the Donations list, view and export", () => {
  it("lists, opens and exports it with its method and No receipt", async () => {
    const w = await world({ method: "cheque" });
    const list = await donations().list(w.scope);
    expect(list.total).toBe(1);
    expect(list.donations[0]).toMatchObject({
      id: w.donationId,
      donor: "Synthetic Donor",
      method: "cheque",
      status: "paid",
      amountCents: 5000,
      receiptStatus: "none",
      receiptNumber: null,
    });
    const view = await donations().get(w.scope, w.donationId);
    expect(view).toMatchObject({
      method: "cheque",
      refundableCents: 0,
      refunds: [],
      pendingRefund: null,
      recurring: null,
    });
    const { csv } = await donations().exportCsv(w.scope);
    expect(csv.split("\r\n")[1]).toBe(
      `Synthetic Donor,donor@example.test,Roof fund,One-off,Cheque,50.00,0.00,2026-12-14,Paid,No receipt,${w.reference}`,
    );
  });

  it("shows a held receipt as not sent, with its number", async () => {
    const w = await world({ receipt: { number: "R7", status: "held" } });
    expect(await donations().get(w.scope, w.donationId)).toMatchObject({
      receiptStatus: "not_sent",
      receiptNumber: "R7",
    });
  });

  it("writes the word of each method, and filters on it", async () => {
    const w = await world({ method: "cash" });
    for (const method of ["cheque", "bank"] as const) {
      await plantManualGift(direct, w.scope, { campaignId: w.campaignId, at: AT, method });
    }
    for (const [method, word] of [
      ["cash", "Cash"],
      ["cheque", "Cheque"],
      ["bank", "Bank transfer"],
    ] as const) {
      const list = await donations().list(w.scope, { method });
      expect(list.donations.map((d) => d.method)).toEqual([method]);
      const { csv, rows } = await donations().exportCsv(w.scope, { method });
      expect(rows).toBe(1);
      expect(csv.split("\r\n")[1]).toContain(`,${word},`);
    }
    expect((await donations().list(w.scope, { method: "card" })).total).toBe(0);
    await expect(donations().list(w.scope, { method: "barter" as "cash" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("what a gift added by hand never reaches", () => {
  it("cannot be refunded, and no provider is asked", async () => {
    const w = await world();
    await expect(
      donations().refund(w.scope, {
        donationId: w.donationId,
        amountCents: 100,
        requestedBy: AUTHOR,
      }),
    ).rejects.toMatchObject({ code: "not_refundable" });
    expect(providerCalls).toEqual([]);
    expect(await stored(w.paymentId)).toEqual({ status: "paid", refunded_cents: 0 });
    expect(
      await direct`select 1 from app.payment_refunds where payment_id = ${w.paymentId}`,
    ).toHaveLength(0);
  });

  it("has no repeating gift to cancel", async () => {
    const w = await world();
    await expect(donations().cancelRecurring(w.scope, w.donationId)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(providerCalls).toEqual([]);
  });

  it("is deleted as a paid gift, with the fresh second factor", async () => {
    const w = await world();
    expect(await donations().needsFreshToDelete(w.scope, [w.donationId])).toBe(true);
    expect(await donations().remove(w.scope, [w.donationId], AUTHOR)).toEqual({ deleted: 0 });
    expect(
      await donations().remove(w.scope, [w.donationId], AUTHOR, {}, { includePaid: true }),
    ).toEqual({ deleted: 1 });
    expect((await donations().list(w.scope)).total).toBe(0);
    expect(providerCalls).toEqual([]);
  });

  it("matches no event of the webhook, even one that names its reference", async () => {
    const w = await world();
    const ledger = createLedgerRepository({
      sql: appSql,
      now: () => NOW,
      sealer,
      provider: {
        ...provider,
        // A later event without metadata asks the provider what the intent was for.
        getPayment: async () => ({
          status: "succeeded",
          amountMinor: 5000,
          reference: w.reference,
          subscriptionId: null,
        }),
      },
    });
    const events: LedgerEvent[] = [
      {
        kind: "session_completed",
        reference: w.reference,
        mode: "payment",
        paid: true,
        amountCents: 5000,
        paymentIntentId: "pi_synthetic",
        subscriptionId: null,
        donor: { name: "Other Person", email: "other@example.test" },
      },
      { kind: "session_expired", reference: w.reference },
      { kind: "payment_failed", reference: w.reference },
      {
        kind: "payment_succeeded",
        paymentIntentId: "pi_synthetic",
        reference: w.reference,
        amountCents: 5000,
      },
      {
        kind: "payment_succeeded",
        paymentIntentId: "pi_synthetic",
        reference: null,
        amountCents: 5000,
      },
      { kind: "invoice_failed", reference: w.reference, subscriptionId: "sub_synthetic" },
    ];
    for (const [index, event] of events.entries()) {
      expect(
        await ledger.apply(
          w.scope,
          {
            eventId: `evt_${newId()}${index}`,
            type: "synthetic.event",
            accountId: "acct_synthetic",
          },
          event,
        ),
        event.kind,
      ).toBe("unmatched");
    }
    expect(await stored(w.paymentId)).toEqual({ status: "paid", refunded_cents: 0 });
    expect((await donations().get(w.scope, w.donationId)).donorName).toBe("Synthetic Donor");
  });

  it("is no checkout, membership or order payment", async () => {
    const w = await world();
    const payments = createPaymentsRepository({ sql: appSql, now: () => NOW });
    expect(await payments.readBySession(w.scope, "cs_synthetic")).toBeNull();
    await inScope(w.scope, async (tx) => {
      expect(await readMembershipPaymentBySessionIn(tx, w.scope, "cs_synthetic")).toBeNull();
      expect(await readOrderPaymentBySessionIn(tx, w.scope, "cs_synthetic")).toBeNull();
      expect(await lockUnpaidPaymentsIn(tx, w.scope, [w.paymentId])).toEqual([]);
      expect(await reversedOrderPaymentsIn(tx, w.scope, [w.paymentId])).toEqual(new Set());
      expect(await readMembershipPaymentsIn(tx, w.scope, [w.paymentId])).toEqual(new Map());
      expect(await readOrderPaymentsIn(tx, w.scope, [w.paymentId])).toEqual(new Map());
      expect(await lockMembershipPaymentIn(tx, w.scope, w.paymentId)).toBeUndefined();
    });
  });
});

describe("a gift added by hand and its receipt", () => {
  it("is left alone by the pending sweep, and a gift with no receipt sends nothing", async () => {
    const w = await world({ receipt: { number: "R1", status: "held" } });
    const bare = await plantManualGift(direct, w.scope, { campaignId: w.campaignId, at: AT });
    expect(await receipts().sendPending(w.scope)).toEqual([]);
    expect(await donations().resendReceipt(w.scope, bare.donationId)).toBe("skipped");
    expect(mailed).toEqual([]);
  });

  it("does not give a deleted gift's receipt a place in a batch of the sweep", async () => {
    const w = await world({ deleted: true, receipt: { number: "R1", status: "pending" } });
    const planted = (number: string, deleted: boolean) =>
      plantManualGift(direct, w.scope, {
        campaignId: w.campaignId,
        at: AT,
        donorName: sealed("Synthetic Donor"),
        donorEmail: sealed("donor@example.test"),
        emailBidx: BIDX,
        deleted,
        receipt: { number, status: "pending" },
      });
    // A deleted gift that was paid online keeps its receipt: the money did arrive.
    const online = await planted("R2", true);
    await direct`
      update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic'
      where id = ${online.paymentId}
    `;
    await planted("R3", false);
    expect(await receipts().sendPending(w.scope, { limit: 2 })).toEqual(["sent", "sent"]);
    expect(mailed).toHaveLength(2);
  });

  it("keeps a held receipt held when there is no email to send it to", async () => {
    const scope = await makeScope();
    const campaignId = await plantCampaign(scope);
    const given = await plantManualGift(direct, scope, {
      campaignId,
      at: "2026-01-02T00:00:00.000Z",
      donorName: sealed("Synthetic Donor"),
      receipt: { number: "R1", status: "held" },
    });
    expect(await donations().resendReceipt(scope, given.donationId)).toBe("skipped");
    expect((await donations().get(scope, given.donationId)).receiptStatus).toBe("not_sent");
    expect(
      await direct`select status from app.giving_receipts where payment_id = ${given.paymentId}`,
    ).toEqual([{ status: "held" }]);
    expect(mailed).toEqual([]);
  });
});

describe("a gift added by hand in the totals", () => {
  it("counts in Finance, with its receipt", async () => {
    const w = await world({ receipt: { number: "R1", status: "held" } });
    const read = await createFinanceRepository({ sql: appSql, sealer }).read(w.scope);
    expect(read.totals).toEqual({
      grossCents: 5000,
      refundedCents: 0,
      netCents: 5000,
      gifts: 1,
      donors: 1,
    });
    expect(read.byType.once).toEqual({ netCents: 5000, gifts: 1 });
    expect(read.campaigns).toMatchObject([{ raisedCents: 5000, gifts: 1 }]);
    expect(read.topDonors).toEqual([{ donor: "Synthetic Donor", netCents: 5000, gifts: 1 }]);
    expect(read.receipts).toMatchObject({ sent: 0, notSent: 1, failed: 0 });
    expect(read.receipts.recent).toMatchObject([{ number: "R1", status: "not_sent" }]);
  });

  it("counts in the week it was received", async () => {
    const w = await world();
    // Noon of Thursday 10 December in Sydney, the week before.
    await plantManualGift(direct, w.scope, {
      campaignId: w.campaignId,
      at: "2026-12-07T01:00:00.000Z",
      cents: 700,
    });
    expect(
      await createFinanceRepository({ sql: appSql, sealer }).week(w.scope, NOW, SYDNEY),
    ).toEqual({ thisWeekCents: 5000, lastWeekCents: 700 });
  });

  it("counts in the campaign's totals, and is counted when the campaign is deleted", async () => {
    const w = await world();
    const campaigns = createCampaignRepository({ sql: appSql, now: () => NOW });
    const list = await campaigns.list(w.scope);
    expect(list.campaigns).toMatchObject([{ raisedCents: 5000, donors: 1, donations: 1 }]);
    const view = await campaigns.get(w.scope, w.campaignId);
    expect(view.splitTotals).toEqual([]);
    expect(await campaigns.remove(w.scope, w.campaignId)).toEqual({ donations: 1 });
  });

  it("counts in what the website shows as raised", async () => {
    const w = await world();
    const shown = await readPublicCampaigns({ sql: appSql, now: () => NOW }, w.scope);
    expect(shown).toMatchObject([{ raisedCents: 5000 }]);
  });
});

describe("a donor's own history with gifts added by hand", () => {
  const history = (scope: Scope, personId: string | null) =>
    inScope(scope, (tx) =>
      readDonorHistoryIn(tx, scope, {
        emailBidx: BIDX,
        personId,
        timeZone: SYDNEY,
        now: NOW,
        limit: 50,
      }),
    );

  it("shows an unlinked gift and the member's own, and never one linked to another contact", async () => {
    const w = await world({ cents: 100 });
    const me = await contact(w.scope);
    const spouse = await contact(w.scope);
    const mine = await plantManualGift(direct, w.scope, {
      campaignId: w.campaignId,
      at: AT,
      cents: 200,
      donorEmail: sealed("donor@example.test"),
      emailBidx: BIDX,
      personId: me,
    });
    await plantManualGift(direct, w.scope, {
      campaignId: w.campaignId,
      at: AT,
      cents: 300,
      donorEmail: sealed("donor@example.test"),
      emailBidx: BIDX,
      personId: spouse,
    });
    const seen = await history(w.scope, me);
    expect(seen.gifts.map((g) => g.id).sort()).toEqual([w.donationId, mine.donationId].sort());
    expect(seen.currentYearCents).toBe(300);
    // A member with no contact sees only the gifts linked to nobody.
    const unlinked = await history(w.scope, null);
    expect(unlinked.gifts.map((g) => g.id)).toEqual([w.donationId]);
    expect(unlinked.currentYearCents).toBe(100);
  });

  it("applies the same rule to an online gift", async () => {
    const w = await world();
    const spouse = await contact(w.scope);
    await direct`delete from app.donations where id = ${w.donationId}`;
    await direct`
      update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic'
      where id = ${w.paymentId}
    `;
    await direct`
      insert into app.donations
        (org_id, community_id, id, campaign_id, payment_id, frequency, donor_email,
         donor_email_bidx, person_id)
      values (${w.scope.orgId}, ${w.scope.communityId}, ${newId()}, ${w.campaignId},
        ${w.paymentId}, 'once', ${sealed("donor@example.test")}, ${BIDX}, ${spouse})
    `;
    expect((await history(w.scope, await contact(w.scope))).gifts).toEqual([]);
    expect((await history(w.scope, spouse)).gifts).toHaveLength(1);
  });
});
