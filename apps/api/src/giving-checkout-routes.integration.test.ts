import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  givingCheckoutReadResponse,
  givingCheckoutResponse,
} from "@community-hub/contracts/giving";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createCampaignRepository,
  createPaymentsRepository,
  createRateLimiter,
} from "@community-hub/giving";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createOriginsRepository } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { PaymentError, type CheckoutInput, type PaymentProvider } from "@community-hub/payments";
import { registerGivingAccount, recordStripeEmailsOff } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { givingCheckoutRoutes } from "./giving-checkout-routes.js";
import type { TurnstileResult } from "./turnstile.js";
import { startServer } from "./server.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18534;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const CREATE = "/v1/public/giving/checkouts";
const RETURN_ORIGIN = "https://parish.example.test";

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

async function post(
  pathName: string,
  body: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
    ...extra,
  });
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

async function get(pathName: string): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    headers: { "x-community-hub-hostname": API_HOSTNAME },
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

// The injected clock: 13:00 on 14 Dec 2026 in Sydney.
const CLOCK = new Date("2026-12-14T02:00:00Z");

// Synthetic sentinels, split so no scanner matches them.
const IP_SENTINEL = "203.0.113." + "77";
const TURNSTILE_TOKEN = "turnstile-token-" + "sentinel";

type Scope = { orgId: string; communityId: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("giving public checkout real-database integration", { timeout: 120_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;
  const capturedLogs: unknown[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  let clockOffset = 0;
  let tick = 0;
  const now = () => new Date(CLOCK.getTime() + clockOffset + tick++);

  // A fake GivingJar and a fake Turnstile: neither touches the network.
  const createCalls: { account: string; input: CheckoutInput }[] = [];
  let providerError: PaymentError | undefined;
  let sessionCounter = 0;
  const provider: PaymentProvider = new Proxy({} as PaymentProvider, {
    get:
      (_target, name: string) =>
      async (...args: unknown[]) => {
        if (name !== "createCheckout") {
          throw new Error(`unexpected provider call ${name}`);
        }
        createCalls.push({ account: args[0] as string, input: args[1] as CheckoutInput });
        if (providerError !== undefined) {
          throw providerError;
        }
        sessionCounter += 1;
        return {
          providerRef: `cs_test_synthetic${sessionCounter}`,
          url: `https://checkout.example.test/pay/${sessionCounter}`,
          expiresAt: "2026-12-15T02:00:00Z",
        };
      },
  });
  let turnstile: TurnstileResult = "passed";
  let returnOrigin: string | undefined = RETURN_ORIGIN;

  const deps = () => ({
    checkout,
    now,
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    provider,
    verifyTurnstile: async () => turnstile,
    rateLimitKey: async () => new Uint8Array(32).fill(9),
    returnOrigin: async () => {
      if (returnOrigin === undefined) {
        throw new PaymentError("provider_unavailable");
      }
      return returnOrigin;
    },
    ports: (sql: unknown) => ({
      payments: createPaymentsRepository({ sql: sql as typeof app, now }),
      limiter: createRateLimiter({ sql: sql as typeof app, now }),
    }),
  });

  beforeAll(async () => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    server = startServer({ env: envFor(PORT), routes: givingCheckoutRoutes(deps() as never) });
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

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6).replace(/[0-9]/g, "x")}`;

  async function newCommunity(
    label: string,
    options: {
      entitled?: boolean;
      status?: "ready" | "in_progress";
      emailsOff?: boolean;
      account?: boolean;
    } = {},
  ) {
    const { entitled = true, status = "ready", emailsOff = true, account = true } = options;
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`gck-${label}-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`gck-${label}-${tag}`}, 'au')
      `;
    });
    const planKey = `synth_checkout_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitled ? [{ key: "module.giving", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    const scope: Scope = { orgId, communityId };
    const accountId = `acct_synth${tag}`;
    if (account) {
      await registerGivingAccount(platform as never, {
        providerAccountId: accountId,
        communityId,
        now: CLOCK,
      });
      if (emailsOff) {
        await recordStripeEmailsOff(platform as never, {
          communityId,
          operatorUserId: newId(),
          now: CLOCK,
        });
      }
      await direct`
        insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
        values (${orgId}::uuid, ${communityId}::uuid, ${accountId}, ${status})
      `;
    }
    return { scope, accountId };
  }

  async function newCampaign(
    scope: Scope,
    overrides: Partial<Parameters<ReturnType<typeof createCampaignRepository>["create"]>[1]> = {},
  ) {
    const repo = createCampaignRepository({ sql: app, now });
    return withRequest({ requestId: REQUEST_ID }, () =>
      repo.create(
        scope,
        {
          title: unique("Roof appeal"),
          description: "Synthetic appeal",
          status: "active",
          goalCents: null,
          startDate: null,
          endDate: null,
          presetAmountsCents: [2500, 5000],
          allowRecurring: false,
          showGoal: false,
          showRaised: false,
          splits: [
            { name: "Tiles", description: null, iconFileId: null },
            { name: "Bells", description: null, iconFileId: null },
          ],
          ...overrides,
        },
        { userId: newId() },
      ),
    );
  }

  function body(communityId: string, campaign: string, overrides: Record<string, unknown> = {}) {
    return {
      community: communityId,
      campaign,
      amount_cents: 5000,
      frequency: "once",
      anonymous: false,
      turnstile_token: TURNSTILE_TOKEN,
      return_path: "/give/thanks",
      ...overrides,
    };
  }

  // A different address for each call keeps one test's requests from filling another's counter.
  let nextAddress = 1;
  const ipHeader = () => ({ "x-community-hub-client-ip": `198.51.100.${nextAddress++ % 250}` });

  async function paymentRows(scope: Scope) {
    return direct<{ status: string; checkout_session_id: string | null; reference: string }[]>`
      select status, checkout_session_id, reference from app.payments
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      order by created_at
    `;
  }

  async function limiterRows(scope: Scope) {
    return direct<{ key_hash: Buffer; count: number }[]>`
      select key_hash, count from app.giving_rate_limits
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
  }

  // ---- the order of the checks ---------------------------------------------------------------

  it("a Turnstile failure answers 403, and an unreachable Turnstile 503, before anything is counted or written", async () => {
    const { scope } = await newCommunity("t");
    const campaign = await newCampaign(scope);
    createCalls.length = 0;
    turnstile = "failed";
    try {
      const failed = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(failed.status).toBe(403);
      expect(json<{ error: string }>(failed).error).toBe("turnstile_failed");
      turnstile = "unavailable";
      const down = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(down.status).toBe(503);
      expect(json<{ error: string }>(down).error).toBe("unavailable");
    } finally {
      turnstile = "passed";
    }
    expect(createCalls).toEqual([]);
    expect(await paymentRows(scope)).toEqual([]);
    expect(await limiterRows(scope)).toEqual([]);
  });

  it("the eleventh request in a minute from one address answers 429, and another address or minute is let through", async () => {
    const { scope } = await newCommunity("r");
    const campaign = await newCampaign(scope);
    createCalls.length = 0;
    const address = { "x-community-hub-client-ip": "192.0.2.10" };
    for (let i = 0; i < 10; i += 1) {
      const ok = await post(CREATE, body(scope.communityId, campaign.id), address);
      expect(ok.status, `request ${i + 1}`).toBe(201);
    }
    const limited = await post(CREATE, body(scope.communityId, campaign.id), address);
    expect(limited.status).toBe(429);
    expect(json<{ error: string }>(limited).error).toBe("rate_limited");
    expect(createCalls).toHaveLength(10);
    expect(await paymentRows(scope)).toHaveLength(10);
    // Another address has its own count.
    const other = await post(CREATE, body(scope.communityId, campaign.id), {
      "x-community-hub-client-ip": "192.0.2.11",
    });
    expect(other.status).toBe(201);
    // The same address in a later minute starts again, and rows older than two minutes are removed.
    clockOffset += 3 * 60_000;
    const later = await post(CREATE, body(scope.communityId, campaign.id), address);
    expect(later.status).toBe(201);
    const left = await limiterRows(scope);
    expect(left.every((row) => row.count === 1)).toBe(true);
    expect(left).toHaveLength(1);
  });

  it("the rate limit is per community: the same address is counted separately in another", async () => {
    const a = await newCommunity("pa");
    const b = await newCommunity("pb");
    const campaignA = await newCampaign(a.scope);
    const campaignB = await newCampaign(b.scope);
    const address = { "x-community-hub-client-ip": "192.0.2.20" };
    for (let i = 0; i < 10; i += 1) {
      await post(CREATE, body(a.scope.communityId, campaignA.id), address);
    }
    expect((await post(CREATE, body(a.scope.communityId, campaignA.id), address)).status).toBe(429);
    expect((await post(CREATE, body(b.scope.communityId, campaignB.id), address)).status).toBe(201);
  });

  it("counts a community id in another letter case against the same limit", async () => {
    const { scope } = await newCommunity("rc");
    const campaign = await newCampaign(scope);
    const address = { "x-community-hub-client-ip": "192.0.2.41" };
    for (let i = 0; i < 10; i += 1) {
      await post(CREATE, body(scope.communityId, campaign.id), address);
    }
    const answer = await post(CREATE, body(scope.communityId.toUpperCase(), campaign.id), address);
    expect(answer.status, answer.text).toBe(429);
  });

  it("a campaign that is inactive, not started or ended answers 409 campaign_closed and writes nothing", async () => {
    const { scope } = await newCommunity("c");
    createCalls.length = 0;
    const closed = [
      await newCampaign(scope, { status: "inactive" }),
      await newCampaign(scope, { startDate: "2026-12-15" }),
      await newCampaign(scope, { startDate: "2026-12-01", endDate: "2026-12-13" }),
    ];
    for (const campaign of closed) {
      const answer = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(answer.status).toBe(409);
      expect(json<{ error: string }>(answer).error).toBe("campaign_closed");
    }
    const missing = await post(CREATE, body(scope.communityId, newId()), ipHeader());
    expect(missing.status).toBe(404);
    expect(json<{ error: string }>(missing).error).toBe("campaign_not_found");
    expect(createCalls).toEqual([]);
    expect(await paymentRows(scope)).toEqual([]);
  });

  it("takes a campaign by slug as well as by id", async () => {
    const { scope } = await newCommunity("s");
    const campaign = await newCampaign(scope);
    const answer = await post(CREATE, body(scope.communityId, campaign.slug), ipHeader());
    expect(answer.status, answer.text).toBe(201);
  });

  it("answers 409 payments_not_ready until the account is Ready and the Stripe-emails step is recorded", async () => {
    createCalls.length = 0;
    const cases = [
      await newCommunity("n1", { status: "in_progress" }),
      await newCommunity("n2", { emailsOff: false }),
      await newCommunity("n3", { account: false }),
    ];
    for (const { scope } of cases) {
      const campaign = await newCampaign(scope);
      const answer = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(answer.status).toBe(409);
      expect(json<{ error: string }>(answer).error).toBe("payments_not_ready");
      expect(await paymentRows(scope)).toEqual([]);
    }
    expect(createCalls).toEqual([]);
  });

  it("holds the amount to A$1 through A$100,000", async () => {
    const { scope } = await newCommunity("a");
    const campaign = await newCampaign(scope);
    for (const amount_cents of [99, 10_000_001]) {
      const answer = await post(
        CREATE,
        body(scope.communityId, campaign.id, { amount_cents }),
        ipHeader(),
      );
      expect(answer.status, String(amount_cents)).toBe(400);
      expect(json<{ error: string }>(answer).error).toBe("amount_out_of_range");
    }
    for (const amount_cents of [100, 10_000_000]) {
      const answer = await post(
        CREATE,
        body(scope.communityId, campaign.id, { amount_cents }),
        ipHeader(),
      );
      expect(answer.status, String(amount_cents)).toBe(201);
    }
    expect((await paymentRows(scope)).map((p) => p.status)).toEqual(["pending", "pending"]);
  });

  it("refuses a recurring frequency the campaign does not allow, and sends one it does", async () => {
    const { scope } = await newCommunity("q");
    const oneOff = await newCampaign(scope);
    const recurring = await newCampaign(scope, { allowRecurring: true });
    createCalls.length = 0;
    const refused = await post(
      CREATE,
      body(scope.communityId, oneOff.id, { frequency: "month" }),
      ipHeader(),
    );
    expect(refused.status).toBe(400);
    expect(json<{ error: string }>(refused).error).toBe("recurring_not_allowed");
    expect(createCalls).toEqual([]);
    const allowed = await post(
      CREATE,
      body(scope.communityId, recurring.id, { frequency: "month" }),
      ipHeader(),
    );
    expect(allowed.status).toBe(201);
    expect(createCalls[0]?.input.frequency).toBe("month");
  });

  it("answers 409 recurring_not_available when GivingJar refuses a fixed fee on a recurring gift, and fails the pending row", async () => {
    const { scope } = await newCommunity("f");
    const campaign = await newCampaign(scope, { allowRecurring: true });
    providerError = new PaymentError("fee_not_supported");
    try {
      const answer = await post(
        CREATE,
        body(scope.communityId, campaign.id, { frequency: "week" }),
        ipHeader(),
      );
      expect(answer.status).toBe(409);
      expect(json<{ error: string }>(answer).error).toBe("recurring_not_available");
      providerError = new PaymentError("provider_unavailable");
      const down = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(down.status).toBe(502);
      expect(json<{ error: string }>(down).error).toBe("provider_unavailable");
      expect(down.text).not.toContain("GivingJar");
    } finally {
      providerError = undefined;
    }
    expect((await paymentRows(scope)).map((p) => p.status)).toEqual(["failed", "failed"]);
  });

  it("needs splits to name the campaign's splits, once each, and to add up to the amount", async () => {
    const { scope } = await newCommunity("p");
    const campaign = await newCampaign(scope);
    createCalls.length = 0;
    const bad = [
      [{ name: "Roof", cents: 5000 }],
      [{ name: "Tiles", cents: 4000 }],
      [
        { name: "Tiles", cents: 3000 },
        { name: "Bells", cents: 3000 },
      ],
      [
        { name: "Tiles", cents: 2500 },
        { name: "Tiles", cents: 2500 },
      ],
    ];
    for (const splits of bad) {
      const answer = await post(
        CREATE,
        body(scope.communityId, campaign.id, { splits }),
        ipHeader(),
      );
      expect(answer.status, JSON.stringify(splits)).toBe(400);
      expect(json<{ error: string }>(answer).error).toBe("splits_invalid");
    }
    expect(createCalls).toEqual([]);
    const good = await post(
      CREATE,
      body(scope.communityId, campaign.id, {
        splits: [
          { name: "Tiles", cents: 3000 },
          { name: "Bells", cents: 2000 },
        ],
      }),
      ipHeader(),
    );
    expect(good.status).toBe(201);
    const stored = await direct<{ splits: unknown }[]>`
      select splits from app.donations where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
    `;
    expect(stored[0]?.splits).toEqual([
      { name: "Tiles", cents: 3000 },
      { name: "Bells", cents: 2000 },
    ]);
  });

  // ---- success -------------------------------------------------------------------------------

  it("writes one pending payment and donation, makes one GivingJar call, and answers 201 with the url", async () => {
    const { scope, accountId } = await newCommunity("ok");
    const campaign = await newCampaign(scope, { allowRecurring: true });
    createCalls.length = 0;
    const answer = await post(
      CREATE,
      body(scope.communityId, campaign.id, { amount_cents: 7500, anonymous: true }),
      ipHeader(),
    );
    expect(answer.status, answer.text).toBe(201);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const parsed = givingCheckoutResponse.parse(json(answer));
    expect(parsed.url).toMatch(/^https:\/\/checkout\.example\.test\/pay\//);

    const rows = await paymentRows(scope);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending" });
    expect(rows[0]?.checkout_session_id).toMatch(/^cs_test_synthetic/);

    expect(createCalls).toHaveLength(1);
    const call = createCalls[0]!;
    expect(call.account).toBe(accountId);
    expect(call.input).toEqual({
      reference: rows[0]?.reference,
      amountMinor: 7500,
      frequency: "once",
      description: campaign.title,
      successUrl: `${RETURN_ORIGIN}/give/thanks?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${RETURN_ORIGIN}/give/thanks`,
      collectBillingAddress: false,
    });
    expect(new URL(call.input.cancelUrl).search).toBe("");
    const donation = await direct<
      { frequency: string; anonymous: boolean; donor_name: unknown; donor_email: unknown }[]
    >`
      select frequency, anonymous, donor_name, donor_email from app.donations
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    expect(donation).toEqual([
      { frequency: "once", anonymous: true, donor_name: null, donor_email: null },
    ]);
  });

  it("answers 502 and creates nothing when the giving secret cannot give a return origin", async () => {
    const { scope } = await newCommunity("ro");
    const campaign = await newCampaign(scope);
    returnOrigin = undefined;
    try {
      const answer = await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
      expect(answer.status).toBe(502);
    } finally {
      returnOrigin = RETURN_ORIGIN;
    }
    expect(await paymentRows(scope)).toEqual([]);
  });

  // ---- the request itself ----------------------------------------------------------------------

  it("answers 404 off the API hostname, 415 for a non-JSON body, and 400 for a bad or extra field", async () => {
    const { scope } = await newCommunity("h");
    const campaign = await newCampaign(scope);
    const good = body(scope.communityId, campaign.id);
    const wrongHost = await fetch(`http://127.0.0.1:${PORT}${CREATE}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "auth.au.example.test",
      },
      body: JSON.stringify(good),
    });
    expect(wrongHost.status).toBe(404);
    const text = await fetch(`http://127.0.0.1:${PORT}${CREATE}`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-community-hub-hostname": API_HOSTNAME },
      body: JSON.stringify(good),
    });
    expect(text.status).toBe(415);
    for (const bad of [
      { ...good, donor_email: "x@example.test" },
      { ...good, return_path: "https://evil.example.test/" },
      { ...good, return_path: "//evil.example.test/" },
      { ...good, return_path: "/ok?x=1" },
      { ...good, frequency: "day" },
      { ...good, community: "not-a-uuid" },
      { ...good, amount_cents: 50.5 },
    ]) {
      expect((await post(CREATE, bad, ipHeader())).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await paymentRows(scope)).toEqual([]);
  });

  it("answers 404 for an unknown community and one without module.giving", async () => {
    const unentitled = await newCommunity("u", { entitled: false });
    expect((await post(CREATE, body(newId(), newId()), ipHeader())).status).toBe(404);
    expect(
      (await post(CREATE, body(unentitled.scope.communityId, newId()), ipHeader())).status,
    ).toBe(404);
  });

  // ---- the parish's websites -------------------------------------------------------------------

  const listWebsite = (scope: Scope, origin: string) =>
    createOriginsRepository({ sql: app }).save(scope, [origin], CLOCK);

  async function donationRows(scope: Scope) {
    return direct`
      select 1 from app.donations
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
  }

  it("starts a checkout for one of the parish's listed websites", async () => {
    const { scope } = await newCommunity("wl");
    const campaign = await newCampaign(scope);
    await listWebsite(scope, "https://www.parish-one.example.test");
    const answer = await post(CREATE, body(scope.communityId, campaign.id), {
      ...ipHeader(),
      origin: "https://www.parish-one.example.test",
    });
    expect(answer.status, answer.text).toBe(201);
    expect(await paymentRows(scope)).toHaveLength(1);
  });

  it("answers another site's page as an unknown community, writing and calling nothing", async () => {
    const mine = await newCommunity("wm");
    const theirs = await newCommunity("wt");
    const campaign = await newCampaign(mine.scope);
    await listWebsite(mine.scope, "https://www.parish-two.example.test");
    await listWebsite(theirs.scope, "https://www.parish-three.example.test");
    createCalls.length = 0;
    const seen = (answer: Answer) => ({
      status: answer.status,
      text: answer.text,
      headers: [...answer.headers.keys()].filter((name) => name !== "date"),
    });
    const unknown = await post(CREATE, body(newId(), campaign.id), ipHeader());
    expect(unknown.status).toBe(404);
    for (const origin of [
      "https://evil.example.test",
      "https://www.parish-three.example.test",
      "http://www.parish-two.example.test",
      "https://www.parish-two.example.test:8443",
      "https://www.parish-two.example.test.",
      "https://www.parish-two.example.test/",
      "null",
      "",
    ]) {
      const answer = await post(CREATE, body(mine.scope.communityId, campaign.id), {
        ...ipHeader(),
        origin,
      });
      expect(seen(answer), origin).toEqual(seen(unknown));
    }
    expect(createCalls).toEqual([]);
    expect(await paymentRows(mine.scope)).toEqual([]);
    expect(await donationRows(mine.scope)).toEqual([]);
    expect(await limiterRows(mine.scope)).toEqual([]);
  });

  it("asks Turnstile before it says whether a website is listed", async () => {
    const { scope } = await newCommunity("wc");
    const campaign = await newCampaign(scope);
    turnstile = "failed";
    try {
      const answer = await post(CREATE, body(scope.communityId, campaign.id), {
        ...ipHeader(),
        origin: "https://evil.example.test",
      });
      expect(answer.status).toBe(403);
    } finally {
      turnstile = "passed";
    }
  });

  // ---- the thank-you read ----------------------------------------------------------------------

  it("reads a gift by session id inside its own community, with no personal field and no provider call", async () => {
    const a = await newCommunity("ta");
    const b = await newCommunity("tb");
    const campaignA = await newCampaign(a.scope);
    const campaignB = await newCampaign(b.scope);
    const made = await post(
      CREATE,
      body(a.scope.communityId, campaignA.id, { amount_cents: 4200 }),
      ipHeader(),
    );
    expect(made.status).toBe(201);
    await post(CREATE, body(b.scope.communityId, campaignB.id), ipHeader());
    const session = (await paymentRows(a.scope))[0]?.checkout_session_id as string;
    createCalls.length = 0;

    const read = await get(`${CREATE}/${session}?community=${a.scope.communityId}`);
    expect(read.status, read.text).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    const parsed = givingCheckoutReadResponse.parse(json(read));
    expect(parsed).toEqual({
      status: "pending",
      amount_cents: 4200,
      campaign_title: campaignA.title,
      frequency: "once",
    });
    expect(Object.keys(json(read)).sort()).toEqual([
      "amount_cents",
      "campaign_title",
      "frequency",
      "status",
    ]);
    expect(createCalls).toEqual([]);

    // The same session id asked for under another community, in this org or another, is a 404.
    const other = await get(`${CREATE}/${session}?community=${b.scope.communityId}`);
    expect(other.status).toBe(404);
    expect(other.text).toBe("");
    // An unknown session, a malformed one, and a missing or bad community are 404 too.
    expect((await get(`${CREATE}/cs_test_nothing?community=${a.scope.communityId}`)).status).toBe(
      404,
    );
    expect((await get(`${CREATE}/bad%20id?community=${a.scope.communityId}`)).status).toBe(404);
    expect((await get(`${CREATE}/${session}`)).status).toBe(404);
    expect((await get(`${CREATE}/${session}?community=nope`)).status).toBe(404);
    expect((await get(`${CREATE}/${session}?community=${newId()}`)).status).toBe(404);
  });

  it("a second community in the same organisation cannot read the first one's session", async () => {
    const a = await newCommunity("sa");
    const campaign = await newCampaign(a.scope);
    await post(CREATE, body(a.scope.communityId, campaign.id), ipHeader());
    const session = (await paymentRows(a.scope))[0]?.checkout_session_id as string;
    const siblingId = newId();
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${siblingId}::uuid, ${a.scope.orgId}::uuid, ${`gck-sib-${siblingId.slice(-8)}`}, 'au')
    `;
    const accountId = `acct_sib${siblingId.slice(-10)}`;
    await registerGivingAccount(platform as never, {
      providerAccountId: accountId,
      communityId: siblingId,
      now: CLOCK,
    });
    const answer = await get(`${CREATE}/${session}?community=${siblingId}`);
    expect(answer.status).toBe(404);
  });

  it("maps the held and failed payment states for the thank-you page", async () => {
    const { scope } = await newCommunity("m");
    const campaign = await newCampaign(scope);
    await post(CREATE, body(scope.communityId, campaign.id), ipHeader());
    const session = (await paymentRows(scope))[0]?.checkout_session_id as string;
    const expected: [string, string, string | null][] = [
      ["paid", "paid", null],
      ["failed", "failed", null],
      ["expired", "failed", null],
      ["disputed", "paid", null],
      ["review", "paid", "amount_mismatch"],
    ];
    for (const [stored, shown, reason] of expected) {
      await direct`
        update app.payments set status = ${stored}, review_reason = ${reason}
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      `;
      const read = await get(`${CREATE}/${session}?community=${scope.communityId}`);
      expect(json<{ status: string }>(read).status, stored).toBe(shown);
    }
  });

  // ---- the address ---------------------------------------------------------------------------

  it("never logs, stores or returns the address: only a 32-byte keyed hash is kept", async () => {
    const { scope } = await newCommunity("ip");
    const campaign = await newCampaign(scope);
    capturedLogs.length = 0;
    const header = { "x-community-hub-client-ip": IP_SENTINEL };
    const ok = await post(CREATE, body(scope.communityId, campaign.id), header);
    const refused = await post(
      CREATE,
      body(scope.communityId, campaign.id, { amount_cents: 1 }),
      header,
    );
    expect(ok.status).toBe(201);
    expect(refused.status).toBe(400);
    const rows = await limiterRows(scope);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(2);
    expect(rows[0]?.key_hash.length).toBe(32);
    expect(rows[0]?.key_hash.toString("utf8")).not.toContain(IP_SENTINEL);
    const everything = JSON.stringify([capturedLogs, ok.text, refused.text, ok.headers, rows]);
    expect(everything).not.toContain(IP_SENTINEL);
    expect(everything).not.toContain(TURNSTILE_TOKEN);
    // The path in the log is the route's pattern, so a session id is not in it either.
    const session = (await paymentRows(scope))[0]?.checkout_session_id as string;
    capturedLogs.length = 0;
    await get(`${CREATE}/${session}?community=${scope.communityId}`);
    expect(JSON.stringify(capturedLogs)).not.toContain(session);
    expect(JSON.stringify(capturedLogs)).not.toContain(scope.communityId);
  });
});
