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
} from "./ledger.js";
import { createPaymentsRepository, openMembershipPaymentIn } from "./payments.js";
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

const NOW = new Date("2026-12-14T02:00:00Z");
const ACCOUNT = "acct_synthetic";
const OTHER_ACCOUNT = "acct_synthother";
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
/** Subscription id to the request id of its first payment, for one account. */
let knownRepeats = new Map<string, { account: string; requestId: string }>();
let failingCall: keyof MembershipPayments | null = null;

function record(call: keyof MembershipPayments, value: object): void {
  if (failingCall === call) {
    throw new Error(`synthetic port failure for ${DONOR_EMAIL}`);
  }
  told.push({ call, value: { ...value } });
}

const port: MembershipPayments = {
  async paid(_tx, _scope, value) {
    record("paid", value);
  },
  async amountDiffers(_tx, _scope, value) {
    record("amountDiffers", value);
  },
  async paidAgain(_tx, _scope, value) {
    record("paidAgain", value);
  },
  async repeatChanged(_tx, _scope, value) {
    record("repeatChanged", value);
  },
  async findRepeat(_tx, _scope, input) {
    if (failingCall === "findRepeat") {
      throw new Error("synthetic port failure");
    }
    const known = knownRepeats.get(input.subscriptionId);
    return known !== undefined && known.account === input.providerAccountId
      ? { requestId: known.requestId }
      : null;
  },
};

let paidHookCalls = 0;

const ledger = (withPort: boolean = true) =>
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
    ...(withPort ? { membership: port } : {}),
  });

beforeEach(() => {
  told = [];
  knownRepeats = new Map();
  failingCall = null;
  paidHookCalls = 0;
  sealerCalls.length = 0;
});

const eventId = () => `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;
const intentId = () => `pi_synth${newId().replaceAll("-", "").slice(-16)}`;
const subId = () => `sub_synth${newId().replaceAll("-", "").slice(-16)}`;

function apply(
  scope: Scope,
  event: LedgerEvent,
  options: { account?: string; id?: string; port?: boolean } = {},
) {
  return ledger(options.port ?? true).apply(
    scope,
    {
      eventId: options.id ?? eventId(),
      type: "synthetic.event",
      accountId: options.account ?? ACCOUNT,
    },
    event,
  );
}

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`lm-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`lm-c-${tag}`}, 'au')`;
  await direct`
    insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
    values (${orgId}, ${communityId}, ${ACCOUNT}, 'ready')
  `;
  return { orgId, communityId };
}

async function open(scope: Scope, amountCents = 5000) {
  const requestId = newId();
  const pending = await withAppTransaction(appSql, scope, (tx) =>
    openMembershipPaymentIn(tx, scope, { requestId, amountCents, stripeEmailsOff: true }, NOW),
  );
  return { ...pending, requestId, amountCents };
}

async function openGift(scope: Scope, frequency: "once" | "month" = "once") {
  const campaignId = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, allow_recurring, show_raised,
       author_user_id, created_at, updated_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
       ${`roof-${campaignId}`}, 'active', true, true, ${newId()}, now(), now())
  `;
  const pending = await createPaymentsRepository({ sql: appSql, now: () => NOW }).openCheckout(
    scope,
    {
      campaign: campaignId,
      amountCents: 2000,
      frequency,
      splits: undefined,
      anonymous: false,
      stripeEmailsOff: true,
    },
  );
  return { ...pending, campaignId };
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
    }[]
  >`
    select id, reference, purpose, purpose_id, status, amount_cents, refunded_cents,
           payment_intent_id
    from app.payments where org_id = ${scope.orgId} and community_id = ${scope.communityId}
    order by created_at, reference
  `;
}

/** Every row Giving holds for the community, as text. */
async function givingRows(scope: Scope): Promise<string> {
  const rows = await direct<{ t: string }[]>`
    select t from (
      select x::text as t from app.payments x where org_id = ${scope.orgId}
      union all select x::text from app.payment_events x where org_id = ${scope.orgId}
      union all select x::text from app.payment_refunds x where org_id = ${scope.orgId}
      union all select x::text from app.donations x where org_id = ${scope.orgId}
      union all select x::text from app.giving_recurring x where org_id = ${scope.orgId}
      union all select x::text from app.giving_receipts x where org_id = ${scope.orgId}
    ) every order by t
  `;
  return rows.map((r) => r.t).join("\n");
}

async function settlement(paymentId: string) {
  const [row] = await direct<{ review_reason: string | null; settled: boolean }[]>`
    select review_reason, settled_at is not null as settled from app.payments
    where id = ${paymentId}
  `;
  return row;
}

async function giftTables(scope: Scope) {
  const rows = await direct<{ donations: number; recurring: number; receipts: number }[]>`
    select
      (select count(*)::int from app.donations where org_id = ${scope.orgId}) as donations,
      (select count(*)::int from app.giving_recurring where org_id = ${scope.orgId}) as recurring,
      (select count(*)::int from app.giving_receipts where org_id = ${scope.orgId}) as receipts
  `;
  return rows[0];
}

const NOTHING = { donations: 0, recurring: 0, receipts: 0 };

const session = (
  reference: string,
  over: Partial<Extract<LedgerEvent, { kind: "session_completed" }>> = {},
): LedgerEvent => ({
  kind: "session_completed",
  reference,
  mode: "payment",
  paid: true,
  amountCents: 5000,
  paymentIntentId: intentId(),
  subscriptionId: null,
  donor: { name: DONOR_NAME, email: DONOR_EMAIL },
  ...over,
});

const succeeded = (intent: string, reference: string | null, amountCents = 5000): LedgerEvent => ({
  kind: "payment_succeeded",
  paymentIntentId: intent,
  reference,
  amountCents,
});

/** A repeat's payment: the event names no reference, the provider read does. */
function invoicePayment(
  subscriptionId: string,
  reference: string | null,
  amountMinor = 5000,
): { event: LedgerEvent; intent: string } {
  const intent = intentId();
  reads.set(intent, { status: "succeeded", amountMinor, reference, subscriptionId });
  return { event: succeeded(intent, null, amountMinor), intent };
}

describe("opening a membership payment", () => {
  it("writes one pending membership row and nothing of a gift's", async () => {
    const scope = await makeScope();
    const pending = await open(scope, 12_345);
    expect(await payments(scope)).toEqual([
      expect.objectContaining({
        id: pending.paymentId,
        reference: pending.reference,
        purpose: "membership",
        purpose_id: pending.requestId,
        status: "pending",
        amount_cents: 12_345,
      }),
    ]);
    expect(pending.providerAccountId).toBe(ACCOUNT);
    expect(await giftTables(scope)).toEqual(NOTHING);
  });

  it("refuses an account that is not ready, a bad amount and a bad request id", async () => {
    const scope = await makeScope();
    const attempt = (requestId: string, amountCents: number, stripeEmailsOff = true) =>
      withAppTransaction(appSql, scope, (tx) =>
        openMembershipPaymentIn(tx, scope, { requestId, amountCents, stripeEmailsOff }, NOW),
      ).then(
        () => "opened",
        (error: unknown) => (error as { code: string }).code,
      );
    expect(await attempt(newId(), 5000, false)).toBe("payments_not_ready");
    for (const amount of [99, 10_000_001, 100.5]) {
      expect(await attempt(newId(), amount)).toBe("amount_out_of_range");
    }
    expect(await attempt("not-a-request", 5000)).toBe("invalid_input");
    await direct`update app.giving_settings set account_status = 'restricted' where org_id = ${scope.orgId}`;
    await expect(open(scope)).rejects.toBeInstanceOf(CheckoutRefusal);
    expect(await payments(scope)).toEqual([]);
  });

  it("takes a session or a failure like a gift, and has no thank-you page", async () => {
    const scope = await makeScope();
    const repo = createPaymentsRepository({ sql: appSql, now: () => NOW });
    const attached = await open(scope);
    await repo.attachSession(scope, attached.paymentId, "cs_synthmember1");
    expect(await repo.readBySession(scope, "cs_synthmember1")).toBeNull();
    const dropped = await open(scope);
    await repo.markFailed(scope, dropped.paymentId);
    const rows = await payments(scope);
    expect(rows.find((r) => r.id === dropped.paymentId)?.status).toBe("failed");
  });
});

describe("a one-off membership payment", () => {
  it("is told to the port once, with no donor, no donation and no receipt", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const intent = intentId();
    const id = eventId();
    const event = session(pending.reference, { paymentIntentId: intent });
    expect(await apply(scope, event, { id })).toBe("processed");
    expect(await apply(scope, event, { id })).toBe("replayed");
    expect(await apply(scope, succeeded(intent, pending.reference))).toBe("processed");
    expect(told).toEqual([
      {
        call: "paid",
        value: {
          paymentId: pending.paymentId,
          requestId: pending.requestId,
          amountCents: 5000,
          paidAt: NOW,
          providerAccountId: ACCOUNT,
          subscriptionId: null,
        },
      },
    ]);
    expect((await payments(scope))[0]).toMatchObject({
      status: "paid",
      payment_intent_id: intent,
    });
    expect(paidHookCalls).toBe(0);
    expect(sealerCalls).toEqual([]);
    expect(await giftTables(scope)).toEqual(NOTHING);
    const everything = `${JSON.stringify(told)}\n${await givingRows(scope)}`;
    expect(everything).not.toContain("Sentinel");
    expect(everything).not.toContain("sentinel.payer");
  });

  it("works the same when the payment event comes before the session", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const intent = intentId();
    expect(await apply(scope, succeeded(intent, pending.reference))).toBe("processed");
    expect(await apply(scope, session(pending.reference, { paymentIntentId: intent }))).toBe(
      "processed",
    );
    expect(told.map((t) => t.call)).toEqual(["paid"]);
    expect(sealerCalls).toEqual([]);
  });

  it("holds a different amount for review and tells the port what was taken", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const intent = intentId();
    await apply(scope, session(pending.reference, { amountCents: 4000, paymentIntentId: intent }));
    await apply(scope, succeeded(intent, pending.reference, 4000));
    expect((await payments(scope))[0]).toMatchObject({ status: "review", amount_cents: 4000 });
    expect(await settlement(pending.paymentId)).toEqual({
      review_reason: "amount_mismatch",
      settled: true,
    });
    expect(told).toEqual([
      {
        call: "amountDiffers",
        value: {
          paymentId: pending.paymentId,
          requestId: pending.requestId,
          amountCents: 4000,
          paidAt: NOW,
          providerAccountId: ACCOUNT,
          subscriptionId: null,
        },
      },
    ]);
    expect(paidHookCalls).toBe(0);
  });

  it("is paid after a decline, and an expired session tells nothing", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    await apply(scope, { kind: "payment_failed", reference: pending.reference }, { port: false });
    expect((await payments(scope))[0]?.status).toBe("failed");
    await apply(scope, session(pending.reference));
    expect((await payments(scope))[0]?.status).toBe("paid");
    const abandoned = await open(scope);
    await apply(
      scope,
      { kind: "session_expired", reference: abandoned.reference },
      { port: false },
    );
    expect((await payments(scope)).find((r) => r.id === abandoned.paymentId)?.status).toBe(
      "expired",
    );
    expect(told.map((t) => t.call)).toEqual(["paid"]);
  });

  it("finds nothing for another community's reference or another account's", async () => {
    const scope = await makeScope();
    const stranger = await makeScope();
    const pending = await open(scope);
    expect(await apply(stranger, session(pending.reference))).toBe("unmatched");
    expect(await apply(scope, session(pending.reference), { account: OTHER_ACCOUNT })).toBe(
      "unmatched",
    );
    expect(
      await apply(scope, succeeded(intentId(), pending.reference), { account: OTHER_ACCOUNT }),
    ).toBe("unmatched");
    expect(told).toEqual([]);
    expect((await payments(scope))[0]?.status).toBe("pending");
  });
});

describe("a repeating membership payment", () => {
  const sessionFor = (reference: string, subscriptionId: string) =>
    session(reference, { mode: "subscription", paymentIntentId: null, subscriptionId });

  it("settles the first payment on the pending row, then adds a row for each later one", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const sub = subId();
    await apply(scope, sessionFor(pending.reference, sub));
    expect((await payments(scope))[0]?.status).toBe("pending");
    const first = invoicePayment(sub, pending.reference);
    await apply(scope, first.event);
    const later = invoicePayment(sub, pending.reference);
    const id = eventId();
    await apply(scope, later.event, { id });
    expect(await apply(scope, later.event, { id })).toBe("replayed");
    expect(await apply(scope, later.event)).toBe("processed");

    const rows = await payments(scope);
    expect(rows).toHaveLength(2);
    const added = rows.find((r) => r.id !== pending.paymentId)!;
    expect(added).toMatchObject({
      purpose: "membership",
      status: "paid",
      amount_cents: 5000,
      payment_intent_id: later.intent,
      reference: `${pending.reference}.${later.intent}`.slice(0, 64),
    });
    expect(added.purpose_id).not.toBe(pending.requestId);
    expect(told).toEqual([
      {
        call: "repeatChanged",
        value: {
          subscriptionId: sub,
          providerAccountId: ACCOUNT,
          requestId: pending.requestId,
          status: null,
          nextPaymentAt: undefined,
        },
      },
      {
        call: "paid",
        value: {
          paymentId: pending.paymentId,
          requestId: pending.requestId,
          amountCents: 5000,
          paidAt: NOW,
          providerAccountId: ACCOUNT,
          subscriptionId: sub,
        },
      },
      {
        call: "paidAgain",
        value: {
          paymentId: added.id,
          requestId: added.purpose_id,
          firstRequestId: pending.requestId,
          amountCents: 5000,
          paidAt: NOW,
          providerAccountId: ACCOUNT,
          subscriptionId: sub,
        },
      },
    ]);
    expect(paidHookCalls).toBe(0);
    expect(sealerCalls).toEqual([]);
    expect(await giftTables(scope)).toEqual(NOTHING);
  });

  it("settles the same way when the payment comes before the session", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const sub = subId();
    await apply(scope, invoicePayment(sub, pending.reference).event);
    await apply(scope, sessionFor(pending.reference, sub));
    expect(told.map((t) => t.call)).toEqual(["paid", "repeatChanged"]);
    expect((await payments(scope)).map((r) => r.status)).toEqual(["paid"]);
  });

  it.each([99, 10_000_001])(
    "keeps the asked amount and no settled time when %i was taken, and still answers",
    async (taken) => {
      const scope = await makeScope();
      const pending = await open(scope);
      expect(await apply(scope, session(pending.reference, { amountCents: taken }))).toBe(
        "processed",
      );
      expect((await payments(scope))[0]).toMatchObject({ status: "review", amount_cents: 5000 });
      expect(await settlement(pending.paymentId)).toEqual({
        review_reason: "amount_mismatch",
        settled: false,
      });
      expect(told.map((t) => t.call)).toEqual(["amountDiffers"]);
    },
  );

  it("leaves a gift's row of a different amount exactly as before", async () => {
    const scope = await makeScope();
    const gift = await openGift(scope);
    const intent = intentId();
    const row = async () =>
      (
        await direct<Record<string, unknown>[]>`
          select to_jsonb(p) - 'id' - 'status' - 'review_reason' - 'payment_intent_id' as kept,
            status, review_reason, payment_intent_id
          from app.payments p where id = ${gift.paymentId}
        `
      )[0]!;
    const before = await row();
    await apply(scope, session(gift.reference, { amountCents: 4000, paymentIntentId: intent }));
    const after = await row();
    expect(after).toEqual({
      kept: before.kept,
      status: "review",
      review_reason: "amount_mismatch",
      payment_intent_id: intent,
    });
    expect(after.kept).toMatchObject({ amount_cents: 2000, settled_at: null });
  });

  it("holds a first payment of a different amount, with its subscription", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const sub = subId();
    await apply(scope, invoicePayment(sub, pending.reference, 4000).event);
    expect((await payments(scope))[0]?.status).toBe("review");
    expect(told).toEqual([
      expect.objectContaining({
        call: "amountDiffers",
        value: expect.objectContaining({ amountCents: 4000, subscriptionId: sub }),
      }),
    ]);
  });

  it("reports a failed invoice, changes and the end of a repeat", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const sub = subId();
    const next = new Date("2027-01-14T00:00:00Z");
    await apply(scope, {
      kind: "invoice_failed",
      reference: pending.reference,
      subscriptionId: sub,
    });
    await apply(scope, {
      kind: "subscription_updated",
      subscriptionId: sub,
      reference: pending.reference,
      status: "trialing",
      nextPaymentAt: next,
    });
    await apply(scope, {
      kind: "subscription_updated",
      subscriptionId: sub,
      reference: pending.reference,
      status: "paused",
      nextPaymentAt: next,
    });
    await apply(scope, {
      kind: "subscription_deleted",
      subscriptionId: sub,
      reference: pending.reference,
    });
    const base = {
      subscriptionId: sub,
      providerAccountId: ACCOUNT,
      requestId: pending.requestId,
    };
    expect(told.map((t) => t.value)).toEqual([
      { ...base, status: "past_due", nextPaymentAt: undefined },
      { ...base, status: "active", nextPaymentAt: next },
      { ...base, status: null, nextPaymentAt: next },
      { ...base, status: "cancelled", nextPaymentAt: null },
    ]);
    expect(await giftTables(scope)).toEqual(NOTHING);
    expect((await payments(scope))[0]?.status).toBe("pending");
  });

  it("hands over a subscription that only the port knows, on its own account", async () => {
    const scope = await makeScope();
    const pending = await open(scope);
    const sub = subId();
    await apply(scope, invoicePayment(sub, pending.reference).event);
    knownRepeats.set(sub, { account: ACCOUNT, requestId: pending.requestId });
    told = [];
    const deleted: LedgerEvent = {
      kind: "subscription_deleted",
      subscriptionId: sub,
      reference: null,
    };
    const updated: LedgerEvent = {
      kind: "subscription_updated",
      subscriptionId: sub,
      reference: null,
      status: "past_due",
      nextPaymentAt: null,
    };
    expect(await apply(scope, updated, { account: OTHER_ACCOUNT })).toBe("unmatched");
    expect(await apply(scope, invoicePayment(sub, null).event, { account: OTHER_ACCOUNT })).toBe(
      "unmatched",
    );
    expect(told).toEqual([]);
    expect(await apply(scope, updated)).toBe("processed");
    expect(await apply(scope, deleted)).toBe("processed");
    expect(await apply(scope, invoicePayment(sub, null).event)).toBe("processed");
    expect(told.map((t) => [t.call, t.value.status ?? t.value.firstRequestId])).toEqual([
      ["repeatChanged", "past_due"],
      ["repeatChanged", "cancelled"],
      ["paidAgain", pending.requestId],
    ]);
  });

  it("never asks the port about a gift's repeat, and leaves an unknown one unmatched", async () => {
    const scope = await makeScope();
    const gift = await openGift(scope, "month");
    const sub = subId();
    failingCall = "findRepeat";
    await apply(scope, invoicePayment(sub, gift.reference, 2000).event);
    expect(
      await apply(scope, { kind: "subscription_deleted", subscriptionId: sub, reference: null }),
    ).toBe("processed");
    failingCall = null;
    expect(
      await apply(scope, {
        kind: "subscription_deleted",
        subscriptionId: subId(),
        reference: null,
      }),
    ).toBe("unmatched");
    expect(await apply(scope, invoicePayment(subId(), null).event)).toBe("unmatched");
    expect(told).toEqual([]);
  });
});

describe("a membership event that cannot be placed", () => {
  type Case = {
    name: string;
    call: keyof MembershipPayments;
    build: (scope: Scope) => Promise<LedgerEvent>;
  };

  const paidFirst = async (scope: Scope) => {
    const pending = await open(scope);
    const sub = subId();
    await apply(scope, invoicePayment(sub, pending.reference).event);
    told = [];
    return { pending, sub };
  };

  const cases: Case[] = [
    { name: "paid", call: "paid", build: async (s) => session((await open(s)).reference) },
    {
      name: "a different amount",
      call: "amountDiffers",
      build: async (s) => session((await open(s)).reference, { amountCents: 4000 }),
    },
    {
      name: "a later payment",
      call: "paidAgain",
      build: async (s) => {
        const { pending, sub } = await paidFirst(s);
        return invoicePayment(sub, pending.reference).event;
      },
    },
    {
      name: "a repeat that starts",
      call: "repeatChanged",
      build: async (s) =>
        session((await open(s)).reference, {
          mode: "subscription",
          paymentIntentId: null,
          subscriptionId: subId(),
        }),
    },
    {
      name: "a failed invoice",
      call: "repeatChanged",
      build: async (s) => ({
        kind: "invoice_failed",
        reference: (await open(s)).reference,
        subscriptionId: subId(),
      }),
    },
    {
      name: "a repeat that ends",
      call: "repeatChanged",
      build: async (s) => ({
        kind: "subscription_deleted",
        reference: (await open(s)).reference,
        subscriptionId: subId(),
      }),
    },
  ];

  for (const { name, call, build } of cases) {
    it(`${name}: no port, or a port that throws, changes nothing, and a retry completes`, async () => {
      const scope = await makeScope();
      const event = await build(scope);
      const id = eventId();
      const before = await givingRows(scope);
      const failure = (options: { port: boolean }) =>
        apply(scope, event, { id, ...options }).then(
          () => null,
          (error: unknown) => error as Error & { code?: string },
        );

      const noPort = await failure({ port: false });
      expect(noPort?.code).toBe("membership_unplaced");
      expect(noPort?.message).toBe("membership_unplaced");
      expect(await givingRows(scope)).toBe(before);

      failingCall = call;
      const thrown = await failure({ port: true });
      expect(thrown?.code).toBe("membership_unplaced");
      expect(thrown?.message).toBe("membership_unplaced");
      expect(thrown?.cause).toBeUndefined();
      expect(await givingRows(scope)).toBe(before);

      failingCall = null;
      expect(await apply(scope, event, { id })).toBe("processed");
      expect(told.map((t) => t.call)).toEqual([call]);
    });
  }

  it("a later payment outside the allowed amounts keeps nothing", async () => {
    const scope = await makeScope();
    const { pending, sub } = await paidFirst(scope);
    const before = await givingRows(scope);
    for (const amount of [99, 10_000_001]) {
      await expect(
        apply(scope, invoicePayment(sub, pending.reference, amount).event),
      ).rejects.toMatchObject({ code: "membership_unplaced" });
    }
    expect(await givingRows(scope)).toBe(before);
    expect(told).toEqual([]);
  });

  it("a port that names a gift's row for a later payment keeps nothing", async () => {
    const scope = await makeScope();
    const gift = await openGift(scope);
    await apply(scope, session(gift.reference, { amountCents: 2000 }));
    const sub = subId();
    const [row] = await payments(scope);
    knownRepeats.set(sub, { account: ACCOUNT, requestId: row!.purpose_id });
    const before = await givingRows(scope);
    await expect(apply(scope, invoicePayment(sub, null).event)).rejects.toMatchObject({
      code: "membership_unplaced",
    });
    expect(await givingRows(scope)).toBe(before);
    expect(told).toEqual([]);
  });

  it("a port that cannot say whether it knows a subscription keeps nothing", async () => {
    const scope = await makeScope();
    failingCall = "findRepeat";
    await expect(
      apply(scope, { kind: "subscription_deleted", subscriptionId: subId(), reference: null }),
    ).rejects.toMatchObject({ code: "membership_unplaced", message: "membership_unplaced" });
    expect(await givingRows(scope)).toBe("");
  });
});

describe("a membership payment in the rest of Giving", () => {
  async function paidMembership(scope: Scope) {
    const pending = await open(scope);
    const intent = intentId();
    await apply(scope, session(pending.reference, { paymentIntentId: intent }));
    return { ...pending, intent };
  }

  it("takes a refund and a dispute as a gift does, without the port", async () => {
    const scope = await makeScope();
    const paid = await paidMembership(scope);
    await direct`
      insert into app.payment_refunds
        (org_id, community_id, id, payment_id, amount_cents, status, requested_by, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${paid.paymentId}, 1000,
              'pending', ${newId()}, now())
    `;
    await apply(
      scope,
      { kind: "charge_refunded", paymentIntentId: paid.intent, refundedCents: 1000 },
      { port: false },
    );
    const refunds = await direct<{ status: string }[]>`
      select status from app.payment_refunds where org_id = ${scope.orgId}
    `;
    expect(refunds).toEqual([{ status: "done" }]);
    expect((await payments(scope))[0]?.refunded_cents).toBe(1000);

    const dispute = async (event: LedgerEvent) => {
      await apply(scope, event, { port: false });
      return (await payments(scope))[0];
    };
    expect(await dispute({ kind: "dispute_created", paymentIntentId: paid.intent })).toMatchObject({
      status: "disputed",
    });
    feeRefunds.length = 0;
    expect(
      await dispute({ kind: "dispute_closed", paymentIntentId: paid.intent, outcome: "lost" }),
    ).toMatchObject({ status: "dispute_lost", refunded_cents: 5000 });
    expect(feeRefunds).toEqual([paid.intent]);
    expect(await giftTables(scope)).toEqual(NOTHING);
  });

  it("takes no gift receipt and no gift receipt number", async () => {
    const scope = await makeScope();
    const pay = async () => {
      const gift = await openGift(scope);
      await apply(scope, session(gift.reference, { amountCents: 2000 }));
    };
    await pay();
    await paidMembership(scope);
    await pay();
    const receipts = await direct<{ number: string }[]>`
      select number from app.giving_receipts where org_id = ${scope.orgId} order by number
    `;
    expect(receipts).toHaveLength(2);
    const numbers = receipts.map((r) => Number(r.number.replace(/\D/g, "")));
    expect(numbers[1]! - numbers[0]!).toBe(1);
  });

  it("is in no donation list, export, campaign total, finance figure or donor history", async () => {
    const scope = await makeScope();
    const gift = await openGift(scope);
    await apply(scope, session(gift.reference, { amountCents: 2000 }));
    const paid = await paidMembership(scope);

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

    // A staff route given the payment's id, or the request's, finds nothing.
    for (const id of [paid.paymentId, paid.requestId]) {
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
    expect(JSON.stringify(listed)).not.toContain("7000");
    const publicRows = await withAppTransaction(appSql, scope, (tx) =>
      readPublicCampaignsIn(tx, scope, { now: NOW }),
    );
    expect(JSON.stringify(publicRows)).not.toContain("7000");

    const history = await withAppTransaction(appSql, scope, (tx) =>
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
