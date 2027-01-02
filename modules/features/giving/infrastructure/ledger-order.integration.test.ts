import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { CheckoutRefusal } from "../domain/checkout.js";
import { createCampaignRepository } from "./campaigns.js";
import { readPublicCampaignsIn } from "./campaigns-projection.js";
import { createDonationsRepository } from "./donations.js";
import { readDonorHistoryIn } from "./donor-history.js";
import { createFinanceRepository } from "./finance.js";
import {
  createLedgerRepository,
  type DonorSealer,
  type LedgerEvent,
  type LedgerPaymentRead,
  type MembershipPayments,
  type OrderPayments,
} from "./ledger.js";
import {
  createPaymentsRepository,
  openMembershipPaymentIn,
  openOrderPaymentIn,
  readMembershipPaymentBySessionIn,
  readOrderPaymentBySessionIn,
} from "./payments.js";
import {
  lockMembershipPaymentIn,
  lockOrderPaymentIn,
  readMembershipPaymentsIn,
  readOrderPaymentsIn,
  refundMembershipPayment,
  refundOrderPayment,
  settleReviewedMembershipPaymentIn,
  settleReviewedOrderPaymentIn,
} from "./purpose-payments.js";
import { writeReceipt } from "./receipts.js";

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

const NOW = new Date("2026-12-28T02:00:00Z");
const ACCOUNT = "acct_synthetic";
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
// Synthetic sentinels, split so no scanner matches them.
const DONOR_NAME = "Sentinel " + "Payername";
const DONOR_EMAIL = "sentinel.payer" + "@example.test";

const sealerCalls: string[] = [];
const sealer: DonorSealer = {
  async seal(_tx, input) {
    sealerCalls.push("seal");
    return Buffer.from(`sealed:${Buffer.from(input.value).toString("base64")}`);
  },
  async open(_tx, input) {
    sealerCalls.push("open");
    const text = Buffer.from(input.bytes).toString("utf8").slice("sealed:".length);
    return Buffer.from(text, "base64").toString("utf8");
  },
  async index() {
    sealerCalls.push("index");
    return new Uint8Array(32).fill(7);
  },
};

const reads = new Map<string, LedgerPaymentRead>();
const feeRefunds: string[] = [];
const provider = {
  async getPayment(_account: string, intent: string): Promise<LedgerPaymentRead> {
    const read = reads.get(intent);
    if (read === undefined) {
      throw Object.assign(new Error("unknown"), { code: "not_found" });
    }
    return read;
  },
  async refundPlatformFee(_account: string, intent: string): Promise<void> {
    feeRefunds.push(intent);
  },
  async getAccountStatus() {
    return { charges: "active", payouts: "active", requirementsDue: 0 } as const;
  },
};

// A port that writes nothing: it records what it is told.
type Told = { call: string; value: Record<string, unknown> };
let told: Told[] = [];
let failing = false;

function record(call: keyof OrderPayments, value: object): void {
  if (failing) {
    throw new Error(`synthetic port failure for ${DONOR_EMAIL}`);
  }
  told.push({ call, value: { ...value } });
}

const orders: OrderPayments = {
  async paid(_tx, _scope, value) {
    record("paid", value);
  },
  async moneyChanged(_tx, _scope, value) {
    record("moneyChanged", value);
  },
  async ended(_tx, _scope, value) {
    record("ended", value);
  },
};

// The membership module must never hear of an order.
let membershipCalls: string[] = [];
const membership: MembershipPayments = {
  async paid() {
    membershipCalls.push("paid");
  },
  async amountDiffers() {
    membershipCalls.push("amountDiffers");
  },
  async paidAgain() {
    membershipCalls.push("paidAgain");
  },
  async repeatChanged() {
    membershipCalls.push("repeatChanged");
  },
  async findRepeat() {
    return null;
  },
};

let paidHookCalls = 0;

const ledger = (withPort: boolean) =>
  createLedgerRepository({
    sql: appSql,
    now: () => NOW,
    sealer,
    provider,
    hooks: {
      onPaid: async (tx, scope, paid) => {
        paidHookCalls += 1;
        await writeReceipt(tx, scope, paid);
      },
    },
    membership,
    ...(withPort ? { order: orders } : {}),
  });

beforeEach(() => {
  told = [];
  failing = false;
  membershipCalls = [];
  paidHookCalls = 0;
  sealerCalls.length = 0;
  feeRefunds.length = 0;
  reads.clear();
});

const eventId = () => `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;
const intentId = () => `pi_synth${newId().replaceAll("-", "").slice(-16)}`;
const subId = () => `sub_synth${newId().replaceAll("-", "").slice(-16)}`;

function apply(scope: Scope, event: LedgerEvent, options: { id?: string; port?: boolean } = {}) {
  return ledger(options.port ?? true).apply(
    scope,
    { eventId: options.id ?? eventId(), type: "synthetic.event", accountId: ACCOUNT },
    event,
  );
}

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`lo-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`lo-c-${tag}`}, 'au')`;
  await direct`
    insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
    values (${orgId}, ${communityId}, ${ACCOUNT}, 'ready')
  `;
  return { orgId, communityId };
}

async function open(scope: Scope, amountCents = 4700) {
  const orderId = newId();
  const pending = await withAppTransaction(appSql, scope, (tx) =>
    openOrderPaymentIn(tx, scope, { orderId, amountCents, stripeEmailsOff: true }, NOW),
  );
  return { ...pending, orderId, amountCents };
}

async function openMembership(scope: Scope) {
  return withAppTransaction(appSql, scope, (tx) =>
    openMembershipPaymentIn(
      tx,
      scope,
      { requestId: newId(), amountCents: 5000, stripeEmailsOff: true },
      NOW,
    ),
  );
}

async function openGift(scope: Scope) {
  const campaignId = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, allow_recurring, show_raised,
       author_user_id, created_at, updated_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
       ${`roof-${campaignId}`}, 'active', true, true, ${newId()}, now(), now())
  `;
  return createPaymentsRepository({ sql: appSql, now: () => NOW }).openCheckout(scope, {
    campaign: campaignId,
    amountCents: 2000,
    frequency: "once",
    splits: undefined,
    anonymous: false,
    stripeEmailsOff: true,
  });
}

async function payments(scope: Scope) {
  return direct<
    {
      id: string;
      reference: string;
      purpose: string;
      purpose_id: string;
      status: string;
      amount_cents: number;
      refunded_cents: number;
      payment_intent_id: string | null;
      settled_at: Date | null;
    }[]
  >`
    select id, reference, purpose, purpose_id, status, amount_cents, refunded_cents,
           payment_intent_id, settled_at
    from app.payments where org_id = ${scope.orgId} order by created_at, reference
  `;
}

const paymentOf = async (scope: Scope, id: string) =>
  (await payments(scope)).find((p) => p.id === id);

/** Every row of the ledger's tables for the community, for before and after. */
async function ledgerRows(scope: Scope): Promise<string> {
  const events = await direct`
    select provider_event_id from app.payment_events where org_id = ${scope.orgId}
    order by provider_event_id
  `;
  return JSON.stringify([await payments(scope), events]);
}

async function giftTables(scope: Scope) {
  const [row] = await direct<{ donations: number; receipts: number; recurring: number }[]>`
    select
      (select count(*)::int from app.donations where org_id = ${scope.orgId}) as donations,
      (select count(*)::int from app.giving_receipts where org_id = ${scope.orgId}) as receipts,
      (select count(*)::int from app.giving_recurring where org_id = ${scope.orgId}) as recurring
  `;
  return row;
}

const NOTHING = { donations: 0, receipts: 0, recurring: 0 };

function session(
  reference: string,
  over: Partial<Extract<LedgerEvent, { kind: "session_completed" }>> = {},
): LedgerEvent {
  return {
    kind: "session_completed",
    reference,
    mode: "payment",
    paid: true,
    amountCents: 4700,
    paymentIntentId: intentId(),
    subscriptionId: null,
    donor: { name: DONOR_NAME, email: DONOR_EMAIL },
    ...over,
  };
}

const succeeded = (intent: string, reference: string | null, amountCents = 4700): LedgerEvent => ({
  kind: "payment_succeeded",
  paymentIntentId: intent,
  reference,
  amountCents,
});

const failure = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error as Error & { code?: string },
  );

async function paidOrder(scope: Scope, amountCents = 4700) {
  const pending = await open(scope, amountCents);
  const intent = intentId();
  await apply(scope, session(pending.reference, { amountCents, paymentIntentId: intent }));
  told = [];
  return { ...pending, intent };
}

/** An order whose page took 4000 where 4700 was asked. */
async function heldOrder(scope: Scope) {
  const pending = await open(scope);
  const intent = intentId();
  await apply(scope, session(pending.reference, { amountCents: 4000, paymentIntentId: intent }));
  told = [];
  return { ...pending, intent };
}

const inScope = <T>(scope: Scope, work: Parameters<typeof withAppTransaction<T>>[2]) =>
  withAppTransaction(appSql, scope, work);

describe("opening a payment for an order", () => {
  it("writes one pending order payment and no gift row", async () => {
    const scope = await makeScope();
    const pending = await open(scope, 12_345);
    expect(await payments(scope)).toEqual([
      expect.objectContaining({
        id: pending.paymentId,
        reference: pending.reference,
        purpose: "order",
        purpose_id: pending.orderId,
        status: "pending",
        amount_cents: 12_345,
      }),
    ]);
    expect(pending.providerAccountId).toBe(ACCOUNT);
    expect(await giftTables(scope)).toEqual(NOTHING);
  });

  it("refuses an account that is not ready, a bad amount and a bad order id", async () => {
    const scope = await makeScope();
    const attempt = (orderId: string, amountCents: number, stripeEmailsOff = true) =>
      inScope(scope, (tx) =>
        openOrderPaymentIn(tx, scope, { orderId, amountCents, stripeEmailsOff }, NOW),
      ).then(
        () => "opened",
        (error: unknown) => (error as { code: string }).code,
      );
    expect(await attempt(newId(), 4700, false)).toBe("payments_not_ready");
    for (const amount of [99, 10_000_001, 100.5]) {
      expect(await attempt(newId(), amount)).toBe("amount_out_of_range");
    }
    expect(await attempt("not-an-order", 4700)).toBe("invalid_input");
    await direct`update app.giving_settings set account_status = 'restricted' where org_id = ${scope.orgId}`;
    await expect(open(scope)).rejects.toBeInstanceOf(CheckoutRefusal);
    expect(await payments(scope)).toEqual([]);
  });

  it("is read by its session as an order, never as a gift or a membership", async () => {
    const scope = await makeScope();
    const repo = createPaymentsRepository({ sql: appSql, now: () => NOW });
    const pending = await open(scope);
    await repo.attachSession(scope, pending.paymentId, "cs_synthorder1");
    expect(
      await inScope(scope, (tx) => readOrderPaymentBySessionIn(tx, scope, "cs_synthorder1")),
    ).toEqual({ status: "pending", amountCents: 4700, orderId: pending.orderId });
    expect(await repo.readBySession(scope, "cs_synthorder1")).toBeNull();
    expect(
      await inScope(scope, (tx) => readMembershipPaymentBySessionIn(tx, scope, "cs_synthorder1")),
    ).toBeNull();
    const member = await openMembership(scope);
    await repo.attachSession(scope, member.paymentId, "cs_synthmember2");
    expect(
      await inScope(scope, (tx) => readOrderPaymentBySessionIn(tx, scope, "cs_synthmember2")),
    ).toBeNull();
    const other = await makeScope();
    expect(
      await inScope(other, (tx) => readOrderPaymentBySessionIn(tx, other, "cs_synthorder1")),
    ).toBeNull();
  });
});

describe("an order's payment", () => {
  for (const first of ["the page", "the payment"] as const) {
    it(`is told once when ${first} comes first, and takes no gift receipt or number`, async () => {
      const scope = await makeScope();
      const gift = async () => {
        const pending = await openGift(scope);
        await apply(scope, session(pending.reference, { amountCents: 2000 }));
      };
      await gift();
      const pending = await open(scope);
      const intent = intentId();
      const page = session(pending.reference, { paymentIntentId: intent });
      const money = succeeded(intent, pending.reference);
      const [one, two] = first === "the page" ? [page, money] : [money, page];
      paidHookCalls = 0;
      sealerCalls.length = 0;
      const id = eventId();
      expect(await apply(scope, one, { id })).toBe("processed");
      expect(await apply(scope, one, { id })).toBe("replayed");
      expect(await apply(scope, two)).toBe("processed");
      expect(told).toEqual([
        {
          call: "paid",
          value: {
            paymentId: pending.paymentId,
            orderId: pending.orderId,
            amountCents: 4700,
            held: false,
            paidAt: NOW,
          },
        },
      ]);
      expect(await paymentOf(scope, pending.paymentId)).toMatchObject({
        status: "paid",
        payment_intent_id: intent,
      });
      expect(paidHookCalls).toBe(0);
      expect(sealerCalls).toEqual([]);
      expect(membershipCalls).toEqual([]);
      await gift();
      const receipts = await direct<{ number: string }[]>`
        select number from app.giving_receipts where org_id = ${scope.orgId} order by number
      `;
      const numbers = receipts.map((r) => Number(r.number.replace(/\D/g, "")));
      expect(numbers).toHaveLength(2);
      expect(numbers[1]! - numbers[0]!).toBe(1);
      expect((await giftTables(scope))?.donations).toBe(2);
    });
  }

  it("holds a different amount, records what was taken and says it is held", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const intent = intentId();
    await apply(scope, session(pending.reference, { amountCents: 4000, paymentIntentId: intent }));
    await apply(scope, succeeded(intent, pending.reference, 4000));
    expect(await paymentOf(scope, pending.paymentId)).toMatchObject({
      status: "review",
      amount_cents: 4000,
      settled_at: expect.anything(),
    });
    expect(told).toEqual([
      {
        call: "paid",
        value: {
          paymentId: pending.paymentId,
          orderId: pending.orderId,
          amountCents: 4000,
          held: true,
          paidAt: NOW,
        },
      },
    ]);
    expect(await giftTables(scope)).toEqual(NOTHING);
  });

  it("keeps the asked amount and no settled time for an amount the column can't hold", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    await apply(scope, session(pending.reference, { amountCents: 50 }));
    expect(await paymentOf(scope, pending.paymentId)).toMatchObject({
      status: "review",
      amount_cents: 4700,
      settled_at: null,
    });
    expect(told).toEqual([
      expect.objectContaining({ call: "paid", value: expect.objectContaining({ held: true }) }),
    ]);
  });

  it("does nothing for another community's reference", async () => {
    const scope = await makeScope();
    const other = await makeScope();
    const pending = await open(scope);
    const before = await ledgerRows(scope);
    expect(await apply(other, session(pending.reference))).toBe("unmatched");
    expect(await apply(other, succeeded(intentId(), pending.reference))).toBe("unmatched");
    expect(await apply(other, { kind: "session_expired", reference: pending.reference })).toBe(
      "unmatched",
    );
    expect(await ledgerRows(scope)).toBe(before);
    expect(await ledgerRows(other)).toBe("[[],[]]");
    expect(told).toEqual([]);
  });

  it("may be declined and then paid", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    await apply(scope, { kind: "payment_failed", reference: pending.reference });
    expect((await paymentOf(scope, pending.paymentId))?.status).toBe("failed");
    expect(told).toEqual([]);
    await apply(scope, session(pending.reference));
    expect((await paymentOf(scope, pending.paymentId))?.status).toBe("paid");
    expect(told.map((t) => t.call)).toEqual(["paid"]);
  });

  it("is told that its page ended unpaid, also after a decline, and never once paid", async () => {
    const scope = await makeScope();
    const untouched = await open(scope);
    await apply(scope, { kind: "session_expired", reference: untouched.reference });
    const declined = await open(scope);
    await apply(scope, { kind: "payment_failed", reference: declined.reference });
    await apply(scope, { kind: "session_expired", reference: declined.reference });
    expect(told).toEqual(
      [untouched, declined].map((p) => ({
        call: "ended",
        value: { paymentId: p.paymentId, orderId: p.orderId },
      })),
    );
    expect((await paymentOf(scope, untouched.paymentId))?.status).toBe("expired");
    const paid = await paidOrder(scope);
    await apply(scope, { kind: "session_expired", reference: paid.reference });
    expect(told).toEqual([]);
    expect((await paymentOf(scope, paid.paymentId))?.status).toBe("paid");
  });
});

describe("an order is paid once", () => {
  type Refused = { name: string; build: (paid: Paid) => LedgerEvent };
  type Paid = Awaited<ReturnType<typeof paidOrder>>;

  const refused: Refused[] = [
    { name: "a second payment", build: (p) => succeeded(intentId(), p.reference) },
    { name: "a second payment page", build: (p) => session(p.reference) },
    {
      name: "a repeating payment page",
      build: (p) =>
        session(p.reference, {
          mode: "subscription",
          paymentIntentId: null,
          subscriptionId: subId(),
        }),
    },
    {
      name: "a failed invoice",
      build: (p) => ({ kind: "invoice_failed", reference: p.reference, subscriptionId: subId() }),
    },
    {
      name: "a subscription that changes",
      build: (p) => ({
        kind: "subscription_updated",
        reference: p.reference,
        subscriptionId: subId(),
        status: "active",
        nextPaymentAt: null,
      }),
    },
    {
      name: "a subscription that ends",
      build: (p) => ({
        kind: "subscription_deleted",
        reference: p.reference,
        subscriptionId: subId(),
      }),
    },
    {
      name: "a subscription's payment",
      build: (p) => {
        const intent = intentId();
        reads.set(intent, {
          status: "succeeded",
          amountMinor: 4700,
          reference: p.reference,
          subscriptionId: subId(),
        });
        return succeeded(intent, null);
      },
    },
    {
      name: "a subscription's payment under the order's own payment",
      build: (p) => {
        reads.set(p.intent, {
          status: "succeeded",
          amountMinor: 4700,
          reference: p.reference,
          subscriptionId: subId(),
        });
        return succeeded(p.intent, null);
      },
    },
  ];

  for (const { name, build } of refused) {
    it(`refuses ${name}, and keeps nothing`, async () => {
      const scope = await makeScope();
      const paid = await paidOrder(scope);
      const event = build(paid);
      const before = await ledgerRows(scope);
      const thrown = await failure(apply(scope, event));
      expect(thrown?.code).toBe("order_unplaced");
      expect(thrown?.message).toBe("order_unplaced");
      expect(await ledgerRows(scope)).toBe(before);
      expect(told).toEqual([]);
      expect(membershipCalls).toEqual([]);
      expect((await giftTables(scope))?.recurring).toBe(0);
    });
  }
});

describe("money going back on an order", () => {
  const changed = (p: { paymentId: string; orderId: string }, change: string) => ({
    call: "moneyChanged",
    value: { paymentId: p.paymentId, orderId: p.orderId, change },
  });

  it("takes a part and then a whole refund", async () => {
    const scope = await makeScope();
    const paid = await paidOrder(scope);
    for (const refundedCents of [1000, 4700]) {
      await apply(scope, {
        kind: "charge_refunded",
        paymentIntentId: paid.intent,
        refundedCents,
      });
      expect(await paymentOf(scope, paid.paymentId)).toMatchObject({
        refunded_cents: refundedCents,
      });
    }
    expect(told).toEqual([changed(paid, "refunded"), changed(paid, "refunded")]);
  });

  it("takes a dispute that is opened and won", async () => {
    const scope = await makeScope();
    const paid = await paidOrder(scope);
    await apply(scope, { kind: "dispute_created", paymentIntentId: paid.intent });
    expect((await paymentOf(scope, paid.paymentId))?.status).toBe("disputed");
    await apply(scope, { kind: "dispute_closed", paymentIntentId: paid.intent, outcome: "won" });
    expect((await paymentOf(scope, paid.paymentId))?.status).toBe("paid");
    expect(told).toEqual([changed(paid, "dispute_opened"), changed(paid, "dispute_won")]);
  });

  it("takes a dispute that is lost, once", async () => {
    const scope = await makeScope();
    const paid = await paidOrder(scope);
    await apply(scope, { kind: "dispute_created", paymentIntentId: paid.intent });
    const lost: LedgerEvent = {
      kind: "dispute_closed",
      paymentIntentId: paid.intent,
      outcome: "lost",
    };
    await apply(scope, lost);
    await apply(scope, lost);
    expect(await paymentOf(scope, paid.paymentId)).toMatchObject({
      status: "dispute_lost",
      refunded_cents: 4700,
    });
    expect(told).toEqual([changed(paid, "dispute_opened"), changed(paid, "dispute_lost")]);
    expect(feeRefunds).toEqual([paid.intent]);
  });
});

describe("an order event that cannot be placed", () => {
  type Case = { name: string; build: (scope: Scope) => Promise<LedgerEvent> };
  const cases: Case[] = [
    { name: "a payment", build: async (s) => session((await open(s)).reference) },
    {
      name: "a different amount",
      build: async (s) => session((await open(s)).reference, { amountCents: 4000 }),
    },
    {
      name: "an ended page",
      build: async (s) => ({ kind: "session_expired", reference: (await open(s)).reference }),
    },
    {
      name: "a refund",
      build: async (s) => ({
        kind: "charge_refunded",
        paymentIntentId: (await paidOrder(s)).intent,
        refundedCents: 1000,
      }),
    },
    {
      name: "a dispute",
      build: async (s) => ({
        kind: "dispute_created",
        paymentIntentId: (await paidOrder(s)).intent,
      }),
    },
    {
      name: "a dispute won",
      build: async (s) => {
        const { intent } = await paidOrder(s);
        await apply(s, { kind: "dispute_created", paymentIntentId: intent });
        told = [];
        return { kind: "dispute_closed", paymentIntentId: intent, outcome: "won" };
      },
    },
    {
      name: "a dispute lost",
      build: async (s) => ({
        kind: "dispute_closed",
        paymentIntentId: (await paidOrder(s)).intent,
        outcome: "lost",
      }),
    },
  ];

  for (const { name, build } of cases) {
    it(`${name}: no port, or a port that throws, changes nothing, and a retry completes`, async () => {
      const scope = await makeScope();
      const event = await build(scope);
      const id = eventId();
      const before = await ledgerRows(scope);

      const noPort = await failure(apply(scope, event, { id, port: false }));
      expect(noPort?.code).toBe("order_unplaced");
      expect(noPort?.message).toBe("order_unplaced");
      expect(await ledgerRows(scope)).toBe(before);

      failing = true;
      const thrown = await failure(apply(scope, event, { id }));
      expect(thrown?.code).toBe("order_unplaced");
      expect(thrown?.message).toBe("order_unplaced");
      expect(thrown?.cause).toBeUndefined();
      expect(await ledgerRows(scope)).toBe(before);
      expect(feeRefunds).toEqual([]);

      failing = false;
      expect(await apply(scope, event, { id })).toBe("processed");
      expect(told).toHaveLength(1);
    });
  }
});

describe("what staff do with an order's payment", () => {
  const refunding = () => ({
    sql: appSql,
    now: () => NOW,
    provider: {
      async refund() {
        return { refundId: `re_synth${newId().replaceAll("-", "").slice(-16)}` };
      },
      async getPayment(): Promise<never> {
        throw new Error("a new refund is never checked");
      },
    },
  });

  it("reads it, accepts a held one and refunds it in part and then whole", async () => {
    const scope = await makeScope();
    const held = await heldOrder(scope);
    const read = () =>
      inScope(scope, (tx) => readOrderPaymentsIn(tx, scope, [held.paymentId])).then((found) =>
        found.get(held.paymentId),
      );
    expect(await read()).toEqual({
      paymentId: held.paymentId,
      status: "review",
      takenCents: 4000,
      refundedCents: 0,
      refundableCents: 4000,
      pendingRefundCents: null,
      disputed: false,
      paidAt: NOW,
    });
    await inScope(scope, async (tx) => {
      expect((await lockOrderPaymentIn(tx, scope, held.paymentId))?.status).toBe("review");
      await settleReviewedOrderPaymentIn(tx, scope, held.paymentId);
    });
    expect(await read()).toMatchObject({ status: "paid", takenCents: 4000 });

    const committed: unknown[] = [];
    const refund = (amountCents?: number) =>
      refundOrderPayment(
        refunding(),
        scope,
        {
          paymentId: held.paymentId,
          requestedBy: newId(),
          ...(amountCents === undefined ? {} : { amountCents }),
        },
        async (_tx, done) => {
          committed.push([done.refundedCents, done.takenCents]);
        },
      );
    expect(await refund(1500)).toMatchObject({ status: "partly_refunded", refundedCents: 1500 });
    await expect(refund(2501)).rejects.toMatchObject({ code: "amount_too_large" });
    expect(await refund()).toMatchObject({ status: "refunded", refundedCents: 4000 });
    expect(committed).toEqual([
      [1500, 4000],
      [4000, 4000],
    ]);
    expect(await read()).toMatchObject({ refundedCents: 4000, refundableCents: 0 });
  });

  it("refunds a held order without accepting it", async () => {
    const scope = await makeScope();
    const held = await heldOrder(scope);
    expect(
      await refundOrderPayment(refunding(), scope, {
        paymentId: held.paymentId,
        requestedBy: newId(),
      }),
    ).toMatchObject({ status: "refunded", amountCents: 4000 });
  });

  it("keeps orders and memberships apart, and another community out", async () => {
    const scope = await makeScope();
    const order = await heldOrder(scope);
    const member = await openMembership(scope);
    await apply(scope, session(member.reference, { amountCents: 4000 }));
    const other = await makeScope();

    const ids = [order.paymentId, member.paymentId];
    expect([...(await inScope(scope, (tx) => readOrderPaymentsIn(tx, scope, ids))).keys()]).toEqual(
      [order.paymentId],
    );
    expect([
      ...(await inScope(scope, (tx) => readMembershipPaymentsIn(tx, scope, ids))).keys(),
    ]).toEqual([member.paymentId]);
    expect((await inScope(other, (tx) => readOrderPaymentsIn(tx, other, ids))).size).toBe(0);
    await inScope(scope, async (tx) => {
      expect(await lockOrderPaymentIn(tx, scope, member.paymentId)).toBeUndefined();
      expect(await lockMembershipPaymentIn(tx, scope, order.paymentId)).toBeUndefined();
      await settleReviewedOrderPaymentIn(tx, scope, member.paymentId);
      await settleReviewedMembershipPaymentIn(tx, scope, order.paymentId);
    });
    expect((await payments(scope)).map((p) => p.status)).toEqual(["review", "review"]);
    for (const [refund, id] of [
      [refundOrderPayment, member.paymentId],
      [refundMembershipPayment, order.paymentId],
    ] as const) {
      await expect(
        refund(refunding(), scope, { paymentId: id, requestedBy: newId() }),
      ).rejects.toMatchObject({ code: "not_found" });
    }
  });
});

describe("an order in the rest of Giving", () => {
  it("is in no donation list, export, campaign total, finance figure or donor history", async () => {
    const scope = await makeScope();
    const gift = await openGift(scope);
    await apply(scope, session(gift.reference, { amountCents: 2000 }));
    const paid = await paidOrder(scope);
    await heldOrder(scope);

    const donations = createDonationsRepository({
      sql: appSql,
      now: () => NOW,
      sealer,
      provider: {
        async refund() {
          throw new Error("never called");
        },
        async cancelRecurring() {
          throw new Error("never called");
        },
        async getPayment(): Promise<never> {
          throw new Error("never called");
        },
      },
      receipts: {
        async resend() {
          throw new Error("never called");
        },
      },
    });
    const list = await donations.list(scope, {});
    expect(list.total).toBe(1);
    expect(list.donations.map((d) => d.amountCents)).toEqual([2000]);
    const exported = await donations.exportCsv(scope, {});
    expect(exported.rows).toBe(1);
    expect(exported.csv).not.toContain(paid.reference);

    // A staff route given the payment's id, or the order's, finds nothing.
    for (const id of [paid.paymentId, paid.orderId]) {
      const notFound = { code: "not_found" };
      await expect(donations.get(scope, id)).rejects.toMatchObject(notFound);
      await expect(
        donations.refund(scope, { donationId: id, amountCents: 100, requestedBy: newId() }),
      ).rejects.toMatchObject(notFound);
      await expect(donations.resendReceipt(scope, id)).rejects.toMatchObject(notFound);
      expect(await donations.remove(scope, [id], newId(), {}, { includePaid: true })).toEqual({
        deleted: 0,
      });
      expect(await donations.needsFreshToDelete(scope, [id])).toBe(false);
    }

    const finance = createFinanceRepository({ sql: appSql, sealer });
    const read = await finance.read(scope);
    expect(read.totals).toMatchObject({ grossCents: 2000, netCents: 2000, gifts: 1 });
    expect(read.campaigns.reduce((n, c) => n + c.raisedCents, 0)).toBe(2000);
    expect(read.receipts.recent).toHaveLength(1);
    expect(await finance.week(scope, new Date(NOW.getTime() + 1000), "Australia/Sydney")).toEqual({
      thisWeekCents: 2000,
      lastWeekCents: 0,
    });

    const campaigns = createCampaignRepository({ sql: appSql, now: () => NOW });
    const listed = await withRequest({ requestId: REQUEST_ID }, () => campaigns.list(scope, {}));
    expect(JSON.stringify(listed)).toContain("2000");
    expect(JSON.stringify(listed)).not.toContain("6700");
    const publicRows = await inScope(scope, (tx) => readPublicCampaignsIn(tx, scope, { now: NOW }));
    expect(JSON.stringify(publicRows)).not.toContain("6700");

    const history = await inScope(scope, (tx) =>
      readDonorHistoryIn(tx, scope, {
        emailBidx: new Uint8Array(32).fill(7),
        personId: null,
        timeZone: "Australia/Sydney",
        now: NOW,
        limit: 10,
      }),
    );
    expect(history.gifts).toHaveLength(1);
  });
});
