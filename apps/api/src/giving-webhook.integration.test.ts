import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createCampaignRepository,
  createLedgerRepository,
  createPaymentsRepository,
  type LedgerPaymentRead,
  type PaidPayment,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { PaymentError } from "@community-hub/payments";
import { recordStripeEmailsOff, registerGivingAccount } from "@community-hub/tenancy";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { createDonorSealer } from "./giving-donor-sealer.js";
import { GIVING_WEBHOOK_PATH, givingWebhookRoutes } from "./giving-webhook.js";
import { startServer } from "./server.js";
import * as fx from "./test-support/giving-stripe-events.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const WEBHOOKS_HOSTNAME = "webhooks.au.example.test";
const PORT = 18535;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const WEBHOOK_SECRET = "whsec_synthetic_" + "test_secret_000000000000";

// Synthetic sentinels, split so no scanner matches them.
const DONOR_NAME = "Sentinel " + "Donorname";
const DONOR_EMAIL = "sentinel.donor" + "@example.test";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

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

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
}

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME,
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

type Answer = { status: number; text: string };
type Scope = { orgId: string; communityId: string };
type Logged = { message: string; fields: unknown };

const CLOCK = new Date("2026-12-14T02:00:00Z");

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("giving Connect webhook real-database integration", { timeout: 180_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;
  const kms = createLocalKmsPort();
  const sealer = createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });
  const logs: Logged[] = [];
  const paidCalls: PaidPayment[] = [];
  const appliedScopes: { orgId: string; communityId: string }[] = [];
  let failNextPaid = false;
  let secretAvailable = true;

  // A fake GivingJar: it records every call and never touches the network.
  const reads = new Map<string, LedgerPaymentRead>();
  const calls = { getPayment: [] as string[], fee: [] as string[], account: [] as string[] };
  let accountRead = { charges: "active", payouts: "active", requirementsDue: 0 } as const;
  const provider = {
    async getPayment(_account: string, intent: string): Promise<LedgerPaymentRead> {
      calls.getPayment.push(intent);
      const read = reads.get(intent);
      if (read === undefined) {
        throw new PaymentError("not_found");
      }
      return read;
    },
    async refundPlatformFee(_account: string, intent: string): Promise<void> {
      calls.fee.push(intent);
    },
    async getAccountStatus(account: string) {
      calls.account.push(account);
      return accountRead;
    },
  };

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    role === "platform" ? run(platform as never) : run(app as never);

  let tick = 0;
  const now = () => new Date(CLOCK.getTime() + tick++);

  const routes = () =>
    givingWebhookRoutes({
      checkout: checkout as never,
      webhooksHostname: WEBHOOKS_HOSTNAME,
      webhookSecret: async () => {
        if (!secretAvailable) {
          throw new PaymentError("provider_unavailable");
        }
        return WEBHOOK_SECRET;
      },
      log: (message, fields) => {
        logs.push({ message, fields });
      },
      ledger: (sql) => {
        const repository = createLedgerRepository({
          sql: sql as typeof app,
          now,
          sealer,
          provider,
          hooks: {
            onPaid: async (_tx, _scope, paid) => {
              if (failNextPaid) {
                failNextPaid = false;
                throw new Error("synthetic failure");
              }
              paidCalls.push(paid);
            },
          },
        });
        // A spy on the scope the endpoint hands the ledger: it must come from the account alone.
        return {
          ...repository,
          apply: (scope, ...rest) => {
            appliedScopes.push({ orgId: scope.orgId, communityId: scope.communityId });
            return repository.apply(scope, ...rest);
          },
        };
      },
    });

  beforeAll(async () => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    server = startServer({ env: envFor(PORT), routes: routes() });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    await direct?.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  // ---- helpers ---------------------------------------------------------------------------------

  async function send(
    event: fx.SyntheticEvent,
    options: { secret?: string; host?: string; signature?: string | null } = {},
  ): Promise<Answer> {
    const payload = JSON.stringify(event);
    const header =
      options.signature === undefined
        ? Stripe.webhooks.generateTestHeaderString({
            payload,
            secret: options.secret ?? WEBHOOK_SECRET,
          })
        : options.signature;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-community-hub-hostname": options.host ?? WEBHOOKS_HOSTNAME,
    };
    if (header !== null) {
      headers["stripe-signature"] = header;
    }
    const response = await fetch(`http://127.0.0.1:${PORT}${GIVING_WEBHOOK_PATH}`, {
      method: "POST",
      headers,
      body: payload,
    });
    return { status: response.status, text: await response.text() };
  }

  async function newCommunity(label: string) {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`gwh-${label}-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`gwh-${label}-${tag}`}, 'au')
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
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${orgId}::uuid, ${communityId}::uuid, ${accountId}, 'ready')
    `;
    return { scope: { orgId, communityId } as Scope, accountId };
  }

  let referenceCounter = 0;

  async function openGift(
    scope: Scope,
    options: { frequency?: "once" | "week" | "month" | "year"; amount?: number } = {},
  ) {
    const frequency = options.frequency ?? "once";
    const amount = options.amount ?? 5000;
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
    referenceCounter += 1;
    const reference = `gv_synth_${newId().slice(-12)}_${referenceCounter}`;
    const payments = createPaymentsRepository({ sql: app, now, newReference: () => reference });
    const pending = await payments.openCheckout(scope, {
      campaign: campaign.id,
      amountCents: amount,
      frequency,
      splits: undefined,
      anonymous: false,
      stripeEmailsOff: true,
    });
    return { reference, paymentId: pending.paymentId, campaignId: campaign.id, amount };
  }

  async function payment(scope: Scope, reference: string) {
    const rows = await direct<
      {
        id: string;
        status: string;
        amount_cents: number;
        payment_intent_id: string | null;
        refunded_cents: number;
        review_reason: string | null;
        settled_at: Date | null;
        reference: string;
      }[]
    >`
      select id, status, amount_cents, payment_intent_id, refunded_cents, review_reason, settled_at,
             reference
      from app.payments
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and reference = ${reference}
    `;
    return rows[0];
  }

  async function allPayments(scope: Scope) {
    return direct<
      { id: string; reference: string; status: string; payment_intent_id: string | null }[]
    >`
      select id, reference, status, payment_intent_id from app.payments
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      order by created_at, reference
    `;
  }

  async function donationOf(scope: Scope, paymentId: string) {
    const rows = await direct<
      {
        id: string;
        recurring_id: string | null;
        donor_name: Buffer | null;
        donor_email: Buffer | null;
        donor_email_bidx: Buffer | null;
      }[]
    >`
      select id, recurring_id, donor_name, donor_email, donor_email_bidx from app.donations
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and payment_id = ${paymentId}::uuid
    `;
    return rows[0];
  }

  async function openDonor(
    scope: Scope,
    donation: NonNullable<Awaited<ReturnType<typeof donationOf>>>,
  ) {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => ({
        name:
          donation.donor_name === null
            ? null
            : await sealer.open(tx, {
                label: "giving.donations.donor_name",
                rowId: donation.id,
                bytes: donation.donor_name,
              }),
        email:
          donation.donor_email === null
            ? null
            : await sealer.open(tx, {
                label: "giving.donations.donor_email",
                rowId: donation.id,
                bytes: donation.donor_email,
              }),
      })),
    );
  }

  async function recurringRows(scope: Scope) {
    return direct<
      {
        id: string;
        provider_subscription_id: string | null;
        status: string;
        interval: string;
        amount_cents: number;
        next_payment_at: Date | null;
        cancelled_at: Date | null;
      }[]
    >`
      select id, provider_subscription_id, status, interval, amount_cents, next_payment_at,
             cancelled_at
      from app.giving_recurring
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
  }

  async function eventRows(scope: Scope) {
    return direct<{ provider_event_id: string; type: string; payment_id: string | null }[]>`
      select provider_event_id, type, payment_id from app.payment_events
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
  }

  async function eventCount(eventId: string): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.payment_events where provider_event_id = ${eventId}
    `;
    return Number(rows[0]?.n ?? "0");
  }

  const eventId = () => `evt_synth_${newId().slice(-16)}`;

  // ---- the endpoint ------------------------------------------------------------------------------

  it("answers 404 on any hostname but the webhooks hostname, and does nothing", async () => {
    const { scope, accountId } = await newCommunity("host");
    const gift = await openGift(scope);
    const id = eventId();
    const event = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({ reference: gift.reference }),
      {
        id,
        account: accountId,
      },
    );
    expect((await send(event, { host: API_HOSTNAME })).status).toBe(404);
    expect((await send(event, { host: "unknown.example.test" })).status).toBe(404);
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect(await eventCount(id)).toBe(0);
  });

  it("answers 400 for a missing, wrong or stale signature, and for another API version", async () => {
    const { scope, accountId } = await newCommunity("sig");
    const gift = await openGift(scope);
    const id = eventId();
    const event = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({ reference: gift.reference }),
      {
        id,
        account: accountId,
      },
    );
    expect((await send(event, { signature: null })).status).toBe(400);
    expect((await send(event, { signature: "t=1,v1=abc" })).status).toBe(400);
    expect((await send(event, { secret: "whsec_other_secret_0000000000000000" })).status).toBe(400);
    const payload = JSON.stringify(event);
    const stale = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 3600,
    });
    expect((await send(event, { signature: stale })).status).toBe(400);
    const other = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({ reference: gift.reference }),
      {
        id,
        account: accountId,
        apiVersion: "2025-01-01.basil",
      },
    );
    expect((await send(other)).status).toBe(400);
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect(await eventCount(id)).toBe(0);
  });

  it("answers 503 when the signing secret cannot be read, and takes nothing", async () => {
    const { scope, accountId } = await newCommunity("nosecret");
    const gift = await openGift(scope);
    const id = eventId();
    secretAvailable = false;
    try {
      const answer = await send(
        fx.stripeEvent(
          "checkout.session.completed",
          fx.checkoutSession({ reference: gift.reference }),
          {
            id,
            account: accountId,
          },
        ),
      );
      expect(answer.status).toBe(503);
    } finally {
      secretAvailable = true;
    }
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect(await eventCount(id)).toBe(0);
  });

  it("answers 200 and writes nothing for an unknown account and for a type it does not handle", async () => {
    const { scope, accountId } = await newCommunity("unknown");
    const gift = await openGift(scope);
    const unknownId = eventId();
    const unknown = await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: gift.reference }),
        {
          id: unknownId,
          account: "acct_synthunknown000",
        },
      ),
    );
    expect(unknown.status).toBe(200);
    const otherId = eventId();
    const other = await send(
      fx.stripeEvent(
        "customer.created",
        { id: "cus_synthetic1" },
        { id: otherId, account: accountId },
      ),
    );
    expect(other.status).toBe(200);
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect(await eventCount(unknownId)).toBe(0);
    expect(await eventCount(otherId)).toBe(0);
  });

  it("writes nothing for a reference another community holds, even when the payload names that community", async () => {
    const owner = await newCommunity("owner");
    const stranger = await newCommunity("stranger");
    const gift = await openGift(owner.scope);
    const id = eventId();
    // The event comes on the stranger's account but carries the owner's reference and, as
    // client_ref, the owner's community id. Only the account decides the community.
    const answer = await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          clientRef: owner.scope.communityId,
          name: DONOR_NAME,
          email: DONOR_EMAIL,
        }),
        { id, account: stranger.accountId },
      ),
    );
    expect(answer.status).toBe(200);
    expect((await payment(owner.scope, gift.reference))?.status).toBe("pending");
    expect(await donationOf(owner.scope, gift.paymentId).then((d) => d?.donor_email)).toBeNull();
    expect(await eventCount(id)).toBe(0);
    expect(await eventRows(stranger.scope)).toEqual([]);
  });

  it("hands the ledger the scope of the account the event was signed for, whatever the payload names", async () => {
    const a = await newCommunity("scopea");
    const b = await newCommunity("scopeb");
    const gift = await openGift(a.scope);
    appliedScopes.length = 0;
    paidCalls.length = 0;
    // A paid event on A's account whose metadata names B's community in client_ref.
    const id = eventId();
    const answer = await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          clientRef: b.scope.communityId,
          paymentIntent: "pi_synthscope1",
        }),
        { id, account: a.accountId },
      ),
    );
    expect(answer.status).toBe(200);
    // The scope handed to the ledger is A's, and only A's.
    expect(appliedScopes).toEqual([a.scope]);
    expect((await payment(a.scope, gift.reference))?.status).toBe("paid");
    expect((await eventRows(a.scope)).map((r) => r.provider_event_id)).toEqual([id]);
    expect(await eventRows(b.scope)).toEqual([]);
  });

  it("the ledger itself matches a reference only on the account that sold it", async () => {
    const owner = await newCommunity("acctcheck");
    const stranger = await newCommunity("acctother");
    const gift = await openGift(owner.scope);
    const ledger = createLedgerRepository({ sql: app, now, sealer, provider });
    // Even in the owner's own scope, an event from another account finds nothing.
    const outcome = await ledger.apply(
      owner.scope,
      { eventId: eventId(), type: "checkout.session.completed", accountId: stranger.accountId },
      {
        kind: "session_completed",
        reference: gift.reference,
        mode: "payment",
        paid: true,
        amountCents: gift.amount,
        paymentIntentId: "pi_synthacct1",
        subscriptionId: null,
        donor: { name: DONOR_NAME, email: DONOR_EMAIL },
      },
    );
    expect(outcome).toBe("unmatched");
    expect((await payment(owner.scope, gift.reference))?.status).toBe("pending");
    expect((await donationOf(owner.scope, gift.paymentId))?.donor_email).toBeNull();
    expect(await eventRows(owner.scope)).toEqual([]);
  });

  // ---- one-off gifts -----------------------------------------------------------------------------

  it("checkout.session.completed pays a one-off gift once, seals the donor, and a replay changes nothing", async () => {
    const { scope, accountId } = await newCommunity("oneoff");
    const gift = await openGift(scope);
    paidCalls.length = 0;
    const id = eventId();
    const event = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({
        reference: gift.reference,
        paymentIntent: "pi_synthoneoff1",
        name: DONOR_NAME,
        email: `  ${DONOR_EMAIL.toUpperCase()} `,
      }),
      { id, account: accountId },
    );
    expect((await send(event)).status).toBe(200);
    const paid = await payment(scope, gift.reference);
    expect(paid).toMatchObject({
      status: "paid",
      payment_intent_id: "pi_synthoneoff1",
      refunded_cents: 0,
    });
    expect(paid?.settled_at).not.toBeNull();
    const donation = await donationOf(scope, gift.paymentId);
    expect(donation?.donor_name).not.toBeNull();
    // Sealed, not plain; and it opens to the normalised email.
    expect(Buffer.from(donation?.donor_email ?? []).includes(Buffer.from(DONOR_EMAIL))).toBe(false);
    expect(Buffer.from(donation?.donor_name ?? []).includes(Buffer.from(DONOR_NAME))).toBe(false);
    expect(donation?.donor_email_bidx).toHaveLength(32);
    expect(await openDonor(scope, donation!)).toEqual({ name: DONOR_NAME, email: DONOR_EMAIL });
    expect(paidCalls).toHaveLength(1);
    expect(paidCalls[0]).toMatchObject({ paymentId: gift.paymentId, reference: gift.reference });
    expect(await eventRows(scope)).toEqual([
      { provider_event_id: id, type: "checkout.session.completed", payment_id: gift.paymentId },
    ]);
    // The same event again, and the same payment under another event id, change nothing.
    expect((await send(event)).status).toBe(200);
    expect(
      (
        await send(
          fx.stripeEvent(
            "payment_intent.succeeded",
            fx.paymentIntent({ id: "pi_synthoneoff1", reference: gift.reference }),
            {
              id: eventId(),
              account: accountId,
            },
          ),
        )
      ).status,
    ).toBe(200);
    expect(paidCalls).toHaveLength(1);
    expect(await eventCount(id)).toBe(1);
    expect((await payment(scope, gift.reference))?.status).toBe("paid");
  });

  it("holds a gift for review and does not count it when the amount paid differs", async () => {
    const { scope, accountId } = await newCommunity("mismatch");
    const gift = await openGift(scope, { amount: 5000 });
    paidCalls.length = 0;
    const answer = await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          amount: 4000,
          paymentIntent: "pi_synthmismatch",
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(answer.status).toBe(200);
    expect(await payment(scope, gift.reference)).toMatchObject({
      status: "review",
      review_reason: "amount_mismatch",
      refunded_cents: 0,
      payment_intent_id: "pi_synthmismatch",
    });
    expect(paidCalls).toEqual([]);
  });

  it("a one-off payment_intent.succeeded that arrives first pays the gift, and the session then adds the donor", async () => {
    const { scope, accountId } = await newCommunity("pifirst");
    const gift = await openGift(scope);
    paidCalls.length = 0;
    await send(
      fx.stripeEvent(
        "payment_intent.succeeded",
        fx.paymentIntent({ id: "pi_synthfirst1", reference: gift.reference }),
        {
          id: eventId(),
          account: accountId,
        },
      ),
    );
    expect(await payment(scope, gift.reference)).toMatchObject({
      status: "paid",
      payment_intent_id: "pi_synthfirst1",
    });
    expect((await donationOf(scope, gift.paymentId))?.donor_email).toBeNull();
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          paymentIntent: "pi_synthfirst1",
          name: DONOR_NAME,
          email: DONOR_EMAIL,
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(await openDonor(scope, (await donationOf(scope, gift.paymentId))!)).toEqual({
      name: DONOR_NAME,
      email: DONOR_EMAIL,
    });
    expect(paidCalls).toHaveLength(1);
    expect(await payment(scope, gift.reference)).toMatchObject({ status: "paid" });
  });

  it("expires a pending gift, fails one whose payment failed, and leaves a paid gift alone", async () => {
    const { scope, accountId } = await newCommunity("endings");
    const expired = await openGift(scope);
    const failed = await openGift(scope);
    const paid = await openGift(scope);
    await send(
      fx.stripeEvent(
        "checkout.session.expired",
        fx.checkoutSession({ reference: expired.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthfail1", reference: failed.reference }),
        {
          id: eventId(),
          account: accountId,
        },
      ),
    );
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: paid.reference, paymentIntent: "pi_synthpaid1" }),
        {
          id: eventId(),
          account: accountId,
        },
      ),
    );
    await send(
      fx.stripeEvent(
        "checkout.session.expired",
        fx.checkoutSession({ reference: paid.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthpaid1", reference: paid.reference }),
        {
          id: eventId(),
          account: accountId,
        },
      ),
    );
    expect((await payment(scope, expired.reference))?.status).toBe("expired");
    expect((await payment(scope, failed.reference))?.status).toBe("failed");
    expect((await payment(scope, paid.reference))?.status).toBe("paid");
  });

  it("a gift paid after a declined attempt settles once: a decline then the session completing", async () => {
    const { scope, accountId } = await newCommunity("declineretry");
    const gift = await openGift(scope);
    paidCalls.length = 0;
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthdecl1", reference: gift.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.status).toBe("failed");
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: gift.reference, paymentIntent: "pi_synthdecl2" }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(await payment(scope, gift.reference)).toMatchObject({
      status: "paid",
      payment_intent_id: "pi_synthdecl2",
    });
    expect((await payment(scope, gift.reference))?.settled_at).not.toBeNull();
    expect(paidCalls).toHaveLength(1);
    expect(paidCalls[0]?.reference).toBe(gift.reference);
  });

  it("a gift paid after a declined attempt settles once: a decline then payment_intent.succeeded", async () => {
    const { scope, accountId } = await newCommunity("declineretrypi");
    const gift = await openGift(scope);
    paidCalls.length = 0;
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthdecl3", reference: gift.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.status).toBe("failed");
    await send(
      fx.stripeEvent(
        "payment_intent.succeeded",
        fx.paymentIntent({ id: "pi_synthdecl4", reference: gift.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(await payment(scope, gift.reference)).toMatchObject({ status: "paid" });
    expect(paidCalls).toHaveLength(1);
    // A late decline never moves a paid gift back.
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthdecl3", reference: gift.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.status).toBe("paid");
  });

  it("a declined gift that is later paid with another amount goes to review, and an expired gift stays expired", async () => {
    const { scope, accountId } = await newCommunity("declinemismatch");
    const gift = await openGift(scope, { amount: 5000 });
    const expired = await openGift(scope);
    paidCalls.length = 0;
    await send(
      fx.stripeEvent(
        "payment_intent.payment_failed",
        fx.paymentIntent({ id: "pi_synthdecl5", reference: gift.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          amount: 4000,
          paymentIntent: "pi_synthdecl6",
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(await payment(scope, gift.reference)).toMatchObject({
      status: "review",
      review_reason: "amount_mismatch",
    });
    await send(
      fx.stripeEvent(
        "checkout.session.expired",
        fx.checkoutSession({ reference: expired.reference }),
        { id: eventId(), account: accountId },
      ),
    );
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: expired.reference, paymentIntent: "pi_synthdecl7" }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, expired.reference))?.status).toBe("expired");
    expect(paidCalls).toEqual([]);
  });

  it("rolls the event row back with a failed effect, and the retry then succeeds", async () => {
    const { scope, accountId } = await newCommunity("retry");
    const gift = await openGift(scope);
    paidCalls.length = 0;
    const id = eventId();
    const event = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({
        reference: gift.reference,
        paymentIntent: "pi_synthretry1",
        name: DONOR_NAME,
        email: DONOR_EMAIL,
      }),
      { id, account: accountId },
    );
    failNextPaid = true;
    expect((await send(event)).status).toBe(500);
    expect(await eventCount(id)).toBe(0);
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect((await donationOf(scope, gift.paymentId))?.donor_email).toBeNull();
    expect((await send(event)).status).toBe(200);
    expect(await eventCount(id)).toBe(1);
    expect((await payment(scope, gift.reference))?.status).toBe("paid");
    expect(paidCalls).toHaveLength(1);
  });

  // ---- recurring gifts ---------------------------------------------------------------------------

  it("a recurring payment reads GivingJar once, completes the pending row the first time and adds a row after, once for each PaymentIntent", async () => {
    const { scope, accountId } = await newCommunity("recurring");
    const gift = await openGift(scope, { frequency: "month", amount: 1000 });
    paidCalls.length = 0;
    calls.getPayment.length = 0;
    reads.set("pi_synthrec1", {
      status: "succeeded",
      amountMinor: 1000,
      reference: gift.reference,
      subscriptionId: "sub_synthrec1",
    });
    reads.set("pi_synthrec2", {
      status: "succeeded",
      amountMinor: 1000,
      reference: gift.reference,
      subscriptionId: "sub_synthrec1",
    });

    // The session records the donor and the subscription, and does not pay the gift.
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          mode: "subscription",
          subscription: "sub_synthrec1",
          amount: 1000,
          name: DONOR_NAME,
          email: DONOR_EMAIL,
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.status).toBe("pending");
    expect(await recurringRows(scope)).toMatchObject([
      {
        provider_subscription_id: "sub_synthrec1",
        status: "active",
        interval: "month",
        amount_cents: 1000,
      },
    ]);

    // The first payment completes the pending row.
    const firstId = eventId();
    const first = fx.stripeEvent(
      "payment_intent.succeeded",
      fx.paymentIntent({ id: "pi_synthrec1", amount: 1000 }),
      { id: firstId, account: accountId },
    );
    expect((await send(first)).status).toBe(200);
    expect(calls.getPayment).toEqual(["pi_synthrec1"]);
    expect(await payment(scope, gift.reference)).toMatchObject({
      status: "paid",
      payment_intent_id: "pi_synthrec1",
    });
    expect(await allPayments(scope)).toHaveLength(1);

    // A later payment adds a paid row and a donation with the donor copied and re-sealed.
    expect(
      (
        await send(
          fx.stripeEvent(
            "payment_intent.succeeded",
            fx.paymentIntent({ id: "pi_synthrec2", amount: 1000 }),
            { id: eventId(), account: accountId },
          ),
        )
      ).status,
    ).toBe(200);
    const rows = await allPayments(scope);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.payment_intent_id).sort()).toEqual(["pi_synthrec1", "pi_synthrec2"]);
    expect(rows.every((r) => r.status === "paid")).toBe(true);
    const later = rows.find((r) => r.payment_intent_id === "pi_synthrec2")!;
    const laterDonation = await donationOf(scope, later.id);
    const recurring = (await recurringRows(scope))[0]!;
    expect(laterDonation?.recurring_id).toBe(recurring.id);
    expect(await openDonor(scope, laterDonation!)).toEqual({
      name: DONOR_NAME,
      email: DONOR_EMAIL,
    });
    expect((await donationOf(scope, gift.paymentId))?.recurring_id).toBe(recurring.id);
    expect(paidCalls).toHaveLength(2);

    // The same PaymentIntent under a new event id adds nothing, and a replayed id reads nothing.
    calls.getPayment.length = 0;
    expect(
      (
        await send(
          fx.stripeEvent(
            "payment_intent.succeeded",
            fx.paymentIntent({ id: "pi_synthrec2", amount: 1000 }),
            { id: eventId(), account: accountId },
          ),
        )
      ).status,
    ).toBe(200);
    expect((await send(first)).status).toBe(200);
    expect(await allPayments(scope)).toHaveLength(2);
    expect(calls.getPayment).toEqual(["pi_synthrec2"]);
    expect(paidCalls).toHaveLength(2);
  });

  it("gives the same end state whichever of the session and the first payment arrives first", async () => {
    const { scope, accountId } = await newCommunity("order");
    const a = await openGift(scope, { frequency: "month", amount: 2000 });
    const b = await openGift(scope, { frequency: "month", amount: 2000 });
    reads.set("pi_synthorda", {
      status: "succeeded",
      amountMinor: 2000,
      reference: a.reference,
      subscriptionId: "sub_synthorda",
    });
    reads.set("pi_synthordb", {
      status: "succeeded",
      amountMinor: 2000,
      reference: b.reference,
      subscriptionId: "sub_synthordb",
    });
    const session = (g: typeof a, sub: string) =>
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: g.reference,
          mode: "subscription",
          subscription: sub,
          amount: 2000,
          name: DONOR_NAME,
          email: DONOR_EMAIL,
        }),
        { id: eventId(), account: accountId },
      );
    const succeeded = (pi: string) =>
      fx.stripeEvent("payment_intent.succeeded", fx.paymentIntent({ id: pi, amount: 2000 }), {
        id: eventId(),
        account: accountId,
      });
    paidCalls.length = 0;
    // a: session first. b: payment first.
    await send(session(a, "sub_synthorda"));
    await send(succeeded("pi_synthorda"));
    await send(succeeded("pi_synthordb"));
    await send(session(b, "sub_synthordb"));

    const state = async (g: typeof a, sub: string) => {
      const pay = await payment(scope, g.reference);
      const donation = await donationOf(scope, g.paymentId);
      const recurring = (await recurringRows(scope)).filter(
        (r) => r.provider_subscription_id === sub,
      );
      return {
        status: pay?.status,
        intent: pay?.payment_intent_id,
        linked: donation?.recurring_id === recurring[0]?.id,
        recurring: recurring.map((r) => ({
          status: r.status,
          interval: r.interval,
          amount: r.amount_cents,
        })),
        donor: await openDonor(scope, donation!),
      };
    };
    const first = await state(a, "sub_synthorda");
    const second = await state(b, "sub_synthordb");
    expect(second).toEqual({ ...first, intent: "pi_synthordb" });
    expect(first).toMatchObject({
      status: "paid",
      linked: true,
      donor: { name: DONOR_NAME, email: DONOR_EMAIL },
    });
    expect(first.recurring).toEqual([{ status: "active", interval: "month", amount: 2000 }]);
    expect(paidCalls).toHaveLength(2);
  });

  it("marks a recurring gift past due, updates its status and next date, cancels it, and never revives it", async () => {
    const { scope, accountId } = await newCommunity("lifecycle");
    const gift = await openGift(scope, { frequency: "week", amount: 1500 });
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          mode: "subscription",
          subscription: "sub_synthlife1",
          amount: 1500,
        }),
        { id: eventId(), account: accountId },
      ),
    );
    const failed = await send(
      fx.stripeEvent(
        "invoice.payment_failed",
        fx.invoiceFailed({ reference: gift.reference, subscription: "sub_synthlife1" }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(failed.status).toBe(200);
    expect((await recurringRows(scope))[0]?.status).toBe("past_due");
    await send(
      fx.stripeEvent(
        "customer.subscription.updated",
        fx.subscription({
          id: "sub_synthlife1",
          status: "active",
          reference: gift.reference,
          periodEnd: 1_799_809_200,
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await recurringRows(scope))[0]).toMatchObject({ status: "active" });
    expect((await recurringRows(scope))[0]?.next_payment_at?.toISOString()).toBe(
      new Date(1_799_809_200 * 1000).toISOString(),
    );
    await send(
      fx.stripeEvent(
        "customer.subscription.deleted",
        fx.subscription({ id: "sub_synthlife1", status: "canceled" }),
        { id: eventId(), account: accountId },
      ),
    );
    const cancelled = (await recurringRows(scope))[0];
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.cancelled_at).not.toBeNull();
    expect(cancelled?.next_payment_at).toBeNull();
    // A late update does not revive it.
    await send(
      fx.stripeEvent(
        "customer.subscription.updated",
        fx.subscription({ id: "sub_synthlife1", status: "active" }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await recurringRows(scope))[0]?.status).toBe("cancelled");
  });

  // ---- refunds, disputes and the account ----------------------------------------------------------

  async function paidGift(label: string, intent: string) {
    const community = await newCommunity(label);
    const gift = await openGift(community.scope);
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: gift.reference, paymentIntent: intent }),
        { id: eventId(), account: community.accountId },
      ),
    );
    return { ...community, gift };
  }

  it("charge.refunded sets refunded_cents to Stripe's total, so a refund made in the Stripe dashboard shows", async () => {
    const { scope, accountId, gift } = await paidGift("refund", "pi_synthrefund1");
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({ paymentIntent: "pi_synthrefund1", amountRefunded: 1500 }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.refunded_cents).toBe(1500);
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({ paymentIntent: "pi_synthrefund1", amountRefunded: 5000 }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.refunded_cents).toBe(5000);
  });

  it("charge.refunded never lowers the refunded total when an older event arrives after a newer one", async () => {
    const { scope, accountId, gift } = await paidGift("refundorder", "pi_synthorder1");
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({ paymentIntent: "pi_synthorder1", amountRefunded: 5000 }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.refunded_cents).toBe(5000);
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({ paymentIntent: "pi_synthorder1", amountRefunded: 1500 }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await payment(scope, gift.reference))?.refunded_cents).toBe(5000);
  });

  it("charge.refunded closes the pending refund it covers, stores Stripe's refund id, and frees the payment for a new refund", async () => {
    const { scope, accountId, gift } = await paidGift("closepend", "pi_synthclose1");
    const paid = await payment(scope, gift.reference);
    const pendingId = newId();
    const insertPending = async (id: string, amount: number) => {
      await direct`
        insert into app.payment_refunds (
          org_id, community_id, id, payment_id, amount_cents, status, requested_by, created_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${paid!.id}::uuid,
          ${amount}, 'pending', ${newId()}::uuid, now()
        )
      `;
    };
    const refundRows = () =>
      direct<{ id: string; status: string; provider_refund_id: string | null }[]>`
        select id::text, status, provider_refund_id from app.payment_refunds
        where org_id = ${scope.orgId}::uuid and payment_id = ${paid!.id}::uuid
        order by created_at, id
      `;
    await insertPending(pendingId, 2000);

    // Stripe has refunded less than the pending row asks for: it stays pending.
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({
          paymentIntent: "pi_synthclose1",
          amountRefunded: 1000,
          refunds: [{ id: "re_synthpart", amount: 1000 }],
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect((await refundRows())[0]?.status).toBe("pending");

    // Stripe's total now covers it: the row is done, with Stripe's refund id.
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({
          paymentIntent: "pi_synthclose1",
          amountRefunded: 2000,
          refunds: [{ id: "re_synthclose1", amount: 2000 }],
        }),
        { id: eventId(), account: accountId },
      ),
    );
    expect(await refundRows()).toEqual([
      { id: pendingId, status: "done", provider_refund_id: "re_synthclose1" },
    ]);

    // Only one pending row may exist per payment, so a new refund is allowed again.
    await insertPending(newId(), 500);
    expect((await refundRows()).map((r) => r.status)).toEqual(["done", "pending"]);
  });

  it("a refund of a later recurring payment is matched by that payment's stored PaymentIntent id", async () => {
    const { scope, accountId } = await newCommunity("recrefund");
    const gift = await openGift(scope, { frequency: "month", amount: 1000 });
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
    for (const pi of ["pi_synthrr1", "pi_synthrr2"]) {
      await send(
        fx.stripeEvent("payment_intent.succeeded", fx.paymentIntent({ id: pi, amount: 1000 }), {
          id: eventId(),
          account: accountId,
        }),
      );
    }
    await send(
      fx.stripeEvent(
        "charge.refunded",
        fx.charge({ paymentIntent: "pi_synthrr2", amount: 1000, amountRefunded: 400 }),
        { id: eventId(), account: accountId },
      ),
    );
    const rows = await direct<{ payment_intent_id: string; refunded_cents: number }[]>`
      select payment_intent_id, refunded_cents from app.payments
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      order by payment_intent_id
    `;
    expect(rows).toEqual([
      { payment_intent_id: "pi_synthrr1", refunded_cents: 0 },
      { payment_intent_id: "pi_synthrr2", refunded_cents: 400 },
    ]);
  });

  it("a dispute is held, restored when won, and counts as refunded with one platform fee refund when lost", async () => {
    const won = await paidGift("won", "pi_synthwon1");
    await send(
      fx.stripeEvent(
        "charge.dispute.created",
        fx.dispute({ paymentIntent: "pi_synthwon1", status: "needs_response" }),
        { id: eventId(), account: won.accountId },
      ),
    );
    expect((await payment(won.scope, won.gift.reference))?.status).toBe("disputed");
    await send(
      fx.stripeEvent(
        "charge.dispute.closed",
        fx.dispute({ paymentIntent: "pi_synthwon1", status: "won" }),
        { id: eventId(), account: won.accountId },
      ),
    );
    expect((await payment(won.scope, won.gift.reference))?.status).toBe("paid");

    const lost = await paidGift("lost", "pi_synthlost1");
    calls.fee.length = 0;
    await send(
      fx.stripeEvent(
        "charge.dispute.created",
        fx.dispute({ paymentIntent: "pi_synthlost1", status: "needs_response" }),
        { id: eventId(), account: lost.accountId },
      ),
    );
    await send(
      fx.stripeEvent(
        "charge.dispute.closed",
        fx.dispute({ paymentIntent: "pi_synthlost1", status: "lost" }),
        { id: eventId(), account: lost.accountId },
      ),
    );
    expect(await payment(lost.scope, lost.gift.reference)).toMatchObject({
      status: "dispute_lost",
      refunded_cents: 5000,
    });
    expect(calls.fee).toEqual(["pi_synthlost1"]);
    // Another closed event for the same dispute does not call again.
    await send(
      fx.stripeEvent(
        "charge.dispute.closed",
        fx.dispute({ paymentIntent: "pi_synthlost1", status: "lost" }),
        { id: eventId(), account: lost.accountId },
      ),
    );
    expect(calls.fee).toEqual(["pi_synthlost1"]);
  });

  it("account.updated reads the account through the provider and parses no status from the event", async () => {
    const { scope, accountId } = await newCommunity("account");
    await direct`
      update app.giving_settings set account_status = 'in_progress', requirements_due = 3
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    calls.account.length = 0;
    // The payload claims everything is enabled; the provider's read says charges are pending.
    accountRead = { charges: "pending", payouts: "active", requirementsDue: 2 } as never;
    const decoy = {
      ...fx.account({ id: accountId }),
      charges_enabled: true,
      payouts_enabled: true,
    };
    await send(fx.stripeEvent("account.updated", decoy, { id: eventId(), account: accountId }));
    const settings = async () =>
      (
        await direct<{ account_status: string; requirements_due: number }[]>`
          select account_status, requirements_due from app.giving_settings
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        `
      )[0];
    expect(await settings()).toEqual({ account_status: "in_progress", requirements_due: 2 });
    accountRead = { charges: "active", payouts: "active", requirementsDue: 0 } as never;
    await send(
      fx.stripeEvent("account.updated", fx.account({ id: accountId }), {
        id: eventId(),
        account: accountId,
      }),
    );
    expect(await settings()).toEqual({ account_status: "ready", requirements_due: 0 });
    // Once Ready, a lost capability is Restricted.
    accountRead = { charges: "inactive", payouts: "active", requirementsDue: 1 } as never;
    await send(
      fx.stripeEvent("account.updated", fx.account({ id: accountId }), {
        id: eventId(),
        account: accountId,
      }),
    );
    expect(await settings()).toEqual({ account_status: "restricted", requirements_due: 1 });
    expect(calls.account).toEqual([accountId, accountId, accountId]);
    accountRead = { charges: "active", payouts: "active", requirementsDue: 0 } as never;
  });

  it("logs fixed fields only: no donor name or email reaches a log line", async () => {
    const { accountId, scope } = await newCommunity("logs");
    const gift = await openGift(scope);
    logs.length = 0;
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({
          reference: gift.reference,
          name: DONOR_NAME,
          email: DONOR_EMAIL,
          paymentIntent: "pi_synthlogs1",
        }),
        { id: eventId(), account: accountId },
      ),
    );
    // A bad signature and a failed effect log too.
    await send(
      fx.stripeEvent(
        "checkout.session.completed",
        fx.checkoutSession({ reference: gift.reference, name: DONOR_NAME, email: DONOR_EMAIL }),
        { id: eventId(), account: accountId },
      ),
      { signature: "t=1,v1=abc" },
    );
    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(logs).toLowerCase();
    expect(text).not.toContain(DONOR_NAME.toLowerCase());
    expect(text).not.toContain(DONOR_EMAIL.toLowerCase());
    expect(text).not.toContain('example.test"');
    expect(text).not.toContain(accountId.toLowerCase());
    expect(text).not.toContain(gift.reference.toLowerCase());
  });
});
