import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import {
  BillingUnavailable,
  type CheckoutLineItem,
  type CheckoutSessionResult,
  type CheckoutSessionState,
  type CreateCheckoutSessionInput,
  type CreateCouponInput,
  type CreateCustomPriceInput,
  type CreateSetupFeePriceInput,
  type CreateScheduleInput,
  type MarkScheduleInput,
  type SetSubscriptionDiscountInput,
  type StripeCoupon,
  type StripeSchedule,
  type UpdateSchedulePhasesInput,
  type CreatePlatformPriceInput,
  type CreatePlatformProductInput,
  type CreatePortalSessionInput,
  type EnsurePriceInput,
  type EnsureProductInput,
  type PauseBehavior,
  type PortalSessionResult,
  type StripeBilling,
  type StripePrice,
  type StripeProduct,
  type StripeSubscription,
  type StripeTaxRate,
  type StripeWebhookEvent,
  type UpdateDefaultTaxRateInput,
  type UpdateQuantityInput,
} from "@community-hub/billing";

/** Stripe's own tolerance for a webhook timestamp, in seconds. */
const TOLERANCE_SECONDS = 300;
const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_PATH = /^\/pay\/(cs_test_local_[0-9a-f]{16})$/;
const PORTAL_PATH = /^\/portal\/(bps_test_local_[0-9a-f]{16})$/;

/**
 * Stripe's webhook signature header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of
 * "<t>.<raw body>" under the webhook secret>`.
 */
export function signWebhook(secret: string, rawBody: Uint8Array, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const mac = createHmac("sha256", secret)
    .update(`${t}.`)
    .update(Buffer.from(rawBody))
    .digest("hex");
  return `t=${t},v1=${mac}`;
}

function signatureValid(secret: string, rawBody: Uint8Array, header: string, now: Date): boolean {
  let t: string | undefined;
  const candidates: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.trim().split("=");
    if (key === "t" && value !== undefined) {
      t = value;
    } else if (key === "v1" && value !== undefined) {
      candidates.push(value);
    }
  }
  if (t === undefined || !/^[0-9]{1,12}$/.test(t) || candidates.length === 0) {
    return false;
  }
  if (Math.abs(Math.floor(now.getTime() / 1000) - Number(t)) > TOLERANCE_SECONDS) {
    return false;
  }
  const expected = createHmac("sha256", secret)
    .update(`${t}.`)
    .update(Buffer.from(rawBody))
    .digest();
  return candidates.some((candidate) => {
    const given = Buffer.from(candidate, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

type Session = {
  id: string;
  input: CreateCheckoutSessionInput;
  paid: boolean;
  expired: boolean;
};

type Subscription = StripeSubscription;

export type FakeStripeOptions = {
  /** The `whsec_` value the API's overridden secret reader returns. */
  webhookSecret: string;
  now?: () => Date;
  checkoutHost?: string;
  webhooksHost?: string;
};

export type WebhookTarget = {
  /** Where the proxy listens on loopback. */
  port: number;
  /** The rehearsal CA, which signs the webhooks host's certificate. */
  ca: string;
};

export type FakeStripe = {
  /** The StripeBilling port the API is bound with. */
  port: StripeBilling;
  /** Starts the page server on loopback only. The proxy's checkout route points here. */
  listen(): Promise<{ port: number; address: string }>;
  /** Tells the fake where the proxy is, so Pay can reach the real webhook route. */
  connect(target: WebhookTarget): void;
  close(): Promise<void>;
};

function html(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local checkout</title></head><body><main>${body}</main></body></html>`;
}

function send(res: ServerResponse, status: number, body: string, type = "text/html"): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(body);
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

/**
 * A local stand-in for Stripe that runs in the rehearsal process and nowhere else. It implements
 * the same `StripeBilling` port the API uses, keeps everything in memory, and serves a plain
 * checkout page whose Pay button sends a signed `checkout.session.completed` to the real webhook
 * route. It has no card fields and makes no network call outside loopback.
 */
export function createFakeStripe(options: FakeStripeOptions): FakeStripe {
  const now = options.now ?? (() => new Date());
  const checkoutHost = options.checkoutHost ?? "checkout.localhost";
  const webhooksHost = options.webhooksHost ?? "webhooks.localhost";
  const secret = options.webhookSecret;

  const sessions = new Map<string, Session>();
  const sessionsByKey = new Map<string, string>();
  const portals = new Map<string, CreatePortalSessionInput>();
  const subscriptions = new Map<string, Subscription>();
  const products = new Map<string, StripeProduct>();
  const prices = new Map<string, StripePrice>();
  const priceLookupById = new Map<string, string>();
  const pricesById = new Map<string, StripePrice>();
  const customersByOrg = new Map<string, string>();
  const schedules = new Map<string, StripeSchedule>();
  let taxRates = 0;
  let target: WebhookTarget | undefined;
  let server: Server | undefined;

  const port: StripeBilling = {
    createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSessionResult> {
      const existing = sessionsByKey.get(input.idempotencyKey);
      const id = existing ?? `cs_test_local_${randomHex(8)}`;
      if (existing === undefined) {
        sessions.set(id, { id, input, paid: false, expired: false });
        sessionsByKey.set(input.idempotencyKey, id);
      }
      return Promise.resolve({ id, url: `https://${checkoutHost}/pay/${id}` });
    },
    createPortalSession(input: CreatePortalSessionInput): Promise<PortalSessionResult> {
      const id = `bps_test_local_${randomHex(8)}`;
      portals.set(id, input);
      return Promise.resolve({ url: `https://${checkoutHost}/portal/${id}` });
    },
    retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
      const found = subscriptions.get(subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      return Promise.resolve(found);
    },
    subscriptionForInvoice(): Promise<string | null> {
      // The rehearsal makes no invoices.
      return Promise.resolve(null);
    },
    findPriceByLookupKey(lookupKey: string): Promise<StripePrice | null> {
      return Promise.resolve(prices.get(lookupKey) ?? null);
    },
    createTaxRate(): Promise<StripeTaxRate> {
      taxRates += 1;
      return Promise.resolve({ id: `txr_local_${taxRates}` });
    },
    updateQuantity(input: UpdateQuantityInput): Promise<void> {
      const found = subscriptions.get(input.subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      subscriptions.set(found.id, { ...found, quantity: input.quantity });
      return Promise.resolve();
    },
    updateDefaultTaxRate(input: UpdateDefaultTaxRateInput): Promise<void> {
      const found = subscriptions.get(input.subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      subscriptions.set(found.id, { ...found, taxRateId: input.taxRateId });
      return Promise.resolve();
    },
    setPauseCollection(subscriptionId: string, behavior: PauseBehavior | null): Promise<void> {
      const found = subscriptions.get(subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      subscriptions.set(found.id, { ...found, pauseCollection: behavior });
      return Promise.resolve();
    },
    verifyEvent(rawBody: Uint8Array, header: string): StripeWebhookEvent {
      if (!signatureValid(secret, rawBody, header, now())) {
        throw new Error("WEBHOOK_SIGNATURE_INVALID");
      }
      const parsed = JSON.parse(Buffer.from(rawBody).toString("utf8")) as {
        id?: unknown;
        type?: unknown;
        data?: { object?: unknown };
      };
      const object = parsed.data?.object;
      if (
        typeof parsed.id !== "string" ||
        typeof parsed.type !== "string" ||
        typeof object !== "object" ||
        object === null ||
        typeof (object as { id?: unknown }).id !== "string"
      ) {
        throw new Error("WEBHOOK_SIGNATURE_INVALID");
      }
      return {
        id: parsed.id,
        type: parsed.type,
        data: { object: object as { id: string } },
      };
    },
    ensureProduct(input: EnsureProductInput): Promise<StripeProduct> {
      const existing = products.get(input.lookupKey);
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      const product = { id: `prod_local_${randomHex(6)}` };
      products.set(input.lookupKey, product);
      return Promise.resolve(product);
    },
    ensurePrice(input: EnsurePriceInput): Promise<StripePrice> {
      const existing = prices.get(input.lookupKey);
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      const price: StripePrice = {
        id: `price_local_${randomHex(6)}`,
        lookupKey: input.lookupKey,
        productId: input.productId,
        currency: input.currency,
        planKeyTag: input.planKeyTag ?? null,
        unitAmount: input.unitAmount,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior:
          input.taxBehavior === "inclusive" || input.taxBehavior === "exclusive"
            ? input.taxBehavior
            : "unspecified",
      };
      prices.set(input.lookupKey, price);
      pricesById.set(price.id, price);
      priceLookupById.set(price.id, input.lookupKey);
      return Promise.resolve(price);
    },
    createPlatformPrice(input: CreatePlatformPriceInput): Promise<StripePrice> {
      // A new Price takes the lookup key over from the old one, as `transfer_lookup_key` does.
      const price: StripePrice = {
        id: `price_local_${randomHex(6)}`,
        lookupKey: input.lookupKey,
        productId: input.productId,
        currency: "aud",
        planKeyTag: input.planKeyTag,
        unitAmount: input.amountMinor,
        recurring: input.recurring,
        interval: input.recurring ? "month" : null,
        intervalCount: input.recurring ? 1 : null,
        taxBehavior: input.taxBehavior,
      };
      prices.set(input.lookupKey, price);
      pricesById.set(price.id, price);
      return Promise.resolve(price);
    },
    updatePriceMetadata(priceId: string, metadata: { planKeyTag: string }): Promise<StripePrice> {
      const found = pricesById.get(priceId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      const updated = { ...found, planKeyTag: metadata.planKeyTag };
      pricesById.set(priceId, updated);
      if (updated.lookupKey && prices.get(updated.lookupKey)?.id === priceId) {
        prices.set(updated.lookupKey, updated);
      }
      return Promise.resolve(updated);
    },
    createPlatformProduct(input: CreatePlatformProductInput): Promise<StripeProduct> {
      const product = { id: `prod_local_${randomHex(6)}` };
      products.set(input.priceKey, product);
      return Promise.resolve(product);
    },
    checkoutSessionLineItems(sessionId: string): Promise<readonly CheckoutLineItem[]> {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      const ids = [
        session.input.priceId,
        ...(session.input.extraLineItems ?? []).map((line) => line.priceId),
      ];
      return Promise.resolve(
        ids.map((priceId) => ({
          priceId,
          planKeyTag: pricesById.get(priceId)?.planKeyTag ?? null,
        })),
      );
    },
    expireCheckoutSession(sessionId: string): Promise<{ expired: boolean }> {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      if (session.paid || session.expired) {
        return Promise.resolve({ expired: false });
      }
      session.expired = true;
      return Promise.resolve({ expired: true });
    },
    checkoutSessionStatus(sessionId: string): Promise<CheckoutSessionState> {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      return Promise.resolve(session.paid ? "complete" : session.expired ? "expired" : "open");
    },
    createCoupon(input: CreateCouponInput): Promise<StripeCoupon> {
      void input;
      return Promise.resolve({ id: `coupon_local_${randomHex(6)}` });
    },
    createSetupFeePrice(input: CreateSetupFeePriceInput): Promise<StripePrice> {
      return Promise.resolve({
        id: `price_local_${randomHex(6)}`,
        lookupKey: null,
        productId: input.productId,
        currency: "aud",
        planKeyTag: "setup_fee",
        unitAmount: input.amountMinor,
        recurring: false,
        interval: null,
        intervalCount: null,
        taxBehavior: "exclusive",
      });
    },
    createCustomPrice(input: CreateCustomPriceInput): Promise<StripePrice> {
      const price: StripePrice = {
        id: `price_local_${randomHex(6)}`,
        lookupKey: null,
        productId: input.productId,
        currency: "aud",
        planKeyTag: input.planKey,
        unitAmount: input.amountMinor,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior: "exclusive",
      };
      pricesById.set(price.id, price);
      return Promise.resolve(price);
    },
    createScheduleFromSubscription(input: CreateScheduleInput): Promise<StripeSchedule> {
      const found = subscriptions.get(input.subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      const schedule: StripeSchedule = {
        id: found.scheduleId ?? `sub_sched_local_${randomHex(6)}`,
        chManaged: true,
        phases: [],
      };
      schedules.set(schedule.id, schedule);
      subscriptions.set(found.id, { ...found, scheduleId: schedule.id });
      return Promise.resolve(schedule);
    },
    markSchedule(input: MarkScheduleInput): Promise<StripeSchedule> {
      const found = schedules.get(input.scheduleId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      const marked: StripeSchedule = { ...found, chManaged: true };
      schedules.set(marked.id, marked);
      return Promise.resolve(marked);
    },
    updateSchedulePhases(input: UpdateSchedulePhasesInput): Promise<StripeSchedule> {
      const found = schedules.get(input.scheduleId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      const updated: StripeSchedule = {
        ...found,
        phases: input.phases.map((phase) => ({
          startDate: phase.startDate,
          endDate: phase.endDate,
          priceId: phase.priceId,
          couponId: phase.couponId ?? null,
        })),
      };
      schedules.set(updated.id, updated);
      return Promise.resolve(updated);
    },
    readSchedule(scheduleId: string): Promise<StripeSchedule> {
      const found = schedules.get(scheduleId);
      return found === undefined
        ? Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"))
        : Promise.resolve(found);
    },
    releaseSchedule(scheduleId: string): Promise<void> {
      schedules.delete(scheduleId);
      for (const [id, sub] of subscriptions) {
        if (sub.scheduleId === scheduleId) {
          subscriptions.set(id, { ...sub, scheduleId: null });
        }
      }
      return Promise.resolve();
    },
    setSubscriptionDiscount(input: SetSubscriptionDiscountInput): Promise<void> {
      const found = subscriptions.get(input.subscriptionId);
      if (found === undefined) {
        return Promise.reject(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
      }
      subscriptions.set(found.id, {
        ...found,
        discounts: input.couponId === null ? [] : [{ couponId: input.couponId, chManaged: true }],
      });
      return Promise.resolve();
    },
  };

  function webhookRequest(payload: Buffer): Promise<number> {
    const to = target;
    if (to === undefined) {
      return Promise.reject(new Error("the fake Stripe has no webhook target"));
    }
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: to.port,
          method: "POST",
          path: "/v1/stripe/webhook",
          servername: webhooksHost,
          ca: to.ca,
          rejectUnauthorized: true,
          headers: {
            host: webhooksHost,
            "content-type": "application/json",
            "content-length": String(payload.length),
            "stripe-signature": signWebhook(secret, payload, now()),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  async function pay(session: Session): Promise<boolean> {
    if (session.paid) {
      return true;
    }
    const { input } = session;
    const customerId =
      input.customerId ?? customersByOrg.get(input.organisationId) ?? `cus_local_${randomHex(6)}`;
    const subscriptionId = `sub_local_${randomHex(8)}`;
    const periodEnd = new Date(now().getTime() + PERIOD_MS);
    subscriptions.set(subscriptionId, {
      id: subscriptionId,
      customerId,
      // A local payment is always settled at once; there is no trial to wait out.
      status: "active",
      lookupKey: priceLookupById.get(input.priceId) ?? null,
      priceId: input.priceId,
      planKeyTag: pricesById.get(input.priceId)?.planKeyTag ?? null,
      quantity: input.quantity,
      currentPeriodEnd: periodEnd,
      trialEnd: null,
      taxRateId: input.taxRateId,
      organisationIdMetadata: input.organisationId,
      discounts: [],
      scheduleId: null,
    });
    const payload = Buffer.from(
      JSON.stringify({
        id: `evt_local_${randomHex(8)}`,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: session.id,
            object: "checkout.session",
            // As real Stripe sends a paid subscription Checkout; the webhook records the
            // setup fee only when payment_status is "paid".
            mode: "subscription",
            status: "complete",
            payment_status: "paid",
            client_reference_id: input.organisationId,
            customer: customerId,
            subscription: subscriptionId,
          },
        },
      }),
    );
    let status = 0;
    try {
      status = await webhookRequest(payload);
    } catch {
      status = 0;
    }
    if (status !== 200) {
      subscriptions.delete(subscriptionId);
      return false;
    }
    customersByOrg.set(input.organisationId, customerId);
    session.paid = true;
    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (host !== checkoutHost) {
      send(res, 421, "unknown host", "text/plain");
      return;
    }
    const path = new URL(req.url ?? "/", "http://checkout.localhost").pathname;
    const sessionMatch = SESSION_PATH.exec(path);
    const portalMatch = PORTAL_PATH.exec(path);
    if (sessionMatch?.[1] !== undefined) {
      const session = sessions.get(sessionMatch[1]);
      if (session === undefined) {
        send(res, 404, "not found", "text/plain");
        return;
      }
      if (session.expired) {
        send(res, 410, html("<p>This checkout session has expired.</p>"));
        return;
      }
      if (req.method === "GET") {
        send(
          res,
          200,
          html(
            `<h1>Local rehearsal checkout</h1><p>This page stands in for Stripe. No payment details are taken.</p>` +
              `<form method="post" action="/pay/${session.id}"><button type="submit">Pay</button></form>` +
              `<p><a href="${encodeURI(session.input.cancelUrl)}">Cancel</a></p>`,
          ),
        );
        return;
      }
      if (req.method === "POST") {
        req.resume();
        if (await pay(session)) {
          res.writeHead(303, { location: session.input.successUrl, "cache-control": "no-store" });
          res.end();
        } else {
          send(res, 502, html("<p>The payment was not recorded.</p>"));
        }
        return;
      }
      send(res, 405, "method not allowed", "text/plain");
      return;
    }
    if (portalMatch?.[1] !== undefined) {
      const portal = portals.get(portalMatch[1]);
      if (portal === undefined || req.method !== "GET") {
        send(res, 404, "not found", "text/plain");
        return;
      }
      send(
        res,
        200,
        html(
          `<h1>Local rehearsal billing portal</h1><p><a href="${encodeURI(portal.returnUrl)}">Back</a></p>`,
        ),
      );
      return;
    }
    send(res, 404, "not found", "text/plain");
  }

  return {
    port,
    listen() {
      const created = createServer((req, res) => {
        handle(req, res).catch(() => {
          if (!res.headersSent) {
            send(res, 500, "error", "text/plain");
          } else {
            res.end();
          }
        });
      });
      server = created;
      return new Promise((resolve, reject) => {
        created.once("error", reject);
        // Loopback only: this page can send a signed webhook.
        created.listen(0, "127.0.0.1", () => {
          const address = created.address() as AddressInfo;
          resolve({ port: address.port, address: address.address });
        });
      });
    },
    connect(next) {
      target = next;
    },
    close() {
      const current = server;
      server = undefined;
      if (current === undefined) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        current.close(() => resolve());
        current.closeAllConnections();
      });
    },
  };
}
