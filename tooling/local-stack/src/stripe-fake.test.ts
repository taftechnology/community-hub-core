import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createRehearsalCerts, hasOpenssl, type RehearsalCerts } from "./certs.js";
import { createFakeStripe, signWebhook, type FakeStripe } from "./stripe-fake.js";

const SECRET = "whsec_unit_test_secret";
const NOW = new Date("2026-12-07T10:00:00.000Z");
const body = (extra: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({
      id: "evt_unit_1",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", ...extra } },
    }),
  );

const verify = async (stripe: FakeStripe, raw: Uint8Array, header: string) =>
  stripe.port.verifyEvent(raw, header);

function fake(over: Partial<Parameters<typeof createFakeStripe>[0]> = {}): FakeStripe {
  return createFakeStripe({ webhookSecret: SECRET, now: () => NOW, ...over });
}

describe("fake Stripe webhook signature", () => {
  it("accepts an event signed with the webhook secret", async () => {
    const raw = body();
    const header = signWebhook(SECRET, raw, NOW);
    const event = await fake().port.verifyEvent(raw, header);
    expect(event).toMatchObject({ id: "evt_unit_1", type: "checkout.session.completed" });
  });

  it("refuses a signature made with another secret", async () => {
    const raw = body();
    const header = signWebhook("whsec_someone_else", raw, NOW);
    await expect(verify(fake(), raw, header)).rejects.toThrow();
  });

  it("refuses a tampered body, a missing header and a stale timestamp", async () => {
    const raw = body();
    const header = signWebhook(SECRET, raw, NOW);
    await expect(verify(fake(), body({ client_reference_id: "x" }), header)).rejects.toThrow();
    await expect(verify(fake(), raw, "")).rejects.toThrow();
    const stale = signWebhook(SECRET, raw, new Date(NOW.getTime() - 10 * 60_000));
    await expect(verify(fake(), raw, stale)).rejects.toThrow();
  });
});

describe("fake Stripe checkout session", () => {
  it("returns a checkout.localhost URL and the same session for the same key", async () => {
    const stripe = fake();
    const input = {
      priceId: "price_x",
      quantity: 1,
      taxRateId: "txr_x",
      organisationId: "11111111-1111-4111-8111-111111111111",
      successUrl: "https://admin.localhost/?billing=done",
      cancelUrl: "https://admin.localhost/?billing=cancelled",
      idempotencyKey: "k1",
    };
    const first = await stripe.port.createCheckoutSession(input);
    const again = await stripe.port.createCheckoutSession(input);
    const other = await stripe.port.createCheckoutSession({ ...input, idempotencyKey: "k2" });
    expect(first.url).toMatch(/^https:\/\/checkout\.localhost\/pay\/cs_test_local_[0-9a-f]{16}$/);
    expect(again.url).toBe(first.url);
    expect(other.url).not.toBe(first.url);
  });

  it("keeps platform prices, tags and checkout sessions in memory", async () => {
    const stripe = fake();
    const product = await stripe.port.createPlatformProduct({
      priceKey: "starter",
      name: "Starter",
      idempotencyKey: "product:starter",
    });
    const plan = await stripe.port.createPlatformPrice({
      productId: product.id,
      amountMinor: 20000,
      recurring: true,
      taxBehavior: "exclusive",
      lookupKey: "starter_monthly",
      planKeyTag: "starter",
      idempotencyKey: "price:starter:none:20000",
    });
    const fee = await stripe.port.createPlatformPrice({
      productId: product.id,
      amountMinor: 150000,
      recurring: false,
      taxBehavior: "exclusive",
      lookupKey: "setup_fee",
      planKeyTag: "setup_fee",
      idempotencyKey: "price:setup_fee:none:150000",
    });
    expect(await stripe.port.findPriceByLookupKey("starter_monthly")).toEqual(plan);

    const session = await stripe.port.createCheckoutSession({
      priceId: plan.id,
      quantity: 1,
      taxRateId: "txr_local_1",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
      successUrl: "https://admin.localhost/ok",
      cancelUrl: "https://admin.localhost/no",
      idempotencyKey: "co",
      extraLineItems: [{ priceId: fee.id, taxRateId: "txr_local_1" }],
    });
    const sessionId = session.url.split("/").pop() as string;
    expect(await stripe.port.checkoutSessionLineItems(sessionId)).toEqual([
      { priceId: plan.id, planKeyTag: "starter" },
      { priceId: fee.id, planKeyTag: "setup_fee" },
    ]);
    expect(await stripe.port.checkoutSessionStatus(sessionId)).toBe("open");
    expect(await stripe.port.expireCheckoutSession(sessionId)).toEqual({ expired: true });
    expect(await stripe.port.expireCheckoutSession(sessionId)).toEqual({ expired: false });
    expect(await stripe.port.checkoutSessionStatus(sessionId)).toBe("expired");

    const tagged = await stripe.port.updatePriceMetadata(
      plan.id,
      { planKeyTag: "growth" },
      "tag:" + plan.id,
    );
    expect(tagged.planKeyTag).toBe("growth");
  });

  it("answers the catalogue calls from memory", async () => {
    const stripe = fake();
    expect(await stripe.port.findPriceByLookupKey("starter_monthly")).toBeNull();
    const product = await stripe.port.ensureProduct({
      name: "Starter",
      lookupKey: "starter_monthly",
      idempotencyKey: "p",
    });
    const price = await stripe.port.ensurePrice({
      productId: product.id,
      lookupKey: "starter_monthly",
      currency: "aud",
      unitAmount: 1000,
      interval: "month",
      taxBehavior: "inclusive",
      idempotencyKey: "pr",
    });
    expect(await stripe.port.findPriceByLookupKey("starter_monthly")).toEqual(price);
    expect(
      (
        await stripe.port.createTaxRate({
          percentage: 10,
          inclusive: true,
          country: "AU",
          idempotencyKey: "t",
        })
      ).id,
    ).toMatch(/^txr_local_/);
  });

  it("keeps the tag a catalogue Price is made with, as the real adapter does", async () => {
    const stripe = fake();
    const product = await stripe.port.ensureProduct({
      name: "Starter",
      lookupKey: "starter_monthly",
      idempotencyKey: "p",
    });
    const tagged = await stripe.port.ensurePrice({
      productId: product.id,
      lookupKey: "starter_monthly",
      currency: "aud",
      unitAmount: 1000,
      interval: "month",
      taxBehavior: "inclusive",
      planKeyTag: "starter",
      idempotencyKey: "pr",
    });
    expect(tagged.planKeyTag).toBe("starter");
    expect((await stripe.port.findPriceByLookupKey("starter_monthly"))?.planKeyTag).toBe("starter");
  });

  it("does not know a subscription nobody paid for", async () => {
    await expect(fake().port.retrieveSubscription("sub_local_nope")).rejects.toMatchObject({
      name: "BillingUnavailable",
    });
  });
});

function call(
  port: number,
  method: string,
  path: string,
): Promise<{ status: number; text: string; location?: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path, headers: { host: "checkout.localhost" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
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
    req.end();
  });
}

describe.skipIf(!hasOpenssl())("fake Stripe page and Pay (needs openssl)", () => {
  let certs: RehearsalCerts;
  let webhooks: Server;
  let webhookPort = 0;
  let received: { headers: Record<string, string | string[] | undefined>; raw: Buffer }[] = [];
  let webhookStatus = 200;
  let stripe: FakeStripe | undefined;

  beforeAll(async () => {
    certs = createRehearsalCerts();
    const cert = certs.servers["webhooks.localhost"];
    webhooks = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ headers: req.headers, raw: Buffer.concat(chunks) });
        res.statusCode = webhookStatus;
        res.end();
      });
    });
    await new Promise<void>((resolve) => webhooks.listen(0, "127.0.0.1", resolve));
    webhookPort = (webhooks.address() as AddressInfo).port;
  });

  afterEach(async () => {
    received = [];
    webhookStatus = 200;
    await stripe?.close();
    stripe = undefined;
  });

  afterAll(async () => {
    await new Promise((resolve) => webhooks.close(resolve));
    certs?.dispose();
  });

  it("listens on loopback only, because this page can send a signed webhook", async () => {
    stripe = createFakeStripe({ webhookSecret: SECRET });
    const { address } = await stripe.listen();
    expect(address).toBe("127.0.0.1");
  });

  async function started(): Promise<{ stripe: FakeStripe; port: number; id: string; org: string }> {
    stripe = createFakeStripe({ webhookSecret: SECRET });
    const { port } = await stripe.listen();
    stripe.connect({ port: webhookPort, ca: certs.caCertPem });
    const org = "22222222-2222-4222-8222-222222222222";
    const product = await stripe.port.ensureProduct({
      name: "S",
      lookupKey: "s",
      idempotencyKey: "a",
    });
    const price = await stripe.port.ensurePrice({
      productId: product.id,
      lookupKey: "starter_monthly",
      currency: "aud",
      unitAmount: 1000,
      interval: "month",
      taxBehavior: "inclusive",
      idempotencyKey: "b",
    });
    const session = await stripe.port.createCheckoutSession({
      priceId: price.id,
      quantity: 2,
      taxRateId: "txr_local_1",
      organisationId: org,
      successUrl: "https://admin.localhost/?billing=done",
      cancelUrl: "https://admin.localhost/?billing=cancelled",
      idempotencyKey: "c",
    });
    return { stripe, port, id: session.url.split("/").pop() ?? "", org };
  }

  it("serves a plain page with a Pay button and no card fields", async () => {
    const s = await started();
    const page = await call(s.port, "GET", `/pay/${s.id}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Pay");
    expect(page.text).not.toMatch(/<input/i);
    expect(page.text).not.toMatch(/card|cvc|expiry/i);
    expect((await call(s.port, "GET", "/pay/cs_test_local_0000000000000000")).status).toBe(404);
  });

  it("sends a correctly signed checkout.session.completed to the webhook host, then redirects", async () => {
    const s = await started();
    const paid = await call(s.port, "POST", `/pay/${s.id}`);
    expect(paid.status).toBe(303);
    expect(paid.location).toBe("https://admin.localhost/?billing=done");
    expect(received).toHaveLength(1);
    const sent = received[0]!;
    expect(sent.headers.host).toBe("webhooks.localhost");
    const event = await s.stripe.port.verifyEvent(
      sent.raw,
      String(sent.headers["stripe-signature"]),
    );
    expect(event.type).toBe("checkout.session.completed");
    expect(event.data.object).toMatchObject({
      id: s.id,
      client_reference_id: s.org,
      customer: expect.stringMatching(/^cus_local_/),
      subscription: expect.stringMatching(/^sub_local_/),
      // The real webhook records the setup fee only for a paid session.
      mode: "subscription",
      status: "complete",
      payment_status: "paid",
    });
    const sub = await s.stripe.port.retrieveSubscription(String(event.data.object.subscription));
    expect(sub).toMatchObject({
      status: "active",
      lookupKey: "starter_monthly",
      quantity: 2,
      organisationIdMetadata: s.org,
      taxRateId: "txr_local_1",
    });
  });

  it("does not redirect to success when the webhook is refused", async () => {
    const s = await started();
    webhookStatus = 400;
    const paid = await call(s.port, "POST", `/pay/${s.id}`);
    expect(paid.status).toBe(502);
  });
});
