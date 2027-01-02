import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";

import { bootstrapOwner } from "@community-hub/access";
import { setMode } from "@community-hub/billing";
import { withAppTransaction, newId } from "@community-hub/db";
import { allocateNewCommunity, assignPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { recordStripeEmailsOff, resolveOrCreateCommunity } from "@community-hub/tenancy";
import {
  isProofInboxDomain,
  SEED_CATALOGUE_ITEMS,
  bindServices,
  TEST_MODE_PLACEHOLDER_AMOUNTS_CENTS,
} from "@community-hub/api/local-seams";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRehearsalCerts, hasOpenssl, type RehearsalCerts } from "./certs.js";
import { dockerAvailable, startPostgres, type LocalPostgres } from "./compose.js";
import { LocalStackError } from "./errors.js";
import { signWebhook } from "./stripe-fake.js";
import { seedBilling, STARTER_PLAN } from "./seed.js";
import { createMailSink } from "./mail-sink.js";
import {
  buildLocalEnv,
  sinkMail,
  startLocalStack,
  startLocalTimers,
  type LocalStack,
} from "./server.js";

// Not 54329 (the rehearsal's own) and not 54339 (compose.test.ts), so a test never meets a rehearsal.
const POSTGRES_PORT = 54349;
// The ops-build block's own port, so it never reuses 54349 straight after the first block frees it.
const OPS_POSTGRES_PORT = 54359;

const passwords = { app: "a", identity: "b", platform: "c" };
const TEST_CA = readFileSync(
  new URL("../../../apps/api/certs/rds-ap-southeast-2-bundle.pem", import.meta.url),
  "utf8",
);

describe("the stack refuses names that are not .localhost", () => {
  it.each([
    { api: "api.example.com" },
    { auth: "auth.au.example.test" },
    { webhooks: "webhooks.localhost.evil.io" },
    { ops: "localhost" },
    { admin: "admin.example.org" },
    { checkout: "checkout.stripe.com" },
    { giving: "giving.example.com" },
  ])("buildLocalEnv refuses %j", (hostnames) => {
    expect(() =>
      buildLocalEnv({ hostnames, postgresPort: POSTGRES_PORT, database: "hub", passwords }),
    ).toThrowError(expect.objectContaining({ name: "LocalStackError", code: "hostname" }));
  });

  it("startLocalStack refuses before it touches Docker, a port or a certificate", async () => {
    const attempt = startLocalStack({
      certs: {} as RehearsalCerts,
      postgres: { port: POSTGRES_PORT, user: "hub", password: "x", database: "hub" },
      hostnames: { api: "api.example.com" },
      proxyPort: 0,
    });
    await expect(attempt).rejects.toBeInstanceOf(LocalStackError);
    await expect(attempt).rejects.toMatchObject({ code: "hostname" });
  });

  it("builds a staging environment on .localhost names with the proof inbox domain", () => {
    const { env } = buildLocalEnv({
      postgresPort: POSTGRES_PORT,
      database: "hub",
      passwords,
    });
    expect(env).toMatchObject({
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      PROOF_INBOX_DOMAIN: "inbox.proof.localhost",
      SUPPORT_REQUESTS_ENABLED: true,
      API_HOSTNAME: "api.localhost",
      ADMIN_ORIGIN: "https://admin.localhost",
      PGHOST: "localhost",
    });
    expect(env.BILLING_SECRET_ARN).toMatch(/:000000000000:secret:.+-billing-[A-Za-z0-9]{6}$/);
  });

  it("gives the API the local zone that parish addresses sit under", () => {
    const { env } = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    expect(env.COMMUNITY_HOST_ZONE).toBe("proof.localhost");
  });

  it("turns on the files service and uploads, with synthetic bucket names, so the stand-in is reached", () => {
    const { env } = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    expect(env.FORM_UPLOADS_ENABLED).toBe(true);
    expect(env.FILES).toEqual({
      bucket: "local-private-files",
      publicBucket: "local-public-files",
      publicBaseUrl: "https://files.invalid",
      distributionId: "ELOCALSTANDIN01",
    });
  });

  it("turns both mail switches on, with a giving secret for the stand-in", () => {
    const { env } = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    expect(env.FORM_MAIL_ENABLED).toBe(true);
    expect(env.BROADCAST_MAIL_ENABLED).toBe(true);
    // No SES address or configuration set: the sink's adapters stand in for both.
    expect(env.MAIL_FROM_ADDRESS).toBeUndefined();
    expect(env.SES_CONFIGURATION_SET).toBeUndefined();
    expect(env.GIVING_SECRET_ARN).toMatch(/:000000000000:secret:.+-giving-[A-Za-z0-9]{6}$/);
  });

  it("turns on the parish office's reminders, emails and payments", () => {
    const { env } = buildLocalEnv({ postgresPort: 1, database: "d", passwords });
    expect(env).toMatchObject({
      RECORD_REMINDERS_ENABLED: true,
      VOLUNTEER_REMINDERS_ENABLED: true,
      MEMBERSHIP_EMAILS_ENABLED: true,
      MEMBERSHIP_PAYMENTS_ENABLED: true,
      SHOP_PAYMENTS_ENABLED: true,
      SHOP_EMAILS_ENABLED: true,
    });
  });

  it("sends the parish office's email to the sink, with no SES settings", () => {
    const { env } = buildLocalEnv({ postgresPort: 1, database: "d", passwords });
    const sink = createMailSink();
    const overrides = sinkMail(sink);
    expect(overrides.recordReminderMail).toBe(sink.recordReminder);
    expect(overrides.volunteerReminderMail).toBe(sink.volunteerReminder);
    // Nothing connects: the pools are made only when a query runs.
    const bound = bindServices(env, TEST_CA, undefined, overrides);
    expect(bound.recordReminderTimer).toBeDefined();
    expect(bound.volunteerReminderTimer).toBeDefined();
    expect(bound.memberships.testEmail.mail).toBe(sink.membership);
  });

  it("starts the list sender and the parish office's timers, and stops them", async () => {
    const calls: string[] = [];
    const timer = (name: string) => () => {
      calls.push(`start ${name}`);
      return { stop: async () => void calls.push(`stop ${name}`) };
    };
    const stop = startLocalTimers({
      broadcasts: { enabled: () => true, startTimer: timer("list") },
      recordReminderTimer: timer("records"),
      volunteerReminderTimer: timer("volunteers"),
      membershipEmailTimer: timer("member emails"),
      membershipPaymentsTimer: timer("payments"),
      statementTimer: timer("statements"),
      shopTimer: timer("shop"),
    });
    await stop();
    const names = [
      "list",
      "records",
      "volunteers",
      "member emails",
      "payments",
      "statements",
      "shop",
    ];
    expect(calls).toEqual([
      ...names.map((name) => `start ${name}`),
      ...names.map((name) => `stop ${name}`),
    ]);
  });

  it("gives the public routes a limiter key of 32 bytes and a secret", () => {
    const { env } = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    expect(env.PUBLIC_RATE_LIMIT_KEY).toHaveLength(32);
    expect(env.TURNSTILE_SECRET?.length ?? 0).toBeGreaterThan(8);
    const again = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    expect(
      Buffer.from(again.env.PUBLIC_RATE_LIMIT_KEY ?? []).equals(
        Buffer.from(env.PUBLIC_RATE_LIMIT_KEY ?? []),
      ),
    ).toBe(false);
  });

  it("gives a proof inbox domain that the API's own validator accepts", () => {
    const { env } = buildLocalEnv({ postgresPort: POSTGRES_PORT, database: "hub", passwords });
    const domain = env.PROOF_INBOX_DOMAIN;
    expect(domain).toBeDefined();
    expect(isProofInboxDomain(domain ?? "")).toBe(true);
    // A bare `inbox.localhost` has too few labels for the staging contract.
    expect(isProofInboxDomain("inbox.localhost")).toBe(false);
    // The proxy and the resolver rules still serve only `.localhost` names.
    expect(domain?.endsWith(".localhost")).toBe(true);
  });
});

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function totp(secret: string, at: Date): string {
  let bits = 0;
  let acc = 0;
  const key: number[] = [];
  for (const ch of secret.replace(/=+$/u, "").toUpperCase()) {
    acc = (acc << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      key.push((acc >>> bits) & 0xff);
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(at.getTime() / 30_000)));
  const mac = createHmac("sha1", Buffer.from(key)).update(msg).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 1_000_000).padStart(6, "0");
}

const docker = dockerAvailable();
if (!docker) {
  console.warn("docker is not running: skipping the local stack test.");
}

describe.skipIf(!docker || !hasOpenssl())("the local stack (docker)", () => {
  let certs: RehearsalCerts;
  let pg: LocalPostgres;
  let stack: LocalStack;

  beforeAll(async () => {
    certs = createRehearsalCerts();
    pg = await startPostgres({ certs, port: POSTGRES_PORT });
    stack = await startLocalStack({ certs, postgres: pg, proxyPort: 0 });
  });

  afterAll(async () => {
    await stack?.stop();
    await pg?.stop();
    certs?.dispose();
  });

  function via(
    name: string,
    method: "GET" | "POST",
    path: string,
    options: {
      body?: unknown;
      raw?: string;
      token?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; text: string; location?: string | undefined }> {
    const payload =
      options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: stack.proxy.port,
          method,
          path,
          servername: name,
          ca: certs.caCertPem,
          headers: {
            host: name,
            ...(payload === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                }),
            ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
            ...options.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
              location: res.headers.location,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  it("listens on loopback only, through the proxy", () => {
    expect(stack.api.host).toBe("127.0.0.1");
    expect(stack.proxy.host).toBe("127.0.0.1");
    expect(stack.env.COMMUNITY_HUB_ENVIRONMENT).toBe("staging");
  });

  it("gives the running stack's files service a presigned POST on the loopback stand-in", async () => {
    expect(stack.env.FORM_UPLOADS_ENABLED).toBe(true);
    expect(stack.env.FILES?.bucket).toBe("local-private-files");
    const key = "uploads/fu-local-stand-in-check";
    const post = await stack.bucket.store.presignPost({
      key,
      contentType: "application/pdf",
      minBytes: 1,
      maxBytes: 1024,
      expiresSeconds: 300,
    });
    expect(new URL(post.url).origin).toBe(stack.bucket.origin);
    expect(new URL(post.url).hostname).toBe("127.0.0.1");
  });

  describe("parish addresses", () => {
    const stamp = newId().slice(-8);
    const organisationSlug = `parish-org-${stamp}`;
    const first = `parish-a-${stamp}`;
    const second = `parish-b-${stamp}`;
    const home = (slug: string) =>
      via(`${slug}.proof.localhost`, "GET", "/api/mobile-app/settings");
    const unavailable = { success: false, message: "This parish is not available in the app." };

    beforeAll(async () => {
      await seedBilling(stack.platform, stack.stripe.port);
      const made = await resolveOrCreateCommunity(stack.platform, {
        organisation: {
          new: { id: newId(), name: "Parish Group", slug: organisationSlug, several: false },
        },
        community: { id: newId(), name: "First Parish", slug: first, typeKey: "church" },
      });
      if (!made.ok) throw new Error(made.error);
      await assignPlan(stack.platform, {
        organisationId: made.organisationId,
        planKey: STARTER_PLAN.key,
        now: new Date(),
      });
      await allocateNewCommunity(stack.platform, {
        organisationId: made.organisationId,
        communityId: made.communityId,
        now: new Date(),
      });
    });

    it("answers the app home on a parish address", async () => {
      const res = await home(first);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toMatchObject({
        success: true,
        data: { cards: expect.any(Array) },
      });
    });

    it("answers an unknown parish as production does", async () => {
      const res = await home("no-such-parish");
      expect(res.status).toBe(404);
      expect(JSON.parse(res.text)).toEqual(unavailable);
    });

    it("refuses a two-label name", async () => {
      await expect(home(`x.${first}`)).rejects.toThrow();
    });

    it("adds a second community to the same organisation, with its plan's features", async () => {
      expect((await home(second)).status).toBe(404);
      await stack.addCommunity({ organisationSlug, communitySlug: second, name: "Second Parish" });
      expect((await home(second)).status).toBe(200);
      const [organisation] = await stack.platform<{ kind: string }[]>`
        select kind from platform.organisations where slug = ${organisationSlug}`;
      expect(organisation?.kind).toBe("explicit");
    });

    it("refuses a second community the product would refuse", async () => {
      await expect(
        stack.addCommunity({ organisationSlug, communitySlug: "Not A Slug", name: "Bad" }),
      ).rejects.toThrow(/slug_invalid/);
      await expect(
        stack.addCommunity({ organisationSlug: "nobody", communitySlug: second, name: "Bad" }),
      ).rejects.toThrow(/not_found/);
    });
  });

  it("serves nothing at the ops hostname's root when no ops build is given", async () => {
    const root = await via("ops.localhost", "GET", "/");
    expect(root.status).toBe(404);
  });

  it("sends a sign-in code to the sink, not to anyone", async () => {
    const email = `code-${newId().slice(-8)}@example.test`;
    const started = await via("auth.localhost", "POST", "/v1/auth/email-otp/start", {
      body: { email },
    });
    expect(started.status).toBe(204);
    expect(stack.sink.newestCode(email)).toMatch(/^[0-9]{8}$/);
  });

  it("seeds the Growth plan with its lookup key, once however often the seed runs", async () => {
    await seedBilling(stack.platform, stack.stripe.port);
    await seedBilling(stack.platform, stack.stripe.port);
    const growth = await stack.platform<
      { stripe_lookup_key: string | null; trial_eligible: boolean }[]
    >`select stripe_lookup_key, trial_eligible from platform.plans where key = 'growth'`;
    expect(growth).toEqual([{ stripe_lookup_key: "growth_monthly", trial_eligible: false }]);
    const keys = async (plan: string) =>
      (
        await stack.platform<{ entitlement_key: string }[]>`
          select e.entitlement_key from platform.plan_entitlements e join platform.plans p on p.id = e.plan_id where p.key = ${plan} order by 1`
      ).map((r) => r.entitlement_key);
    expect(await keys("growth")).toEqual(await keys("starter"));
    expect(await stack.stripe.port.findPriceByLookupKey("growth_monthly")).not.toBeNull();
  });

  it("takes a fake checkout from seed to an active subscription the status route reports", async () => {
    await seedBilling(stack.platform, stack.stripe.port);
    // Checkout refuses to start without a one-time Price under `setup_fee`, tagged `setup_fee`.
    const fee = await stack.stripe.port.findPriceByLookupKey("setup_fee");
    expect(fee).toMatchObject({ planKeyTag: "setup_fee", recurring: false });
    // A second run of the seed leaves that Price alone.
    await seedBilling(stack.platform, stack.stripe.port);
    expect((await stack.stripe.port.findPriceByLookupKey("setup_fee"))?.id).toBe(fee?.id);

    const orgId = newId();
    const communityId = newId();
    const slug = `local-${orgId.slice(-8)}`;
    await stack.platform.begin(async (tx) => {
      await tx`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${slug}, 'au', 'implicit')`;
      await tx`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${slug}, 'au')`;
    });
    await assignPlan(stack.platform, {
      organisationId: orgId,
      planKey: STARTER_PLAN.key,
      now: new Date(),
    });
    await setMode(stack.platform, orgId, "self_serve");

    // Sign in as the owner over the real routes, with the code from the sink.
    const email = `owner-${orgId.slice(-8)}@example.test`;
    expect(
      (await via("auth.localhost", "POST", "/v1/auth/email-otp/start", { body: { email } })).status,
    ).toBe(204);
    const verified = await via("auth.localhost", "POST", "/v1/auth/email-otp/verify", {
      body: { email, code: stack.sink.newestCode(email) },
    });
    expect(verified.status).toBe(200);
    const pre = JSON.parse(verified.text) as { accessToken: string; secondFactor: string };
    expect(pre.secondFactor).toBe("setup");
    const setup = await via("auth.localhost", "POST", "/v1/auth/second-factor/totp/start", {
      body: {},
      token: pre.accessToken,
    });
    expect(setup.status).toBe(200);
    const enrolled = await via("auth.localhost", "POST", "/v1/auth/second-factor/totp/confirm", {
      body: { code: totp((JSON.parse(setup.text) as { secret: string }).secret, new Date()) },
      token: pre.accessToken,
    });
    expect(enrolled.status).toBe(200);
    const session = JSON.parse(enrolled.text) as { userId: string; accessToken: string };

    const app = stack.openSql("app");
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, { orgId, communityId }, (tx) =>
        bootstrapOwner(tx, {
          now: new Date(),
          userId: session.userId,
          actorUserId: session.userId,
        }),
      ),
    );

    const status = (token: string) =>
      via("api.localhost", "POST", "/v1/billing/status", {
        body: { communitySlug: slug },
        token,
      });
    expect(JSON.parse((await status(session.accessToken)).text)).toMatchObject({ state: "none" });

    const created = await via("api.localhost", "POST", "/v1/billing/checkout", {
      body: { communitySlug: slug, planKey: STARTER_PLAN.key },
      token: session.accessToken,
    });
    expect(created.status).toBe(200);
    const { url } = JSON.parse(created.text) as { url: string };
    expect(url).toMatch(/^https:\/\/checkout\.localhost\/pay\/cs_test_local_[0-9a-f]{16}$/);

    const pagePath = new URL(url).pathname;
    // The session carries the plan and the setup fee line.
    const lines = await stack.stripe.port.checkoutSessionLineItems(pagePath.split("/").pop()!);
    expect(lines.map((line) => line.planKeyTag)).toEqual([null, "setup_fee"]);
    const [before] = await stack.platform<{ setup_fee_paid_at: Date | null }[]>`
      select setup_fee_paid_at from platform.billing_accounts where organisation_id = ${orgId}
    `;
    expect(before?.setup_fee_paid_at ?? null).toBeNull();
    const page = await via("checkout.localhost", "GET", pagePath);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Pay");
    const paid = await via("checkout.localhost", "POST", pagePath);
    expect(paid.status).toBe(303);
    expect(paid.location).toBe("https://admin.localhost/?billing=done");

    const after = JSON.parse((await status(session.accessToken)).text) as Record<string, unknown>;
    expect(after).toMatchObject({
      state: "ok",
      planKey: STARTER_PLAN.key,
      quantity: 1,
      canManage: true,
    });
    const [account] = await stack.platform<
      { stripe_status: string; setup_fee_paid_at: Date | null }[]
    >`
      select stripe_status, setup_fee_paid_at from platform.billing_accounts where organisation_id = ${orgId}
    `;
    expect(account?.stripe_status).toBe("active");
    // The paid webhook recorded the fee, so the next checkout does not charge it again.
    expect(account?.setup_fee_paid_at).not.toBeNull();
  });

  it("seeds exactly the catalogue billing-admin seeds, with its amounts", async () => {
    const prices: { lookupKey: string; unitAmount: number }[] = [];
    const port = {
      ...stack.stripe.port,
      ensurePrice: (input: Parameters<typeof stack.stripe.port.ensurePrice>[0]) => {
        prices.push({ lookupKey: input.lookupKey, unitAmount: input.unitAmount });
        return stack.stripe.port.ensurePrice(input);
      },
    };
    await seedBilling(stack.platform, port);
    expect(prices).toEqual(
      SEED_CATALOGUE_ITEMS.map((item) => ({
        lookupKey: item.key,
        unitAmount: TEST_MODE_PLACEHOLDER_AMOUNTS_CENTS[item.key],
      })),
    );
  });

  // An owner with a second factor in a new community on the starter plan.
  async function ownerOfNewCommunity(prefix: string) {
    await seedBilling(stack.platform, stack.stripe.port);
    const stamp = newId().slice(-8);
    const slug = `${prefix}-${stamp}`;
    const made = await resolveOrCreateCommunity(stack.platform, {
      organisation: { new: { id: newId(), name: "Mail Group", slug, several: false } },
      community: { id: newId(), name: "Sink Parish", slug, typeKey: "church" },
    });
    if (!made.ok) throw new Error(made.error);
    const { organisationId: orgId, communityId } = made;
    await assignPlan(stack.platform, {
      organisationId: orgId,
      planKey: STARTER_PLAN.key,
      now: new Date(),
    });
    await allocateNewCommunity(stack.platform, {
      organisationId: orgId,
      communityId,
      now: new Date(),
    });

    const email = `owner-${stamp}@example.test`;
    await via("auth.localhost", "POST", "/v1/auth/email-otp/start", { body: { email } });
    const verified = await via("auth.localhost", "POST", "/v1/auth/email-otp/verify", {
      body: { email, code: stack.sink.newestCode(email) },
    });
    const pre = JSON.parse(verified.text) as { accessToken: string };
    const setup = await via("auth.localhost", "POST", "/v1/auth/second-factor/totp/start", {
      body: {},
      token: pre.accessToken,
    });
    const enrolled = await via("auth.localhost", "POST", "/v1/auth/second-factor/totp/confirm", {
      body: { code: totp((JSON.parse(setup.text) as { secret: string }).secret, new Date()) },
      token: pre.accessToken,
    });
    // Payments set-up wants a second step in the last five minutes, which enrolling is not: sign
    // in again and give the next time step's code, since a code works once.
    await via("auth.localhost", "POST", "/v1/auth/email-otp/start", { body: { email } });
    const again = await via("auth.localhost", "POST", "/v1/auth/email-otp/verify", {
      body: { email, code: stack.sink.newestCode(email) },
    });
    const stepped = await via("auth.localhost", "POST", "/v1/auth/second-factor/verify", {
      body: {
        method: "totp",
        code: totp(
          (JSON.parse(setup.text) as { secret: string }).secret,
          new Date(Date.now() + 30_000),
        ),
      },
      token: (JSON.parse(again.text) as { accessToken: string }).accessToken,
    });
    expect(enrolled.status).toBe(200);
    expect(stepped.status, stepped.text).toBe(200);
    const session = {
      ...(JSON.parse(enrolled.text) as { userId: string }),
      accessToken: (JSON.parse(stepped.text) as { accessToken: string }).accessToken,
    };
    const app = stack.openSql("app");
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, { orgId, communityId }, (tx) =>
        bootstrapOwner(tx, {
          now: new Date(),
          userId: session.userId,
          actorUserId: session.userId,
        }),
      ),
    );

    const call = async (path: string, body: Record<string, unknown> = {}) => {
      const answer = await via("api.localhost", "POST", path, {
        body: { communitySlug: slug, ...body },
        token: session.accessToken,
      });
      expect(answer.status, `${path} ${answer.text}`).toBeLessThan(300);
      return JSON.parse(answer.text) as Record<string, unknown>;
    };
    return { slug, orgId, communityId, userId: session.userId, call };
  }

  const until = async <T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
    for (let tries = 0; tries < 100; tries += 1) {
      const found = await read();
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("nothing arrived");
  };

  it(
    "sends a broadcast and a newsletter confirmation to the sink",
    { timeout: 60_000 },
    async () => {
      const { communityId, call } = await ownerOfNewCommunity("list");
      const to = `reader-${newId().slice(-8)}@example.test`;
      await call("/v1/people/create", { givenName: "Robin", familyName: "Reader", email: to });
      await call("/v1/broadcasts/create", {
        clientKey: randomUUID(),
        subject: "Local news",
        body: "Hello from the local stack.",
        schedule: null,
      });
      const listed = await until(() => stack.sink.newestListEmail(to));
      expect(listed.subject).toContain("Local news");
      expect(listed.unsubscribeUrl).toMatch(/^https:\/\/api\.localhost\//);

      const visitor = `visitor-${newId().slice(-8)}@example.test`;
      const signedUp = await via("api.localhost", "POST", "/v1/public/newsletter/sign-ups", {
        body: {
          community: communityId,
          first_name: "Vic",
          last_name: "Visitor",
          email: visitor,
          under_18: false,
          turnstile_token: "local",
        },
      });
      expect(signedUp.status, signedUp.text).toBe(200);
      const link = await until(() => stack.sink.newestNewsletterLink(visitor));
      expect(link).toMatch(/^https:\/\/api\.localhost\//);
      expect(stack.sink.counts()).toMatchObject({ list_email: 1, newsletter_confirmation: 1 });
    },
  );

  it(
    "onboards, takes a gift and refunds it through the giving stand-in and core's webhook",
    { timeout: 60_000 },
    async () => {
      const { communityId, userId, call } = await ownerOfNewCommunity("give");
      const { url: setupUrl } = (await call("/v1/giving/settings/onboarding-link")) as {
        url: string;
      };
      const setup = new URL(setupUrl);
      expect(setup.hostname).toBe("giving.localhost");
      const done = await via("giving.localhost", "POST", `${setup.pathname}${setup.search}`, {
        raw: "",
      });
      expect(done).toMatchObject({
        status: 303,
        location: "https://admin.localhost/giving/settings",
      });
      expect(await call("/v1/giving/settings/refresh-status")).toMatchObject({
        accountStatus: "ready",
      });
      // The operator's step, which the ops console records with a passkey.
      await recordStripeEmailsOff(stack.platform, {
        communityId,
        operatorUserId: userId,
        now: new Date(),
      });
      const campaign = (await call("/v1/giving/campaigns/create", {
        title: "Roof appeal",
        description: "A new roof.",
        status: "active",
        presetAmountsCents: [2500],
        allowRecurring: true,
        showGoal: false,
        showRaised: false,
        splits: [],
      })) as { slug: string };

      const started = await via("api.localhost", "POST", "/v1/public/giving/checkouts", {
        body: {
          community: communityId,
          campaign: campaign.slug,
          amount_cents: 2500,
          frequency: "once",
          anonymous: false,
          turnstile_token: "local",
          return_path: "/thanks",
        },
      });
      expect(started.status, started.text).toBe(201);
      const checkoutUrl = new URL((JSON.parse(started.text) as { url: string }).url);
      expect(checkoutUrl.hostname).toBe("giving.localhost");
      const donor = `donor-${newId().slice(-8)}@example.test`;
      const paid = await via("giving.localhost", "POST", checkoutUrl.pathname, {
        raw: new URLSearchParams({ name: "Dee Donor", email: donor }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(paid.status, paid.text).toBe(303);
      await until(() => stack.sink.newestGivingReceipt(donor));

      const gifts = async () =>
        ((await call("/v1/giving/donations/list")) as { donations: Record<string, unknown>[] })
          .donations;
      expect(await gifts()).toEqual([expect.objectContaining({ amountCents: 2500 })]);
      await stack.giving.refundInStripe(checkoutUrl.pathname.split("/").pop()!, 500);
      expect(await gifts()).toEqual([expect.objectContaining({ refundedCents: 500 })]);
    },
  );

  describe("the webhook route", () => {
    const event = JSON.stringify({
      id: "evt_local_forged",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_forged",
          client_reference_id: "33333333-3333-4333-8333-333333333333",
          customer: "cus_forged",
          subscription: "sub_forged",
        },
      },
    });
    const post = (signature: string | undefined) =>
      via("webhooks.localhost", "POST", "/v1/stripe/webhook", {
        raw: event,
        headers: signature === undefined ? {} : { "stripe-signature": signature },
      });

    it("refuses an event signed with another secret", async () => {
      const wrong = signWebhook("whsec_not_the_one", Buffer.from(event), new Date());
      expect((await post(wrong)).status).toBe(400);
    });

    it("refuses a malformed signature and a missing one", async () => {
      expect((await post("t=1,v1=00")).status).toBe(400);
      expect((await post(undefined)).status).toBe(400);
    });

    it("recorded nothing for the refused events", async () => {
      const rows = await stack.platform<{ n: number }[]>`
        select count(*)::int as n from platform.billing_stripe_events where event_id = 'evt_local_forged'
      `;
      expect(rows[0]?.n).toBe(0);
    });
  });
});

describe.skipIf(!docker || !hasOpenssl())("the local stack serving an ops build (docker)", () => {
  let certs: RehearsalCerts;
  let pg: LocalPostgres;
  let stack: LocalStack;
  let opsDir: string;

  beforeAll(async () => {
    opsDir = mkdtempSync(path.join(tmpdir(), "ch-ops-static-"));
    mkdirSync(path.join(opsDir, "assets"));
    writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><title>ops-local-test</title>");
    certs = createRehearsalCerts();
    pg = await startPostgres({ certs, port: OPS_POSTGRES_PORT });
    stack = await startLocalStack({
      certs,
      postgres: pg,
      proxyPort: 0,
      opsStaticDir: opsDir,
    });
  });

  afterAll(async () => {
    await stack?.stop();
    await pg?.stop();
    certs?.dispose();
    if (opsDir !== undefined) {
      rmSync(opsDir, { recursive: true, force: true });
    }
  });

  it("answers the ops hostname's root with the build's index.html", async () => {
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: stack.proxy.port,
          method: "GET",
          path: "/",
          servername: "ops.localhost",
          ca: certs.caCertPem,
          headers: { host: "ops.localhost" },
        },
        (r) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () =>
            resolve({ status: r.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain("ops-local-test");
  });
});
