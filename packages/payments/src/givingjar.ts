import { z } from "zod";

import { PaymentError, mapProviderCode } from "./errors.js";
import { idempotencyKey } from "./idempotency.js";
import type {
  AccountStatus,
  CheckoutInput,
  CheckoutResult,
  CommunityRef,
  Frequency,
  NormalisedPayment,
  PaymentProvider,
  RefundResult,
} from "./port.js";

export const REQUEST_TIMEOUT_MS = 15_000;

export type GivingJarOptions = {
  /** Read on every call. The caller caches it, as the billing secret is cached. */
  readonly credentials: () => Promise<{ readonly baseUrl: string; readonly apiKey: string }>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
};

const capability = z.enum(["active", "pending", "inactive"]);
const count = z.number().int().nonnegative();

const accountCreated = z.object({ account_id: z.string().min(1) });
const link = z.object({ url: z.string().min(1) });
const accountRead = z.object({
  status: z.object({
    charges: capability,
    payouts: capability,
    requirements_due: count,
    requirements_deadline: z.string().nullable(),
  }),
  fee: z.object({
    type: z.enum(["none", "percent", "fixed"]),
    percent_basis_points: count.nullable(),
    fixed_minor: count.nullable(),
    gst_inclusive: z.boolean(),
  }),
});
const checkoutCreated = z.object({
  checkout_url: z.string().min(1),
  session_id: z.string().min(1),
  expires_at: z.string().min(1),
});
const refundCreated = z.object({
  refund_id: z.string().min(1),
  status: z.string().min(1),
  amount_minor: count,
});
const paymentRead = z.object({
  status: z.string().min(1),
  amount_minor: count,
  amount_refunded_minor: count,
  currency: z.string().min(1),
  fee_minor: count,
  stripe_fee_minor: count.nullable(),
  stripe_gst_minor: count.nullable(),
  net_minor: z.number().int().nullable(),
  created: z.string().min(1),
  reference: z.string().nullable(),
  subscription_id: z.string().nullable(),
});
const anyObject = z.object({}).loose();

type Request = {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly idempotency?: string;
};

function segment(value: string): string {
  return encodeURIComponent(value);
}

function checkoutMode(frequency: Frequency): { mode: string; interval?: string } {
  if (frequency === "once") {
    return { mode: "one_off" };
  }
  return { mode: "recurring", interval: frequency };
}

/**
 * The GivingJar adapter. It calls GivingJar's `/v1` API and sends it references, amounts, ids and
 * URLs only: no donor field is ever built into a request body. Errors are mapped by GivingJar's
 * `error.code`, and anything unexpected is `provider_unavailable`. A provider's message text is
 * never read, because it can contain personal data.
 */
export function givingJarProvider(options: GivingJarOptions): PaymentProvider {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  async function call<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
    let response: Response;
    let text: string;
    try {
      const { baseUrl, apiKey } = await options.credentials();
      const headers: Record<string, string> = {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      };
      const init: RequestInit = {
        method: request.method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (request.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(request.body);
      }
      if (request.idempotency !== undefined) {
        headers["idempotency-key"] = request.idempotency;
      }
      response = await doFetch(`${baseUrl}${request.path}`, init);
      text = await response.text();
    } catch {
      throw new PaymentError("provider_unavailable");
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new PaymentError("provider_unavailable");
    }

    if (!response.ok) {
      const code = z.object({ error: z.object({ code: z.unknown() }) }).safeParse(json);
      throw new PaymentError(
        code.success ? mapProviderCode(code.data.error.code) : "provider_unavailable",
      );
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new PaymentError("provider_unavailable");
    }
    return parsed.data;
  }

  return {
    key: "givingjar",

    async onboardCommunity(community: CommunityRef) {
      const created = await call(
        {
          method: "POST",
          path: "/v1/accounts",
          body: { client_ref: community.clientRef, display_name: community.displayName },
          idempotency: idempotencyKey("onboard", community.clientRef),
        },
        accountCreated,
      );
      return { accountRef: created.account_id };
    },

    async onboardingLink(accountRef, returnUrl, refreshUrl) {
      const made = await call(
        {
          method: "POST",
          path: `/v1/accounts/${segment(accountRef)}/onboarding-link`,
          body: { return_url: returnUrl, refresh_url: refreshUrl },
        },
        link,
      );
      return { url: made.url };
    },

    async dashboardLink(accountRef) {
      const made = await call(
        { method: "POST", path: `/v1/accounts/${segment(accountRef)}/dashboard-link` },
        link,
      );
      return { url: made.url };
    },

    async getAccountStatus(accountRef): Promise<AccountStatus> {
      const read = await call(
        { method: "GET", path: `/v1/accounts/${segment(accountRef)}` },
        accountRead,
      );
      return {
        charges: read.status.charges,
        payouts: read.status.payouts,
        requirementsDue: read.status.requirements_due,
        requirementsDeadline: read.status.requirements_deadline,
        fee: {
          type: read.fee.type,
          percentBasisPoints: read.fee.percent_basis_points,
          fixedMinor: read.fee.fixed_minor,
          gstInclusive: read.fee.gst_inclusive,
        },
      };
    },

    async createCheckout(accountRef, input: CheckoutInput): Promise<CheckoutResult> {
      const body: Record<string, unknown> = {
        account_id: accountRef,
        reference: input.reference,
        amount_minor: input.amountMinor,
        currency: "aud",
        ...checkoutMode(input.frequency),
        description: input.description,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
      };
      if (input.collectBillingAddress !== undefined) {
        body.collect_billing_address = input.collectBillingAddress;
      }
      if (input.kind !== undefined) {
        body.kind = input.kind;
      }
      const made = await call(
        {
          method: "POST",
          path: "/v1/checkouts",
          body,
          idempotency: idempotencyKey("checkout", input.reference),
        },
        checkoutCreated,
      );
      return { providerRef: made.session_id, url: made.checkout_url, expiresAt: made.expires_at };
    },

    async cancelRecurring(accountRef, providerRef, recurringId) {
      await call(
        {
          method: "POST",
          path: `/v1/subscriptions/${segment(providerRef)}/cancel`,
          body: { account_id: accountRef, when: "now" },
          idempotency: idempotencyKey("cancel", recurringId),
        },
        anyObject,
      );
    },

    async refund(accountRef, providerRef, refundId, amountMinor): Promise<RefundResult> {
      const body: Record<string, unknown> = {
        account_id: accountRef,
        payment_intent_id: providerRef,
      };
      if (amountMinor !== undefined) {
        body.amount_minor = amountMinor;
      }
      const made = await call(
        {
          method: "POST",
          path: "/v1/refunds",
          body,
          idempotency: idempotencyKey("refund", refundId),
        },
        refundCreated,
      );
      return { refundId: made.refund_id, status: made.status, amountMinor: made.amount_minor };
    },

    async getPayment(accountRef, providerRef): Promise<NormalisedPayment> {
      const read = await call(
        {
          method: "GET",
          path: `/v1/payments/${segment(providerRef)}?account_id=${segment(accountRef)}`,
        },
        paymentRead,
      );
      return {
        status: read.status,
        amountMinor: read.amount_minor,
        amountRefundedMinor: read.amount_refunded_minor,
        currency: read.currency,
        feeMinor: read.fee_minor,
        stripeFeeMinor: read.stripe_fee_minor,
        stripeGstMinor: read.stripe_gst_minor,
        netMinor: read.net_minor,
        created: read.created,
        reference: read.reference,
        subscriptionId: read.subscription_id,
      };
    },

    async refundPlatformFee(accountRef, paymentIntentId) {
      await call(
        {
          method: "POST",
          path: `/v1/payments/${segment(paymentIntentId)}/fee-refund`,
          body: { account_id: accountRef },
          idempotency: idempotencyKey("fee-refund", paymentIntentId),
        },
        anyObject,
      );
    },
  };
}
