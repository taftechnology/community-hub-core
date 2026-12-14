import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createCampaignRepository,
  createLedgerRepository,
  createPaymentsRepository,
  createReceiptsRepository,
  ReceiptMailUnavailable,
  writeReceipt,
  type LedgerEvent,
  type LedgerPaymentRead,
  type ReceiptMail,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { PaymentError } from "@community-hub/payments";
import { recordStripeEmailsOff, registerGivingAccount } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDonorSealer } from "./giving-donor-sealer.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const DONOR_NAME = "Sentinel " + "Donorname";
const DONOR_EMAIL = "sentinel.donor" + "@example.test";
const HOUR = 60 * 60 * 1000;
const CLOCK = new Date("2026-12-14T02:00:00Z");

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

type Scope = { orgId: string; communityId: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("giving receipts real-database integration", { timeout: 180_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  const sealer = createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });

  let tick = 0;
  let clockOffset = 0;
  const now = () => new Date(CLOCK.getTime() + clockOffset + tick++);

  // The mail is a fake: it records what would be sent and can be told to fail.
  const sent: { to: string; subject: string; text: string }[] = [];
  let mailDown = false;
  const mail: ReceiptMail = {
    async send(message) {
      if (mailDown) {
        throw new ReceiptMailUnavailable();
      }
      sent.push(message);
    },
  };
  const platformDefault: string | null = "The platform default wording.";

  const reads = new Map<string, LedgerPaymentRead>();
  const provider = {
    async getPayment(_account: string, intent: string): Promise<LedgerPaymentRead> {
      const read = reads.get(intent);
      if (read === undefined) {
        throw new PaymentError("not_found");
      }
      return read;
    },
    async refundPlatformFee(): Promise<void> {},
    async getAccountStatus() {
      return { charges: "active", payouts: "active", requirementsDue: 0 } as const;
    },
  };

  let failAfterReceipt = false;
  const ledger = () =>
    createLedgerRepository({
      sql: app,
      now,
      sealer,
      provider,
      hooks: {
        onPaid: async (tx, scope, paid) => {
          await writeReceipt(tx, scope, paid);
          if (failAfterReceipt) {
            failAfterReceipt = false;
            throw new Error("synthetic failure after the receipt number was taken");
          }
        },
      },
    });
  const receipts = () =>
    createReceiptsRepository({
      sql: app,
      now,
      sealer,
      mail,
      defaultWording: async () => platformDefault,
    });

  beforeAll(async () => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  });

  afterAll(async () => {
    await direct?.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function newCommunity(
    label: string,
    settings: { legalName?: string; abn?: string; isDgr?: boolean; ownWording?: string } = {},
  ) {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`grc-${label}-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`grc-${label}-${tag}`}, 'au')
      `;
    });
    const accountId = `acct_synth${tag}`;
    await registerGivingAccount(platform as never, {
      providerAccountId: accountId,
      communityId,
      now: CLOCK,
    });
    await recordStripeEmailsOff(platform as never, {
      communityId,
      operatorUserId: newId(),
      now: CLOCK,
    });
    await direct`
      insert into app.giving_settings (
        org_id, community_id, provider_account_id, account_status, legal_name, abn, is_dgr,
        wording, use_default_wording
      ) values (
        ${orgId}::uuid, ${communityId}::uuid, ${accountId}, 'ready',
        ${settings.legalName ?? "Synthetic Parish Inc"}, ${settings.abn ?? null},
        ${settings.isDgr ?? false}, ${settings.ownWording ?? null},
        ${settings.ownWording === undefined}
      )
    `;
    return { scope: { orgId, communityId } as Scope, accountId };
  }

  let counter = 0;
  async function openGift(
    scope: Scope,
    options: { frequency?: "once" | "month"; amount?: number; anonymous?: boolean } = {},
  ) {
    const campaigns = createCampaignRepository({ sql: app, now });
    const campaign = await withRequest({ requestId: REQUEST_ID }, () =>
      campaigns.create(
        scope,
        {
          title: `Roof appeal ${newId().slice(-6).replace(/[0-9]/g, "x")}`,
          description: "Synthetic appeal",
          status: "active",
          goalCents: null,
          startDate: null,
          endDate: null,
          presetAmountsCents: [2500, 5000],
          allowRecurring: true,
          showGoal: false,
          showRaised: false,
          splits: [],
        },
        { userId: newId() },
      ),
    );
    counter += 1;
    const reference = `gv_synth_${newId().slice(-12)}_${counter}`;
    const payments = createPaymentsRepository({ sql: app, now, newReference: () => reference });
    const pending = await payments.openCheckout(scope, {
      campaign: campaign.id,
      amountCents: options.amount ?? 5000,
      frequency: options.frequency ?? "once",
      splits: undefined,
      anonymous: options.anonymous ?? false,
      stripeEmailsOff: true,
    });
    return { reference, paymentId: pending.paymentId, amount: options.amount ?? 5000 };
  }

  const eventId = () => `evt_synth_${newId().slice(-16)}`;
  async function apply(
    community: { scope: Scope; accountId: string },
    event: LedgerEvent,
    type = "synthetic.event",
  ) {
    return ledger().apply(
      community.scope,
      { eventId: eventId(), type, accountId: community.accountId },
      event,
    );
  }

  const paidSession = (
    gift: { reference: string; amount: number },
    intent: string,
    donor = { name: DONOR_NAME as string | null, email: DONOR_EMAIL as string | null },
  ): LedgerEvent => ({
    kind: "session_completed",
    reference: gift.reference,
    mode: "payment",
    paid: true,
    amountCents: gift.amount,
    paymentIntentId: intent,
    subscriptionId: null,
    donor,
  });

  async function receiptRows(scope: Scope) {
    return direct<{ number: string; status: string; attempts: number; payment_id: string }[]>`
      select number, status, attempts, payment_id from app.giving_receipts
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      order by number
    `;
  }

  async function sendAll(scope: Scope) {
    sent.length = 0;
    const outcomes = await receipts().sendPending(scope);
    return outcomes;
  }

  it("writes one receipt for a paid one-off gift and sends it once, with a replay and a second event adding none", async () => {
    const community = await newCommunity("oneoff", { abn: "51824753556" });
    const gift = await openGift(community.scope);
    expect(await apply(community, paidSession(gift, "pi_synthrc1"))).toBe("processed");
    await apply(community, {
      kind: "payment_succeeded",
      paymentIntentId: "pi_synthrc1",
      reference: gift.reference,
      amountCents: gift.amount,
    });
    const rows = await receiptRows(community.scope);
    expect(rows).toEqual([
      expect.objectContaining({ number: "R-1", status: "pending", payment_id: gift.paymentId }),
    ]);
    expect(await sendAll(community.scope)).toEqual(["sent"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: DONOR_EMAIL });
    expect(sent[0]!.subject).toContain("R-1");
    expect(sent[0]!.text).toContain(DONOR_NAME);
    expect(sent[0]!.text).toContain("Reference: " + gift.reference);
    expect(await receiptRows(community.scope)).toEqual([
      expect.objectContaining({ number: "R-1", status: "sent", attempts: 1 }),
    ]);
    // Nothing is waiting, so nothing is sent again.
    expect(await sendAll(community.scope)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("writes no receipt for a failed, an expired or a held-for-review gift", async () => {
    const community = await newCommunity("none");
    const failed = await openGift(community.scope);
    const expired = await openGift(community.scope);
    const mismatch = await openGift(community.scope);
    await apply(community, { kind: "payment_failed", reference: failed.reference });
    await apply(community, { kind: "session_expired", reference: expired.reference });
    await apply(community, {
      ...(paidSession({ reference: mismatch.reference, amount: 4000 }, "pi_synthrc2") as object),
    } as LedgerEvent);
    expect(await receiptRows(community.scope)).toEqual([]);
    expect(await sendAll(community.scope)).toEqual([]);
  });

  it("writes one receipt for each paid recurring payment, first and later", async () => {
    const community = await newCommunity("recurring");
    const gift = await openGift(community.scope, { frequency: "month", amount: 1000 });
    reads.set("pi_synthrr1", {
      status: "succeeded",
      amountMinor: 1000,
      reference: gift.reference,
      subscriptionId: "sub_synthrr",
    });
    reads.set("pi_synthrr2", {
      status: "succeeded",
      amountMinor: 1000,
      reference: gift.reference,
      subscriptionId: "sub_synthrr",
    });
    await apply(community, {
      kind: "session_completed",
      reference: gift.reference,
      mode: "subscription",
      paid: true,
      amountCents: 1000,
      paymentIntentId: null,
      subscriptionId: "sub_synthrr",
      donor: { name: DONOR_NAME, email: DONOR_EMAIL },
    });
    for (const pi of ["pi_synthrr1", "pi_synthrr2", "pi_synthrr2"]) {
      await apply(community, {
        kind: "payment_succeeded",
        paymentIntentId: pi,
        reference: null,
        amountCents: 1000,
      });
    }
    expect((await receiptRows(community.scope)).map((r) => r.number)).toEqual(["R-1", "R-2"]);
    expect(await sendAll(community.scope)).toEqual(["sent", "sent"]);
    expect(sent.map((m) => m.to)).toEqual([DONOR_EMAIL, DONOR_EMAIL]);
    expect(sent[0]!.text).toContain("(monthly gift)");
  });

  it("gives gap-free numbers: two concurrent paid events get two numbers, and a failed one gives its number back", async () => {
    const community = await newCommunity("gapfree");
    const [a, b, c, d] = [
      await openGift(community.scope),
      await openGift(community.scope),
      await openGift(community.scope),
      await openGift(community.scope),
    ];
    const both = await Promise.all([
      apply(community, paidSession(a, "pi_synthgf1")),
      apply(community, paidSession(b, "pi_synthgf2")),
    ]);
    expect(both).toEqual(["processed", "processed"]);
    expect((await receiptRows(community.scope)).map((r) => r.number)).toEqual(["R-1", "R-2"]);

    // An event that fails after the number was taken rolls back, and the number is reused.
    failAfterReceipt = true;
    await expect(apply(community, paidSession(c, "pi_synthgf3"))).rejects.toThrow();
    expect((await receiptRows(community.scope)).map((r) => r.number)).toEqual(["R-1", "R-2"]);
    await apply(community, paidSession(c, "pi_synthgf3"));
    await apply(community, paidSession(d, "pi_synthgf4"));
    expect((await receiptRows(community.scope)).map((r) => r.number)).toEqual([
      "R-1",
      "R-2",
      "R-3",
      "R-4",
    ]);
    const next = await direct<{ n: number }[]>`
      select receipt_next_number as n from app.giving_settings
      where org_id = ${community.scope.orgId}::uuid
    `;
    expect(next[0]?.n).toBe(5);
  });

  it("a recurring receipt waits for the donor's details, sends when they arrive, and is Failed after 24 hours", async () => {
    const community = await newCommunity("wait");
    const early = await openGift(community.scope, { frequency: "month", amount: 1000 });
    const stale = await openGift(community.scope, { frequency: "month", amount: 1000 });
    for (const [pi, g, sub] of [
      ["pi_synthwait1", early, "sub_synthwait1"],
      ["pi_synthwait2", stale, "sub_synthwait2"],
    ] as const) {
      reads.set(pi, {
        status: "succeeded",
        amountMinor: 1000,
        reference: g.reference,
        subscriptionId: sub,
      });
      // The payment arrives before the session: no donor yet.
      await apply(community, {
        kind: "payment_succeeded",
        paymentIntentId: pi,
        reference: null,
        amountCents: 1000,
      });
    }
    expect(await sendAll(community.scope)).toEqual(["waiting", "waiting"]);
    expect(sent).toEqual([]);
    // The first gift's session arrives, and its receipt goes.
    await apply(community, {
      kind: "session_completed",
      reference: early.reference,
      mode: "subscription",
      paid: true,
      amountCents: 1000,
      paymentIntentId: null,
      subscriptionId: "sub_synthwait1",
      donor: { name: DONOR_NAME, email: DONOR_EMAIL },
    });
    expect(await sendAll(community.scope)).toEqual(["sent", "waiting"]);
    // The second never gets its details: after a day it is Failed.
    clockOffset += 25 * HOUR;
    try {
      expect(await sendAll(community.scope)).toEqual(["failed"]);
    } finally {
      clockOffset = 0;
    }
    expect((await receiptRows(community.scope)).map((r) => r.status).sort()).toEqual([
      "failed",
      "sent",
    ]);
  });

  async function receiptText(
    settings: Parameters<typeof newCommunity>[1],
    gift: { anonymous?: boolean } = {},
  ) {
    const community = await newCommunity("words", settings);
    const opened = await openGift(community.scope, { anonymous: gift.anonymous ?? false });
    await apply(community, paidSession(opened, "pi_synthw" + newId().slice(-8)));
    await sendAll(community.scope);
    return sent[0]!.text;
  }

  it("prints the DGR line only when the parish is ticked as a DGR and has an ABN, and the ABN line only with an ABN", async () => {
    const dgr = await receiptText({ abn: "51824753556", isDgr: true });
    expect(dgr).toContain("deductible gift recipient (DGR)");
    expect(dgr).toContain("ABN: 51 824 753 556");
    const notTicked = await receiptText({ abn: "51824753556", isDgr: false });
    expect(notTicked.toLowerCase()).not.toContain("tax deductible");
    expect(notTicked).not.toContain("DGR");
    expect(notTicked).toContain("Thank you for your gift.");
    const noAbn = await receiptText({});
    expect(noAbn).not.toContain("ABN");
    expect(noAbn.toLowerCase()).not.toContain("tax deductible");
  });

  it("still shows the donor's name on an anonymous gift's receipt", async () => {
    const text = await receiptText({}, { anonymous: true });
    expect(text).toContain(`Dear ${DONOR_NAME},`);
  });

  it("uses the parish's own wording over the platform default", async () => {
    expect(await receiptText({})).toContain("The platform default wording.");
    const own = await receiptText({ ownWording: "Our parish thanks you from the heart." });
    expect(own).toContain("Our parish thanks you from the heart.");
    expect(own).not.toContain("The platform default wording.");
  });

  it("marks a receipt Failed when the send fails, and a resend sends it", async () => {
    const community = await newCommunity("resend");
    const gift = await openGift(community.scope);
    await apply(community, paidSession(gift, "pi_synthresend1"));
    mailDown = true;
    try {
      expect(await sendAll(community.scope)).toEqual(["failed"]);
    } finally {
      mailDown = false;
    }
    expect(sent).toEqual([]);
    expect(await receiptRows(community.scope)).toEqual([
      expect.objectContaining({ status: "failed", attempts: 1 }),
    ]);
    // A failed receipt is not picked up again by itself.
    expect(await sendAll(community.scope)).toEqual([]);
    sent.length = 0;
    expect(await receipts().resend(community.scope, gift.paymentId)).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(await receiptRows(community.scope)).toEqual([
      expect.objectContaining({ status: "sent", attempts: 2 }),
    ]);
    // A sent receipt is not sent again by a resend of nothing new.
    expect(await receipts().resend(community.scope, gift.paymentId)).toBe("skipped");
  });
});
