import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createCampaignRepository,
  createPaymentsRepository,
  createRateLimiter,
  type PaymentsRepository,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { registerGivingAccount, recordStripeEmailsOff } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import type { GateRoute } from "./gate.js";
import {
  APP_GIVE_FAILED,
  APP_GIVE_SUCCESS,
  givingCancelledPath,
  givingDonePath,
  givingReturnRoutes,
  type GivingReturnDeps,
} from "./giving-return-routes.js";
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
const PORT = 18537;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const CLOCK = new Date("2026-12-14T02:00:00Z");
const UNCONFIRMED =
  "We couldn&#39;t confirm this gift. If you paid, your receipt will arrive by email.";
const CLOSE = "Close this page to go back to the app.";
const SCRIPT_TITLE = "<script>alert(1)</script> \"quoted\" & 'single'";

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

type Scope = { orgId: string; communityId: string };
type Answer = { status: number; text: string; headers: Headers };

async function get(pathName: string, host = API_HOSTNAME): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    headers: { "x-community-hub-hostname": host },
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const nonceOf = (headers: Headers): string =>
  /'nonce-([^']+)'/.exec(headers.get("content-security-policy") ?? "")?.[1] ?? "";

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("giving app return pages real-database integration", { timeout: 120_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;
  const logs: unknown[] = [];
  let tick = 0;
  let sessions = 0;
  const now = () => new Date(CLOCK.getTime() + tick++);

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    run((role === "platform" ? platform : app) as never);

  const deps = (): GivingReturnDeps => ({
    checkout,
    now,
    apiHostname: API_HOSTNAME,
    log: (message, fields) => logs.push({ message, fields }),
    guardLog: () => {},
    ports: (sql) => ({
      payments: createPaymentsRepository({ sql: sql as never, now }),
      limiter: createRateLimiter({ sql: sql as never, now }),
    }),
  });

  beforeAll(async () => {
    const runtime = loadRuntime();
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const routes = givingReturnRoutes(deps());
    server = startServer({ env: envFor(PORT), routes });
  });

  afterAll(async () => {
    server?.close();
    await direct?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await app?.end({ timeout: 1 });
  });

  async function newCommunity(label: string, entitled = true): Promise<Scope> {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`grt-${label}-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`grt-${label}-${tag}`}, 'au')
      `;
    });
    const planKey = `synth_return_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitled ? [{ key: "module.giving", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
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
    return { orgId, communityId };
  }

  /** A gift of A$75 as the checkout leaves it, then put in the state under test. */
  async function newGift(scope: Scope, status = "pending", title = "Roof appeal") {
    return withRequest({ requestId: REQUEST_ID }, async () => {
      const campaign = await createCampaignRepository({ sql: app, now }).create(
        scope,
        {
          title,
          description: "Synthetic appeal",
          status: "active",
          goalCents: null,
          startDate: null,
          endDate: null,
          presetAmountsCents: [2500],
          allowRecurring: false,
          showGoal: false,
          showRaised: false,
          splits: [],
        },
        { userId: newId() },
      );
      const payments = createPaymentsRepository({ sql: app, now });
      const pending = await payments.openCheckout(scope, {
        campaign: campaign.id,
        amountCents: 7500,
        frequency: "once",
        splits: undefined,
        anonymous: false,
        stripeEmailsOff: true,
      });
      sessions += 1;
      const session = `cs_test_return${newId().slice(-8)}${sessions}`;
      await payments.attachSession(scope, pending.paymentId, session);
      if (status !== "pending") {
        await direct`update app.payments set status = ${status} where id = ${pending.paymentId}::uuid`;
      }
      return { session, paymentId: pending.paymentId };
    });
  }

  const done = (scope: Scope, session: string) =>
    get(`${givingDonePath(scope.communityId)}?session_id=${session}`);

  /** No way into the app from here: it would tell a donor who paid to try again. */
  function expectUnconfirmed(answer: Answer, status = 200) {
    expect(answer.status).toBe(status);
    expect(answer.text).toContain(`<p>${UNCONFIRMED}</p>\n<p>${CLOSE}</p>`);
    expect(answer.text).not.toContain("Thank you");
    expect(answer.text).not.toContain("parishhub://");
    expect(answer.text).not.toContain("<a");
    expect(answer.text).not.toContain("<script");
  }

  function expectPageHeaders(answer: Answer) {
    const nonce = nonceOf(answer.headers);
    expect(Buffer.from(nonce, "base64").length).toBeGreaterThanOrEqual(16);
    expect(answer.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    );
    expect(answer.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
  }

  it.each(["pending", "paid"])(
    "thanks the donor for a %s gift and opens the app",
    async (status) => {
      const scope = await newCommunity(status);
      const { session } = await newGift(scope, status);
      const answer = await done(scope, session);

      expect(answer.status, answer.text).toBe(200);
      expect(answer.text).toContain("<h1>Thank you for your gift</h1>");
      expect(answer.text).toContain("$75.00");
      expect(answer.text).toContain("Roof appeal");
      expect(answer.text).toContain(`href="${APP_GIVE_SUCCESS}"`);
      expect(answer.text).toContain(`location.href="${APP_GIVE_SUCCESS}"`);
      expect(answer.text).toContain("Return to the app");
      expect([...answer.text.matchAll(/<h1\b/g)]).toHaveLength(1);
      expect(answer.text).toContain('<html lang="en">');
    },
  );

  it("sends the exact policy and headers, with a fresh nonce on the style and the script", async () => {
    const scope = await newCommunity("hd");
    const { session } = await newGift(scope);
    const [first, second] = [await done(scope, session), await done(scope, session)];
    const nonce = nonceOf(first.headers);

    expect(Buffer.from(nonce, "base64").length).toBeGreaterThanOrEqual(16);
    expect(nonceOf(second.headers)).not.toBe(nonce);
    expect(first.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    );
    expect(first.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.text).toContain(`<style nonce="${nonce}">`);
    expect(first.text).toContain(`<script nonce="${nonce}">`);
  });

  it("keeps a title holding markup as text", async () => {
    const scope = await newCommunity("xss");
    const { session } = await newGift(scope, "paid", SCRIPT_TITLE);
    const answer = await done(scope, session);

    expect(answer.text).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt; &quot;quoted&quot; &amp; &#39;single&#39;",
    );
    expect(answer.text).not.toContain("<script>alert");
  });

  /** The done route called directly, for a lookup the database can't produce. */
  async function handleDone(route: GateRoute, scope: Scope): Promise<Answer> {
    const url = `http://localhost${givingDonePath(scope.communityId)}?session_id=cs_test_faked`;
    const response = await withRequest({ requestId: REQUEST_ID }, async () =>
      route.handle(new Request(url, { headers: { "x-community-hub-hostname": API_HOSTNAME } }), {
        billing: "exempt",
        pattern: route.pattern,
      }),
    );
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  // The ledger requires a campaign, so only the lookup can give a gift without a title.
  it("leaves the campaign out when the gift has no title", async () => {
    const scope = await newCommunity("nt");
    const route = givingReturnRoutes({
      ...deps(),
      ports: (sql) => ({
        ...deps().ports(sql),
        payments: {
          readBySession: async () => ({
            status: "paid",
            amountCents: 7500,
            campaignTitle: null,
            frequency: "once",
          }),
        } as unknown as PaymentsRepository,
      }),
    })[0]!;
    const { text } = await handleDone(route, scope);

    expect(text).toContain("Thank you for your gift");
    expect(text).toContain("<p>$75.00</p>\n<a");
    expect(text).not.toContain("null");
  });

  it.each(["failed", "expired"])("does not report success for a %s gift", async (status) => {
    const scope = await newCommunity(status);
    const { session } = await newGift(scope, status);
    expectUnconfirmed(await done(scope, session));
  });

  it("does not report success for an unknown, missing or malformed session", async () => {
    const scope = await newCommunity("un");
    expectUnconfirmed(await done(scope, "cs_test_unknownsession"));
    expectUnconfirmed(await get(givingDonePath(scope.communityId)));
    expectUnconfirmed(await done(scope, "not%20a%20session"));
  });

  it("does not report another community's session", async () => {
    const mine = await newCommunity("mine");
    const theirs = await newCommunity("theirs");
    const { session } = await newGift(theirs, "paid");
    expectUnconfirmed(await done(mine, session));
  });

  it("says a cancelled gift was not made and tells the app it failed", async () => {
    const scope = await newCommunity("cx");
    const answer = await get(givingCancelledPath(scope.communityId));

    expect(answer.status, answer.text).toBe(200);
    expect(answer.text).toContain("<h1>Your gift was not made</h1>");
    expect(answer.text).toContain(`href="${APP_GIVE_FAILED}"`);
    expect(answer.text).toContain(`location.href="${APP_GIVE_FAILED}"`);
    const nonce = nonceOf(answer.headers);
    expect(answer.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    );
  });

  it("takes no app address from the query", async () => {
    const scope = await newCommunity("qp");
    const { session } = await newGift(scope);
    const extra = "&status=failed&redirect_url=https%3A%2F%2Fevil.example.test&app=evil%3A%2F%2F";
    const page = (answer: Answer) => answer.text.replaceAll(nonceOf(answer.headers), "N");

    const plain = await done(scope, session);
    const tampered = await done(scope, session + extra);
    expect(page(tampered)).toBe(page(plain));

    const cancelled = await get(givingCancelledPath(scope.communityId));
    const changed = await get(`${givingCancelledPath(scope.communityId)}?x=1${extra}`);
    expect(page(changed)).toBe(page(cancelled));
  });

  it("answers a bare 404 on every other hostname", async () => {
    const scope = await newCommunity("ho");
    const { session } = await newGift(scope);
    for (const host of [
      "auth.au.example.test",
      "webhooks.au.example.test",
      "ops.au.example.test",
    ]) {
      for (const pathName of [
        `${givingDonePath(scope.communityId)}?session_id=${session}`,
        givingCancelledPath(scope.communityId),
      ]) {
        const answer = await get(pathName, host);
        expect(answer.status, `${host} ${pathName}`).toBe(404);
        expect(answer.text).toBe("");
      }
    }
  });

  it("shows each route's own page with status 404 for a community without giving", async () => {
    const scope = await newCommunity("ne", false);
    const unknown = newId();
    for (const id of [scope.communityId, unknown]) {
      const confirmed = await get(`${givingDonePath(id)}?session_id=cs_test_x`);
      expectUnconfirmed(confirmed, 404);
      expectPageHeaders(confirmed);

      const cancelled = await get(givingCancelledPath(id));
      expect(cancelled.status).toBe(404);
      expect(cancelled.text).toContain("<h1>Your gift was not made</h1>");
      expect(cancelled.text).toContain(`href="${APP_GIVE_FAILED}"`);
      expectPageHeaders(cancelled);
    }
    const written = JSON.stringify(logs);
    expect(written).not.toContain(unknown);
    expect(written).not.toContain("cs_test_");
  });

  it("does not report success or link to the app when the lookup fails", async () => {
    const scope = await newCommunity("er");
    const route = givingReturnRoutes({
      ...deps(),
      ports: (sql) => ({
        ...deps().ports(sql),
        payments: {
          readBySession: async () => {
            throw new Error("synthetic");
          },
        } as unknown as PaymentsRepository,
      }),
    })[0]!;
    expectUnconfirmed(await handleDone(route, scope), 500);
  });
});
