import Stripe from "stripe";
import {
  BillingUnavailable,
  type BillingErrorCode,
  type CheckoutLineItem,
  type CheckoutSessionResult,
  type CheckoutSessionState,
  type CreateCheckoutSessionInput,
  type CreateCouponInput,
  type CreateCustomPriceInput,
  type CreateSetupFeePriceInput,
  type CreateScheduleInput,
  type MarkScheduleInput,
  type SchedulePhase,
  type SetSubscriptionDiscountInput,
  type StripeCoupon,
  type StripeSchedule,
  type SubscriptionDiscount,
  type UpdateSchedulePhasesInput,
  type CreatePlatformPriceInput,
  type CreatePlatformProductInput,
  type CreatePortalSessionInput,
  type CreateTaxRateInput,
  type EnsurePriceInput,
  type EnsureProductInput,
  type PauseBehavior,
  type PortalSessionResult,
  type PriceTaxBehavior,
  type StripeBilling,
  type StripePrice,
  type StripeProduct,
  type StripeSubscription,
  type StripeTaxRate,
  type StripeWebhookEvent,
  type UpdateDefaultTaxRateInput,
  type UpdateQuantityInput,
} from "@community-hub/billing";

import type { BillingSecret, BillingSecretValues } from "./secret.js";

export const PINNED_STRIPE_API_VERSION = "2026-09-30.endive" as const;

export class WebhookSignatureInvalid extends Error {
  constructor() {
    super("WEBHOOK_SIGNATURE_INVALID");
    this.name = "WebhookSignatureInvalid";
  }
}

export interface StripeClient {
  readonly checkout: {
    readonly sessions: {
      create(
        params: Stripe.Checkout.SessionCreateParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.Checkout.Session>;
      expire(
        id: string,
        params?: Stripe.Checkout.SessionExpireParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.Checkout.Session>;
      retrieve(
        id: string,
        params?: Stripe.Checkout.SessionRetrieveParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.Checkout.Session>;
      listLineItems(
        id: string,
        params?: Stripe.Checkout.SessionListLineItemsParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.ApiList<Stripe.LineItem>>;
    };
  };
  readonly billingPortal: {
    readonly sessions: {
      create(
        params: Stripe.BillingPortal.SessionCreateParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.BillingPortal.Session>;
    };
  };
  readonly subscriptions: {
    retrieve(
      id: string,
      params?: Stripe.SubscriptionRetrieveParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Subscription>;
    update(
      id: string,
      params?: Stripe.SubscriptionUpdateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Subscription>;
  };
  readonly coupons: {
    create(
      params: Stripe.CouponCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Coupon>;
  };
  readonly subscriptionSchedules: {
    create(
      params: Stripe.SubscriptionScheduleCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.SubscriptionSchedule>;
    retrieve(
      id: string,
      params?: Stripe.SubscriptionScheduleRetrieveParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.SubscriptionSchedule>;
    update(
      id: string,
      params?: Stripe.SubscriptionScheduleUpdateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.SubscriptionSchedule>;
    release(
      id: string,
      params?: Stripe.SubscriptionScheduleReleaseParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.SubscriptionSchedule>;
  };
  readonly invoices: {
    retrieve(
      id: string,
      params?: Stripe.InvoiceRetrieveParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Invoice>;
  };
  readonly prices: {
    list(
      params?: Stripe.PriceListParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.ApiList<Stripe.Price>>;
    create(
      params: Stripe.PriceCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Price>;
    update(
      id: string,
      params?: Stripe.PriceUpdateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Price>;
  };
  readonly taxRates: {
    create(
      params: Stripe.TaxRateCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.TaxRate>;
  };
  readonly products: {
    search(
      params: Stripe.ProductSearchParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.ApiSearchResult<Stripe.Product>>;
    create(
      params: Stripe.ProductCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Product>;
  };
}

export function defaultStripeClient(secretKey: string): StripeClient {
  return new Stripe(secretKey, {
    apiVersion: PINNED_STRIPE_API_VERSION,
    maxNetworkRetries: 1,
    timeout: 10000,
  });
}

export type StripeCallLogFields = {
  readonly operation: "stripe_call";
  readonly outcome: "ok" | "failed";
  readonly errorCode?: string;
};

export interface CreateStripeBillingOptions {
  readonly secret: BillingSecret;
  // The clock, so a test can say which schedule phases are past. Defaults to the system clock.
  readonly now?: () => Date;
  readonly clientFor?: (secretKey: string) => StripeClient;
  readonly info?: (fields: StripeCallLogFields) => void;
}

const PLAN_KEY_TAG = "ch_plan_key";
// Community Hub's marker on every coupon and schedule it writes. It edits or releases only an
// object that carries it (spec, "No foreign schedule edits").
const MANAGED_TAG = "ch_managed";
const MANAGED_VALUE = "1";

function isManaged(metadata: Stripe.Metadata | null | undefined): boolean {
  return metadata?.[MANAGED_TAG] === MANAGED_VALUE;
}

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

function idOf(value: string | { readonly id: string } | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : value.id;
}

function mapSchedule(schedule: Stripe.SubscriptionSchedule): StripeSchedule {
  return {
    id: schedule.id,
    chManaged: isManaged(schedule.metadata),
    status: schedule.status,
    phases: schedule.phases.map((phase) => ({
      startDate: new Date(phase.start_date * 1000),
      endDate: new Date(phase.end_date * 1000),
      priceId: idOf(phase.items?.[0]?.price),
      couponId: idOf(phase.discounts?.[0]?.coupon),
    })),
  };
}

// The phase as a write, so a quantity or tax rate change can send the schedule's other phases back
// unchanged. A phase is written with its Price, quantity, discounts, tax rates, trial end and
// proration behaviour; nothing Community Hub does not manage is added.
function phaseParams(
  phase: Stripe.SubscriptionSchedule.Phase,
  keepStart: boolean,
  changes: { readonly quantity?: number; readonly taxRateId?: string },
  prorationBehavior?: Stripe.SubscriptionScheduleUpdateParams.Phase.ProrationBehavior,
): Stripe.SubscriptionScheduleUpdateParams.Phase {
  const taxRates = (phase.default_tax_rates ?? [])
    .map((rate) => idOf(rate))
    .filter((id): id is string => id !== null);
  const discounts = (phase.discounts ?? [])
    .map((discount) => idOf(discount.coupon))
    .filter((id): id is string => id !== null);
  return {
    ...(keepStart ? { start_date: phase.start_date } : {}),
    end_date: phase.end_date,
    items: phase.items.map((item) => ({
      price: idOf(item.price) ?? "",
      ...(changes.quantity !== undefined
        ? { quantity: changes.quantity }
        : item.quantity !== undefined && item.quantity !== null
          ? { quantity: item.quantity }
          : {}),
    })),
    ...(changes.taxRateId !== undefined
      ? { default_tax_rates: [changes.taxRateId] }
      : taxRates.length > 0
        ? { default_tax_rates: taxRates }
        : {}),
    ...(discounts.length > 0 ? { discounts: discounts.map((coupon) => ({ coupon })) } : {}),
    ...(phase.trial_end ? { trial_end: phase.trial_end } : {}),
    ...(prorationBehavior !== undefined
      ? { proration_behavior: prorationBehavior }
      : phase.proration_behavior
        ? {
            proration_behavior:
              phase.proration_behavior as Stripe.SubscriptionScheduleUpdateParams.Phase.ProrationBehavior,
          }
        : {}),
  };
}

function planKeyTagOf(metadata: Stripe.Metadata | null | undefined): string | null {
  const tag = metadata?.[PLAN_KEY_TAG];
  return typeof tag === "string" && tag.length > 0 ? tag : null;
}

// An interval this code does not know maps to null, which no plan check accepts.
function intervalOf(interval: string | null | undefined): StripePrice["interval"] {
  return interval === "month" || interval === "year" || interval === "week" || interval === "day"
    ? interval
    : null;
}

function mapPrice(price: Stripe.Price): StripePrice {
  return {
    id: price.id,
    lookupKey: price.lookup_key ?? null,
    productId: typeof price.product === "string" ? price.product : (price.product?.id ?? ""),
    currency: price.currency,
    planKeyTag: planKeyTagOf(price.metadata),
    unitAmount: price.unit_amount ?? null,
    recurring: price.recurring != null,
    interval: intervalOf(price.recurring?.interval),
    intervalCount: price.recurring?.interval_count ?? null,
    taxBehavior: (price.tax_behavior as PriceTaxBehavior | null | undefined) ?? null,
  };
}

// Stripe answers an expire on a session that is not open with invalid_request_error and no code.
function isInvalidRequest(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const err = error as Record<string, unknown>;
  return (
    err.type === "invalid_request_error" ||
    err.type === "StripeInvalidRequestError" ||
    err.name === "StripeInvalidRequestError"
  );
}

function mapStripeError(error: unknown): BillingErrorCode {
  if (error instanceof BillingUnavailable) {
    return error.code;
  }
  if (error && typeof error === "object") {
    const err = error as Record<string, unknown>;
    const type = typeof err.type === "string" ? err.type : "";
    const name = typeof err.name === "string" ? err.name : "";

    if (
      type === "StripeAuthenticationError" ||
      type === "authentication_error" ||
      name === "StripeAuthenticationError" ||
      err.statusCode === 401
    ) {
      return "STRIPE_AUTH";
    }
    if (
      type === "StripeRateLimitError" ||
      type === "rate_limit_error" ||
      name === "StripeRateLimitError" ||
      err.statusCode === 429
    ) {
      return "STRIPE_RATE_LIMIT";
    }
    // An idempotency conflict (often a 409) means an earlier request with the same key may still
    // be running and may yet create the session or Price. It is an unknown outcome, not a refusal,
    // so it is checked before the invalid-request branch and keeps its own code.
    if (
      type === "StripeIdempotencyError" ||
      type === "idempotency_error" ||
      name === "StripeIdempotencyError"
    ) {
      return "STRIPE_IDEMPOTENCY";
    }
    if (
      type === "StripeInvalidRequestError" ||
      type === "invalid_request_error" ||
      name === "StripeInvalidRequestError" ||
      type === "StripeCardError" ||
      type === "card_error" ||
      name === "StripeCardError" ||
      err.statusCode === 400
    ) {
      return "STRIPE_INVALID_REQUEST";
    }
    if (
      type === "StripeConnectionError" ||
      type === "connection_error" ||
      name === "StripeConnectionError"
    ) {
      return "STRIPE_CONNECTION";
    }
    if (type === "StripeAPIError" || type === "api_error" || name === "StripeAPIError") {
      return "STRIPE_API";
    }
  }
  return "STRIPE_API";
}

export const rejectingStripeBilling: StripeBilling = {
  async createCheckoutSession() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createPortalSession() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async retrieveSubscription() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async subscriptionForInvoice() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async findPriceByLookupKey() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createTaxRate() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async updateQuantity() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async updateDefaultTaxRate() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async setPauseCollection() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async verifyEvent() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async ensureProduct() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async ensurePrice() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createPlatformPrice() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async updatePriceMetadata() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createPlatformProduct() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async checkoutSessionLineItems() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async expireCheckoutSession() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async checkoutSessionStatus() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createCoupon() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createCustomPrice() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createSetupFeePrice() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async createScheduleFromSubscription() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async markSchedule() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async updateSchedulePhases() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async releaseSchedule() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async readSchedule() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
  async setSubscriptionDiscount() {
    throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
  },
};

export function createStripeBilling(options: CreateStripeBillingOptions): StripeBilling {
  const clientFor = options.clientFor ?? defaultStripeClient;
  const info = options.info ?? (() => undefined);
  const now = options.now ?? (() => new Date());

  // Reads a schedule and refuses one Community Hub did not write.
  // Community Hub's own: it carries `ch_managed`, or its id is the one recorded on the billing
  // account (written right after creation, before the marker).
  async function managedSchedule(
    client: StripeClient,
    scheduleId: string,
    recordedScheduleId?: string | null,
  ): Promise<Stripe.SubscriptionSchedule> {
    const schedule = await client.subscriptionSchedules.retrieve(scheduleId);
    const recorded =
      recordedScheduleId !== undefined &&
      recordedScheduleId !== null &&
      recordedScheduleId === schedule.id;
    if (!isManaged(schedule.metadata) && !recorded) {
      throw new BillingUnavailable("STRIPE_SCHEDULE_FOREIGN");
    }
    return schedule;
  }

  // Writes one change to every phase that has not ended, through the schedule, so a later phase
  // cannot restore the old value. The current phase keeps its start date.
  async function writeThroughSchedule(
    client: StripeClient,
    scheduleId: string,
    changes: { readonly quantity?: number; readonly taxRateId?: string },
    prorationBehavior: Stripe.SubscriptionScheduleUpdateParams.Phase.ProrationBehavior | undefined,
    idempotencyKey: string,
  ): Promise<void> {
    const schedule = await managedSchedule(client, scheduleId);
    const at = seconds(now());
    const open = schedule.phases.filter((phase) => phase.end_date > at);
    if (open.length === 0) {
      throw new BillingUnavailable("STRIPE_API");
    }
    await client.subscriptionSchedules.update(
      scheduleId,
      {
        phases: open.map((phase, index) =>
          phaseParams(phase, index === 0, changes, index === 0 ? prorationBehavior : undefined),
        ),
        end_behavior: "release",
      },
      { idempotencyKey },
    );
  }

  async function runStripeCall<T>(fn: (client: StripeClient) => Promise<T>): Promise<T> {
    let secretValues: BillingSecretValues;
    try {
      secretValues = await options.secret.get();
    } catch (error) {
      if (error instanceof BillingUnavailable) {
        info({ operation: "stripe_call", outcome: "failed", errorCode: error.code });
        throw error;
      }
      info({ operation: "stripe_call", outcome: "failed", errorCode: "BILLING_KEY_UNAVAILABLE" });
      throw new BillingUnavailable("BILLING_KEY_UNAVAILABLE");
    }

    try {
      const client = clientFor(secretValues.secretKey);
      const result = await fn(client);
      info({ operation: "stripe_call", outcome: "ok" });
      return result;
    } catch (error) {
      const errorCode = mapStripeError(error);
      if (errorCode === "STRIPE_AUTH") {
        options.secret.invalidate();
      }
      info({ operation: "stripe_call", outcome: "failed", errorCode });
      throw new BillingUnavailable(errorCode);
    }
  }

  return {
    async createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSessionResult> {
      return runStripeCall(async (client) => {
        const session = await client.checkout.sessions.create(
          {
            mode: "subscription",
            payment_method_collection: "always",
            line_items: [
              {
                price: input.priceId,
                quantity: input.quantity,
              },
              ...(input.extraLineItems ?? []).map((line) => ({
                price: line.priceId,
                quantity: 1,
                tax_rates: [line.taxRateId],
              })),
            ],
            client_reference_id: input.organisationId,
            metadata: {
              organisation_id: input.organisationId,
            },
            ...(input.discountCouponId !== undefined
              ? { discounts: [{ coupon: input.discountCouponId }] }
              : {}),
            subscription_data: {
              metadata: {
                organisation_id: input.organisationId,
              },
              default_tax_rates: [input.taxRateId],
              ...(input.trialDays !== undefined ? { trial_period_days: input.trialDays } : {}),
            },
            ...(input.customerId ? { customer: input.customerId } : {}),
            ...(input.expiresAt
              ? { expires_at: Math.floor(input.expiresAt.getTime() / 1000) }
              : {}),
            success_url: input.successUrl,
            cancel_url: input.cancelUrl,
          },
          { idempotencyKey: input.idempotencyKey },
        );
        if (!session.url) {
          throw new BillingUnavailable("STRIPE_API");
        }
        return { id: session.id, url: session.url };
      });
    },

    async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSessionResult> {
      return runStripeCall(async (client) => {
        const session = await client.billingPortal.sessions.create(
          {
            customer: input.customerId,
            return_url: input.returnUrl,
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return { url: session.url };
      });
    },

    async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
      return runStripeCall(async (client) => {
        const sub = await client.subscriptions.retrieve(subscriptionId, {
          expand: ["discounts.source.coupon"],
        });
        const firstItem = sub.items?.data?.[0];
        const price = firstItem?.price;
        const discounts: SubscriptionDiscount[] = (sub.discounts ?? []).flatMap((discount) => {
          if (typeof discount === "string") {
            // An unexpanded discount cannot be told apart, so it counts as foreign.
            return [{ couponId: discount, chManaged: false }];
          }
          const coupon = discount.source?.coupon;
          if (coupon === null || coupon === undefined) {
            return [];
          }
          return typeof coupon === "string"
            ? [{ couponId: coupon, chManaged: false }]
            : [{ couponId: coupon.id, chManaged: isManaged(coupon.metadata) }];
        });
        const customerId =
          typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? "");
        const taxRate = sub.default_tax_rates?.[0];
        const taxRateId = typeof taxRate === "string" ? taxRate : (taxRate?.id ?? null);
        const currentPeriodEnd = firstItem?.current_period_end
          ? new Date(firstItem.current_period_end * 1000)
          : null;
        const currentPeriodStart = firstItem?.current_period_start
          ? new Date(firstItem.current_period_start * 1000)
          : null;
        const billingCycleAnchor = sub.billing_cycle_anchor
          ? new Date(sub.billing_cycle_anchor * 1000)
          : null;
        const trialEnd = sub.trial_end ? new Date(sub.trial_end * 1000) : null;
        return {
          id: sub.id,
          customerId,
          status: sub.status,
          lookupKey: price?.lookup_key ?? null,
          priceId: price?.id ?? null,
          planKeyTag: planKeyTagOf(price?.metadata),
          quantity: firstItem?.quantity ?? null,
          currentPeriodEnd,
          currentPeriodStart,
          billingCycleAnchor,
          trialEnd,
          taxRateId,
          organisationIdMetadata: sub.metadata?.organisation_id ?? null,
          // Read beside the status, never into it: a paused collection leaves the status as is.
          pauseCollection: (sub.pause_collection?.behavior as PauseBehavior | undefined) ?? null,
          discounts,
          scheduleId: idOf(sub.schedule),
        };
      });
    },

    async subscriptionForInvoice(invoiceId: string): Promise<string | null> {
      return runStripeCall(async (client) => {
        const invoice = await client.invoices.retrieve(invoiceId);
        const parent = invoice.parent;
        if (parent?.type === "subscription_details" && parent.subscription_details?.subscription) {
          const sub = parent.subscription_details.subscription;
          return typeof sub === "string" ? sub : sub.id;
        }
        return null;
      });
    },

    async findPriceByLookupKey(lookupKey: string): Promise<StripePrice | null> {
      return runStripeCall(async (client) => {
        const list = await client.prices.list({
          lookup_keys: [lookupKey],
          active: true,
          limit: 1,
        });
        const item = list.data[0];
        if (!item) {
          return null;
        }
        return mapPrice(item);
      });
    },

    async createTaxRate(input: CreateTaxRateInput): Promise<StripeTaxRate> {
      return runStripeCall(async (client) => {
        const rate = await client.taxRates.create(
          {
            percentage: input.percentage,
            inclusive: input.inclusive,
            country: input.country,
            display_name: input.displayName ?? "GST",
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return { id: rate.id };
      });
    },

    async updateQuantity(input: UpdateQuantityInput): Promise<void> {
      return runStripeCall(async (client) => {
        if (input.scheduleId) {
          await writeThroughSchedule(
            client,
            input.scheduleId,
            { quantity: input.quantity },
            (input.prorationBehavior ??
              "create_prorations") as Stripe.SubscriptionScheduleUpdateParams.Phase.ProrationBehavior,
            input.idempotencyKey,
          );
          return;
        }
        const sub = await client.subscriptions.retrieve(input.subscriptionId);
        const itemId = sub.items?.data?.[0]?.id;
        if (!itemId) {
          throw new BillingUnavailable("STRIPE_API");
        }
        await client.subscriptions.update(
          input.subscriptionId,
          {
            items: [{ id: itemId, quantity: input.quantity }],
            proration_behavior: (input.prorationBehavior ??
              "create_prorations") as Stripe.SubscriptionUpdateParams.ProrationBehavior,
          },
          { idempotencyKey: input.idempotencyKey },
        );
      });
    },

    async updateDefaultTaxRate(input: UpdateDefaultTaxRateInput): Promise<void> {
      return runStripeCall(async (client) => {
        if (input.scheduleId) {
          await writeThroughSchedule(
            client,
            input.scheduleId,
            { taxRateId: input.taxRateId },
            undefined,
            input.idempotencyKey,
          );
          return;
        }
        await client.subscriptions.update(
          input.subscriptionId,
          {
            default_tax_rates: [input.taxRateId],
          },
          { idempotencyKey: input.idempotencyKey },
        );
      });
    },

    async setPauseCollection(
      subscriptionId: string,
      behavior: PauseBehavior | null,
      idempotencyKey: string,
    ): Promise<void> {
      return runStripeCall(async (client) => {
        await client.subscriptions.update(
          subscriptionId,
          { pause_collection: behavior === null ? "" : { behavior } },
          { idempotencyKey },
        );
      });
    },

    async ensureProduct(input: EnsureProductInput): Promise<StripeProduct> {
      return runStripeCall(async (client) => {
        const search = await client.products.search({
          query: `metadata['lookup_key']:'${input.lookupKey}'`,
        });
        const existing = search.data[0];
        if (existing) {
          return { id: existing.id };
        }
        const created = await client.products.create(
          {
            name: input.name,
            metadata: { lookup_key: input.lookupKey },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return { id: created.id };
      });
    },

    async ensurePrice(input: EnsurePriceInput): Promise<StripePrice> {
      return runStripeCall(async (client) => {
        const existing = await client.prices.list({
          lookup_keys: [input.lookupKey],
          active: true,
          limit: 1,
        });
        const item = existing.data[0];
        if (item) {
          return mapPrice(item);
        }
        const created = await client.prices.create(
          {
            product: input.productId,
            lookup_key: input.lookupKey,
            currency: input.currency,
            unit_amount: input.unitAmount,
            recurring: { interval: input.interval as Stripe.PriceCreateParams.Recurring.Interval },
            tax_behavior: input.taxBehavior as Stripe.PriceCreateParams.TaxBehavior,
            ...(input.planKeyTag !== undefined
              ? { metadata: { [PLAN_KEY_TAG]: input.planKeyTag } }
              : {}),
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapPrice(created);
      });
    },

    async createPlatformPrice(input: CreatePlatformPriceInput): Promise<StripePrice> {
      return runStripeCall(async (client) => {
        const created = await client.prices.create(
          {
            product: input.productId,
            currency: "aud",
            unit_amount: input.amountMinor,
            ...(input.recurring ? { recurring: { interval: "month" as const } } : {}),
            tax_behavior: input.taxBehavior,
            lookup_key: input.lookupKey,
            transfer_lookup_key: true,
            metadata: { [PLAN_KEY_TAG]: input.planKeyTag },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapPrice(created);
      });
    },

    async updatePriceMetadata(
      priceId: string,
      metadata: { readonly planKeyTag: string },
      idempotencyKey: string,
    ): Promise<StripePrice> {
      return runStripeCall(async (client) => {
        const updated = await client.prices.update(
          priceId,
          { metadata: { [PLAN_KEY_TAG]: metadata.planKeyTag } },
          { idempotencyKey },
        );
        return mapPrice(updated);
      });
    },

    async createPlatformProduct(input: CreatePlatformProductInput): Promise<StripeProduct> {
      return runStripeCall(async (client) => {
        const created = await client.products.create(
          { name: input.name, metadata: { lookup_key: input.priceKey } },
          { idempotencyKey: input.idempotencyKey },
        );
        return { id: created.id };
      });
    },

    async checkoutSessionLineItems(sessionId: string): Promise<readonly CheckoutLineItem[]> {
      return runStripeCall(async (client) => {
        const items = await client.checkout.sessions.listLineItems(sessionId, { limit: 100 });
        return items.data.flatMap((line) =>
          line.price
            ? [{ priceId: line.price.id, planKeyTag: planKeyTagOf(line.price.metadata) }]
            : [],
        );
      });
    },

    async expireCheckoutSession(sessionId: string): Promise<{ readonly expired: boolean }> {
      return runStripeCall(async (client) => {
        try {
          await client.checkout.sessions.expire(sessionId);
          return { expired: true };
        } catch (error) {
          if (isInvalidRequest(error)) {
            return { expired: false };
          }
          throw error;
        }
      });
    },

    async checkoutSessionStatus(sessionId: string): Promise<CheckoutSessionState> {
      return runStripeCall(async (client) => {
        const session = await client.checkout.sessions.retrieve(sessionId);
        switch (session.status) {
          case "open":
            return "open";
          case "complete":
            return "complete";
          case "expired":
            return "expired";
          default:
            throw new BillingUnavailable("STRIPE_API");
        }
      });
    },

    async createCoupon(input: CreateCouponInput): Promise<StripeCoupon> {
      return runStripeCall(async (client) => {
        // `applies_to` is always the two plan Products, so the setup fee is never discounted (S8).
        const created = await client.coupons.create(
          {
            name: input.name,
            applies_to: { products: [...input.productIds] },
            ...(input.kind === "percent_off"
              ? { percent_off: input.value }
              : { amount_off: input.value, currency: "aud" }),
            duration: input.duration,
            ...(input.duration === "repeating" && input.months !== undefined
              ? { duration_in_months: input.months }
              : {}),
            metadata: {
              [MANAGED_TAG]: MANAGED_VALUE,
              organisation_id: input.organisationId,
              special_price_id: input.specialPriceId,
            },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return { id: created.id };
      });
    },

    async createCustomPrice(input: CreateCustomPriceInput): Promise<StripePrice> {
      return runStripeCall(async (client) => {
        // On the plan Product, monthly, tax exclusive, with no lookup key. The tags ADR 0030
        // requires let `apply.ts` resolve the plan from a custom-price subscription.
        const created = await client.prices.create(
          {
            product: input.productId,
            currency: "aud",
            unit_amount: input.amountMinor,
            recurring: { interval: "month" },
            tax_behavior: "exclusive",
            metadata: {
              [PLAN_KEY_TAG]: input.planKey,
              [MANAGED_TAG]: MANAGED_VALUE,
              organisation_id: input.organisationId,
              special_price_id: input.specialPriceId,
            },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapPrice(created);
      });
    },

    async createSetupFeePrice(input: CreateSetupFeePriceInput): Promise<StripePrice> {
      return runStripeCall(async (client) => {
        // One-time, on the setup fee Product, tax exclusive, no lookup key (the list fee keeps it).
        const created = await client.prices.create(
          {
            product: input.productId,
            currency: "aud",
            unit_amount: input.amountMinor,
            tax_behavior: "exclusive",
            metadata: {
              [PLAN_KEY_TAG]: "setup_fee",
              [MANAGED_TAG]: MANAGED_VALUE,
              organisation_id: input.organisationId,
            },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapPrice(created);
      });
    },

    async createScheduleFromSubscription(input: CreateScheduleInput): Promise<StripeSchedule> {
      return runStripeCall(async (client) => {
        // A subscription that already has a schedule is never written over. One of ours, left by
        // an earlier try that stopped before it was recorded, is handed back.
        const sub = await client.subscriptions.retrieve(input.subscriptionId);
        const attached = idOf(sub.schedule);
        if (attached !== null) {
          return mapSchedule(await managedSchedule(client, attached, input.recordedScheduleId));
        }
        // Stripe refuses metadata on a schedule created `from_subscription`, and the caller records
        // the id before the marker is set (markSchedule), so this hands back the schedule unmarked.
        const created = await client.subscriptionSchedules.create(
          { from_subscription: input.subscriptionId },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapSchedule(created);
      });
    },

    async markSchedule(input: MarkScheduleInput): Promise<StripeSchedule> {
      return runStripeCall(async (client) => {
        await managedSchedule(client, input.scheduleId, input.recordedScheduleId);
        const marked = await client.subscriptionSchedules.update(
          input.scheduleId,
          {
            metadata: {
              [MANAGED_TAG]: MANAGED_VALUE,
              organisation_id: input.organisationId,
              change_id: input.changeId,
            },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapSchedule(marked);
      });
    },

    async updateSchedulePhases(input: UpdateSchedulePhasesInput): Promise<StripeSchedule> {
      return runStripeCall(async (client) => {
        await managedSchedule(client, input.scheduleId, input.recordedScheduleId);
        const updated = await client.subscriptionSchedules.update(
          input.scheduleId,
          {
            // Every boundary is an explicit end date, never a duration.
            phases: input.phases.map((phase: SchedulePhase) => ({
              start_date: seconds(phase.startDate),
              end_date: seconds(phase.endDate),
              items: [{ price: phase.priceId, quantity: phase.quantity }],
              ...(phase.taxRateId !== null ? { default_tax_rates: [phase.taxRateId] } : {}),
              ...(phase.couponId ? { discounts: [{ coupon: phase.couponId }] } : {}),
              ...(phase.trialEnd ? { trial_end: seconds(phase.trialEnd) } : {}),
              proration_behavior: phase.prorationBehavior,
            })),
            end_behavior: "release",
            metadata: {
              [MANAGED_TAG]: MANAGED_VALUE,
              organisation_id: input.organisationId,
              change_id: input.changeId,
            },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return mapSchedule(updated);
      });
    },

    async releaseSchedule(
      scheduleId: string,
      _changeId: string,
      idempotencyKey: string,
      recordedScheduleId?: string | null,
    ): Promise<void> {
      return runStripeCall(async (client) => {
        await managedSchedule(client, scheduleId, recordedScheduleId);
        await client.subscriptionSchedules.release(scheduleId, {}, { idempotencyKey });
      });
    },

    async readSchedule(scheduleId: string): Promise<StripeSchedule> {
      return runStripeCall(async (client) =>
        mapSchedule(await client.subscriptionSchedules.retrieve(scheduleId)),
      );
    },

    async setSubscriptionDiscount(input: SetSubscriptionDiscountInput): Promise<void> {
      return runStripeCall(async (client) => {
        const sub = await client.subscriptions.retrieve(input.subscriptionId, {
          expand: ["discounts.source.coupon"],
        });
        // A discount set outside Community Hub is never replaced or removed.
        for (const discount of sub.discounts ?? []) {
          const coupon = typeof discount === "string" ? null : discount.source?.coupon;
          if (coupon === null || coupon === undefined || typeof coupon === "string") {
            throw new BillingUnavailable("STRIPE_DISCOUNT_FOREIGN");
          }
          if (!isManaged(coupon.metadata)) {
            throw new BillingUnavailable("STRIPE_DISCOUNT_FOREIGN");
          }
        }
        await client.subscriptions.update(
          input.subscriptionId,
          { discounts: input.couponId === null ? "" : [{ coupon: input.couponId }] },
          { idempotencyKey: input.idempotencyKey },
        );
      });
    },

    async verifyEvent(rawBody: Uint8Array, header: string): Promise<StripeWebhookEvent> {
      const secretValues = await options.secret.get();
      try {
        const event = Stripe.webhooks.constructEvent(
          Buffer.from(rawBody),
          header,
          secretValues.webhookSecret,
          300,
        );
        return {
          id: event.id,
          type: event.type,
          data: {
            object: event.data.object as unknown as Record<string, unknown> & { id: string },
          },
        };
      } catch (error) {
        if (error instanceof BillingUnavailable) {
          throw error;
        }
        throw new WebhookSignatureInvalid();
      }
    },
  };
}
