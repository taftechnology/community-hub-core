export type BillingErrorCode =
  | "BILLING_KEY_UNAVAILABLE"
  | "BILLING_KEY_MODE_MISMATCH"
  | "BILLING_UNKNOWN_PRICE"
  | "BILLING_DUPLICATE_SUBSCRIPTION"
  | "STRIPE_AUTH"
  | "STRIPE_RATE_LIMIT"
  | "STRIPE_INVALID_REQUEST"
  | "STRIPE_IDEMPOTENCY"
  | "STRIPE_CONNECTION"
  | "STRIPE_API";

// BillingUnavailable.code is restricted to BillingErrorCode; arbitrary strings are rejected at compile time.
export class BillingUnavailable extends Error {
  readonly code: BillingErrorCode;

  constructor(code: BillingErrorCode) {
    super(code);
    this.name = "BillingUnavailable";
    this.code = code;
  }
}

// What Stripe does with invoices raised while collection is paused. Community Hub only ever sets
// keep_as_draft; the other two are read back when somebody set them in the Stripe Dashboard.
export type PauseBehavior = "keep_as_draft" | "void" | "mark_uncollectible";

export interface StripeSubscription {
  readonly id: string;
  readonly customerId: string;
  readonly status: string;
  readonly lookupKey: string | null;
  readonly quantity: number | null;
  readonly currentPeriodEnd: Date | null;
  readonly trialEnd: Date | null;
  readonly taxRateId: string | null;
  readonly organisationIdMetadata: string | null;
  // The subscription's pause_collection behaviour, kept apart from `status`: a paused collection
  // leaves the status `active`. Absent means not paused.
  readonly pauseCollection?: PauseBehavior | null;
  // The first item's Price ID and its `metadata.ch_plan_key` tag (null when absent or untagged).
  readonly priceId: string | null;
  readonly planKeyTag: string | null;
}

export type PriceTaxBehavior = "inclusive" | "exclusive" | "unspecified";

export interface StripePrice {
  readonly id: string;
  readonly lookupKey?: string | null;
  readonly productId: string;
  readonly currency: string;
  // `metadata.ch_plan_key`, or null when the Price is untagged.
  readonly planKeyTag: string | null;
  // Integer minor units; null for a metered or tiered Price.
  readonly unitAmount: number | null;
  readonly recurring: boolean;
  // The billing interval and how many of them make one period, both null for a one-time Price.
  // A plan Price must bill every one month; a yearly Price under a plan's key would be billed
  // yearly while the history records it as the monthly price.
  readonly interval: "month" | "year" | "week" | "day" | null;
  readonly intervalCount: number | null;
  readonly taxBehavior: PriceTaxBehavior | null;
}

export interface StripeTaxRate {
  readonly id: string;
}

export interface StripeProduct {
  readonly id: string;
}

export interface StripeWebhookEvent {
  readonly id: string;
  readonly type: string;
  readonly data: {
    readonly object: {
      readonly id: string;
      readonly [key: string]: unknown;
    };
  };
}

export interface CreateCheckoutSessionInput {
  readonly priceId: string;
  readonly quantity: number;
  readonly taxRateId: string;
  readonly trialDays?: number;
  readonly customerId?: string | null;
  readonly organisationId: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly idempotencyKey: string;
  // One-time lines added beside the plan line (the setup fee). Each carries its own tax rate,
  // because `subscription_data.default_tax_rates` covers only the subscription's own items.
  readonly extraLineItems?: readonly { readonly priceId: string; readonly taxRateId: string }[];
  // When the session expires. Stripe's minimum is 30 minutes after creation.
  readonly expiresAt?: Date;
}

export interface CheckoutSessionResult {
  // The Checkout Session ID, stored so a later request can expire an open session.
  readonly id: string;
  readonly url: string;
}

export interface CreatePortalSessionInput {
  readonly customerId: string;
  readonly returnUrl: string;
  readonly idempotencyKey: string;
}

export interface PortalSessionResult {
  readonly url: string;
}

export interface CreateTaxRateInput {
  readonly percentage: number;
  readonly inclusive: boolean;
  readonly country: string;
  readonly displayName?: string;
  readonly idempotencyKey: string;
}

export interface UpdateQuantityInput {
  readonly subscriptionId: string;
  readonly quantity: number;
  readonly prorationBehavior?: "create_prorations" | "none" | "always_invoice" | string;
  readonly idempotencyKey: string;
}

export interface UpdateDefaultTaxRateInput {
  readonly subscriptionId: string;
  readonly taxRateId: string;
  readonly idempotencyKey: string;
}

export interface EnsureProductInput {
  readonly name: string;
  readonly lookupKey: string;
  readonly idempotencyKey: string;
}

export interface EnsurePriceInput {
  readonly productId: string;
  readonly lookupKey: string;
  readonly currency: string;
  readonly unitAmount: number;
  readonly interval: "month" | "year" | string;
  readonly taxBehavior: "inclusive" | "exclusive" | "unspecified" | string;
  // Written to `metadata.ch_plan_key` when the Price is created (the seed tags starter and growth).
  readonly planKeyTag?: string | undefined;
  readonly idempotencyKey: string;
}

export interface CreatePlatformPriceInput {
  readonly productId: string;
  // Integer minor units (AUD cents).
  readonly amountMinor: number;
  // Monthly when true, one-time when false (the setup fee).
  readonly recurring: boolean;
  readonly taxBehavior: PriceTaxBehavior;
  readonly lookupKey: string;
  readonly planKeyTag: string;
  readonly idempotencyKey: string;
}

export interface CreatePlatformProductInput {
  readonly priceKey: string;
  readonly name: string;
  readonly idempotencyKey: string;
}

export interface CheckoutLineItem {
  readonly priceId: string;
  readonly planKeyTag: string | null;
}

export type CheckoutSessionState = "open" | "complete" | "expired";

export interface StripeBilling {
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSessionResult>;
  createPortalSession(input: CreatePortalSessionInput): Promise<PortalSessionResult>;
  retrieveSubscription(subscriptionId: string): Promise<StripeSubscription>;
  subscriptionForInvoice(invoiceId: string): Promise<string | null>;
  findPriceByLookupKey(lookupKey: string): Promise<StripePrice | null>;
  createTaxRate(input: CreateTaxRateInput): Promise<StripeTaxRate>;
  updateQuantity(input: UpdateQuantityInput): Promise<void>;
  updateDefaultTaxRate(input: UpdateDefaultTaxRateInput): Promise<void>;
  // Pauses collection with the given behaviour, or resumes it with null (`pause_collection: ""`).
  setPauseCollection(
    subscriptionId: string,
    behavior: PauseBehavior | null,
    idempotencyKey: string,
  ): Promise<void>;
  verifyEvent(
    rawBody: Uint8Array,
    header: string,
  ): Promise<StripeWebhookEvent> | StripeWebhookEvent;
  ensureProduct(input: EnsureProductInput): Promise<StripeProduct>;
  ensurePrice(input: EnsurePriceInput): Promise<StripePrice>;
  createPlatformPrice(input: CreatePlatformPriceInput): Promise<StripePrice>;
  updatePriceMetadata(
    priceId: string,
    metadata: { readonly planKeyTag: string },
    idempotencyKey: string,
  ): Promise<StripePrice>;
  createPlatformProduct(input: CreatePlatformProductInput): Promise<StripeProduct>;
  checkoutSessionLineItems(sessionId: string): Promise<readonly CheckoutLineItem[]>;
  // `expired: false` when Stripe answers invalid_request_error (the session is not open).
  expireCheckoutSession(sessionId: string): Promise<{ readonly expired: boolean }>;
  checkoutSessionStatus(sessionId: string): Promise<CheckoutSessionState>;
}
