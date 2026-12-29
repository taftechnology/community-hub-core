import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";

import { givingJarProvider, type CheckoutInput } from "@community-hub/payments";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createRehearsalCerts, type RehearsalCerts } from "./certs.js";
import { createFakeGiving } from "./giving-fake.js";
import { signWebhook } from "./stripe-fake.js";

const secret = `whsec_${randomBytes(24).toString("hex")}`;
const apiKey = `gj_test_${randomBytes(32).toString("base64url")}`;

type Delivered = {
  id: string;
  type: string;
  account: string;
  api_version: string;
  data: { object: Record<string, unknown> };
};

// The webhook route's stand-in: it checks the signature the way core's route does.
const received: Delivered[] = [];
let certs: RehearsalCerts;
let hook: Server;

beforeAll(async () => {
  certs = createRehearsalCerts();
  const own = certs.servers["webhooks.localhost"] as { key: string; cert: string };
  hook = createHttpsServer({ key: own.key, cert: own.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const event = Stripe.webhooks.constructEvent(
          Buffer.concat(chunks),
          String(req.headers["stripe-signature"] ?? ""),
          secret,
        );
        if (req.url !== "/v1/webhooks/giving/stripe") {
          res.writeHead(404).end();
          return;
        }
        received.push(event as unknown as Delivered);
        res.writeHead(200).end();
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  hook.listen(0, "127.0.0.1");
  await once(hook, "listening");
});

afterAll(() => {
  certs.dispose();
  hook.close();
  hook.closeAllConnections();
});

beforeEach(() => {
  received.length = 0;
});

async function start(webhookSecret = secret) {
  const fake = createFakeGiving({ webhookSecret, apiKey, eventDelayMs: 0 });
  const page = await fake.listen();
  fake.connect({ port: (hook.address() as AddressInfo).port, ca: certs.caCertPem });
  const core = givingJarProvider({
    credentials: () => Promise.resolve({ baseUrl: "https://giving.localhost", apiKey }),
    fetch: fake.fetch,
  });
  return { fake, core, port: page.port };
}

// What the browser does through the proxy: the page server, under the stand-in's name.
function visit(
  port: number,
  url: string,
  form?: Record<string, string>,
  host?: string,
): Promise<{ status: number; body: string; location: string | undefined }> {
  const target = new URL(url);
  const body = form === undefined ? undefined : new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: `${target.pathname}${target.search}`,
        method: body === undefined ? "GET" : "POST",
        headers: {
          host: host ?? target.host,
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/x-www-form-urlencoded",
                "content-length": Buffer.byteLength(body),
              }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            location: res.headers.location,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function onboarded() {
  const started = await start();
  const { accountRef } = await started.core.onboardCommunity({
    clientRef: "community-1",
    displayName: "St Test",
  });
  const { url } = await started.core.onboardingLink(
    accountRef,
    "https://admin.localhost/giving/settings",
    "https://admin.localhost/giving/settings",
  );
  await visit(started.port, url, {});
  await started.fake.idle();
  received.length = 0;
  return { ...started, accountRef };
}

const checkout = (over: Partial<CheckoutInput> = {}): CheckoutInput => ({
  reference: "ref-1",
  amountMinor: 2500,
  frequency: "once",
  description: "St Test appeal",
  successUrl: "https://api.localhost/done?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://api.localhost/cancelled",
  ...over,
});

/** A checkout as core's client sends it, with a `kind` it may or may not take. */
function kindCheckout(
  fake: Awaited<ReturnType<typeof start>>["fake"],
  accountRef: string,
  kind: unknown,
  mode: string,
) {
  return fake.fetch("https://giving.localhost/v1/checkouts", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      account_id: accountRef,
      reference: "ref-1",
      amount_minor: 2500,
      currency: "aud",
      mode,
      ...(mode === "recurring" ? { interval: "month" } : {}),
      kind,
      description: "St Test",
      success_url: "https://api.localhost/done",
      cancel_url: "https://api.localhost/cancelled",
    }),
  });
}

describe("GivingJar stand-in", () => {
  it("answers core's own client from account to onboarding", async () => {
    const { fake, core, port } = await start();
    const community = { clientRef: "community-1", displayName: "St Test" };
    const { accountRef } = await core.onboardCommunity(community);
    expect(accountRef).toMatch(/^acct_local_[0-9a-f]{16}$/);
    await expect(core.onboardCommunity(community)).resolves.toEqual({ accountRef });
    await expect(core.getAccountStatus(accountRef)).resolves.toMatchObject({
      charges: "inactive",
      requirementsDue: 1,
    });
    await expect(core.createCheckout(accountRef, checkout())).rejects.toMatchObject({
      code: "account_not_ready",
    });

    const back = "https://admin.localhost/giving/settings";
    const { url } = await core.onboardingLink(accountRef, back, back);
    expect(url).toMatch(/^https:\/\/giving\.localhost\/setup\//);
    const page = await visit(port, url);
    expect(page.body).toContain("Finish set-up");
    const done = await visit(port, url, {});
    expect(done).toMatchObject({ status: 303, location: back });
    await fake.idle();

    await expect(core.getAccountStatus(accountRef)).resolves.toEqual({
      charges: "active",
      payouts: "active",
      requirementsDue: 0,
      requirementsDeadline: null,
      fee: { type: "none", percentBasisPoints: null, fixedMinor: null, gstInclusive: false },
    });
    expect(received).toEqual([
      expect.objectContaining({
        type: "account.updated",
        account: accountRef,
        api_version: "2026-11-18.endive",
      }),
    ]);
    await expect(core.dashboardLink(accountRef)).resolves.toMatchObject({
      url: expect.stringMatching(/^https:\/\/giving\.localhost\//),
    });
    await fake.close();
  });

  it("takes a one-time gift on its page and tells core, holding no donor name or email", async () => {
    const { fake, core, port, accountRef } = await onboarded();
    const made = await core.createCheckout(accountRef, checkout());
    expect(made.url).toBe(`https://giving.localhost/pay/${made.providerRef}`);
    expect(made.providerRef).toMatch(/^cs_test_local_[0-9a-f]{16}$/);
    await expect(core.createCheckout(accountRef, checkout())).resolves.toEqual(made);
    expect((await visit(port, made.url)).body).toContain(">Pay</button>");

    const paid = await visit(port, made.url, { name: "Ada Donor", email: "ada@example.test" });
    expect(paid).toMatchObject({
      status: 303,
      location: `https://api.localhost/done?session_id=${made.providerRef}`,
    });
    expect(received.map((event) => event.type)).toEqual([
      "checkout.session.completed",
      "payment_intent.succeeded",
    ]);
    const session = received[0]?.data.object;
    expect(session).toMatchObject({
      id: made.providerRef,
      mode: "payment",
      payment_status: "paid",
      amount_total: 2500,
      metadata: { reference: "ref-1" },
      customer_details: { name: "Ada Donor", email: "ada@example.test" },
    });
    const intent = String(session?.payment_intent);
    await expect(core.getPayment(accountRef, intent)).resolves.toMatchObject({
      status: "succeeded",
      amountMinor: 2500,
      amountRefundedMinor: 0,
      reference: "ref-1",
      subscriptionId: null,
    });
    const held = JSON.stringify(fake.held());
    expect(held).toContain(intent);
    expect(held).not.toContain("Ada Donor");
    expect(held).not.toContain("ada@example.test");
    // A second press pays nothing more.
    await visit(port, made.url, { name: "Ada Donor", email: "ada@example.test" });
    expect(received).toHaveLength(2);
    await fake.close();
  });

  it.each([
    ["membership", "one_off"],
    ["membership", "recurring"],
    ["order", "one_off"],
  ])("takes a %s checkout in %s mode", async (kind, mode) => {
    const { fake, accountRef } = await onboarded();
    const answer = await kindCheckout(fake, accountRef, kind, mode);
    expect(answer.status).toBe(200);
    await fake.close();
  });

  it.each([
    ["order", "recurring"],
    ["donation", "one_off"],
    ["pledge", "one_off"],
    [null, "one_off"],
  ])("refuses a %s checkout in %s mode", async (kind, mode) => {
    const { fake, accountRef } = await onboarded();
    const answer = await kindCheckout(fake, accountRef, kind, mode);
    expect(answer.status).toBe(400);
    await fake.close();
  });

  it("refuses a checkout that carries a donor's details", async () => {
    const { fake, accountRef } = await onboarded();
    const answer = await fake.fetch("https://giving.localhost/v1/checkouts", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ account_id: accountRef, donor_email: "ada@example.test" }),
    });
    expect(answer.status).toBe(400);
    expect(JSON.stringify(fake.held())).not.toContain("ada@example.test");
    await fake.close();
  });

  it("runs a monthly gift, its cancel, and refunds from core and from Stripe", async () => {
    const { fake, core, port, accountRef } = await onboarded();
    const made = await core.createCheckout(accountRef, checkout({ frequency: "month" }));
    await visit(port, made.url, { name: "Ada Donor", email: "ada@example.test" });
    expect(received.map((event) => event.type)).toEqual([
      "checkout.session.completed",
      "customer.subscription.updated",
      "payment_intent.succeeded",
    ]);
    const subscription = String(received[0]?.data.object.subscription);
    const intent = String(received[2]?.data.object.id);
    expect(received[0]?.data.object).toMatchObject({ mode: "subscription", payment_intent: null });
    expect(received[1]?.data.object).toMatchObject({ id: subscription, status: "active" });
    expect(received[2]?.data.object.metadata).toEqual({});
    await expect(core.getPayment(accountRef, intent)).resolves.toMatchObject({
      reference: "ref-1",
      subscriptionId: subscription,
    });

    received.length = 0;
    await core.cancelRecurring(accountRef, subscription, "recurring-1");
    await fake.idle();
    expect(received).toEqual([
      expect.objectContaining({
        type: "customer.subscription.deleted",
        data: { object: expect.objectContaining({ id: subscription }) },
      }),
    ]);

    received.length = 0;
    const first = await core.refund(accountRef, intent, "refund-1", 1000);
    expect(first).toMatchObject({ status: "succeeded", amountMinor: 1000 });
    await expect(core.refund(accountRef, intent, "refund-1", 1000)).resolves.toEqual(first);
    await fake.idle();
    await fake.refundInStripe(made.providerRef, 500);
    expect(received.map((event) => event.data.object)).toEqual([
      expect.objectContaining({ payment_intent: intent, amount_refunded: 1000 }),
      expect.objectContaining({
        payment_intent: intent,
        amount_refunded: 1500,
        refunds: {
          data: [
            { id: first.refundId, amount: 1000 },
            { id: expect.stringMatching(/^re_local_/), amount: 500 },
          ],
        },
      }),
    ]);
    await expect(core.refund(accountRef, intent, "refund-2", 2000)).rejects.toMatchObject({
      code: "amount_too_large",
    });
    await expect(core.refundPlatformFee(accountRef, intent)).resolves.toBeUndefined();
    await fake.close();
  });

  it("says so when the webhook route refuses its signature", async () => {
    const { fake, core, port } = await start(`whsec_${randomBytes(24).toString("hex")}`);
    const { accountRef } = await core.onboardCommunity({ clientRef: "c2", displayName: "St Two" });
    const back = "https://admin.localhost/giving/settings";
    const { url } = await core.onboardingLink(accountRef, back, back);
    expect((await visit(port, url, {})).status).toBe(502);
    expect(received).toEqual([]);
    await fake.close();
  });

  it("signs as Stripe does", () => {
    const body = Buffer.from("{}");
    expect(() =>
      Stripe.webhooks.constructEvent(body, signWebhook("whsec_other", body, new Date()), secret),
    ).toThrow();
  });

  it("answers only as a .localhost name, only to its key", async () => {
    for (const bad of ["giving.example.com", "localhost.example.com", "localhost"]) {
      expect(() => createFakeGiving({ webhookSecret: secret, apiKey, host: bad })).toThrow(
        /\.localhost/,
      );
      expect(() => createFakeGiving({ webhookSecret: secret, apiKey, webhooksHost: bad })).toThrow(
        /\.localhost/,
      );
    }
    const { fake, core, port } = await start();
    await expect(fake.fetch("https://api.givingjar.example/v1/accounts/x")).rejects.toThrow();
    const unkeyed = await fake.fetch("https://giving.localhost/v1/accounts/x");
    expect(unkeyed.status).toBe(401);
    const { accountRef } = await core.onboardCommunity({ clientRef: "c3", displayName: "St" });
    const { url } = await core.onboardingLink(
      accountRef,
      "https://admin.localhost/a",
      "https://admin.localhost/a",
    );
    expect((await visit(port, url, undefined, "giving.example.com")).status).toBe(421);
    await fake.close();
  });
});
