import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  givingDonationDetail,
  givingDonationsListResponse,
  givingDonationsRefundResponse,
  givingFinanceResponse,
  givingFinanceWeekResponse,
} from "@community-hub/contracts/giving";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  ReceiptMailUnavailable,
  createCampaignRepository,
  createDonationsRepository,
  createFinanceRepository,
  createGiftLinksRepository,
  createLedgerRepository,
  createPaymentsRepository,
  createReceiptsRepository,
  writeReceipt,
  type DonorSealer,
  type LedgerEvent,
  type LedgerPaymentRead,
  type ReceiptMail,
} from "@community-hub/giving";
import { plantManualGift } from "@community-hub/giving/testing";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { givingJarProvider } from "@community-hub/payments";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { givingDonationRoutes, type GivingDonationPorts } from "./giving-donation-routes.js";
import { createDonorSealer } from "./giving-donor-sealer.js";
import { createGiftContacts } from "./giving-gift-contacts.js";
import { startServer } from "./server.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18541;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const BASE = "/v1/giving/donations";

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
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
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

type Answer = { status: number; text: string; headers: Headers };

async function post(pathName: string, body: unknown, token?: string): Promise<Answer> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
  });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

const CLOCK = new Date("2026-12-14T02:00:00Z");
const HOUR = 3_600_000;
const WEEK_ROUTE = "/v1/giving/finance/week";

// Synthetic sentinels, split so no scanner matches them.
const DONOR_NAME = "Sentinel " + "Donorname";
const DONOR_EMAIL = "sentinel.donor" + "@example.test";
const FORMULA_NAME = "=HYPERLINK(" + '"x")';

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("giving donation routes real-database integration", { timeout: 240_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: unknown[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  let tick = 0;
  const now = () => new Date(CLOCK.getTime() + tick++);

  // ---- a fake GivingJar behind the real adapter -------------------------------------------------
  //
  // The real adapter builds the requests, so the test sees exactly what GivingJar would: the
  // `when` of a cancellation, the idempotency key and the amount of a refund.

  type Seen = { path: string; body: Record<string, unknown>; key: string };
  const seen: Seen[] = [];
  const appliedRefunds = new Map<string, { refund_id: string; amount_minor: number; at: number }>();
  /** Every refund Stripe made, so a key used again after it is forgotten shows as a second one. */
  const madeRefunds: { intent: string; amount: number }[] = [];
  /** Refunds made in Stripe's own dashboard, by payment intent. */
  const dashboardRefunds = new Map<string, number>();
  /** How the next /v1/refunds call behaves. `dropped` never reaches GivingJar. */
  let refundMode: "ok" | "lost" | "dropped" | "refuse_too_large" | "refuse_other" | "hold" = "ok";
  /** How the next payment lookup behaves. */
  let lookupMode: "ok" | "network" | "account_not_ready" | "not_succeeded" = "ok";
  /** Time passed since a refund was asked, for the refunds and for GivingJar's memory of keys. */
  let laterMs = 0;
  const later = () => new Date(now().getTime() + laterMs);
  let release: (() => void) | undefined;
  let held: Promise<void> | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const key = String((init?.headers as Record<string, string>)["idempotency-key"] ?? "");
    seen.push({ path: url.pathname, body, key });
    const ok = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const refuse = (code: string) =>
      new Response(JSON.stringify({ error: { code } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    if (url.pathname === "/v1/refunds") {
      if (refundMode === "refuse_too_large") {
        return refuse("amount_too_large");
      }
      if (refundMode === "refuse_other") {
        return refuse("not_found");
      }
      if (refundMode === "hold") {
        await held;
      }
      if (refundMode === "dropped") {
        throw new Error("synthetic network failure");
      }
      let applied = appliedRefunds.get(key);
      const at = later().getTime();
      if (applied === undefined || at - applied.at >= 24 * HOUR) {
        madeRefunds.push({
          intent: String(body.payment_intent_id),
          amount: Number(body.amount_minor),
        });
        applied = {
          refund_id: `re_synth${madeRefunds.length}`,
          amount_minor: Number(body.amount_minor),
          at,
        };
        appliedRefunds.set(key, applied);
      }
      if (refundMode === "lost") {
        // GivingJar and Stripe made the refund, and the answer never came back.
        throw new Error("synthetic network failure");
      }
      return ok({
        refund_id: applied.refund_id,
        amount_minor: applied.amount_minor,
        status: "succeeded",
      });
    }
    if ((init?.method ?? "GET") === "GET" && url.pathname.startsWith("/v1/payments/")) {
      if (lookupMode === "network") {
        throw new Error("synthetic network failure");
      }
      if (lookupMode === "account_not_ready") {
        return refuse("account_not_ready");
      }
      const intent = url.pathname.slice("/v1/payments/".length);
      const refunded = madeRefunds
        .filter((r) => r.intent === intent)
        .reduce((sum, r) => sum + r.amount, dashboardRefunds.get(intent) ?? 0);
      return ok({
        status: lookupMode === "not_succeeded" ? "processing" : "succeeded",
        amount_minor: 5000,
        amount_refunded_minor: refunded,
        currency: "aud",
        fee_minor: 0,
        stripe_fee_minor: null,
        stripe_gst_minor: null,
        net_minor: null,
        created: CLOCK.toISOString(),
        reference: null,
        subscription_id: null,
      });
    }
    return ok({});
  };
  const provider = givingJarProvider({
    credentials: async () => ({
      baseUrl: "https://givingjar.example.test",
      apiKey: "gj_test_synthetickey",
    }),
    fetch: fakeFetch,
  });
  const callsTo = (suffix: string) => seen.filter((c) => c.path.endsWith(suffix));

  // ---- the mail, the sealer and the ledger -----------------------------------------------------

  const sent: { to: string; text: string }[] = [];
  let mailDown = false;
  const mail: ReceiptMail = {
    async send(message) {
      if (mailDown) {
        throw new ReceiptMailUnavailable();
      }
      sent.push(message);
    },
  };

  const plainSealer = () => createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });
  /** Counts the names opened, so a test can prove how many a read decrypted. */
  const opened: string[] = [];
  const countingSealer = (): DonorSealer => {
    const inner = plainSealer();
    return {
      seal: (...args) => inner.seal(...args),
      index: (...args) => inner.index(...args),
      async open(tx, input) {
        opened.push(input.label);
        return inner.open(tx, input);
      },
    };
  };

  const reads = new Map<string, LedgerPaymentRead>();
  const ledger = () =>
    createLedgerRepository({
      sql: app,
      now,
      sealer: plainSealer(),
      provider: {
        async getPayment(_account: string, intent: string): Promise<LedgerPaymentRead> {
          const read = reads.get(intent);
          if (read === undefined) {
            throw new Error("synthetic: no such payment read");
          }
          return read;
        },
        async refundPlatformFee(): Promise<void> {},
        async getAccountStatus() {
          return { charges: "active", payouts: "active", requirementsDue: 0 } as const;
        },
      },
      hooks: { onPaid: async (tx, scope, paid) => void (await writeReceipt(tx, scope, paid)) },
    });

  function portsFor(sql: unknown): GivingDonationPorts {
    const sealer = countingSealer();
    return {
      donations: createDonationsRepository({
        sql: sql as typeof app,
        now: later,
        sealer,
        provider,
        receipts: createReceiptsRepository({
          sql: sql as typeof app,
          now,
          sealer,
          mail,
          defaultWording: async () => null,
        }),
      }),
      finance: createFinanceRepository({ sql: sql as typeof app, sealer }),
      links: createGiftLinksRepository({
        sql: sql as typeof app,
        sealer,
        contacts: createGiftContacts({ kms: () => kms, keyArn: KEY_ARN }),
      }),
    };
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now,
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    ports: portsFor,
  });

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, CLOCK);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({ env: envFor(PORT), routes: givingDonationRoutes(deps()) });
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
    for (const uid of userIds) {
      await direct`delete from identity.support_handoffs where session_id in (select id from identity.sessions where user_id = ${uid}::uuid)`;
      await direct`delete from identity.operator_events where user_id = ${uid}::uuid`;
      await direct`delete from identity.operator_grants where user_id = ${uid}::uuid`;
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await direct?.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function newOrg(label: string, options: { entitled: boolean }) {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    const slug = `gvd-${label}-${tag}`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
      `;
    });
    const planKey = `synth_giving_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitled ? [{ key: "module.giving", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;
    const scope: Scope = { orgId, communityId };
    const accountId = `acct_synth${tag}`;
    await direct`
      insert into app.giving_settings (
        org_id, community_id, provider_account_id, account_status, legal_name, use_default_wording
      ) values (${orgId}::uuid, ${communityId}::uuid, ${accountId}, 'ready', 'Synthetic Parish', true)
    `;
    const owner = await signIn(`gvd-owner-${label}-${tag}@example.test`);
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    const campaign = await withRequest({ requestId: REQUEST_ID }, () =>
      createCampaignRepository({ sql: app, now }).create(
        scope,
        {
          title: "Roof appeal",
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
        { userId: owner.userId },
      ),
    );
    return { orgId, tag, slug, scope, accountId, owner, campaignId: campaign.id };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(org: Org, key: string, permissions: string[]): Promise<Session> {
    const session = await signIn(`gvd-${key}-${org.tag}@example.test`);
    await inScope(org.scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Giving donation routes test role",
        permissions,
        actorUserId: org.owner.userId,
      });
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: null,
        customRoleId: role.customRoleId,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function setFresh(userId: string, at: Date | null): Promise<void> {
    await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : at.toISOString()}::timestamptz
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
  }

  let world: Awaited<ReturnType<typeof buildWorld>>;
  async function buildWorld() {
    const a = await newOrg("a", { entitled: true });
    const b = await newOrg("b", { entitled: true });
    const n = await newOrg("n", { entitled: false });
    return {
      a,
      b,
      n,
      viewer: await holder(a, "gvd_viewer", ["people.view", "giving.view"]),
      manager: await holder(a, "gvd_manager", ["people.view", "giving.view", "giving.manage"]),
      refunder: await holder(a, "gvd_refunder", ["people.view", "giving.view", "giving.refund"]),
      exporter: await holder(a, "gvd_exporter", ["people.view", "giving.view", "giving.export"]),
      none: await holder(a, "gvd_none", ["people.view"]),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  // ---- seeding ---------------------------------------------------------------------------------

  let counter = 0;
  const eventId = () => `evt_synth_${newId().slice(-16)}`;

  async function apply(org: Org, event: LedgerEvent) {
    return ledger().apply(
      org.scope,
      { eventId: eventId(), type: "synthetic.event", accountId: org.accountId },
      event,
    );
  }

  type Gift = {
    donationId: string;
    paymentId: string;
    reference: string;
    amount: number;
    intent: string;
  };

  async function gift(
    org: Org,
    options: {
      amount?: number;
      anonymous?: boolean;
      name?: string | null;
      email?: string | null;
      paid?: boolean;
    } = {},
  ): Promise<Gift> {
    counter += 1;
    const amount = options.amount ?? 5000;
    const reference = `gv_synth_${newId().slice(-12)}_${counter}`;
    const pending = await createPaymentsRepository({
      sql: app,
      now,
      newReference: () => reference,
    }).openCheckout(org.scope, {
      campaign: org.campaignId,
      amountCents: amount,
      frequency: "once",
      splits: undefined,
      anonymous: options.anonymous ?? false,
      stripeEmailsOff: true,
    });
    const intent = `pi_synthd${counter}x${newId().slice(-8)}`;
    if (options.paid !== false) {
      await apply(org, {
        kind: "session_completed",
        reference,
        mode: "payment",
        paid: true,
        amountCents: amount,
        paymentIntentId: intent,
        subscriptionId: null,
        donor: {
          name: options.name === undefined ? DONOR_NAME : options.name,
          email: options.email === undefined ? DONOR_EMAIL : options.email,
        },
      });
    }
    const rows = await direct<{ purpose_id: string }[]>`
      select purpose_id from app.payments
      where org_id = ${org.orgId}::uuid and id = ${pending.paymentId}::uuid
    `;
    return {
      donationId: rows[0]!.purpose_id,
      paymentId: pending.paymentId,
      reference,
      amount,
      intent,
    };
  }

  /** A monthly gift with one paid payment, made active with a provider subscription. */
  async function recurringGift(org: Org): Promise<Gift & { recurringId: string }> {
    counter += 1;
    const reference = `gv_synth_${newId().slice(-12)}_${counter}`;
    const pending = await createPaymentsRepository({
      sql: app,
      now,
      newReference: () => reference,
    }).openCheckout(org.scope, {
      campaign: org.campaignId,
      amountCents: 1000,
      frequency: "month",
      splits: undefined,
      anonymous: false,
      stripeEmailsOff: true,
    });
    const intent = `pi_synthr${counter}x${newId().slice(-8)}`;
    const sub = `sub_synth${counter}x${newId().slice(-8)}`;
    reads.set(intent, {
      status: "succeeded",
      amountMinor: 1000,
      reference,
      subscriptionId: sub,
    });
    await apply(org, {
      kind: "session_completed",
      reference,
      mode: "subscription",
      paid: true,
      amountCents: 1000,
      paymentIntentId: null,
      subscriptionId: sub,
      donor: { name: DONOR_NAME, email: DONOR_EMAIL },
    });
    await apply(org, {
      kind: "payment_succeeded",
      paymentIntentId: intent,
      reference: null,
      amountCents: 1000,
    });
    const rows = await direct<{ purpose_id: string; recurring_id: string | null }[]>`
      select p.purpose_id, d.recurring_id from app.payments p
      join app.donations d on d.org_id = p.org_id and d.payment_id = p.id
      where p.org_id = ${org.orgId}::uuid and p.id = ${pending.paymentId}::uuid
    `;
    const recurringId = rows[0]!.recurring_id!;
    await direct`
      update app.giving_recurring set status = 'active', provider_subscription_id = ${sub}
      where org_id = ${org.orgId}::uuid and id = ${recurringId}::uuid
    `;
    return {
      donationId: rows[0]!.purpose_id,
      paymentId: pending.paymentId,
      reference,
      amount: 1000,
      intent,
      recurringId,
    };
  }

  /** Paid gifts with no donor details, inserted in one statement each. For paging and the cap. */
  async function bulkGifts(org: Org, count: number, tag: string): Promise<void> {
    await direct`
      insert into app.payments (
        org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
        provider, provider_account_id, status, created_at, settled_at
      )
      select ${org.orgId}::uuid, ${org.scope.communityId}::uuid,
             ('00000000-0000-4000-a000-' || lpad(i::text, 12, '0'))::uuid,
             ${tag} || lpad(i::text, 8, '0'), 'donation',
             ('00000000-0000-4000-b000-' || lpad(i::text, 12, '0'))::uuid,
             1000, 'aud', 'givingjar', ${org.accountId}, 'paid',
             ${CLOCK.toISOString()}::timestamptz - (i || ' seconds')::interval,
             ${CLOCK.toISOString()}::timestamptz
      from generate_series(1, ${count}) i
    `;
    await direct`
      insert into app.donations (
        org_id, community_id, id, campaign_id, payment_id, frequency, anonymous
      )
      select ${org.orgId}::uuid, ${org.scope.communityId}::uuid,
             ('00000000-0000-4000-b000-' || lpad(i::text, 12, '0'))::uuid,
             ${org.campaignId}::uuid,
             ('00000000-0000-4000-a000-' || lpad(i::text, 12, '0'))::uuid, 'once', false
      from generate_series(1, ${count}) i
    `;
    // A bulk insert leaves the tables with no statistics until autovacuum looks at them, about a
    // minute later. Until then Postgres plans the export's count as a nested loop over both tables
    // (50,001 x 50,001 row pairs), which takes minutes. A real import is analysed the same way.
    await direct`analyze app.payments`;
    await direct`analyze app.donations`;
  }

  async function auditRows(orgId: string) {
    return direct<{ action: string; actor_id: string; target_ids: string[] }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${orgId}::uuid and action like 'giving.%'
      order by seq
    `;
  }

  async function paymentRow(orgId: string, paymentId: string) {
    const rows = await direct<{ status: string; refunded_cents: number }[]>`
      select status, refunded_cents from app.payments
      where org_id = ${orgId}::uuid and id = ${paymentId}::uuid
    `;
    return rows[0]!;
  }

  async function refundRows(orgId: string, paymentId: string) {
    return direct<{ id: string; amount_cents: number; status: string }[]>`
      select id, amount_cents, status from app.payment_refunds
      where org_id = ${orgId}::uuid and payment_id = ${paymentId}::uuid
      order by created_at, id
    `;
  }

  const refundBody = (org: Org, g: Gift, amountCents: number) => ({
    communitySlug: org.slug,
    id: g.donationId,
    amountCents,
  });

  async function fresh(session: Session): Promise<void> {
    await setFresh(session.userId, new Date(CLOCK.getTime() + tick));
  }

  function resetProvider(): void {
    seen.length = 0;
    appliedRefunds.clear();
    madeRefunds.length = 0;
    dashboardRefunds.clear();
    refundMode = "ok";
    lookupMode = "ok";
    laterMs = 0;
  }

  // ---- permissions and entitlement -------------------------------------------------------------

  it("answers each route only to the permission it needs, audits a denial, and writes nothing on a refusal", async () => {
    const { a, viewer, manager, refunder, exporter, none } = world;
    const g = await gift(a);
    const body = { communitySlug: a.slug, id: g.donationId };
    const routes: [string, string, unknown, Session, Session[]][] = [
      [`${BASE}/list`, "view", { communitySlug: a.slug }, viewer, [none]],
      [`${BASE}/get`, "view", body, viewer, [none]],
      ["/v1/giving/finance/get", "view", { communitySlug: a.slug }, viewer, [none]],
      [`${BASE}/refund`, "refund", refundBody(a, g, 100), refunder, [viewer, manager, exporter]],
      [
        `${BASE}/export`,
        "export",
        { communitySlug: a.slug },
        exporter,
        [viewer, manager, refunder],
      ],
      [`${BASE}/resend-receipt`, "manage", body, manager, [viewer, refunder, exporter]],
      [
        `${BASE}/delete`,
        "manage",
        { communitySlug: a.slug, ids: [newId()] },
        manager,
        [viewer, refunder],
      ],
    ];
    for (const [route, label, payload, allowed, refused] of routes) {
      if (label === "refund" || label === "export") {
        await fresh(allowed);
      }
      const yes = await post(route, payload, allowed.accessToken);
      expect(yes.status, `${route} for ${label}: ${yes.text}`).toBe(200);
      for (const user of refused) {
        const denied = await post(route, payload, user.accessToken);
        expect(denied.status, `${route} refused`).toBe(403);
        expect(denied.text).toBe("");
      }
    }
    expect((await post(`${BASE}/list`, { communitySlug: a.slug }, none.accessToken)).status).toBe(
      403,
    );
    const denials = (await auditRows(a.orgId)).filter(
      (r) => r.action === "giving.permission.denied",
    );
    expect(denials.length).toBeGreaterThanOrEqual(10);
    // The cancel route needs giving.refund too.
    const cancelDenied = await post(
      "/v1/giving/recurring/cancel",
      { communitySlug: a.slug, recurringId: newId() },
      manager.accessToken,
    );
    expect(cancelDenied.status).toBe(403);
  });

  it("answers 403 with no denial row when the community lacks module.giving", async () => {
    const { n } = world;
    for (const route of [`${BASE}/list`, `${BASE}/export`, "/v1/giving/finance/get"]) {
      const answer = await post(route, { communitySlug: n.slug }, n.owner.accessToken);
      expect(answer.status, route).toBe(403);
    }
    expect(await auditRows(n.orgId)).toEqual([]);
  });

  // ---- the Dashboard's week totals -----------------------------------------------------------

  /** A support token for one community, made as support-session-routes.integration.test.ts makes one. */
  async function supportToken(org: Org): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-${newId().slice(-8)}@ops.example.test`,
    });
    userIds.push(userId);
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(CLOCK.getTime() - 2 * HOUR).toISOString()}::timestamptz,
        ${new Date(CLOCK.getTime() - HOUR).toISOString()}::timestamptz,
        ${new Date(CLOCK.getTime() - HOUR).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSession(identity, kms, KEY_ARN, {
      userId,
      now: CLOCK,
      kind: "operator",
      absoluteExpiresAt: new Date(CLOCK.getTime() + 8 * HOUR),
    });
    const fam = await direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: fam[0]!.refresh_family,
      operatorUserId: userId,
      orgId: org.orgId,
      communityId: org.scope.communityId,
      now: CLOCK,
    });
    const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: CLOCK,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return claimed.accessToken;
  }

  it("dash pin 15: the week route needs giving.view: a holder of the other giving permissions is refused, with a denial row", async () => {
    const a = await newOrg("week-view", { entitled: true });
    const others = await holder(a, "gvd_week_others", [
      "people.view",
      "giving.manage",
      "giving.refund",
      "giving.export",
      "giving.settings",
    ]);
    const refused = await post(WEEK_ROUTE, { communitySlug: a.slug }, others.accessToken);
    expect(refused.status, refused.text).toBe(403);
    expect(refused.text).toBe("");
    const denials = (await auditRows(a.orgId)).filter(
      (r) => r.action === "giving.permission.denied",
    );
    expect(denials).toHaveLength(1);
    const viewer = await holder(a, "gvd_week_viewer", ["people.view", "giving.view"]);
    expect((await post(WEEK_ROUTE, { communitySlug: a.slug }, viewer.accessToken)).status).toBe(
      200,
    );
  });

  it("dash pin 16: a support token is refused on the week route with 401, and no admin-session list names the route", async () => {
    const a = await newOrg("week-support", { entitled: true });
    const answer = await post(WEEK_ROUTE, { communitySlug: a.slug }, await supportToken(a));
    expect(answer.status, answer.text).toBe(401);
    expect(SUPPORT_SESSION_ROUTES.has(`POST ${WEEK_ROUTE}`)).toBe(false);
  });

  it("dash pin 17: the week answer holds two whole totals and no donor, gift or campaign", async () => {
    const a = await newOrg("week-answer", { entitled: true });
    await gift(a, { amount: 5000, name: DONOR_NAME, email: DONOR_EMAIL });
    const answer = await post(WEEK_ROUTE, { communitySlug: a.slug }, a.owner.accessToken);
    expect(answer.status, answer.text).toBe(200);
    expect(Object.keys(json<Record<string, unknown>>(answer)).sort()).toEqual([
      "lastWeekCents",
      "thisWeekCents",
    ]);
    expect(givingFinanceWeekResponse.parse(json(answer))).toEqual({
      thisWeekCents: 5000,
      lastWeekCents: 0,
    });
    expect(answer.text).not.toContain(DONOR_NAME);
    expect(answer.text).not.toContain(DONOR_EMAIL);
    expect(answer.text).not.toContain(a.campaignId);
  });

  it("dash pin 35: the week route uses the community's own zone: a gift between Monday 00:00 Sydney and Monday 00:00 Perth is this week only where no zone is saved", async () => {
    // now is Monday 14 December 2026, 02:00 UTC. Monday 00:00 is 13 December 13:00 UTC in Sydney and
    // 13 December 16:00 UTC in Perth, so a gift at 14:30 UTC on 13 December is this week in Sydney only.
    const perth = await newOrg("week-perth", { entitled: true });
    const none = await newOrg("week-none", { entitled: true });
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values
        (${perth.orgId}::uuid, ${perth.scope.communityId}::uuid, 'Synthetic Perth', 'Australia/Perth', 1, ${CLOCK}, ${perth.owner.userId}::uuid)
    `;
    for (const org of [perth, none]) {
      const made = await gift(org, { amount: 700 });
      await direct`
        update app.payments set created_at = ${"2026-12-13T14:30:00Z"}::timestamptz
        where org_id = ${org.orgId}::uuid and id = ${made.paymentId}::uuid
      `;
    }
    const read = async (org: Org) => {
      const answer = await post(WEEK_ROUTE, { communitySlug: org.slug }, org.owner.accessToken);
      expect(answer.status, answer.text).toBe(200);
      return givingFinanceWeekResponse.parse(json(answer));
    };

    expect(await read(perth)).toEqual({ thisWeekCents: 0, lastWeekCents: 0 });
    expect(await read(none)).toEqual({ thisWeekCents: 700, lastWeekCents: 0 });
  });

  // ---- list and view ---------------------------------------------------------------------------

  it("lists with filters and exact-email search, shows Anonymous, hides expired and deleted, and pages", async () => {
    const a = await newOrg("list", { entitled: true });
    const open = await gift(a, { email: "first.donor" + "@example.test" });
    const hidden = await gift(a, {
      anonymous: true,
      name: "Hidden Person",
      email: "hidden" + "@example.test",
    });
    const expired = await gift(a, { paid: false });
    await apply(a, { kind: "session_expired", reference: expired.reference });
    const pending = await gift(a, { paid: false });
    const removed = await gift(a);
    await direct`
      update app.donations set deleted_at = now(), deleted_by = ${a.owner.userId}::uuid
      where org_id = ${a.orgId}::uuid and id = ${removed.donationId}::uuid
    `;
    const list = async (extra: Record<string, unknown> = {}) =>
      givingDonationsListResponse.parse(
        json(await post(`${BASE}/list`, { communitySlug: a.slug, ...extra }, a.owner.accessToken)),
      );

    const all = await list();
    expect(all.donations.map((d) => d.id).sort()).toEqual(
      [open.donationId, hidden.donationId, pending.donationId].sort(),
    );
    expect(all.donations.find((d) => d.id === hidden.donationId)).toMatchObject({
      donor: "Anonymous",
      anonymous: true,
    });
    expect(all.donations.find((d) => d.id === open.donationId)?.donor).toBe(DONOR_NAME);
    expect(JSON.stringify(all)).not.toContain("Hidden Person");
    expect(JSON.stringify(all)).not.toContain("example.test");

    expect((await list({ status: "expired" })).donations.map((d) => d.id)).toEqual([
      expired.donationId,
    ]);
    expect((await list({ status: "pending" })).donations.map((d) => d.id)).toEqual([
      pending.donationId,
    ]);
    expect((await list({ status: "paid" })).total).toBe(2);
    expect((await list({ campaignId: a.campaignId })).total).toBe(3);
    expect((await list({ campaignId: newId() })).total).toBe(0);
    expect((await list({ frequency: "recurring" })).total).toBe(0);
    expect((await list({ frequency: "once", method: "card" })).total).toBe(3);
    expect((await list({ from: "2026-12-14", to: "2026-12-14" })).total).toBe(3);
    expect((await list({ from: "2026-12-15" })).total).toBe(0);
    expect((await list({ to: "2026-12-13" })).total).toBe(0);

    // The search is the exact email through the blind index: no partial match, no name.
    expect((await list({ email: "FIRST.donor@example.test" })).donations.map((d) => d.id)).toEqual([
      open.donationId,
    ]);
    expect((await list({ email: "first" })).total).toBe(0);
    expect((await list({ email: "first.donor@example" })).total).toBe(0);
    expect((await list({ email: DONOR_NAME })).total).toBe(0);
  });

  it("lists only a year's gifts that belong to nobody when asked, and exports none so", async () => {
    const a = await newOrg("nobody", { entitled: true });
    const bare = await gift(a, { email: null });
    await gift(a, { email: "known.donor" + "@example.test" });
    const ask = (extra: Record<string, unknown>, route = "list") =>
      post(`${BASE}/${route}`, { communitySlug: a.slug, ...extra }, a.owner.accessToken);

    // The world's clock is in December 2026, in the year that ends in 2027.
    const listed = givingDonationsListResponse.parse(json(await ask({ nobodyInYear: 2027 })));
    expect(listed.donations.map((d) => d.id)).toEqual([bare.donationId]);
    expect(listed.total).toBe(1);
    expect(givingDonationsListResponse.parse(json(await ask({ nobodyInYear: 2026 }))).total).toBe(
      0,
    );
    expect((await ask({ nobodyInYear: "2027" })).status).toBe(400);
    expect((await ask({ nobody: true })).status).toBe(400);
    expect((await ask({ nobodyInYear: 2027 }, "export")).status).toBe(400);
  });

  it("pages 25 at a time, newest first, and caps the page number", async () => {
    const a = await newOrg("paging", { entitled: true });
    await bulkGifts(a, 30, "gv_page_");
    const page = async (n: number) =>
      givingDonationsListResponse.parse(
        json(await post(`${BASE}/list`, { communitySlug: a.slug, page: n }, a.owner.accessToken)),
      );
    const first = await page(1);
    const second = await page(2);
    expect([first.donations.length, second.donations.length, first.total, first.pageSize]).toEqual([
      25, 5, 30, 25,
    ]);
    expect(new Set([...first.donations, ...second.donations].map((d) => d.id)).size).toBe(30);
    const times = first.donations.map((d) => d.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(
      (await post(`${BASE}/list`, { communitySlug: a.slug, page: 100_001 }, a.owner.accessToken))
        .status,
    ).toBe(400);
  });

  it("shows one gift with the donor, the refund history and what can still be refunded", async () => {
    const { a, viewer } = world;
    const g = await gift(a, { anonymous: true });
    await fresh(world.refunder);
    expect(
      (await post(`${BASE}/refund`, refundBody(a, g, 1500), world.refunder.accessToken)).status,
    ).toBe(200);
    const detail = givingDonationDetail.parse(
      json(
        await post(`${BASE}/get`, { communitySlug: a.slug, id: g.donationId }, viewer.accessToken),
      ),
    );
    expect(detail).toMatchObject({
      donor: "Anonymous",
      anonymous: true,
      donorName: DONOR_NAME,
      donorEmail: DONOR_EMAIL,
      reference: g.reference,
      status: "partly_refunded",
      refundedCents: 1500,
      refundableCents: 3500,
      pendingRefund: null,
      receiptStatus: "not_sent",
    });
    expect(detail.refunds).toEqual([
      expect.objectContaining({ amountCents: 1500, status: "done" }),
    ]);
    expect(detail.receiptNumber).toMatch(/^R-\d+$/);
  });

  it("does not show another community's gift, in a list or by id", async () => {
    const { a, b } = world;
    const theirs = await gift(b);
    const list = givingDonationsListResponse.parse(
      json(await post(`${BASE}/list`, { communitySlug: a.slug }, a.owner.accessToken)),
    );
    expect(list.donations.map((d) => d.id)).not.toContain(theirs.donationId);
    const read = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, id: theirs.donationId },
      a.owner.accessToken,
    );
    expect(read.status).toBe(404);
    await fresh(a.owner);
    const refund = await post(
      `${BASE}/refund`,
      { communitySlug: a.slug, id: theirs.donationId, amountCents: 100 },
      a.owner.accessToken,
    );
    expect(refund.status).toBe(404);
    expect((await refundRows(b.orgId, theirs.paymentId)).length).toBe(0);
    const del = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, ids: [theirs.donationId] },
      a.owner.accessToken,
    );
    expect(json<{ deleted: number }>(del).deleted).toBe(0);
    expect(
      (
        await direct<
          { n: string }[]
        >`select count(*)::text as n from app.donations where org_id = ${b.orgId}::uuid and id = ${theirs.donationId}::uuid and deleted_at is not null`
      )[0]!.n,
    ).toBe("0");
  });

  // ---- refunds ---------------------------------------------------------------------------------

  it("refunds in part and in full, refuses too much and a second full refund, and uses a key for each refund", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    const refund = async (amount: number) => {
      await fresh(refunder);
      return post(`${BASE}/refund`, refundBody(a, g, amount), refunder.accessToken);
    };

    const part = await refund(2000);
    expect(part.status, part.text).toBe(200);
    expect(givingDonationsRefundResponse.parse(json(part))).toMatchObject({
      amountCents: 2000,
      refundedCents: 2000,
      status: "partly_refunded",
    });
    const tooMuch = await refund(3001);
    expect(tooMuch.status).toBe(409);
    expect(json<{ error: string }>(tooMuch).error).toBe("amount_too_large");
    const rest = await refund(3000);
    expect(givingDonationsRefundResponse.parse(json(rest))).toMatchObject({
      refundedCents: 5000,
      status: "refunded",
    });
    const again = await refund(100);
    expect(again.status).toBe(409);
    expect(json<{ error: string }>(again).error).toBe("already_refunded");

    // Two partial refunds are two keys, and the provider saw only the two that were allowed.
    const calls = callsTo("/v1/refunds");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((c) => c.key)).size).toBe(2);
    expect(calls.map((c) => c.body.amount_minor)).toEqual([2000, 3000]);
    expect(calls[0]!.body.payment_intent_id).toBe(g.intent);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 5000 });
    expect((await refundRows(a.orgId, g.paymentId)).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("audits a refund with ids only", async () => {
    const { a, refunder } = world;
    const g = await gift(a, { name: "Audit Sentinel" });
    await fresh(refunder);
    await post(`${BASE}/refund`, refundBody(a, g, 1234), refunder.accessToken);
    const rows = (await auditRows(a.orgId)).filter((r) => r.action === "giving.donation.refunded");
    const mine = rows.find((r) => r.target_ids.includes(g.donationId));
    expect(mine).toBeDefined();
    expect(mine!.actor_id).toBe(refunder.userId);
    expect(mine!.target_ids).toEqual(expect.arrayContaining([g.donationId, g.paymentId]));
    expect(JSON.stringify(rows)).not.toContain("Audit Sentinel");
    expect(JSON.stringify(capturedLogs)).not.toContain("Audit Sentinel");
  });

  it("answers a timeout with a pending refund, retries with the same row and key, and makes one refund", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    refundMode = "lost";
    await fresh(refunder);
    const first = await post(`${BASE}/refund`, refundBody(a, g, 2500), refunder.accessToken);
    expect(first.status).toBe(502);
    const rowsAfter = await refundRows(a.orgId, g.paymentId);
    expect(rowsAfter).toEqual([expect.objectContaining({ amount_cents: 2500, status: "pending" })]);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 0 });

    // The view shows the pending refund, and another amount is refused while it waits.
    const view = givingDonationDetail.parse(
      json(
        await post(
          `${BASE}/get`,
          { communitySlug: a.slug, id: g.donationId },
          refunder.accessToken,
        ),
      ),
    );
    expect(view.pendingRefund).toMatchObject({ id: rowsAfter[0]!.id, amountCents: 2500 });
    await fresh(refunder);
    const other = await post(`${BASE}/refund`, refundBody(a, g, 1000), refunder.accessToken);
    expect(other.status).toBe(409);
    expect(json<{ error: string }>(other).error).toBe("refund_pending");

    refundMode = "ok";
    await fresh(refunder);
    const retry = await post(`${BASE}/refund`, refundBody(a, g, 2500), refunder.accessToken);
    expect(retry.status, retry.text).toBe(200);
    expect(await refundRows(a.orgId, g.paymentId)).toEqual([
      expect.objectContaining({ id: rowsAfter[0]!.id, amount_cents: 2500, status: "done" }),
    ]);
    const calls = callsTo("/v1/refunds");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.key).toBe(calls[1]!.key);
    // One refund at GivingJar, because the key was the same.
    expect(appliedRefunds.size).toBe(1);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2500 });
  });

  // ---- retrying an old refund ------------------------------------------------------------------

  const lookups = () => seen.filter((c) => c.path.startsWith("/v1/payments/"));

  async function askRefund(g: Gift, amountCents: number) {
    await fresh(world.refunder);
    return post(`${BASE}/refund`, refundBody(world.a, g, amountCents), world.refunder.accessToken);
  }

  /** A refund whose answer never came back (`lost`), or that never arrived (`dropped`). */
  async function unanswered(g: Gift, amountCents: number, mode: "lost" | "dropped") {
    refundMode = mode;
    expect((await askRefund(g, amountCents)).status).toBe(502);
    refundMode = "ok";
  }

  it("does not make a refund a second time when it is retried after the key is forgotten", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    await unanswered(g, 2000, "lost");
    laterMs = 48 * HOUR;
    const retry = await askRefund(g, 2000);
    expect(retry.status, retry.text).toBe(200);
    expect(madeRefunds).toHaveLength(1);
    expect(json(retry)).toMatchObject({ refundedCents: 2000, status: "partly_refunded" });
    expect(callsTo("/v1/refunds")).toHaveLength(1);
    const [row] = await refundRows(a.orgId, g.paymentId);
    expect(row).toMatchObject({ status: "done" });
    const [kept] = await direct<{ provider_refund_id: string }[]>`
      select provider_refund_id from app.payment_refunds where id = ${row!.id}::uuid
    `;
    expect(kept!.provider_refund_id).toBe(`checked:${row!.id}`);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2000 });
    const audit = (await auditRows(a.orgId)).filter(
      (r) => r.action === "giving.donation.refunded" && r.target_ids.includes(row!.id),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_id).toBe(refunder.userId);
  });

  it("retries a refund just under 23 hours old with the same key and no check", async () => {
    const { a } = world;
    resetProvider();
    const g = await gift(a);
    await unanswered(g, 2000, "lost");
    laterMs = 23 * HOUR - 60_000;
    const retry = await askRefund(g, 2000);
    expect(retry.status, retry.text).toBe(200);
    expect(lookups()).toEqual([]);
    const calls = callsTo("/v1/refunds");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.key).toBe(calls[0]!.key);
    expect(madeRefunds).toHaveLength(1);
  });

  it("closes a covered whole refund at 23 hours without sending it", async () => {
    const { a } = world;
    resetProvider();
    const g = await gift(a);
    await unanswered(g, 5000, "lost");
    laterMs = 23 * HOUR;
    const retry = await askRefund(g, 5000);
    expect(retry.status, retry.text).toBe(200);
    expect(json(retry)).toMatchObject({ refundedCents: 5000, status: "refunded" });
    expect(lookups()).toHaveLength(1);
    expect(callsTo("/v1/refunds")).toHaveLength(1);
    expect((await refundRows(a.orgId, g.paymentId)).map((r) => r.status)).toEqual(["done"]);
  });

  it("takes Stripe's refunded total when it is higher than core's", async () => {
    const { a } = world;
    resetProvider();
    const g = await gift(a);
    await unanswered(g, 2000, "lost");
    dashboardRefunds.set(g.intent, 500);
    laterMs = 23 * HOUR;
    const retry = await askRefund(g, 2000);
    expect(json(retry)).toMatchObject({ refundedCents: 2500, status: "partly_refunded" });
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2500 });
  });

  it("sends an old refund that did not go through, with the same key", async () => {
    const { a } = world;
    resetProvider();
    const g = await gift(a);
    await unanswered(g, 2000, "dropped");
    laterMs = 23 * HOUR;
    const retry = await askRefund(g, 2000);
    expect(retry.status, retry.text).toBe(200);
    expect(lookups()).toHaveLength(1);
    const calls = callsTo("/v1/refunds");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.key).toBe(calls[0]!.key);
    expect(madeRefunds).toHaveLength(1);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2000 });
  });

  it("does not count an earlier refund as the waiting one", async () => {
    const { a } = world;
    resetProvider();
    const g = await gift(a);
    expect((await askRefund(g, 1000)).status).toBe(200);
    await unanswered(g, 1000, "dropped");
    laterMs = 23 * HOUR;
    const retry = await askRefund(g, 1000);
    expect(retry.status, retry.text).toBe(200);
    expect(madeRefunds).toHaveLength(2);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2000 });
  });

  it("closes a second refund that went through, counting the first one only once", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    expect((await askRefund(g, 1000)).status).toBe(200);
    await unanswered(g, 1500, "lost");
    laterMs = 48 * HOUR;
    const retry = await askRefund(g, 1500);
    expect(retry.status, retry.text).toBe(200);
    expect(callsTo("/v1/refunds")).toHaveLength(2);
    expect(madeRefunds).toHaveLength(2);
    expect(json(retry)).toMatchObject({ refundedCents: 2500, status: "partly_refunded" });
    const rows = await refundRows(a.orgId, g.paymentId);
    expect(rows.map((r) => r.status)).toEqual(["done", "done"]);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 2500 });
    const audit = (await auditRows(a.orgId)).filter(
      (r) => r.action === "giving.donation.refunded" && r.target_ids.includes(rows[1]!.id),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_id).toBe(refunder.userId);
  });

  /** The fields of the last request's one log line. */
  const lastLine = () =>
    (capturedLogs as { message: string; fields?: Record<string, unknown> }[])
      .filter((line) => line.message === "request")
      .at(-1)!.fields!;

  it("names the provider's code when a refund itself goes unanswered", async () => {
    resetProvider();
    const g = await gift(world.a);
    await unanswered(g, 2000, "dropped");
    expect(lastLine()).toMatchObject({ status: 502, errorCode: "PROVIDER_UNAVAILABLE" });
    expect(JSON.stringify(lastLine())).not.toContain("payments provider");
  });

  it.each([
    ["network", "PROVIDER_UNAVAILABLE"],
    ["account_not_ready", "ACCOUNT_NOT_READY"],
    ["not_succeeded", "PAYMENT_NOT_SUCCEEDED"],
  ] as const)(
    "sends nothing and leaves the refund waiting when the check answers %s",
    async (mode, code) => {
      const { a } = world;
      resetProvider();
      const g = await gift(a);
      await unanswered(g, 2000, "dropped");
      laterMs = 23 * HOUR;
      lookupMode = mode;
      const retry = await askRefund(g, 2000);
      expect([retry.status, json(retry)]).toEqual([502, { error: "provider_unavailable" }]);
      expect(Object.keys(lastLine()).sort()).toEqual(["errorCode", "path", "requestId", "status"]);
      expect(lastLine()).toMatchObject({ errorCode: code });
      expect(JSON.stringify(lastLine())).not.toMatch(/synthetic|payments provider/);
      expect(callsTo("/v1/refunds")).toHaveLength(1);
      expect((await refundRows(a.orgId, g.paymentId)).map((r) => r.status)).toEqual(["pending"]);
      expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 0 });
    },
  );

  it("checks a second refund against the ledger while the first is still in flight", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    refundMode = "hold";
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await fresh(refunder);
    const first = post(`${BASE}/refund`, refundBody(a, g, 4000), refunder.accessToken);
    // Wait until the first request has written its pending row and called the provider.
    for (let i = 0; i < 100 && callsTo("/v1/refunds").length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(callsTo("/v1/refunds")).toHaveLength(1);
    await fresh(refunder);
    const second = await post(`${BASE}/refund`, refundBody(a, g, 3000), refunder.accessToken);
    expect(second.status).toBe(409);
    expect(json<{ error: string }>(second).error).toBe("refund_pending");
    release?.();
    expect((await first).status).toBe(200);
    expect(callsTo("/v1/refunds")).toHaveLength(1);
    expect(await paymentRow(a.orgId, g.paymentId)).toMatchObject({ refunded_cents: 4000 });
    refundMode = "ok";
  });

  it("marks a refund failed when the provider definitely refuses it, and then allows a new one", async () => {
    const { a, refunder } = world;
    resetProvider();
    const g = await gift(a);
    refundMode = "refuse_too_large";
    await fresh(refunder);
    const refused = await post(`${BASE}/refund`, refundBody(a, g, 2000), refunder.accessToken);
    expect(refused.status).toBe(409);
    expect(json<{ error: string }>(refused).error).toBe("amount_too_large");
    expect((await refundRows(a.orgId, g.paymentId)).map((r) => r.status)).toEqual(["failed"]);
    refundMode = "ok";
    await fresh(refunder);
    const later = await post(`${BASE}/refund`, refundBody(a, g, 1500), refunder.accessToken);
    expect(later.status, later.text).toBe(200);
    expect((await refundRows(a.orgId, g.paymentId)).map((r) => r.status)).toEqual([
      "failed",
      "done",
    ]);
  });

  it("refuses a refund of a gift that is not paid, or is deleted", async () => {
    const { a, refunder } = world;
    const unpaid = await gift(a, { paid: false });
    const removed = await gift(a);
    await direct`
      update app.donations set deleted_at = now(), deleted_by = ${a.owner.userId}::uuid
      where org_id = ${a.orgId}::uuid and id = ${removed.donationId}::uuid
    `;
    await fresh(refunder);
    const one = await post(`${BASE}/refund`, refundBody(a, unpaid, 100), refunder.accessToken);
    expect([one.status, json<{ error: string }>(one).error]).toEqual([409, "not_refundable"]);
    await fresh(refunder);
    expect(
      (await post(`${BASE}/refund`, refundBody(a, removed, 100), refunder.accessToken)).status,
    ).toBe(404);
  });

  it("shows a gift added by hand with its method, filters and exports it, and never refunds it", async () => {
    const { b } = world;
    resetProvider();
    const owner = b.owner;
    const given = await plantManualGift(direct, b.scope, {
      campaignId: b.campaignId,
      method: "bank",
      cents: 1200,
    });
    const listed = await post(
      `${BASE}/list`,
      { communitySlug: b.slug, method: "bank" },
      owner.accessToken,
    );
    expect(listed.status, listed.text).toBe(200);
    expect(givingDonationsListResponse.parse(json(listed)).donations).toMatchObject([
      { id: given.donationId, method: "bank", receiptStatus: "none", receiptNumber: null },
    ]);
    const viewed = await post(
      `${BASE}/get`,
      { communitySlug: b.slug, id: given.donationId },
      owner.accessToken,
    );
    expect(givingDonationDetail.parse(json(viewed))).toMatchObject({
      method: "bank",
      refundableCents: 0,
    });
    await fresh(owner);
    const csv = await post(
      `${BASE}/export`,
      { communitySlug: b.slug, method: "bank" },
      owner.accessToken,
    );
    expect(csv.text).toContain(",Bank transfer,12.00,");
    expect(csv.text).toContain(",No receipt,");
    await fresh(owner);
    const refused = await post(
      `${BASE}/refund`,
      { communitySlug: b.slug, id: given.donationId, amountCents: 100 },
      owner.accessToken,
    );
    expect([refused.status, json<{ error: string }>(refused).error]).toEqual([
      409,
      "not_refundable",
    ]);
    expect(seen).toEqual([]);
    const finance = await post(
      "/v1/giving/finance/get",
      { communitySlug: b.slug },
      owner.accessToken,
    );
    expect(givingFinanceResponse.safeParse(json(finance)).success).toBe(true);
    await direct`delete from app.donations where id = ${given.donationId}::uuid`;
    await direct`delete from app.payments where id = ${given.paymentId}::uuid`;
  });

  // ---- the fresh second factor -----------------------------------------------------------------

  it("needs a fresh second factor to refund, cancel and export, reaches the provider only when fresh, and spends it", async () => {
    const { a, refunder, exporter } = world;
    resetProvider();
    const g = await gift(a);
    const r = await recurringGift(a);

    const exportsBefore = (await auditRows(a.orgId)).filter(
      (x) => x.action === "giving.donation.exported",
    ).length;
    await setFresh(refunder.userId, null);
    const noRefund = await post(`${BASE}/refund`, refundBody(a, g, 100), refunder.accessToken);
    expect([noRefund.status, json<{ error: string }>(noRefund).error]).toEqual([
      403,
      "fresh_required",
    ]);
    const noCancel = await post(
      "/v1/giving/recurring/cancel",
      { communitySlug: a.slug, recurringId: r.recurringId },
      refunder.accessToken,
    );
    expect([noCancel.status, json<{ error: string }>(noCancel).error]).toEqual([
      403,
      "fresh_required",
    ]);
    await setFresh(exporter.userId, null);
    const noExport = await post(`${BASE}/export`, { communitySlug: a.slug }, exporter.accessToken);
    expect([noExport.status, json<{ error: string }>(noExport).error]).toEqual([
      403,
      "fresh_required",
    ]);
    // Nothing reached the provider, and nothing was written.
    expect(seen).toEqual([]);
    expect(await refundRows(a.orgId, g.paymentId)).toEqual([]);
    expect(
      (
        await direct<
          { status: string }[]
        >`select status from app.giving_recurring where id = ${r.recurringId}::uuid`
      )[0]!.status,
    ).toBe("active");
    expect(
      (await auditRows(a.orgId)).filter((x) => x.action === "giving.donation.exported").length,
    ).toBe(exportsBefore);

    // Fresh: it works once, and the factor is spent.
    await fresh(refunder);
    expect((await post(`${BASE}/refund`, refundBody(a, g, 100), refunder.accessToken)).status).toBe(
      200,
    );
    const spent = await post(`${BASE}/refund`, refundBody(a, g, 100), refunder.accessToken);
    expect([spent.status, json<{ error: string }>(spent).error]).toEqual([403, "fresh_required"]);
  });

  // ---- cancelling a recurring gift -------------------------------------------------------------

  it("cancels a recurring gift now, once, with its past payments untouched", async () => {
    const { a, refunder } = world;
    resetProvider();
    const r = await recurringGift(a);
    await fresh(refunder);
    const done = await post(
      "/v1/giving/recurring/cancel",
      { communitySlug: a.slug, recurringId: r.recurringId },
      refunder.accessToken,
    );
    expect(done.status, done.text).toBe(200);
    const calls = callsTo("/cancel");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ account_id: a.accountId, when: "now" });
    expect(calls[0]!.path).toContain("/v1/subscriptions/sub_synth");
    const stored = await direct<{ status: string; cancelled_at: Date | null }[]>`
      select status, cancelled_at from app.giving_recurring where id = ${r.recurringId}::uuid
    `;
    expect(stored[0]!.status).toBe("cancelled");
    expect(stored[0]!.cancelled_at).not.toBeNull();
    expect(await paymentRow(a.orgId, r.paymentId)).toMatchObject({
      status: "paid",
      refunded_cents: 0,
    });
    expect(
      (await auditRows(a.orgId))
        .filter((x) => x.action === "giving.recurring.cancelled")
        .some((x) => x.target_ids.includes(r.recurringId)),
    ).toBe(true);

    // A second cancel is the same cancellation: nothing more goes to the provider.
    await fresh(refunder);
    expect(
      (
        await post(
          "/v1/giving/recurring/cancel",
          { communitySlug: a.slug, recurringId: r.recurringId },
          refunder.accessToken,
        )
      ).status,
    ).toBe(200);
    expect(callsTo("/cancel")).toHaveLength(1);

    // The donation view reads the plan as cancelled.
    const detail = givingDonationDetail.parse(
      json(
        await post(
          `${BASE}/get`,
          { communitySlug: a.slug, id: r.donationId },
          refunder.accessToken,
        ),
      ),
    );
    expect(detail.recurring).toMatchObject({ status: "cancelled" });
    expect(detail.recurring?.payments.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses to cancel a recurring gift that has no subscription yet, or belongs to another community", async () => {
    const { a, b, refunder } = world;
    const r = await recurringGift(a);
    await direct`update app.giving_recurring set status = 'pending', provider_subscription_id = null where id = ${r.recurringId}::uuid`;
    await fresh(refunder);
    const waiting = await post(
      "/v1/giving/recurring/cancel",
      { communitySlug: a.slug, recurringId: r.recurringId },
      refunder.accessToken,
    );
    expect(waiting.status).toBe(409);
    expect(json<{ error: string }>(waiting).error).toBe("not_cancellable");
    const theirs = await recurringGift(b);
    await fresh(refunder);
    expect(
      (
        await post(
          "/v1/giving/recurring/cancel",
          { communitySlug: a.slug, recurringId: theirs.recurringId },
          refunder.accessToken,
        )
      ).status,
    ).toBe(404);
  });

  // ---- soft delete -----------------------------------------------------------------------------

  it("soft-deletes in bulk: the gift leaves lists, totals, Finance and the CSV, and the ledger row stays", async () => {
    const a = await newOrg("delete", { entitled: true });
    const keep = await gift(a, { email: "keep" + "@example.test" });
    const drop = await gift(a, { email: "drop" + "@example.test" });
    const finance = async () =>
      givingFinanceResponse.parse(
        json(await post("/v1/giving/finance/get", { communitySlug: a.slug }, a.owner.accessToken)),
      );
    expect((await finance()).totals).toMatchObject({ grossCents: 10000, gifts: 2, donors: 2 });

    await fresh(a.owner);
    const answer = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, ids: [drop.donationId, newId()] },
      a.owner.accessToken,
    );
    expect(json<{ deleted: number }>(answer).deleted).toBe(1);
    const list = givingDonationsListResponse.parse(
      json(await post(`${BASE}/list`, { communitySlug: a.slug }, a.owner.accessToken)),
    );
    expect(list.donations.map((d) => d.id)).toEqual([keep.donationId]);
    expect((await finance()).totals).toMatchObject({
      grossCents: 5000,
      netCents: 5000,
      gifts: 1,
      donors: 1,
    });
    await fresh(a.owner);
    const csv = await post(`${BASE}/export`, { communitySlug: a.slug }, a.owner.accessToken);
    expect(csv.text).toContain(keep.reference);
    expect(csv.text).not.toContain(drop.reference);
    const totals = await createCampaignRepository({ sql: app, now }).get(a.scope, a.campaignId);
    expect([totals.raisedCents, totals.donations]).toEqual([5000, 1]);

    // The payment row, its provider ids and the audit row all stay.
    expect(await paymentRow(a.orgId, drop.paymentId)).toMatchObject({ status: "paid" });
    const ids = await direct<
      { payment_intent_id: string | null }[]
    >`select payment_intent_id from app.payments where id = ${drop.paymentId}::uuid and org_id = ${a.orgId}::uuid`;
    expect(ids[0]!.payment_intent_id).toBe(drop.intent);
    expect(
      (await auditRows(a.orgId)).filter((x) => x.action === "giving.donation.deleted")[0]!
        .target_ids,
    ).toEqual([drop.donationId]);
    // A deleted gift is gone for a view, and a second delete does nothing.
    expect(
      (
        await post(
          `${BASE}/get`,
          { communitySlug: a.slug, id: drop.donationId },
          a.owner.accessToken,
        )
      ).status,
    ).toBe(404);
    expect(
      json<{ deleted: number }>(
        await post(
          `${BASE}/delete`,
          { communitySlug: a.slug, ids: [drop.donationId] },
          a.owner.accessToken,
        ),
      ).deleted,
    ).toBe(0);
  });

  it("deleting a paid or partly refunded gift needs a fresh second factor; a failed, expired or review gift does not", async () => {
    const { a, manager } = world;
    const paid = await gift(a);
    const partly = await gift(a);
    const failed = await gift(a, { paid: false });
    const expired = await gift(a, { paid: false });
    const review = await gift(a, { paid: false });
    await direct`
      update app.payments set refunded_cents = 1000
      where org_id = ${a.orgId}::uuid and id = ${partly.paymentId}::uuid
    `;
    for (const [g, status] of [
      [failed, "failed"],
      [expired, "expired"],
      [review, "review"],
    ] as const) {
      await direct`
        update app.payments
        set status = ${status},
            review_reason = ${status === "review" ? "amount_mismatch" : null}
        where org_id = ${a.orgId}::uuid and id = ${g.paymentId}::uuid
      `;
    }
    const deletedAt = async (g: Gift) =>
      (
        await direct<{ gone: boolean }[]>`
          select deleted_at is not null as gone from app.donations
          where org_id = ${a.orgId}::uuid and id = ${g.donationId}::uuid
        `
      )[0]!.gone;
    const deletedAudit = async () =>
      (await auditRows(a.orgId)).filter((x) => x.action === "giving.donation.deleted").length;
    const send = (ids: string[]) =>
      post(`${BASE}/delete`, { communitySlug: a.slug, ids }, manager.accessToken);
    const auditBefore = await deletedAudit();

    // Without a fresh factor, a paid or partly refunded gift is refused, and so is a request that
    // mixes it with a gift that could go: nothing is deleted.
    await setFresh(manager.userId, null);
    for (const ids of [
      [paid.donationId],
      [partly.donationId],
      [failed.donationId, paid.donationId],
    ]) {
      const refused = await send(ids);
      expect([refused.status, json<{ error: string }>(refused).error]).toEqual([
        403,
        "fresh_required",
      ]);
    }
    expect([await deletedAt(paid), await deletedAt(partly), await deletedAt(failed)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(await deletedAudit()).toBe(auditBefore);

    // A failed, expired or review gift needs giving.manage alone.
    const plain = await send([failed.donationId, expired.donationId, review.donationId]);
    expect(plain.status).toBe(200);
    expect(json<{ deleted: number }>(plain).deleted).toBe(3);

    // With a fresh factor the paid and the partly refunded gift go, and the factor is spent.
    await fresh(manager);
    const done = await send([paid.donationId, partly.donationId]);
    expect(json<{ deleted: number }>(done).deleted).toBe(2);
    expect([await deletedAt(paid), await deletedAt(partly)]).toEqual([true, true]);
    const again = await gift(a);
    const spent = await send([again.donationId]);
    expect([spent.status, json<{ error: string }>(spent).error]).toEqual([403, "fresh_required"]);
  });

  it("caps a bulk delete at 100 ids", async () => {
    const { a, manager } = world;
    const ids = Array.from({ length: 101 }, () => newId());
    expect(
      (await post(`${BASE}/delete`, { communitySlug: a.slug, ids }, manager.accessToken)).status,
    ).toBe(400);
    expect(
      (
        await post(
          `${BASE}/delete`,
          { communitySlug: a.slug, ids: ids.slice(0, 100) },
          manager.accessToken,
        )
      ).status,
    ).toBe(200);
    expect(
      (await post(`${BASE}/delete`, { communitySlug: a.slug, ids: [] }, manager.accessToken))
        .status,
    ).toBe(400);
  });

  // ---- the CSV ---------------------------------------------------------------------------------

  it("exports the CSV with the column set, quotes a formula, shows Anonymous, and is audited", async () => {
    const a = await newOrg("csv", { entitled: true });
    const formula = await gift(a, {
      name: FORMULA_NAME,
      email: "csv.one" + "@example.test",
      amount: 1234,
    });
    const hidden = await gift(a, {
      anonymous: true,
      name: "Hidden Person",
      email: "csv.two" + "@example.test",
    });
    await fresh(a.owner);
    await post(`${BASE}/refund`, refundBody(a, formula, 234), a.owner.accessToken);
    await fresh(a.owner);
    const answer = await post(`${BASE}/export`, { communitySlug: a.slug }, a.owner.accessToken);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers.get("content-type")).toContain("text/csv");
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const lines = answer.text.split("\r\n");
    expect(lines[0]).toBe(
      "Donor,Email,Campaign,Type,Method,Amount,Refunded,Date,Status,Receipt,Reference",
    );
    expect(lines.filter((l) => l !== "")).toHaveLength(3);
    const formulaLine = lines.find((l) => l.includes(formula.reference))!;
    // The formula is made text and quoted, so a spreadsheet does not run it.
    expect(
      formulaLine.startsWith(
        `"'=HYPERLINK(""x"")",csv.one@example.test,Roof appeal,One-off,Card,12.34,2.34,2026-12-14,Partly refunded,Not sent,`,
      ),
    ).toBe(true);
    const hiddenLine = lines.find((l) => l.includes(hidden.reference))!;
    expect(hiddenLine.startsWith("Anonymous,csv.two@example.test,")).toBe(true);
    expect(answer.text).not.toContain("Hidden Person");

    const exported = (await auditRows(a.orgId)).filter(
      (x) => x.action === "giving.donation.exported",
    );
    expect(exported).toHaveLength(1);
    expect(exported[0]!.target_ids).toEqual([a.scope.communityId]);
    expect(JSON.stringify(capturedLogs)).toContain('"rows":2');
    expect(JSON.stringify(capturedLogs)).not.toContain("csv.one");

    // The filters apply to the export too.
    await fresh(a.owner);
    const narrowed = await post(
      `${BASE}/export`,
      { communitySlug: a.slug, status: "refunded" },
      a.owner.accessToken,
    );
    expect(narrowed.text.split("\r\n").filter((l) => l !== "")).toHaveLength(1);
  });

  it("answers 413 above 50,000 rows and exports 50,000", async () => {
    const a = await newOrg("cap", { entitled: true });
    await bulkGifts(a, 50_001, "gv_cap_");
    await fresh(a.owner);
    const over = await post(`${BASE}/export`, { communitySlug: a.slug }, a.owner.accessToken);
    expect([over.status, json<{ error: string }>(over).error]).toEqual([413, "export_too_large"]);
    expect(
      (await auditRows(a.orgId)).filter((x) => x.action === "giving.donation.exported"),
    ).toEqual([]);
    // Narrowing the dates brings it under the cap.
    await fresh(a.owner);
    const narrowed = await post(
      `${BASE}/export`,
      { communitySlug: a.slug, from: "2026-12-15" },
      a.owner.accessToken,
    );
    expect(narrowed.status).toBe(200);
  }, 240_000);

  // ---- resending a receipt ---------------------------------------------------------------------

  it("resends a receipt that failed, and audits it", async () => {
    const { a, manager } = world;
    sent.length = 0;
    const g = await gift(a);
    mailDown = true;
    await createReceiptsRepository({
      sql: app,
      now,
      sealer: plainSealer(),
      mail,
      defaultWording: async () => null,
    }).sendPending(a.scope);
    mailDown = false;
    const before = givingDonationDetail.parse(
      json(
        await post(`${BASE}/get`, { communitySlug: a.slug, id: g.donationId }, manager.accessToken),
      ),
    );
    expect(before.receiptStatus).toBe("failed");
    const resent = await post(
      `${BASE}/resend-receipt`,
      { communitySlug: a.slug, id: g.donationId },
      manager.accessToken,
    );
    expect(json<{ outcome: string }>(resent).outcome).toBe("sent");
    expect(sent.at(-1)?.to).toBe(DONOR_EMAIL);
    const after = givingDonationDetail.parse(
      json(
        await post(`${BASE}/get`, { communitySlug: a.slug, id: g.donationId }, manager.accessToken),
      ),
    );
    expect(after.receiptStatus).toBe("sent");
    expect(
      (await auditRows(a.orgId)).some(
        (x) => x.action === "giving.receipt.resent" && x.target_ids.includes(g.donationId),
      ),
    ).toBe(true);
  });

  // ---- Finance ---------------------------------------------------------------------------------

  it("reads Finance net of refunds, groups top donors by email, opens at most ten names, and never opens an anonymous one", async () => {
    const a = await newOrg("finance", { entitled: true });
    // Twelve donors. The first gave twice, so the groups are by email, not by gift.
    const first = await gift(a, {
      amount: 9000,
      name: "Donor 00",
      email: "donor00" + "@example.test",
    });
    await gift(a, { amount: 2000, name: "Donor 00", email: "donor00" + "@example.test" });
    for (let i = 1; i < 11; i += 1) {
      await gift(a, {
        amount: 1000 + i * 100,
        name: `Donor ${String(i).padStart(2, "0")}`,
        email: `donor${String(i).padStart(2, "0")}@example.test`,
      });
    }
    await gift(a, {
      amount: 6000,
      anonymous: true,
      name: "Quiet Donor",
      email: "quiet" + "@example.test",
    });
    await gift(a, { amount: 3000, name: null, email: null, paid: false });
    await fresh(a.owner);
    await post(`${BASE}/refund`, refundBody(a, first, 4000), a.owner.accessToken);

    opened.length = 0;
    const answer = await post(
      "/v1/giving/finance/get",
      { communitySlug: a.slug },
      a.owner.accessToken,
    );
    expect(answer.status, answer.text).toBe(200);
    const finance = givingFinanceResponse.parse(json(answer));
    const gross =
      9000 + 2000 + [...Array(10)].reduce((n, _, i) => n + 1000 + (i + 1) * 100, 0) + 6000;
    expect(finance.totals).toMatchObject({
      grossCents: gross,
      refundedCents: 4000,
      netCents: gross - 4000,
      gifts: 13,
      donors: 12,
    });
    expect(finance.byType.once).toMatchObject({ netCents: gross - 4000, gifts: 13 });
    expect(finance.byType.recurring).toEqual({ netCents: 0, gifts: 0 });
    expect(finance.campaigns[0]).toMatchObject({
      title: "Roof appeal",
      raisedCents: gross - 4000,
      gifts: 13,
    });
    // Ten rows, the biggest net first: donor 00 gave 11,000 and had 4,000 refunded.
    expect(finance.topDonors).toHaveLength(10);
    expect(finance.topDonors[0]).toMatchObject({ donor: "Donor 00", netCents: 7000, gifts: 2 });
    expect(finance.topDonors[1]).toMatchObject({ donor: "Anonymous", netCents: 6000 });
    expect(finance.topDonors.map((d) => d.netCents)).toEqual(
      [...finance.topDonors.map((d) => d.netCents)].sort((x, y) => y - x),
    );
    expect(JSON.stringify(finance)).not.toContain("example.test");
    // Nine names were opened: the ten rows less the anonymous donor, whose name is never opened.
    expect(opened.filter((l) => l.endsWith("donor_name"))).toHaveLength(9);
    expect(JSON.stringify(finance)).not.toContain("Quiet Donor");
    expect(finance.receipts.recent.length).toBeGreaterThan(0);
    expect(finance.receipts.notSent).toBe(13);
  });

  it("leaves a donor whose net given is zero out of the top donors", async () => {
    const a = await newOrg("refunded", { entitled: true });
    const refunded = await gift(a, {
      amount: 5000,
      name: "Refunded Donor",
      email: "refunded.one" + "@example.test",
    });
    await gift(a, { amount: 700, name: "Kept Donor", email: "kept.one" + "@example.test" });
    await fresh(a.owner);
    await post(`${BASE}/refund`, refundBody(a, refunded, 5000), a.owner.accessToken);
    const finance = givingFinanceResponse.parse(
      json(await post("/v1/giving/finance/get", { communitySlug: a.slug }, a.owner.accessToken)),
    );
    expect(finance.topDonors.map((d) => d.donor)).toEqual(["Kept Donor"]);
    expect(JSON.stringify(finance.topDonors)).not.toContain("Refunded Donor");
  });

  it("shows an anonymous donor as Anonymous in the top donors", async () => {
    const a = await newOrg("quiet", { entitled: true });
    await gift(a, {
      amount: 8000,
      anonymous: true,
      name: "Quiet Donor",
      email: "quiet.one" + "@example.test",
    });
    await gift(a, { amount: 100, name: "Other", email: "other.one" + "@example.test" });
    const finance = givingFinanceResponse.parse(
      json(await post("/v1/giving/finance/get", { communitySlug: a.slug }, a.owner.accessToken)),
    );
    expect(finance.topDonors[0]).toMatchObject({ donor: "Anonymous", netCents: 8000 });
    expect(JSON.stringify(finance)).not.toContain("Quiet Donor");
  });

  it("counts a lost dispute and a disputed gift out of the totals", async () => {
    const a = await newOrg("dispute", { entitled: true });
    await gift(a, { amount: 5000, email: "d1" + "@example.test" });
    const disputed = await gift(a, { amount: 7000, email: "d2" + "@example.test" });
    await apply(a, { kind: "dispute_created", paymentIntentId: disputed.intent });
    const finance = givingFinanceResponse.parse(
      json(await post("/v1/giving/finance/get", { communitySlug: a.slug }, a.owner.accessToken)),
    );
    expect(finance.totals).toMatchObject({ grossCents: 5000, gifts: 1 });
    const list = givingDonationsListResponse.parse(
      json(
        await post(
          `${BASE}/list`,
          { communitySlug: a.slug, status: "disputed" },
          a.owner.accessToken,
        ),
      ),
    );
    expect(list.donations.map((d) => d.id)).toEqual([disputed.donationId]);
  });

  it("answers 404 off the API hostname and 401 with no session", async () => {
    const { a } = world;
    const wrongHost = await fetch(`http://127.0.0.1:${PORT}${BASE}/list`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "auth.au.example.test",
      },
      body: JSON.stringify({ communitySlug: a.slug }),
    });
    expect(wrongHost.status).toBe(404);
    expect((await post(`${BASE}/list`, { communitySlug: a.slug })).status).toBe(401);
    expect(
      (await post(`${BASE}/list`, { communitySlug: a.slug, page: 0 }, a.owner.accessToken)).status,
    ).toBe(400);
    expect(
      (
        await post(
          `${BASE}/refund`,
          { communitySlug: a.slug, id: newId(), amountCents: 0 },
          a.owner.accessToken,
        )
      ).status,
    ).toBe(400);
  });
});
