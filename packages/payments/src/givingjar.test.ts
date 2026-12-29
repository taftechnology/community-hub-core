import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PAYMENT_ERROR_CODES, PaymentError, type PaymentErrorCode } from "./errors.js";
import { REQUEST_TIMEOUT_MS, givingJarProvider } from "./givingjar.js";
import { idempotencyKey } from "./idempotency.js";
import type { PaymentProvider } from "./port.js";

type Seen = {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
};

type Reply = {
  readonly status: number;
  readonly body?: unknown;
  /** Never answers, so the caller's timeout fires. */
  readonly hang?: boolean;
};

type FakeGivingJar = {
  readonly baseUrl: string;
  readonly seen: Seen[];
  reply(next: Reply): void;
  close(): Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length === 0 ? undefined : JSON.parse(text);
}

/** A stand-in GivingJar on localhost. It records every request and answers with the set reply. */
async function startFakeGivingJar(): Promise<FakeGivingJar> {
  const seen: Seen[] = [];
  let next: Reply = { status: 200, body: {} };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      seen.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
      });
      if (next.hang === true) {
        return;
      }
      res.statusCode = next.status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(next.body ?? {}));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    reply(reply) {
      next = reply;
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const API_KEY = "gj_test_syntheticsyntheticsyntheticsyntheticsyn";
const ACCOUNT = "acct_synthetic1";

let fake: FakeGivingJar;
let provider: PaymentProvider;

beforeAll(async () => {
  fake = await startFakeGivingJar();
  provider = givingJarProvider({
    credentials: async () => ({ baseUrl: fake.baseUrl, apiKey: API_KEY }),
  });
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  fake.seen.length = 0;
});

const CHECKOUT_REPLY = {
  checkout_url: "https://checkout.example.test/c/1",
  session_id: "cs_synthetic1",
  expires_at: "2026-12-15T01:00:00.000Z",
};

/** Every provider call, with the reply that makes it succeed. */
const CALLS: ReadonlyArray<{
  name: string;
  reply: unknown;
  run: (p: PaymentProvider) => Promise<unknown>;
  idempotent: boolean;
}> = [
  {
    name: "onboardCommunity",
    reply: { account_id: ACCOUNT, status: "pending" },
    run: (p) =>
      p.onboardCommunity({ clientRef: "com_synthetic1", displayName: "St Example Parish" }),
    idempotent: true,
  },
  {
    name: "onboardingLink",
    reply: { url: "https://connect.example.test/o/1", expires_at: "2026-12-14T01:05:00.000Z" },
    run: (p) =>
      p.onboardingLink(
        ACCOUNT,
        "https://admin.example.test/giving",
        "https://admin.example.test/giving",
      ),
    idempotent: false,
  },
  {
    name: "dashboardLink",
    reply: { url: "https://connect.example.test/d/1" },
    run: (p) => p.dashboardLink(ACCOUNT),
    idempotent: false,
  },
  {
    name: "getAccountStatus",
    reply: {
      status: {
        charges: "active",
        payouts: "pending",
        requirements_due: 0,
        requirements_deadline: null,
      },
      fee: { type: "percent", percent_basis_points: 150, fixed_minor: null, gst_inclusive: true },
    },
    run: (p) => p.getAccountStatus(ACCOUNT),
    idempotent: false,
  },
  {
    name: "createCheckout once",
    reply: CHECKOUT_REPLY,
    run: (p) =>
      p.createCheckout(ACCOUNT, {
        reference: "gift_synthetic1",
        amountMinor: 5000,
        frequency: "once",
        description: "Building fund",
        successUrl: "https://site.example.test/thanks?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://site.example.test/give",
        collectBillingAddress: true,
      }),
    idempotent: true,
  },
  {
    name: "createCheckout recurring",
    reply: CHECKOUT_REPLY,
    run: (p) =>
      p.createCheckout(ACCOUNT, {
        reference: "gift_synthetic2",
        amountMinor: 2500,
        frequency: "month",
        description: "Building fund",
        successUrl: "https://site.example.test/thanks?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://site.example.test/give",
      }),
    idempotent: true,
  },
  {
    name: "cancelRecurring",
    reply: { status: "canceled", cancel_at_period_end: false },
    run: (p) => p.cancelRecurring(ACCOUNT, "sub_synthetic1", "rec_synthetic1"),
    idempotent: true,
  },
  {
    name: "refund full",
    reply: { refund_id: "re_synthetic1", status: "succeeded", amount_minor: 5000 },
    run: (p) => p.refund(ACCOUNT, "pi_synthetic1", "ref_synthetic1"),
    idempotent: true,
  },
  {
    name: "refund partial",
    reply: { refund_id: "re_synthetic2", status: "succeeded", amount_minor: 1000 },
    run: (p) => p.refund(ACCOUNT, "pi_synthetic1", "ref_synthetic2", 1000),
    idempotent: true,
  },
  {
    name: "getPayment",
    reply: {
      status: "succeeded",
      amount_minor: 5000,
      amount_refunded_minor: 0,
      currency: "aud",
      fee_minor: 75,
      stripe_fee_minor: null,
      stripe_gst_minor: null,
      net_minor: null,
      created: "2026-12-14T01:00:00.000Z",
      reference: "gift_synthetic1",
      subscription_id: null,
    },
    run: (p) => p.getPayment(ACCOUNT, "pi_synthetic1"),
    idempotent: false,
  },
  {
    name: "refundPlatformFee",
    reply: { fee_refunded_minor: 75 },
    run: (p) => p.refundPlatformFee(ACCOUNT, "pi_synthetic1"),
    idempotent: true,
  },
];

function header(seen: Seen, name: string): string | undefined {
  const value = seen.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function keysDeep(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      keysDeep(item, into);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      into.push(key);
      keysDeep(inner, into);
    }
  }
  return into;
}

/** A donor field: an email, a person's name, a phone number or a customer. `display_name` is the community's. */
const DONOR_KEY = /email|phone|customer|(^|_)name$/i;

describe("every call", () => {
  for (const call of CALLS) {
    it(`${call.name} carries no donor field and uses the bearer key`, async () => {
      fake.reply({ status: 200, body: call.reply });
      await call.run(provider);
      expect(fake.seen).toHaveLength(1);
      const seen = fake.seen[0]!;
      expect(header(seen, "authorization")).toBe(`Bearer ${API_KEY}`);
      for (const key of keysDeep(seen.body)) {
        if (key === "display_name") {
          continue;
        }
        expect(key).not.toMatch(DONOR_KEY);
      }
      expect(seen.path).not.toMatch(/email|phone|customer/i);
    });

    it(`${call.name} ${call.idempotent ? "carries" : "needs no"} idempotency key`, async () => {
      fake.reply({ status: 200, body: call.reply });
      await call.run(provider);
      const key = header(fake.seen[0]!, "idempotency-key");
      if (call.idempotent) {
        expect(key).toMatch(KEY_PATTERN);
      } else {
        expect(key).toBeUndefined();
      }
    });
  }
});

describe("idempotency keys", () => {
  it("is the base64url SHA-256 of action:id cut to 43 characters", () => {
    const expected = createHash("sha256")
      .update("checkout:gift_synthetic1")
      .digest("base64url")
      .slice(0, 43);
    const key = idempotencyKey("checkout", "gift_synthetic1");
    expect(key).toBe(expected);
    expect(key).toHaveLength(43);
    expect(key).toMatch(KEY_PATTERN);
    expect(key).not.toContain("gift_synthetic1");
    expect(key).not.toContain(":");
  });

  it("is stable for a retry and differs by action and by id", () => {
    expect(idempotencyKey("refund", "a")).toBe(idempotencyKey("refund", "a"));
    expect(idempotencyKey("refund", "a")).not.toBe(idempotencyKey("refund", "b"));
    expect(idempotencyKey("refund", "a")).not.toBe(idempotencyKey("cancel", "a"));
  });

  it("gives two refund ids two keys, and a retry of one refund the same key", async () => {
    fake.reply({
      status: 200,
      body: { refund_id: "re_1", status: "succeeded", amount_minor: 100 },
    });
    await provider.refund(ACCOUNT, "pi_synthetic1", "ref_one", 100);
    await provider.refund(ACCOUNT, "pi_synthetic1", "ref_two", 100);
    await provider.refund(ACCOUNT, "pi_synthetic1", "ref_one", 100);
    const keys = fake.seen.map((seen) => header(seen, "idempotency-key"));
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toBe(keys[2]);
    expect(keys[0]).toBe(idempotencyKey("refund", "ref_one"));
  });

  it("builds the fee-refund key from the payment id, and the checkout key from the reference", async () => {
    fake.reply({ status: 200, body: { fee_refunded_minor: 0 } });
    await provider.refundPlatformFee(ACCOUNT, "pi_synthetic9");
    expect(header(fake.seen[0]!, "idempotency-key")).toBe(
      idempotencyKey("fee-refund", "pi_synthetic9"),
    );

    fake.reply({ status: 201, body: CHECKOUT_REPLY });
    await provider.createCheckout(ACCOUNT, {
      reference: "gift_synthetic7",
      amountMinor: 1000,
      frequency: "once",
      description: "Fund",
      successUrl: "https://site.example.test/t",
      cancelUrl: "https://site.example.test/c",
    });
    expect(header(fake.seen[1]!, "idempotency-key")).toBe(
      idempotencyKey("checkout", "gift_synthetic7"),
    );
  });
});

describe("request shapes", () => {
  it("sends aud, one_off, and no interval for a one-off gift", async () => {
    fake.reply({ status: 201, body: CHECKOUT_REPLY });
    const result = await provider.createCheckout(ACCOUNT, {
      reference: "gift_synthetic1",
      amountMinor: 5000,
      frequency: "once",
      description: "Building fund",
      successUrl: "https://site.example.test/t",
      cancelUrl: "https://site.example.test/c",
    });
    expect(fake.seen[0]!.method).toBe("POST");
    expect(fake.seen[0]!.path).toBe("/v1/checkouts");
    expect(fake.seen[0]!.body).toEqual({
      account_id: ACCOUNT,
      reference: "gift_synthetic1",
      amount_minor: 5000,
      currency: "aud",
      mode: "one_off",
      description: "Building fund",
      success_url: "https://site.example.test/t",
      cancel_url: "https://site.example.test/c",
    });
    expect(result).toEqual({
      providerRef: "cs_synthetic1",
      url: "https://checkout.example.test/c/1",
      expiresAt: "2026-12-15T01:00:00.000Z",
    });
  });

  it.each(["week", "month", "year"] as const)(
    "sends recurring with interval %s",
    async (frequency) => {
      fake.reply({ status: 201, body: CHECKOUT_REPLY });
      await provider.createCheckout(ACCOUNT, {
        reference: "gift_synthetic1",
        amountMinor: 5000,
        frequency,
        description: "Building fund",
        successUrl: "https://site.example.test/t",
        cancelUrl: "https://site.example.test/c",
      });
      expect(fake.seen[0]!.body).toMatchObject({
        mode: "recurring",
        interval: frequency,
        currency: "aud",
      });
    },
  );

  it("cancels now", async () => {
    fake.reply({ status: 200, body: { status: "canceled", cancel_at_period_end: false } });
    await provider.cancelRecurring(ACCOUNT, "sub_synthetic1", "rec_1");
    expect(fake.seen[0]!.path).toBe("/v1/subscriptions/sub_synthetic1/cancel");
    expect(fake.seen[0]!.body).toEqual({ account_id: ACCOUNT, when: "now" });
  });

  it("omits the amount on a full refund and sends it on a partial one", async () => {
    fake.reply({ status: 200, body: { refund_id: "re_1", status: "succeeded", amount_minor: 1 } });
    await provider.refund(ACCOUNT, "pi_synthetic1", "ref_1");
    await provider.refund(ACCOUNT, "pi_synthetic1", "ref_2", 300);
    expect(fake.seen[0]!.body).toEqual({ account_id: ACCOUNT, payment_intent_id: "pi_synthetic1" });
    expect(fake.seen[1]!.body).toEqual({
      account_id: ACCOUNT,
      payment_intent_id: "pi_synthetic1",
      amount_minor: 300,
    });
  });

  it("reads a payment with the account id in the query, and normalises it", async () => {
    fake.reply({
      status: 200,
      body: {
        status: "succeeded",
        amount_minor: 5000,
        amount_refunded_minor: 100,
        currency: "aud",
        fee_minor: 75,
        stripe_fee_minor: 115,
        stripe_gst_minor: 12,
        net_minor: 4798,
        created: "2026-12-14T01:00:00.000Z",
        reference: "gift_synthetic1",
        subscription_id: "sub_synthetic1",
      },
    });
    const payment = await provider.getPayment(ACCOUNT, "pi_synthetic1");
    expect(fake.seen[0]!.method).toBe("GET");
    expect(fake.seen[0]!.path).toBe(`/v1/payments/pi_synthetic1?account_id=${ACCOUNT}`);
    expect(payment).toMatchObject({
      amountMinor: 5000,
      amountRefundedMinor: 100,
      feeMinor: 75,
      stripeFeeMinor: 115,
      netMinor: 4798,
      reference: "gift_synthetic1",
      subscriptionId: "sub_synthetic1",
    });
  });

  it("creates the account with only the client ref and display name", async () => {
    fake.reply({ status: 201, body: { account_id: ACCOUNT, status: "pending" } });
    const result = await provider.onboardCommunity({
      clientRef: "com_synthetic1",
      displayName: "St Example Parish",
    });
    expect(result).toEqual({ accountRef: ACCOUNT });
    expect(fake.seen[0]!.body).toEqual({
      client_ref: "com_synthetic1",
      display_name: "St Example Parish",
    });
  });

  it("maps the account status", async () => {
    fake.reply({
      status: 200,
      body: {
        status: {
          charges: "active",
          payouts: "inactive",
          requirements_due: 2,
          requirements_deadline: "2026-12-31",
        },
        fee: { type: "fixed", percent_basis_points: null, fixed_minor: 30, gst_inclusive: true },
      },
    });
    expect(await provider.getAccountStatus(ACCOUNT)).toEqual({
      charges: "active",
      payouts: "inactive",
      requirementsDue: 2,
      requirementsDeadline: "2026-12-31",
      fee: { type: "fixed", percentBasisPoints: null, fixedMinor: 30, gstInclusive: true },
    });
  });

  it("answers provider_unavailable for a 200 whose body is the wrong shape", async () => {
    fake.reply({ status: 200, body: { unexpected: true } });
    await expect(provider.getAccountStatus(ACCOUNT)).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });
});

describe("error mapping", () => {
  const MAPPED = PAYMENT_ERROR_CODES.filter((code) => code !== "provider_unavailable");

  it.each(MAPPED)("maps %s by its code", async (code) => {
    fake.reply({ status: 409, body: { error: { code, message: "Fixed text." } } });
    const error = await provider.dashboardLink(ACCOUNT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PaymentError);
    expect((error as PaymentError).code).toBe(code satisfies PaymentErrorCode);
  });

  it("maps by code, not by status: two different 400 codes stay different", async () => {
    fake.reply({ status: 400, body: { error: { code: "amount_too_large", message: "x" } } });
    await expect(provider.refund(ACCOUNT, "pi_1", "ref_1", 999)).rejects.toMatchObject({
      code: "amount_too_large",
    });
    fake.reply({ status: 400, body: { error: { code: "already_refunded", message: "x" } } });
    await expect(provider.refund(ACCOUNT, "pi_1", "ref_2")).rejects.toMatchObject({
      code: "already_refunded",
    });
    fake.reply({ status: 400, body: { error: { code: "invalid_request", message: "x" } } });
    await expect(provider.refund(ACCOUNT, "pi_1", "ref_3")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });

  it("maps a known code even when the status is unusual", async () => {
    fake.reply({ status: 500, body: { error: { code: "not_found", message: "x" } } });
    await expect(provider.getPayment(ACCOUNT, "pi_1")).rejects.toMatchObject({ code: "not_found" });
  });

  it.each(["internal", "provider_error", "invalid_key", "idempotency_conflict", "surprise"])(
    "maps the unlisted code %s to provider_unavailable",
    async (code) => {
      fake.reply({ status: 502, body: { error: { code, message: "x" } } });
      await expect(provider.getPayment(ACCOUNT, "pi_1")).rejects.toMatchObject({
        code: "provider_unavailable",
      });
    },
  );

  it("maps an error with no readable body to provider_unavailable", async () => {
    fake.reply({ status: 503, body: "not an error object" });
    await expect(provider.getPayment(ACCOUNT, "pi_1")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });

  it("never copies the provider's message into the error", async () => {
    fake.reply({
      status: 400,
      body: { error: { code: "invalid_text", message: "synthetic.person@example.test" } },
    });
    const error = (await provider
      .onboardCommunity({ clientRef: "com_1", displayName: "Parish" })
      .catch((caught: unknown) => caught)) as PaymentError;
    expect(error.message).not.toContain("synthetic.person");
  });
});

describe("timeout and outage", () => {
  it("uses a 15-second timeout by default", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it("answers provider_unavailable when the provider does not answer in time", async () => {
    const slow = givingJarProvider({
      credentials: async () => ({ baseUrl: fake.baseUrl, apiKey: API_KEY }),
      timeoutMs: 50,
    });
    fake.reply({ status: 200, hang: true });
    await expect(slow.getAccountStatus(ACCOUNT)).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });

  it("answers provider_unavailable when the provider cannot be reached", async () => {
    const down = givingJarProvider({
      credentials: async () => ({ baseUrl: "http://127.0.0.1:1", apiKey: API_KEY }),
    });
    await expect(down.getAccountStatus(ACCOUNT)).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });

  it("answers provider_unavailable when the secret cannot be read", async () => {
    const noSecret = givingJarProvider({
      credentials: async () => {
        throw new Error("secret unavailable");
      },
    });
    await expect(noSecret.getAccountStatus(ACCOUNT)).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });
});

describe("the kind of a checkout", () => {
  const sent: { body: unknown; headers: unknown }[] = [];
  const provider = givingJarProvider({
    credentials: async () => ({ baseUrl: "https://givingjar.example.test", apiKey: API_KEY }),
    fetch: (async (_url: unknown, init: RequestInit) => {
      sent.push({ body: init.body, headers: init.headers });
      return new Response(
        JSON.stringify({
          checkout_url: "https://checkout.example.test/c/1",
          session_id: "cs_synthetic1",
          expires_at: "2026-12-14T02:30:00Z",
        }),
        { status: 201 },
      );
    }) as typeof fetch,
  });
  const input = {
    reference: "gift_synthetic7",
    amountMinor: 5000,
    frequency: "month",
    description: "Roof fund",
    successUrl: "https://parish.example.test/thanks",
    cancelUrl: "https://parish.example.test/give",
  } as const;
  const gift =
    `{"account_id":"${ACCOUNT}","reference":"gift_synthetic7","amount_minor":5000,` +
    `"currency":"aud","mode":"recurring","interval":"month","description":"Roof fund",` +
    `"success_url":"https://parish.example.test/thanks",` +
    `"cancel_url":"https://parish.example.test/give"}`;

  beforeEach(() => {
    sent.length = 0;
  });

  it("is not in a gift's request at all", async () => {
    await provider.createCheckout(ACCOUNT, input);
    expect(sent[0]?.body).toBe(gift);
    expect((sent[0]?.headers as Record<string, string>)["idempotency-key"]).toBe(
      idempotencyKey("checkout", "gift_synthetic7"),
    );
  });

  it("is sent for an order, a one-off payment, under the same key", async () => {
    await provider.createCheckout(ACCOUNT, { ...input, frequency: "once", kind: "order" });
    const oneOff = gift.replace('"mode":"recurring","interval":"month"', '"mode":"one_off"');
    expect(sent[0]?.body).toBe(`${oneOff.slice(0, -1)},"kind":"order"}`);
    expect((sent[0]?.headers as Record<string, string>)["idempotency-key"]).toBe(
      idempotencyKey("checkout", "gift_synthetic7"),
    );
  });

  it("is sent for a membership, under the same key", async () => {
    await provider.createCheckout(ACCOUNT, { ...input, kind: "membership" });
    expect(sent[0]?.body).toBe(`${gift.slice(0, -1)},"kind":"membership"}`);
    expect((sent[0]?.headers as Record<string, string>)["idempotency-key"]).toBe(
      idempotencyKey("checkout", "gift_synthetic7"),
    );
  });
});
