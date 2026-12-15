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
  | "STRIPE_API"
  // A schedule or discount on the subscription that Community Hub did not write (no `ch_managed`
  // marker). Community Hub never edits or replaces one.
  | "STRIPE_SCHEDULE_FOREIGN"
  | "STRIPE_DISCOUNT_FOREIGN";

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
  // The start of the current period, and the subscription's `billing_cycle_anchor`. Billing dates
  // for a schedule come from the anchor (spec "Billing dates"). Absent is the same as unknown.
  readonly currentPeriodStart?: Date | null;
  readonly billingCycleAnchor?: Date | null;
  readonly trialEnd: Date | null;
  readonly taxRateId: string | null;
  readonly organisationIdMetadata: string | null;
  // The subscription's pause_collection behaviour, kept apart from `status`: a paused collection
  // leaves the status `active`. Absent means not paused.
  readonly pauseCollection?: PauseBehavior | null;
  // The first item's Price ID and its `metadata.ch_plan_key` tag (null when absent or untagged).
  readonly priceId: string | null;
  readonly planKeyTag: string | null;
  // The subscription's discounts, each with whether its coupon carries Community Hub's `ch_managed`
  // marker. Empty when there is none.
  // Absent is the same as none.
  readonly discounts?: readonly SubscriptionDiscount[];
  // The attached subscription schedule's Id, or null.
  readonly scheduleId?: string | null;
}

export interface SubscriptionDiscount {
  readonly couponId: string;
  readonly chManaged: boolean;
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
  // A special price's coupon, put on the session as a discount. Never set for a trial (S5). The
  // custom Price and the override setup fee Price go in `priceId` and `extraLineItems`.
  readonly discountCouponId?: string;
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
  // `billing_accounts.stripe_schedule_id`. When set, the quantity goes through the schedule's phases
  // (a later phase must not restore the old quantity), after the schedule is read and found to
  // carry `ch_managed`. A schedule without it refuses with STRIPE_SCHEDULE_FOREIGN.
  readonly scheduleId?: string | null;
  readonly quantity: number;
  readonly prorationBehavior?: "create_prorations" | "none" | "always_invoice" | string;
  readonly idempotencyKey: string;
}

export interface UpdateDefaultTaxRateInput {
  readonly subscriptionId: string;
  // As for UpdateQuantityInput: when set, every phase takes the tax rate through the schedule.
  readonly scheduleId?: string | null;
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

// The two plan Products a coupon applies to. The setup fee is never discounted (S8).
export interface CreateCouponInput {
  readonly specialPriceId: string;
  readonly productIds: readonly [string, string];
  // The text on the invoice (S11).
  readonly name: string;
  readonly kind: "percent_off" | "amount_off";
  // Whole percent for percent_off; integer AUD cents for amount_off.
  readonly value: number;
  // `repeating` needs `months`; `forever` and `once` need none.
  readonly duration: "once" | "forever" | "repeating";
  readonly months?: number;
  readonly organisationId: string;
  readonly idempotencyKey: string;
}

export interface StripeCoupon {
  readonly id: string;
}

// A one-time setup fee Price for one organisation, on the setup fee Product, tagged like every other
// platform Price (ADR 0030) so the fee line is still recorded as paid.
export interface CreateSetupFeePriceInput {
  readonly organisationId: string;
  readonly productId: string;
  // Integer AUD cents.
  readonly amountMinor: number;
  readonly idempotencyKey: string;
}

export interface CreateCustomPriceInput {
  readonly specialPriceId: string;
  readonly organisationId: string;
  readonly productId: string;
  // Integer AUD cents, monthly.
  readonly amountMinor: number;
  readonly planKey: string;
  readonly idempotencyKey: string;
}

// One phase of a schedule. Every boundary is an explicit `endDate` (a billing date from the
// domain's `firstBillingDateAfter` or `billingDateAfterPeriods`), never a `duration`.
export interface SchedulePhase {
  readonly startDate: Date;
  readonly endDate: Date;
  readonly priceId: string;
  readonly quantity: number;
  readonly taxRateId: string | null;
  readonly couponId?: string | null;
  readonly trialEnd?: Date | null;
  readonly prorationBehavior: "none" | "create_prorations";
}

export interface StripeSchedule {
  readonly id: string;
  // True when the schedule's metadata carries Community Hub's `ch_managed` marker.
  readonly chManaged: boolean;
  // Stripe's schedule status: `not_started`, `active`, `completed`, `released` or `canceled`. Absent
  // is the same as unknown.
  readonly status?: string;
  // Each phase's first item Price and discount coupon are read back so a caller can tell which
  // phase is current and what it holds. Absent is the same as none.
  readonly phases: readonly {
    readonly startDate: Date;
    readonly endDate: Date;
    readonly priceId?: string | null;
    readonly couponId?: string | null;
  }[];
}

export interface CreateScheduleInput {
  readonly subscriptionId: string;
  readonly organisationId: string;
  readonly changeId: string;
  readonly step: string;
  // `billing_accounts.stripe_schedule_id`. A schedule already on the subscription is Community
  // Hub's own when it carries `ch_managed` or its id is this one (ADR 0036, decision 3): the id is
  // recorded right after the schedule is created, before the update that sets the marker.
  readonly recordedScheduleId?: string | null;
  readonly idempotencyKey: string;
}

export interface MarkScheduleInput {
  readonly scheduleId: string;
  readonly organisationId: string;
  readonly changeId: string;
  // The id stored on the billing account: the schedule is Community Hub's own by that id alone.
  readonly recordedScheduleId?: string | null;
  readonly idempotencyKey: string;
}

export interface UpdateSchedulePhasesInput {
  readonly scheduleId: string;
  readonly organisationId: string;
  readonly phases: readonly SchedulePhase[];
  // Written by the update that writes the phases, because Stripe refuses metadata on a schedule
  // created `from_subscription`.
  readonly changeId: string;
  // As for CreateScheduleInput: the id stored on the billing account counts as Community Hub's own.
  readonly recordedScheduleId?: string | null;
  readonly idempotencyKey: string;
}

export interface SetSubscriptionDiscountInput {
  readonly subscriptionId: string;
  // null removes Community Hub's own discount.
  readonly couponId: string | null;
  readonly idempotencyKey: string;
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
  createCoupon(input: CreateCouponInput): Promise<StripeCoupon>;
  createCustomPrice(input: CreateCustomPriceInput): Promise<StripePrice>;
  createSetupFeePrice(input: CreateSetupFeePriceInput): Promise<StripePrice>;
  // Idempotency key: `schedule:${organisationId}:${changeId}:${step}`. Hands back the schedule
  // WITHOUT its marker: the caller records the id first, then calls markSchedule, so a crash after
  // the create never leaves a schedule that nothing knows to be its own.
  createScheduleFromSubscription(input: CreateScheduleInput): Promise<StripeSchedule>;
  // Sets `ch_managed`. Refuses a schedule that is neither marked nor the recorded one. Safe to
  // repeat.
  markSchedule(input: MarkScheduleInput): Promise<StripeSchedule>;
  // Refuses with STRIPE_SCHEDULE_FOREIGN when the schedule lacks `ch_managed` and was not just
  // created by Community Hub.
  updateSchedulePhases(input: UpdateSchedulePhasesInput): Promise<StripeSchedule>;
  // Idempotency key: `release:${scheduleId}:${changeId}`. Refuses a foreign schedule.
  releaseSchedule(
    scheduleId: string,
    changeId: string,
    idempotencyKey: string,
    recordedScheduleId?: string | null,
  ): Promise<void>;
  // Reads a schedule, ours or not (`chManaged` says which), so a caller can tell whether a later
  // phase has started. A read never refuses.
  readSchedule(scheduleId: string): Promise<StripeSchedule>;
  // Refuses with STRIPE_DISCOUNT_FOREIGN when the subscription has a discount whose coupon lacks
  // `ch_managed`.
  setSubscriptionDiscount(input: SetSubscriptionDiscountInput): Promise<void>;
}
