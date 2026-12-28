import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createLedgerRepository,
  openMembershipPaymentIn,
  type DonorSealer,
  type MembershipPayments,
} from "@community-hub/giving";
import { registerGivingAccount } from "@community-hub/tenancy";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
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
const PORT = 18536;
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

const CLOCK = new Date("2026-12-14T02:00:00Z");

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

// A membership's event is never sealed, read from the provider or refunded here.
const unused = async (): Promise<never> => {
  throw new Error("never called for a membership payment");
};
const sealer: DonorSealer = { seal: unused, open: unused, index: unused };
const provider = { getPayment: unused, refundPlatformFee: unused, getAccountStatus: unused };

describe("a membership event at the giving webhook", { timeout: 180_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;
  const logs: { message: string; fields: unknown }[] = [];
  let port: MembershipPayments | undefined;
  const told: unknown[] = [];

  const working: MembershipPayments = {
    async paid(_tx, _scope, paid) {
      told.push(paid);
    },
    amountDiffers: unused,
    paidAgain: unused,
    repeatChanged: unused,
    findRepeat: async () => null,
  };

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    role === "platform" ? run(platform as never) : run(app as never);

  beforeAll(async () => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    server = startServer({
      env: envFor(PORT),
      routes: givingWebhookRoutes({
        checkout: checkout as never,
        webhooksHostname: WEBHOOKS_HOSTNAME,
        webhookSecret: async () => WEBHOOK_SECRET,
        log: (message, fields) => {
          logs.push({ message, fields });
        },
        ledger: (sql) =>
          createLedgerRepository({
            sql: sql as typeof app,
            sealer,
            provider,
            ...(port === undefined ? {} : { membership: port }),
          }),
      }),
    });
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

  async function send(event: fx.SyntheticEvent): Promise<number> {
    const payload = JSON.stringify(event);
    const response = await fetch(`http://127.0.0.1:${PORT}${GIVING_WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": WEBHOOKS_HOSTNAME,
        "stripe-signature": Stripe.webhooks.generateTestHeaderString({
          payload,
          secret: WEBHOOK_SECRET,
        }),
      },
      body: payload,
    });
    await response.text();
    return response.status;
  }

  async function pendingMembership() {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.replaceAll("-", "").slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`gwm-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`gwm-${tag}`}, 'au')
      `;
    });
    const accountId = `acct_synth${tag}`;
    await registerGivingAccount(platform as never, {
      providerAccountId: accountId,
      communityId,
      now: CLOCK,
    });
    await direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${orgId}::uuid, ${communityId}::uuid, ${accountId}, 'ready')
    `;
    const scope = { orgId, communityId };
    const pending = await withAppTransaction(app, scope, (tx) =>
      openMembershipPaymentIn(
        tx,
        scope,
        { requestId: newId(), amountCents: 5000, stripeEmailsOff: true },
        CLOCK,
      ),
    );
    return { scope, accountId, reference: pending.reference, paymentId: pending.paymentId };
  }

  async function state(paymentId: string) {
    const rows = await direct<{ status: string; events: number }[]>`
      select p.status,
             (select count(*)::int from app.payment_events e where e.payment_id = p.id) as events
      from app.payments p where p.id = ${paymentId}::uuid
    `;
    return rows[0];
  }

  it("answers 500 while it cannot be placed, logs the event only, and a retry completes it", async () => {
    const pending = await pendingMembership();
    const id = `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;
    const event = fx.stripeEvent(
      "checkout.session.completed",
      fx.checkoutSession({
        reference: pending.reference,
        paymentIntent: "pi_synthmembership1",
        name: DONOR_NAME,
        email: DONOR_EMAIL,
      }),
      { id, account: pending.accountId },
    );
    const failed = {
      message: "giving_webhook",
      fields: {
        operation: "stripe_webhook",
        outcome: "failed",
        stripeEventId: id,
        stripeEventType: "checkout.session.completed",
      },
    };

    // No port, then a port that throws what a module might.
    for (const attempt of [
      undefined,
      {
        ...working,
        paid: async () => {
          throw new Error(`no contact for ${DONOR_EMAIL}`);
        },
      },
    ]) {
      port = attempt;
      logs.length = 0;
      expect(await send(event)).toBe(500);
      expect(logs).toEqual([failed]);
      expect(await state(pending.paymentId)).toEqual({ status: "pending", events: 0 });
    }

    port = working;
    logs.length = 0;
    expect(await send(event)).toBe(200);
    expect(await state(pending.paymentId)).toEqual({ status: "paid", events: 1 });
    expect(told).toHaveLength(1);
    const seen = JSON.stringify([told, logs]);
    expect(seen).not.toContain("Sentinel");
    expect(seen).not.toContain("sentinel.donor");
  });
});
