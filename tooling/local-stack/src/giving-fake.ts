import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import { LOCALHOST_NAME } from "./certs.js";
import { LocalStackError } from "./errors.js";
import { signWebhook, type WebhookTarget } from "./stripe-fake.js";

/** The Stripe API version core's Connect route accepts. */
const API_VERSION = "2026-11-18.endive";
const WEBHOOK_PATH = "/v1/webhooks/giving/stripe";
const PERIOD_SECONDS = 30 * 24 * 60 * 60;
/** Long enough for core to have saved what an API answer gave it before the event arrives. */
const EVENT_DELAY_MS = 500;

/** Everything core's client sends with a checkout. Anything else, a donor's detail say, is refused. */
const CHECKOUT_FIELDS = new Set([
  "account_id",
  "reference",
  "amount_minor",
  "currency",
  "mode",
  "interval",
  "description",
  "success_url",
  "cancel_url",
  "collect_billing_address",
  "kind",
]);

type Account = { id: string; clientRef: string; setupToken: string; onboarded: boolean };

type Session = {
  id: string;
  accountId: string;
  reference: string;
  amountMinor: number;
  recurring: boolean;
  description: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: string;
  paymentIntentId: string | null;
};

type Payment = {
  id: string;
  chargeId: string;
  accountId: string;
  reference: string;
  amountMinor: number;
  subscriptionId: string | null;
  created: string;
  refunds: { id: string; amount: number }[];
};

type Subscription = { id: string; accountId: string; reference: string; cancelled: boolean };

type Answer = { status: number; body: unknown };

export type FakeGivingOptions = {
  /** Signs the Connect events. Made for one run. */
  webhookSecret: string;
  /** The only key the API answers to. Made for one run. */
  apiKey: string;
  host?: string;
  webhooksHost?: string;
  now?: () => Date;
  /** How long after an API answer its event is sent. */
  eventDelayMs?: number;
};

export type FakeGiving = {
  /** GivingJar's `/v1` API, answered in this process. Core's client is given this. */
  fetch: typeof fetch;
  /** Starts the page server on loopback only. The proxy's stand-in route points here. */
  listen(): Promise<{ port: number; address: string }>;
  /** Tells the stand-in where the proxy is, so events reach the real webhook route. */
  connect(target: WebhookTarget): void;
  /**
   * A refund made in Stripe's own dashboard, not through core: only the `charge.refunded` event
   * tells core. `sessionId` is the one in the checkout page's address.
   */
  refundInStripe(sessionId: string, amountMinor: number): Promise<void>;
  /** Resolves when every event queued so far has been sent. */
  idle(): Promise<void>;
  /** Everything the stand-in keeps. No donor detail is ever among it (ADR 0033). */
  held(): unknown;
  close(): Promise<void>;
};

const hex = () => randomBytes(8).toString("hex");

const refusal = (status: number, code: string): Answer => ({
  status,
  body: { error: { code, message: code } },
});

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function html(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local giving</title></head><body><main>${body}</main></body></html>`;
}

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

async function formOf(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 10_000) {
      return new URLSearchParams();
    }
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * A local stand-in for GivingJar, and for the Stripe pages behind it, that runs in the rehearsal
 * process and nowhere else. It implements what core's own GivingJar client calls, keeps ids,
 * references and amounts in memory, and sends signed Connect events to core's real webhook route.
 * The name and email typed on its checkout page go into that one event and are not kept.
 */
export function createFakeGiving(options: FakeGivingOptions): FakeGiving {
  const host = options.host ?? "giving.localhost";
  const webhooksHost = options.webhooksHost ?? "webhooks.localhost";
  for (const name of [host, webhooksHost]) {
    if (!LOCALHOST_NAME.test(name)) {
      throw new LocalStackError("hostname", `the giving stand-in serves .localhost names only`);
    }
  }
  const origin = `https://${host}`;
  const now = options.now ?? (() => new Date());
  const delayMs = options.eventDelayMs ?? EVENT_DELAY_MS;

  const accounts = new Map<string, Account>();
  const sessions = new Map<string, Session>();
  const payments = new Map<string, Payment>();
  const subscriptions = new Map<string, Subscription>();
  /** The first answer to each idempotency key. */
  const answered = new Map<string, Answer>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let queue: Promise<void> = Promise.resolve();
  let target: WebhookTarget | undefined;
  let server: Server | undefined;

  function post(payload: Buffer): Promise<number> {
    const at = target;
    if (at === undefined) {
      return Promise.reject(new Error("the stand-in is not connected to the proxy"));
    }
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: at.port,
          path: WEBHOOK_PATH,
          method: "POST",
          servername: webhooksHost,
          ca: at.ca,
          rejectUnauthorized: true,
          headers: {
            host: webhooksHost,
            "content-type": "application/json",
            "content-length": payload.length,
            "stripe-signature": signWebhook(options.webhookSecret, payload, now()),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.setTimeout(10_000, () => req.destroy(new Error("webhook timed out")));
      req.end(payload);
    });
  }

  async function deliver(accountId: string, type: string, object: object): Promise<void> {
    const status = await post(
      Buffer.from(
        JSON.stringify({
          id: `evt_local_${hex()}`,
          object: "event",
          api_version: API_VERSION,
          account: accountId,
          created: Math.floor(now().getTime() / 1000),
          type,
          data: { object },
        }),
      ),
    );
    if (status !== 200) {
      throw new Error(`the webhook route answered ${status} to ${type}`);
    }
  }

  // For an event that follows an API answer, so it is not sent before the answer is read.
  function later(work: () => Promise<void>): void {
    const wait = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, delayMs);
      timers.add(timer);
    });
    queue = queue
      .then(() => wait)
      .then(work)
      // Fixed text: nothing of the event is printed.
      .catch(() => {
        process.stderr.write("the giving stand-in could not send an event\n");
      });
  }

  function refunded(payment: Payment): number {
    return payment.refunds.reduce((sum, refund) => sum + refund.amount, 0);
  }

  function chargeRefunded(payment: Payment): object {
    return {
      id: payment.chargeId,
      payment_intent: payment.id,
      amount_refunded: refunded(payment),
      refunds: { data: payment.refunds.map((refund) => ({ ...refund })) },
    };
  }

  function addRefund(payment: Payment, amount: number): { id: string; amount: number } | undefined {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return undefined;
    }
    if (amount > payment.amountMinor - refunded(payment)) {
      return undefined;
    }
    const refund = { id: `re_local_${hex()}`, amount };
    payment.refunds.push(refund);
    return refund;
  }

  // ---- the API --------------------------------------------------------------------------------

  function createAccount(body: Record<string, unknown>): Answer {
    const clientRef = body.client_ref;
    if (typeof clientRef !== "string" || typeof body.display_name !== "string") {
      return refusal(400, "invalid_request");
    }
    const found = [...accounts.values()].find((account) => account.clientRef === clientRef);
    const id = found?.id ?? `acct_local_${hex()}`;
    if (found === undefined) {
      accounts.set(id, { id, clientRef, setupToken: hex(), onboarded: false });
    }
    return { status: 200, body: { account_id: id } };
  }

  function readAccount(account: Account): Answer {
    const capability = account.onboarded ? "active" : "inactive";
    return {
      status: 200,
      body: {
        status: {
          charges: capability,
          payouts: capability,
          requirements_due: account.onboarded ? 0 : 1,
          requirements_deadline: null,
        },
        fee: { type: "none", percent_basis_points: null, fixed_minor: null, gst_inclusive: false },
      },
    };
  }

  function createCheckout(body: Record<string, unknown>): Answer {
    if (Object.keys(body).some((key) => !CHECKOUT_FIELDS.has(key))) {
      return refusal(400, "invalid_request");
    }
    const { account_id, reference, amount_minor, mode, description, success_url, cancel_url } =
      body;
    // As GivingJar: a gift names no kind, and a shop order is paid once.
    const { kind } = body;
    if (kind !== undefined && kind !== "membership" && !(kind === "order" && mode === "one_off")) {
      return refusal(400, "invalid_request");
    }
    const account = typeof account_id === "string" ? accounts.get(account_id) : undefined;
    if (account === undefined) {
      return refusal(404, "not_found");
    }
    if (!account.onboarded) {
      return refusal(400, "account_not_ready");
    }
    if (
      typeof reference !== "string" ||
      typeof amount_minor !== "number" ||
      !Number.isSafeInteger(amount_minor) ||
      amount_minor <= 0 ||
      (mode !== "one_off" && mode !== "recurring") ||
      typeof description !== "string" ||
      typeof success_url !== "string" ||
      typeof cancel_url !== "string"
    ) {
      return refusal(400, "invalid_request");
    }
    const id = `cs_test_local_${hex()}`;
    const expiresAt = new Date(now().getTime() + 24 * 60 * 60_000).toISOString();
    sessions.set(id, {
      id,
      accountId: account.id,
      reference,
      amountMinor: amount_minor,
      recurring: mode === "recurring",
      description,
      successUrl: success_url,
      cancelUrl: cancel_url,
      expiresAt,
      paymentIntentId: null,
    });
    return {
      status: 200,
      body: { checkout_url: `${origin}/pay/${id}`, session_id: id, expires_at: expiresAt },
    };
  }

  function paymentOf(accountId: unknown, id: unknown): Payment | undefined {
    const found = typeof id === "string" ? payments.get(id) : undefined;
    return found !== undefined && found.accountId === accountId ? found : undefined;
  }

  function readPayment(payment: Payment): Answer {
    const stripeFee = Math.round(payment.amountMinor * 0.0175) + 30;
    return {
      status: 200,
      body: {
        status: "succeeded",
        amount_minor: payment.amountMinor,
        amount_refunded_minor: refunded(payment),
        currency: "aud",
        fee_minor: 0,
        stripe_fee_minor: stripeFee,
        stripe_gst_minor: Math.round(stripeFee / 11),
        net_minor: payment.amountMinor - stripeFee,
        created: payment.created,
        reference: payment.reference,
        subscription_id: payment.subscriptionId,
      },
    };
  }

  function createRefund(body: Record<string, unknown>): Answer {
    const payment = paymentOf(body.account_id, body.payment_intent_id);
    if (payment === undefined) {
      return refusal(404, "not_found");
    }
    const left = payment.amountMinor - refunded(payment);
    if (left === 0) {
      return refusal(400, "already_refunded");
    }
    const refund = addRefund(
      payment,
      typeof body.amount_minor === "number" ? body.amount_minor : left,
    );
    if (refund === undefined) {
      return refusal(400, "amount_too_large");
    }
    later(() => deliver(payment.accountId, "charge.refunded", chargeRefunded(payment)));
    return {
      status: 200,
      body: { refund_id: refund.id, status: "succeeded", amount_minor: refund.amount },
    };
  }

  function cancel(id: string, body: Record<string, unknown>): Answer {
    const subscription = subscriptions.get(id);
    if (subscription === undefined || subscription.accountId !== body.account_id) {
      return refusal(404, "not_found");
    }
    if (!subscription.cancelled) {
      subscription.cancelled = true;
      later(() =>
        deliver(subscription.accountId, "customer.subscription.deleted", {
          id: subscription.id,
          metadata: { reference: subscription.reference },
        }),
      );
    }
    return { status: 200, body: { subscription_id: id, status: "canceled" } };
  }

  function route(method: string, url: URL, body: Record<string, unknown>): Answer {
    const [, version, kind, id, action] = url.pathname.split("/");
    if (version !== "v1") {
      return refusal(404, "not_found");
    }
    if (kind === "accounts") {
      if (id === undefined) {
        return method === "POST" ? createAccount(body) : refusal(404, "not_found");
      }
      const account = accounts.get(id);
      if (account === undefined) {
        return refusal(404, "not_found");
      }
      if (method === "GET" && action === undefined) {
        return readAccount(account);
      }
      if (method === "POST" && action === "onboarding-link") {
        const { return_url } = body;
        if (typeof return_url !== "string") {
          return refusal(400, "invalid_url");
        }
        const query = new URLSearchParams({ return_url });
        return {
          status: 200,
          body: { url: `${origin}/setup/${account.setupToken}?${query.toString()}` },
        };
      }
      if (method === "POST" && action === "dashboard-link") {
        return { status: 200, body: { url: `${origin}/dashboard` } };
      }
    }
    if (kind === "checkouts" && method === "POST" && id === undefined) {
      return createCheckout(body);
    }
    if (kind === "refunds" && method === "POST" && id === undefined) {
      return createRefund(body);
    }
    if (kind === "subscriptions" && method === "POST" && id !== undefined && action === "cancel") {
      return cancel(id, body);
    }
    if (kind === "payments" && id !== undefined) {
      if (method === "GET" && action === undefined) {
        const payment = paymentOf(url.searchParams.get("account_id"), id);
        return payment === undefined ? refusal(404, "not_found") : readPayment(payment);
      }
      // The stand-in takes no platform fee, so there is none to return.
      if (method === "POST" && action === "fee-refund") {
        const payment = paymentOf(body.account_id, id);
        return payment === undefined ? refusal(404, "not_found") : { status: 200, body: {} };
      }
    }
    return refusal(404, "not_found");
  }

  const apiFetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) {
      return Promise.reject(new Error("the giving stand-in answers on its own name only"));
    }
    const headers = new Headers(init.headers);
    const answer = (): Answer => {
      if (headers.get("authorization") !== `Bearer ${options.apiKey}`) {
        return refusal(401, "invalid_key");
      }
      const method = init.method ?? "GET";
      let body: Record<string, unknown> = {};
      if (typeof init.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          return refusal(400, "invalid_request");
        }
      }
      const key = headers.get("idempotency-key");
      const id = key === null ? undefined : `${method} ${url.pathname} ${key}`;
      const before = id === undefined ? undefined : answered.get(id);
      if (before !== undefined) {
        return before;
      }
      const made = route(method, url, body);
      if (id !== undefined && made.status === 200) {
        answered.set(id, made);
      }
      return made;
    };
    const made = answer();
    return Promise.resolve(Response.json(made.body, { status: made.status }));
  };

  // ---- the pages ------------------------------------------------------------------------------

  async function pay(session: Session, name: string, email: string): Promise<void> {
    const reference = session.reference;
    const paymentIntentId = `pi_local_${hex()}`;
    const subscriptionId = session.recurring ? `sub_local_${hex()}` : null;
    session.paymentIntentId = paymentIntentId;
    payments.set(paymentIntentId, {
      id: paymentIntentId,
      chargeId: `ch_local_${hex()}`,
      accountId: session.accountId,
      reference,
      amountMinor: session.amountMinor,
      subscriptionId,
      created: now().toISOString(),
      refunds: [],
    });
    if (subscriptionId !== null) {
      subscriptions.set(subscriptionId, {
        id: subscriptionId,
        accountId: session.accountId,
        reference,
        cancelled: false,
      });
    }
    await deliver(session.accountId, "checkout.session.completed", {
      id: session.id,
      mode: session.recurring ? "subscription" : "payment",
      payment_status: "paid",
      amount_total: session.amountMinor,
      // As Stripe: a subscription's session names no PaymentIntent.
      payment_intent: session.recurring ? null : paymentIntentId,
      subscription: subscriptionId,
      metadata: { reference },
      customer_details: { name, email },
    });
    if (subscriptionId !== null) {
      await deliver(session.accountId, "customer.subscription.updated", {
        id: subscriptionId,
        status: "active",
        metadata: { reference },
        items: {
          data: [{ current_period_end: Math.floor(now().getTime() / 1000) + PERIOD_SECONDS }],
        },
      });
    }
    await deliver(session.accountId, "payment_intent.succeeded", {
      id: paymentIntentId,
      amount_received: session.amountMinor,
      // As Stripe: a subscription's payment carries none of the reference.
      metadata: session.recurring ? {} : { reference },
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if ((req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase() !== host) {
      send(res, 421, html("<p>unknown host</p>"));
      return;
    }
    const url = new URL(req.url ?? "/", origin);
    const [, page, id] = url.pathname.split("/");

    if (page === "setup") {
      const account = [...accounts.values()].find((one) => one.setupToken === id);
      const back = url.searchParams.get("return_url");
      if (account === undefined || back === null || !back.startsWith("https://")) {
        send(res, 404, html("<p>Unknown set-up page.</p>"));
        return;
      }
      if (req.method !== "POST") {
        send(
          res,
          200,
          html(
            '<h1>Payments set-up</h1><form method="post"><button type="submit">Finish set-up</button></form>',
          ),
        );
        return;
      }
      account.onboarded = true;
      try {
        await deliver(account.id, "account.updated", { id: account.id });
      } catch {
        send(res, 502, html("<p>The set-up was not recorded.</p>"));
        return;
      }
      redirect(res, back);
      return;
    }

    if (page === "dashboard") {
      send(res, 200, html("<h1>Payments dashboard</h1>"));
      return;
    }

    const session = page === "pay" && id !== undefined ? sessions.get(id) : undefined;
    if (session === undefined) {
      send(res, 404, html("<p>Unknown page.</p>"));
      return;
    }
    const success = session.successUrl.replace("{CHECKOUT_SESSION_ID}", session.id);
    if (session.paymentIntentId !== null) {
      redirect(res, success);
      return;
    }
    if (req.method !== "POST") {
      send(
        res,
        200,
        html(
          `<h1>${escape(session.description)}</h1>` +
            `<p>$${(session.amountMinor / 100).toFixed(2)}${session.recurring ? " each period" : ""}</p>` +
            '<form method="post">' +
            '<label>Name <input name="name" value="Local Donor" required></label>' +
            '<label>Email <input name="email" type="email" value="local-donor@example.test" required></label>' +
            '<button type="submit">Pay</button></form>' +
            `<p><a href="${escape(session.cancelUrl)}">Cancel</a></p>`,
        ),
      );
      return;
    }
    const form = await formOf(req);
    const name = form.get("name") ?? "";
    const email = form.get("email") ?? "";
    if (name === "" || email === "") {
      send(res, 400, html("<p>A name and an email are needed.</p>"));
      return;
    }
    try {
      await pay(session, name, email);
    } catch {
      send(res, 502, html("<p>The payment was not recorded.</p>"));
      return;
    }
    redirect(res, success);
  }

  return {
    fetch: apiFetch,
    listen() {
      const created = createServer((req, res) => {
        handle(req, res).catch(() => {
          if (!res.headersSent) {
            send(res, 500, html("<p>The stand-in failed.</p>"));
          }
        });
      });
      server = created;
      return new Promise((resolve, reject) => {
        created.once("error", reject);
        created.listen(0, "127.0.0.1", () => {
          const address = created.address() as AddressInfo;
          resolve({ port: address.port, address: address.address });
        });
      });
    },
    connect(next) {
      target = next;
    },
    async refundInStripe(sessionId, amountMinor) {
      const intent = sessions.get(sessionId)?.paymentIntentId ?? "";
      const payment = payments.get(intent);
      if (payment === undefined || addRefund(payment, amountMinor) === undefined) {
        throw new Error("the stand-in has no such payment to refund by that much");
      }
      await deliver(payment.accountId, "charge.refunded", chargeRefunded(payment));
    },
    idle: () => queue,
    held: () => ({
      accounts: [...accounts.values()],
      sessions: [...sessions.values()],
      payments: [...payments.values()],
      subscriptions: [...subscriptions.values()],
      answered: [...answered.values()],
    }),
    close() {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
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
