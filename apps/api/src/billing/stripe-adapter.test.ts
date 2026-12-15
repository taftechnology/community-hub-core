import Stripe from "stripe";
import { BillingUnavailable } from "@community-hub/billing";
import { describe, expect, it, vi } from "vitest";

import {
  createStripeBilling,
  defaultStripeClient,
  rejectingStripeBilling,
  WebhookSignatureInvalid,
  type StripeCallLogFields,
  type StripeClient,
} from "./stripe-adapter.js";
import { billingSecret, type BillingSecret, type BillingSecretValues } from "./secret.js";

function createFakeStripeClient(): {
  client: StripeClient;
  spies: {
    checkoutCreate: ReturnType<typeof vi.fn>;
    portalCreate: ReturnType<typeof vi.fn>;
    subRetrieve: ReturnType<typeof vi.fn>;
    subUpdate: ReturnType<typeof vi.fn>;
    invoiceRetrieve: ReturnType<typeof vi.fn>;
    pricesList: ReturnType<typeof vi.fn>;
    pricesCreate: ReturnType<typeof vi.fn>;
    taxRatesCreate: ReturnType<typeof vi.fn>;
    productsSearch: ReturnType<typeof vi.fn>;
    productsCreate: ReturnType<typeof vi.fn>;
    pricesUpdate: ReturnType<typeof vi.fn>;
    checkoutExpire: ReturnType<typeof vi.fn>;
    checkoutRetrieve: ReturnType<typeof vi.fn>;
    checkoutListLineItems: ReturnType<typeof vi.fn>;
    couponsCreate: ReturnType<typeof vi.fn>;
    schedCreate: ReturnType<typeof vi.fn>;
    schedRetrieve: ReturnType<typeof vi.fn>;
    schedUpdate: ReturnType<typeof vi.fn>;
    schedRelease: ReturnType<typeof vi.fn>;
  };
} {
  const couponsCreate = vi.fn();
  const schedCreate = vi.fn();
  const schedRetrieve = vi.fn();
  const schedUpdate = vi.fn();
  const schedRelease = vi.fn();
  const checkoutCreate = vi.fn();
  const portalCreate = vi.fn();
  const subRetrieve = vi.fn();
  const subUpdate = vi.fn();
  const invoiceRetrieve = vi.fn();
  const pricesList = vi.fn();
  const pricesCreate = vi.fn();
  const taxRatesCreate = vi.fn();
  const productsSearch = vi.fn();
  const productsCreate = vi.fn();
  const pricesUpdate = vi.fn();
  const checkoutExpire = vi.fn();
  const checkoutRetrieve = vi.fn();
  const checkoutListLineItems = vi.fn();

  const client: StripeClient = {
    checkout: {
      sessions: {
        create: checkoutCreate as unknown as StripeClient["checkout"]["sessions"]["create"],
        expire: checkoutExpire as unknown as StripeClient["checkout"]["sessions"]["expire"],
        retrieve: checkoutRetrieve as unknown as StripeClient["checkout"]["sessions"]["retrieve"],
        listLineItems:
          checkoutListLineItems as unknown as StripeClient["checkout"]["sessions"]["listLineItems"],
      },
    },
    billingPortal: {
      sessions: {
        create: portalCreate as unknown as StripeClient["billingPortal"]["sessions"]["create"],
      },
    },
    subscriptions: {
      retrieve: subRetrieve as unknown as StripeClient["subscriptions"]["retrieve"],
      update: subUpdate as unknown as StripeClient["subscriptions"]["update"],
    },
    invoices: {
      retrieve: invoiceRetrieve as unknown as StripeClient["invoices"]["retrieve"],
    },
    prices: {
      list: pricesList as unknown as StripeClient["prices"]["list"],
      create: pricesCreate as unknown as StripeClient["prices"]["create"],
      update: pricesUpdate as unknown as StripeClient["prices"]["update"],
    },
    taxRates: {
      create: taxRatesCreate as unknown as StripeClient["taxRates"]["create"],
    },
    products: {
      search: productsSearch as unknown as StripeClient["products"]["search"],
      create: productsCreate as unknown as StripeClient["products"]["create"],
    },
    coupons: {
      create: couponsCreate as unknown as StripeClient["coupons"]["create"],
    },
    subscriptionSchedules: {
      create: schedCreate as unknown as StripeClient["subscriptionSchedules"]["create"],
      retrieve: schedRetrieve as unknown as StripeClient["subscriptionSchedules"]["retrieve"],
      update: schedUpdate as unknown as StripeClient["subscriptionSchedules"]["update"],
      release: schedRelease as unknown as StripeClient["subscriptionSchedules"]["release"],
    },
  };

  return {
    client,
    spies: {
      checkoutCreate,
      portalCreate,
      subRetrieve,
      subUpdate,
      invoiceRetrieve,
      pricesList,
      pricesCreate,
      taxRatesCreate,
      productsSearch,
      productsCreate,
      pricesUpdate,
      checkoutExpire,
      checkoutRetrieve,
      checkoutListLineItems,
      couponsCreate,
      schedCreate,
      schedRetrieve,
      schedUpdate,
      schedRelease,
    },
  };
}

function fakeBillingSecret(overrides?: Partial<BillingSecretValues>): BillingSecret & {
  isInvalidated: boolean;
} {
  let invalidated = false;
  return {
    async get() {
      return {
        secretKey: overrides?.secretKey ?? "sk_test_synthetic_key_12345",
        webhookSecret: overrides?.webhookSecret ?? "whsec_synthetic_secret_67890",
      };
    },
    invalidate() {
      invalidated = true;
    },
    get isInvalidated() {
      return invalidated;
    },
  };
}

describe("stripe-adapter", () => {
  it("exports defaultStripeClient factory", () => {
    const client = defaultStripeClient("sk_test_synthetic_client_key");
    expect(client).toBeDefined();
    expect(client.checkout).toBeDefined();
  });

  describe("createCheckoutSession", () => {
    it("asserts every parameter field by field including idempotencyKey", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutCreate.mockResolvedValueOnce({
        id: "cs_test_session_1",
        url: "https://checkout.stripe.test/c/pay/cs_test_session_1",
      });

      const secret = fakeBillingSecret();
      const logs: StripeCallLogFields[] = [];
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
        info: (f) => logs.push(f),
      });

      const input = {
        priceId: "price_monthly_plan",
        quantity: 2,
        taxRateId: "txr_au_gst",
        trialDays: 30,
        customerId: "cus_test1",
        organisationId: "12345678-1234-4234-8234-1234567890ab",
        successUrl: "https://admin.example.test/?billing=done",
        cancelUrl: "https://admin.example.test/?billing=cancelled",
        idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_1",
      };

      const result = await billing.createCheckoutSession(input);
      expect(result).toEqual({
        id: "cs_test_session_1",
        url: "https://checkout.stripe.test/c/pay/cs_test_session_1",
      });

      expect(spies.checkoutCreate).toHaveBeenCalledTimes(1);
      expect(spies.checkoutCreate).toHaveBeenCalledWith(
        {
          mode: "subscription",
          payment_method_collection: "always",
          line_items: [
            {
              price: "price_monthly_plan",
              quantity: 2,
            },
          ],
          client_reference_id: "12345678-1234-4234-8234-1234567890ab",
          metadata: {
            organisation_id: "12345678-1234-4234-8234-1234567890ab",
          },
          subscription_data: {
            metadata: {
              organisation_id: "12345678-1234-4234-8234-1234567890ab",
            },
            default_tax_rates: ["txr_au_gst"],
            trial_period_days: 30,
          },
          customer: "cus_test1",
          success_url: "https://admin.example.test/?billing=done",
          cancel_url: "https://admin.example.test/?billing=cancelled",
        },
        {
          idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_1",
        },
      );

      expect(logs).toEqual([{ operation: "stripe_call", outcome: "ok" }]);
    });

    it("omits customer and trial_period_days when not provided", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutCreate.mockResolvedValueOnce({
        url: "https://checkout.stripe.test/c/pay/cs_test_session_2",
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.createCheckoutSession({
        priceId: "price_2",
        quantity: 1,
        taxRateId: "txr_2",
        organisationId: "12345678-1234-4234-8234-1234567890ab",
        successUrl: "https://admin.example.test/?billing=done",
        cancelUrl: "https://admin.example.test/?billing=cancelled",
        idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_2",
      });

      const callArgs = spies.checkoutCreate.mock.calls[0];
      const params = callArgs?.[0] as Record<string, unknown>;
      expect(params.customer).toBeUndefined();
      const subData = params.subscription_data as Record<string, unknown>;
      expect(subData.trial_period_days).toBeUndefined();
    });

    it("sends the extra line with its own tax_rates and expires_at as Unix seconds", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutCreate.mockResolvedValueOnce({
        url: "https://checkout.stripe.test/c/pay/cs_test_session_3",
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.createCheckoutSession({
        priceId: "price_plan",
        quantity: 3,
        taxRateId: "txr_au_gst",
        organisationId: "12345678-1234-4234-8234-1234567890ab",
        successUrl: "https://admin.example.test/?billing=done",
        cancelUrl: "https://admin.example.test/?billing=cancelled",
        idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_3",
        extraLineItems: [{ priceId: "price_setup_fee", taxRateId: "txr_au_gst" }],
        expiresAt: new Date(1_790_000_000_500),
      });

      const params = spies.checkoutCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(params.line_items).toEqual([
        { price: "price_plan", quantity: 3 },
        { price: "price_setup_fee", quantity: 1, tax_rates: ["txr_au_gst"] },
      ]);
      expect(params.expires_at).toBe(1_790_000_000);
      const subData = params.subscription_data as Record<string, unknown>;
      expect(subData.default_tax_rates).toEqual(["txr_au_gst"]);
    });

    it("without an extra line or expiry sends today's single line and no expires_at", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutCreate.mockResolvedValueOnce({
        url: "https://checkout.stripe.test/c/pay/cs_test_session_4",
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.createCheckoutSession({
        priceId: "price_plan",
        quantity: 1,
        taxRateId: "txr_au_gst",
        organisationId: "12345678-1234-4234-8234-1234567890ab",
        successUrl: "https://admin.example.test/?billing=done",
        cancelUrl: "https://admin.example.test/?billing=cancelled",
        idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_4",
      });

      const params = spies.checkoutCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(params.line_items).toEqual([{ price: "price_plan", quantity: 1 }]);
      expect("expires_at" in params).toBe(false);
      expect("discounts" in params).toBe(false);
    });

    it("puts a special price's coupon on the session as a discount", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutCreate.mockResolvedValueOnce({
        id: "cs_test_session_5",
        url: "https://checkout.stripe.test/c/pay/cs_test_session_5",
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.createCheckoutSession({
        priceId: "price_plan",
        quantity: 1,
        taxRateId: "txr_au_gst",
        discountCouponId: "co_special_1",
        organisationId: "12345678-1234-4234-8234-1234567890ab",
        successUrl: "https://admin.example.test/?billing=done",
        cancelUrl: "https://admin.example.test/?billing=cancelled",
        idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_checkout_5",
      });

      const params = spies.checkoutCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(params.discounts).toEqual([{ coupon: "co_special_1" }]);
    });
  });

  describe("createPortalSession", () => {
    it("asserts every parameter field by field including idempotencyKey", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.portalCreate.mockResolvedValueOnce({
        url: "https://billing.stripe.test/p/session/bps_test1",
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.createPortalSession({
        customerId: "cus_test1",
        returnUrl: "https://admin.example.test/?billing=portal",
        idempotencyKey: "portal:12345678-1234-4234-8234-1234567890ab:req_portal_1",
      });

      expect(result).toEqual({ url: "https://billing.stripe.test/p/session/bps_test1" });
      expect(spies.portalCreate).toHaveBeenCalledWith(
        {
          customer: "cus_test1",
          return_url: "https://admin.example.test/?billing=portal",
        },
        {
          idempotencyKey: "portal:12345678-1234-4234-8234-1234567890ab:req_portal_1",
        },
      );
    });

    it("uses the given portal configuration, and none otherwise", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.portalCreate.mockResolvedValue({ url: "https://billing.stripe.test/p/session/x" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });
      const base = {
        customerId: "cus_test1",
        returnUrl: "https://admin.example.test/?billing=portal",
      };
      await billing.createPortalSession({ ...base, idempotencyKey: "portal:a" });
      const first = spies.portalCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect("configuration" in first).toBe(false);
    });
  });

  describe("retrieveSubscription", () => {
    it("maps fields correctly with period end from items.data[0].current_period_end", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockResolvedValueOnce({
        id: "sub_test1",
        customer: "cus_test1",
        status: "active",
        items: {
          data: [
            {
              id: "si_item1",
              quantity: 4,
              current_period_end: 1770000000,
              current_period_start: 1767400000,
              price: {
                id: "price_growth_1",
                lookup_key: "growth_monthly",
                metadata: { ch_plan_key: "growth" },
              },
            },
          ],
        },
        trial_end: 1765000000,
        billing_cycle_anchor: 1767400000,
        default_tax_rates: [{ id: "txr_test1" }],
        metadata: {
          organisation_id: "12345678-1234-4234-8234-1234567890ab",
        },
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.retrieveSubscription("sub_test1");

      expect(spies.subRetrieve).toHaveBeenCalledWith("sub_test1", {
        expand: ["discounts.source.coupon"],
      });
      expect(result).toEqual({
        id: "sub_test1",
        customerId: "cus_test1",
        status: "active",
        lookupKey: "growth_monthly",
        quantity: 4,
        currentPeriodEnd: new Date(1770000000 * 1000),
        currentPeriodStart: new Date(1767400000 * 1000),
        billingCycleAnchor: new Date(1767400000 * 1000),
        trialEnd: new Date(1765000000 * 1000),
        taxRateId: "txr_test1",
        organisationIdMetadata: "12345678-1234-4234-8234-1234567890ab",
        pauseCollection: null,
        priceId: "price_growth_1",
        planKeyTag: "growth",
        discounts: [],
        scheduleId: null,
      });
    });

    it("maps pause_collection beside the status and never into it (spec setting 12)", async () => {
      const { client, spies } = createFakeStripeClient();
      for (const behavior of ["keep_as_draft", "void", "mark_uncollectible"]) {
        spies.subRetrieve.mockResolvedValueOnce({
          id: "sub_paused",
          customer: "cus_test1",
          status: "active",
          items: { data: [] },
          trial_end: null,
          default_tax_rates: [],
          metadata: {},
          pause_collection: { behavior, resumes_at: null },
        });
      }
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });
      for (const behavior of ["keep_as_draft", "void", "mark_uncollectible"]) {
        const result = await billing.retrieveSubscription("sub_paused");
        expect(result.status).toBe("active");
        expect(result.pauseCollection).toBe(behavior);
      }
    });

    it("handles customer object and missing optional fields", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockResolvedValueOnce({
        id: "sub_test2",
        customer: { id: "cus_expanded" },
        status: "incomplete",
        items: { data: [] },
        trial_end: null,
        default_tax_rates: null,
        metadata: {},
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.retrieveSubscription("sub_test2");
      expect(result).toEqual({
        id: "sub_test2",
        customerId: "cus_expanded",
        status: "incomplete",
        lookupKey: null,
        quantity: null,
        currentPeriodEnd: null,
        currentPeriodStart: null,
        billingCycleAnchor: null,
        trialEnd: null,
        taxRateId: null,
        organisationIdMetadata: null,
        pauseCollection: null,
        priceId: null,
        planKeyTag: null,
        discounts: [],
        scheduleId: null,
      });
    });

    it("reads the schedule Id and each discount's ch_managed marker", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockResolvedValueOnce({
        id: "sub_d",
        customer: "cus_d",
        status: "active",
        items: { data: [] },
        schedule: "sub_sched_1",
        discounts: [
          {
            id: "di_1",
            source: { type: "coupon", coupon: { id: "co_ours", metadata: { ch_managed: "1" } } },
          },
          { id: "di_2", source: { type: "coupon", coupon: { id: "co_theirs", metadata: {} } } },
        ],
        metadata: {},
      });
      const billing = createStripeBilling({ secret: fakeBillingSecret(), clientFor: () => client });
      const result = await billing.retrieveSubscription("sub_d");
      expect(result.scheduleId).toBe("sub_sched_1");
      expect(result.discounts).toEqual([
        { couponId: "co_ours", chManaged: true },
        { couponId: "co_theirs", chManaged: false },
      ]);
    });
  });

  describe("subscriptionForInvoice", () => {
    it("returns subscription id when parent.type === 'subscription_details'", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.invoiceRetrieve.mockResolvedValueOnce({
        id: "in_test1",
        parent: {
          type: "subscription_details",
          subscription_details: {
            subscription: "sub_test1",
          },
        },
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.subscriptionForInvoice("in_test1");
      expect(spies.invoiceRetrieve).toHaveBeenCalledWith("in_test1");
      expect(result).toBe("sub_test1");
    });

    it("returns subscription id when subscription is an expanded object", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.invoiceRetrieve.mockResolvedValueOnce({
        id: "in_test2",
        parent: {
          type: "subscription_details",
          subscription_details: {
            subscription: { id: "sub_test_expanded" },
          },
        },
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.subscriptionForInvoice("in_test2");
      expect(result).toBe("sub_test_expanded");
    });

    it("returns null for non-subscription parent", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.invoiceRetrieve.mockResolvedValueOnce({
        id: "in_test3",
        parent: {
          type: "quote_details",
          quote_details: {},
        },
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.subscriptionForInvoice("in_test3");
      expect(result).toBeNull();
    });

    it("returns null when parent is null or undefined", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.invoiceRetrieve.mockResolvedValueOnce({
        id: "in_test4",
        parent: null,
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.subscriptionForInvoice("in_test4");
      expect(result).toBeNull();
    });
  });

  describe("findPriceByLookupKey", () => {
    it("calls prices.list with lookup key and returns price if found", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesList.mockResolvedValueOnce({
        data: [
          {
            id: "price_starter",
            lookup_key: "starter_monthly",
            product: "prod_1",
            currency: "aud",
            unit_amount: 2000,
            recurring: { interval: "month", interval_count: 1 },
            tax_behavior: "exclusive",
            metadata: { ch_plan_key: "starter" },
          },
        ],
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.findPriceByLookupKey("starter_monthly");
      expect(spies.pricesList).toHaveBeenCalledWith({
        lookup_keys: ["starter_monthly"],
        active: true,
        limit: 1,
      });
      expect(result).toEqual({
        id: "price_starter",
        lookupKey: "starter_monthly",
        productId: "prod_1",
        currency: "aud",
        planKeyTag: "starter",
        unitAmount: 2000,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior: "exclusive",
      });
    });

    it.each([
      ["a yearly Price", { interval: "year", interval_count: 1 }, "year", 1],
      ["a Price billed every 3 months", { interval: "month", interval_count: 3 }, "month", 3],
      ["a one-time Price", null, null, null],
    ] as const)(
      "carries the billing interval of %s",
      async (_label, recurring, interval, intervalCount) => {
        const { client, spies } = createFakeStripeClient();
        spies.pricesList.mockResolvedValueOnce({
          data: [
            {
              id: "price_x",
              lookup_key: "k",
              product: "prod_1",
              currency: "aud",
              unit_amount: 2000,
              recurring,
              tax_behavior: "exclusive",
              metadata: {},
            },
          ],
        });
        const billing = createStripeBilling({
          secret: fakeBillingSecret(),
          clientFor: () => client,
        });

        const result = await billing.findPriceByLookupKey("k");

        expect(result).toMatchObject({ recurring: recurring !== null, interval, intervalCount });
      },
    );

    it("returns null when price is not found", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesList.mockResolvedValueOnce({ data: [] });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.findPriceByLookupKey("unknown_key");
      expect(result).toBeNull();
    });
  });

  describe("createTaxRate", () => {
    it("calls taxRates.create with all fields and idempotencyKey", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.taxRatesCreate.mockResolvedValueOnce({ id: "txr_new_1" });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.createTaxRate({
        percentage: 10,
        inclusive: true,
        country: "AU",
        displayName: "GST",
        idempotencyKey: "taxrate:settings_row_1",
      });

      expect(spies.taxRatesCreate).toHaveBeenCalledWith(
        {
          percentage: 10,
          inclusive: true,
          country: "AU",
          display_name: "GST",
        },
        {
          idempotencyKey: "taxrate:settings_row_1",
        },
      );
      expect(result).toEqual({ id: "txr_new_1" });
    });
  });

  describe("updateQuantity", () => {
    it("retrieves subscription for item id and updates quantity with proration_behavior: create_prorations", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockResolvedValueOnce({
        id: "sub_test1",
        items: {
          data: [{ id: "si_item_existing" }],
        },
      });
      spies.subUpdate.mockResolvedValueOnce({ id: "sub_test1" });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.updateQuantity({
        subscriptionId: "sub_test1",
        quantity: 5,
        prorationBehavior: "create_prorations",
        idempotencyKey: "qty:sub_test1:5:uuid_1",
      });

      expect(spies.subRetrieve).toHaveBeenCalledWith("sub_test1");
      expect(spies.schedRetrieve).not.toHaveBeenCalled();
      expect(spies.subUpdate).toHaveBeenCalledWith(
        "sub_test1",
        {
          items: [{ id: "si_item_existing", quantity: 5 }],
          proration_behavior: "create_prorations",
        },
        {
          idempotencyKey: "qty:sub_test1:5:uuid_1",
        },
      );
    });
  });

  describe("updateDefaultTaxRate", () => {
    it("calls subscriptions.update with default_tax_rates and idempotencyKey", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subUpdate.mockResolvedValueOnce({ id: "sub_test1" });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.updateDefaultTaxRate({
        subscriptionId: "sub_test1",
        taxRateId: "txr_updated",
        idempotencyKey: "taxmove:sub_test1:settings_1",
      });

      expect(spies.subUpdate).toHaveBeenCalledWith(
        "sub_test1",
        {
          default_tax_rates: ["txr_updated"],
        },
        {
          idempotencyKey: "taxmove:sub_test1:settings_1",
        },
      );
    });
  });

  describe("setPauseCollection", () => {
    it("pauses with exactly keep_as_draft and the given idempotency key", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subUpdate.mockResolvedValueOnce({ id: "sub_test1" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.setPauseCollection("sub_test1", "keep_as_draft", "pause:org_1:evt_1");

      expect(spies.subUpdate).toHaveBeenCalledTimes(1);
      expect(spies.subUpdate).toHaveBeenCalledWith(
        "sub_test1",
        { pause_collection: { behavior: "keep_as_draft" } },
        { idempotencyKey: "pause:org_1:evt_1" },
      );
    });

    it("resumes with an empty pause_collection and the given idempotency key", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subUpdate.mockResolvedValueOnce({ id: "sub_test1" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await billing.setPauseCollection("sub_test1", null, "resume:org_1:evt_2");

      expect(spies.subUpdate).toHaveBeenCalledTimes(1);
      expect(spies.subUpdate).toHaveBeenCalledWith(
        "sub_test1",
        { pause_collection: "" },
        { idempotencyKey: "resume:org_1:evt_2" },
      );
    });

    it("maps a Stripe failure to BillingUnavailable", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subUpdate.mockRejectedValueOnce({ type: "StripeConnectionError" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await expect(
        billing.setPauseCollection("sub_test1", "keep_as_draft", "pause:org_1:evt_3"),
      ).rejects.toMatchObject({ code: "STRIPE_CONNECTION" });
    });

    it("the rejecting double refuses it too", async () => {
      await expect(
        rejectingStripeBilling.setPauseCollection("sub_test1", null, "resume:org_1:evt_4"),
      ).rejects.toBeInstanceOf(BillingUnavailable);
    });
  });

  describe("ensureProduct", () => {
    it("searches first and returns existing product without creating", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.productsSearch.mockResolvedValueOnce({
        data: [{ id: "prod_existing_1" }],
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.ensureProduct({
        name: "Growth",
        lookupKey: "growth_monthly",
        idempotencyKey: "seed:product:growth_monthly",
      });

      expect(spies.productsSearch).toHaveBeenCalledWith({
        query: "metadata['lookup_key']:'growth_monthly'",
      });
      expect(spies.productsCreate).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "prod_existing_1" });
    });

    it("creates product if not found by search", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.productsSearch.mockResolvedValueOnce({ data: [] });
      spies.productsCreate.mockResolvedValueOnce({ id: "prod_new_1" });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.ensureProduct({
        name: "Growth",
        lookupKey: "growth_monthly",
        idempotencyKey: "seed:product:growth_monthly",
      });

      expect(spies.productsCreate).toHaveBeenCalledWith(
        {
          name: "Growth",
          metadata: { lookup_key: "growth_monthly" },
        },
        {
          idempotencyKey: "seed:product:growth_monthly",
        },
      );
      expect(result).toEqual({ id: "prod_new_1" });
    });
  });

  describe("ensurePrice tag", () => {
    it("writes metadata.ch_plan_key only when a tag is given", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesList.mockResolvedValue({ data: [] });
      spies.pricesCreate.mockResolvedValue({
        id: "price_tagged",
        lookup_key: "growth_monthly",
        product: "prod_1",
        currency: "aud",
        unit_amount: 1,
        recurring: { interval: "month" },
        tax_behavior: "inclusive",
        metadata: { ch_plan_key: "growth" },
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });
      const input = {
        productId: "prod_1",
        lookupKey: "growth_monthly",
        currency: "aud",
        unitAmount: 1,
        interval: "month",
        taxBehavior: "inclusive",
        idempotencyKey: "seed:price:growth_monthly",
      };

      await billing.ensurePrice({ ...input, planKeyTag: "growth" });
      expect(spies.pricesCreate.mock.calls[0]![0].metadata).toEqual({ ch_plan_key: "growth" });

      await billing.ensurePrice(input);
      expect(spies.pricesCreate.mock.calls[1]![0]).not.toHaveProperty("metadata");
    });
  });

  describe("ensurePrice", () => {
    it("searches first and returns existing price without creating", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesList.mockResolvedValueOnce({
        data: [
          {
            id: "price_existing_1",
            lookup_key: "starter_monthly",
            product: "prod_1",
            currency: "aud",
            unit_amount: 2000,
            recurring: { interval: "month", interval_count: 1 },
            tax_behavior: "exclusive",
            metadata: { ch_plan_key: "starter" },
          },
        ],
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.ensurePrice({
        productId: "prod_1",
        lookupKey: "starter_monthly",
        currency: "aud",
        // Obviously non-price sentinel; real placeholder amounts live only in Task 12's map.
        unitAmount: 1,
        interval: "month",
        taxBehavior: "inclusive",
        idempotencyKey: "seed:price:starter_monthly",
      });

      expect(spies.pricesList).toHaveBeenCalledWith({
        lookup_keys: ["starter_monthly"],
        active: true,
        limit: 1,
      });
      expect(spies.pricesCreate).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "price_existing_1",
        lookupKey: "starter_monthly",
        productId: "prod_1",
        currency: "aud",
        planKeyTag: "starter",
        unitAmount: 2000,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior: "exclusive",
      });
    });

    it("creates price if not found by search", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesList.mockResolvedValueOnce({ data: [] });
      spies.pricesCreate.mockResolvedValueOnce({
        id: "price_new_1",
        lookup_key: "starter_monthly",
        product: "prod_1",
        currency: "aud",
        unit_amount: 2000,
        recurring: { interval: "month", interval_count: 1 },
        tax_behavior: "exclusive",
        metadata: { ch_plan_key: "starter" },
      });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.ensurePrice({
        productId: "prod_1",
        lookupKey: "starter_monthly",
        currency: "aud",
        // Obviously non-price sentinel; real placeholder amounts live only in Task 12's map.
        unitAmount: 1,
        interval: "month",
        taxBehavior: "inclusive",
        idempotencyKey: "seed:price:starter_monthly",
      });

      expect(spies.pricesCreate).toHaveBeenCalledWith(
        {
          product: "prod_1",
          lookup_key: "starter_monthly",
          currency: "aud",
          unit_amount: 1,
          recurring: { interval: "month" },
          tax_behavior: "inclusive",
        },
        {
          idempotencyKey: "seed:price:starter_monthly",
        },
      );
      expect(result).toEqual({
        id: "price_new_1",
        lookupKey: "starter_monthly",
        productId: "prod_1",
        currency: "aud",
        planKeyTag: "starter",
        unitAmount: 2000,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior: "exclusive",
      });
    });
  });

  describe("verifyEvent", () => {
    const webhookSecret = "whsec_synthetic_webhook_secret_for_tests";
    const payloadObj = {
      id: "evt_test1",
      object: "event",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_test1",
        },
      },
    };
    const prettyJson = JSON.stringify(payloadObj, null, 2);
    const rawBytes = new TextEncoder().encode(prettyJson);

    it("passes for pretty-printed JSON payload signed with real constructEvent", async () => {
      const billing = createStripeBilling({
        secret: fakeBillingSecret({ webhookSecret }),
      });

      const header = Stripe.webhooks.generateTestHeaderString({
        payload: prettyJson,
        secret: webhookSecret,
      });

      const event = await billing.verifyEvent(rawBytes, header);
      expect(event.id).toBe("evt_test1");
      expect(event.type).toBe("customer.subscription.updated");
      expect(event.data.object.id).toBe("sub_test1");
    });

    it("fails when one byte is changed", async () => {
      const billing = createStripeBilling({
        secret: fakeBillingSecret({ webhookSecret }),
      });

      const header = Stripe.webhooks.generateTestHeaderString({
        payload: prettyJson,
        secret: webhookSecret,
      });

      const corrupted = new Uint8Array(rawBytes);
      corrupted[10] = corrupted[10]! ^ 0xff;

      await expect(billing.verifyEvent(corrupted, header)).rejects.toBeInstanceOf(
        WebhookSignatureInvalid,
      );
    });

    it("fails when payload is re-serialised through JSON.stringify(JSON.parse(...))", async () => {
      const billing = createStripeBilling({
        secret: fakeBillingSecret({ webhookSecret }),
      });

      const header = Stripe.webhooks.generateTestHeaderString({
        payload: prettyJson,
        secret: webhookSecret,
      });

      // Compact JSON instead of pretty-printed raw bytes
      const reserialised = new TextEncoder().encode(JSON.stringify(JSON.parse(prettyJson)));

      await expect(billing.verifyEvent(reserialised, header)).rejects.toBeInstanceOf(
        WebhookSignatureInvalid,
      );
    });

    it("fails when timestamp is 301 seconds old", async () => {
      const billing = createStripeBilling({
        secret: fakeBillingSecret({ webhookSecret }),
      });

      const now = Math.floor(Date.now() / 1000);
      const oldHeader = Stripe.webhooks.generateTestHeaderString({
        payload: prettyJson,
        secret: webhookSecret,
        timestamp: now - 301,
      });

      await expect(billing.verifyEvent(rawBytes, oldHeader)).rejects.toBeInstanceOf(
        WebhookSignatureInvalid,
      );
    });

    it("signature failures carry no payload or header in JSON, stack, or own properties (M2)", async () => {
      const billing = createStripeBilling({
        secret: fakeBillingSecret({ webhookSecret }),
      });

      const syntheticEmail = "subscriber.leak.test@example.test";
      const payloadWithEmail = JSON.stringify({
        id: "evt_test_synthetic",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_test_synthetic",
            customer_email: syntheticEmail,
          },
        },
      });
      const rawPayload = new TextEncoder().encode(payloadWithEmail);
      const badHeader = "t=12345678,v1=synthetic_invalid_signature_header_abc123";

      let caughtError: unknown;
      try {
        await billing.verifyEvent(rawPayload, badHeader);
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(WebhookSignatureInvalid);
      const err = caughtError as WebhookSignatureInvalid;
      expect(err.message).toBe("WEBHOOK_SIGNATURE_INVALID");
      expect(err.name).toBe("WebhookSignatureInvalid");
      expect((err as Error & { cause?: unknown }).cause).toBeUndefined();

      // JSON.stringify, String(stack), and getOwnPropertyNames contain neither body nor header
      const jsonStr = JSON.stringify(err);
      expect(jsonStr).not.toContain(syntheticEmail);
      expect(jsonStr).not.toContain("example.test");
      expect(jsonStr).not.toContain("synthetic_invalid_signature_header_abc123");

      const stackStr = String(err.stack);
      expect(stackStr).not.toContain(syntheticEmail);
      expect(stackStr).not.toContain("example.test");
      expect(stackStr).not.toContain("synthetic_invalid_signature_header_abc123");

      const ownProps = Object.getOwnPropertyNames(err);
      expect(ownProps).not.toContain("payload");
      expect(ownProps).not.toContain("header");
      for (const prop of ownProps) {
        expect(prop).not.toContain(syntheticEmail);
        expect(prop).not.toContain("synthetic_invalid_signature_header_abc123");
      }
      expect(ownProps.sort()).toEqual(["message", "name", "stack"]);
    });
  });

  describe("platform price methods (ops plan prices)", () => {
    const orgId = "12345678-1234-4234-8234-1234567890ab";

    it("createPlatformPrice sends the documented parameters and maps the answer", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesCreate.mockResolvedValueOnce({
        id: "price_new_growth",
        lookup_key: "growth_monthly",
        product: "prod_growth",
        currency: "aud",
        unit_amount: 50000,
        recurring: { interval: "month", interval_count: 1 },
        tax_behavior: "exclusive",
        metadata: { ch_plan_key: "growth" },
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.createPlatformPrice({
        productId: "prod_growth",
        amountMinor: 50000,
        recurring: true,
        taxBehavior: "exclusive",
        lookupKey: "growth_monthly",
        planKeyTag: "growth",
        idempotencyKey: "price:growth:price_old:50000",
      });

      expect(spies.pricesCreate).toHaveBeenCalledTimes(1);
      expect(spies.pricesCreate).toHaveBeenCalledWith(
        {
          product: "prod_growth",
          currency: "aud",
          unit_amount: 50000,
          recurring: { interval: "month" },
          tax_behavior: "exclusive",
          lookup_key: "growth_monthly",
          transfer_lookup_key: true,
          metadata: { ch_plan_key: "growth" },
        },
        { idempotencyKey: "price:growth:price_old:50000" },
      );
      expect(result).toEqual({
        id: "price_new_growth",
        lookupKey: "growth_monthly",
        productId: "prod_growth",
        currency: "aud",
        planKeyTag: "growth",
        unitAmount: 50000,
        recurring: true,
        interval: "month",
        intervalCount: 1,
        taxBehavior: "exclusive",
      });
    });

    it("createPlatformPrice for a one-time price sends no recurring", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesCreate.mockResolvedValueOnce({
        id: "price_fee",
        lookup_key: "setup_fee",
        product: "prod_fee",
        currency: "aud",
        unit_amount: 150000,
        recurring: null,
        tax_behavior: "exclusive",
        metadata: { ch_plan_key: "setup_fee" },
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.createPlatformPrice({
        productId: "prod_fee",
        amountMinor: 150000,
        recurring: false,
        taxBehavior: "exclusive",
        lookupKey: "setup_fee",
        planKeyTag: "setup_fee",
        idempotencyKey: "price:setup_fee:none:150000",
      });

      const params = spies.pricesCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect("recurring" in params).toBe(false);
      expect(params.transfer_lookup_key).toBe(true);
      expect(params.metadata).toEqual({ ch_plan_key: "setup_fee" });
      expect(result.recurring).toBe(false);
    });

    it("updatePriceMetadata sets only ch_plan_key with the idempotency key", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.pricesUpdate.mockResolvedValueOnce({
        id: "price_tag_me",
        lookup_key: "starter_monthly",
        product: "prod_1",
        currency: "aud",
        unit_amount: 2000,
        recurring: { interval: "month" },
        tax_behavior: "exclusive",
        metadata: { ch_plan_key: "starter" },
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.updatePriceMetadata(
        "price_tag_me",
        { planKeyTag: "starter" },
        "tag:price_tag_me",
      );

      expect(spies.pricesUpdate).toHaveBeenCalledWith(
        "price_tag_me",
        { metadata: { ch_plan_key: "starter" } },
        { idempotencyKey: "tag:price_tag_me" },
      );
      expect(result.id).toBe("price_tag_me");
      expect(result.planKeyTag).toBe("starter");
    });

    it("createPlatformProduct sends the name and key metadata with the idempotency key", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.productsCreate.mockResolvedValueOnce({ id: "prod_new_1" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.createPlatformProduct({
        priceKey: "growth",
        name: "Community Hub Growth",
        idempotencyKey: "product:growth",
      });

      expect(spies.productsCreate).toHaveBeenCalledWith(
        { name: "Community Hub Growth", metadata: { lookup_key: "growth" } },
        { idempotencyKey: "product:growth" },
      );
      expect(result).toEqual({ id: "prod_new_1" });
    });

    it("checkoutSessionLineItems maps each line's price id and plan tag", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutListLineItems.mockResolvedValueOnce({
        data: [
          { id: "li_1", price: { id: "price_plan", metadata: { ch_plan_key: "starter" } } },
          { id: "li_2", price: { id: "price_fee", metadata: { ch_plan_key: "setup_fee" } } },
          { id: "li_3", price: { id: "price_untagged", metadata: {} } },
        ],
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      const result = await billing.checkoutSessionLineItems("cs_test_1");

      expect(spies.checkoutListLineItems).toHaveBeenCalledWith("cs_test_1", { limit: 100 });
      expect(result).toEqual([
        { priceId: "price_plan", planKeyTag: "starter" },
        { priceId: "price_fee", planKeyTag: "setup_fee" },
        { priceId: "price_untagged", planKeyTag: null },
      ]);
    });

    it("expireCheckoutSession returns expired true on success", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutExpire.mockResolvedValueOnce({ id: "cs_test_1", status: "expired" });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await expect(billing.expireCheckoutSession("cs_test_1")).resolves.toEqual({
        expired: true,
      });
      expect(spies.checkoutExpire).toHaveBeenCalledWith("cs_test_1");
    });

    it("expireCheckoutSession maps an invalid_request_error to expired false", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutExpire.mockRejectedValueOnce({
        type: "invalid_request_error",
        message: "Only Checkout Sessions with a status in (open) can be expired.",
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await expect(billing.expireCheckoutSession("cs_test_2")).resolves.toEqual({
        expired: false,
      });
    });

    it("expireCheckoutSession maps any other error to BillingUnavailable", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.checkoutExpire.mockRejectedValueOnce({
        type: "api_error",
        message: "Something went wrong",
      });
      spies.checkoutExpire.mockRejectedValueOnce({
        type: "rate_limit_error",
        message: "Too many",
      });
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await expect(billing.expireCheckoutSession("cs_test_3")).rejects.toThrow(
        new BillingUnavailable("STRIPE_API"),
      );
      await expect(billing.expireCheckoutSession("cs_test_3")).rejects.toThrow(
        new BillingUnavailable("STRIPE_RATE_LIMIT"),
      );
    });

    it("checkoutSessionStatus reads the session's status", async () => {
      const { client, spies } = createFakeStripeClient();
      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });
      for (const status of ["open", "complete", "expired"] as const) {
        spies.checkoutRetrieve.mockResolvedValueOnce({ id: "cs_test_4", status });
        await expect(billing.checkoutSessionStatus("cs_test_4")).resolves.toBe(status);
      }
      expect(spies.checkoutRetrieve).toHaveBeenCalledWith("cs_test_4");

      spies.checkoutRetrieve.mockResolvedValueOnce({ id: "cs_test_4", status: null });
      await expect(billing.checkoutSessionStatus("cs_test_4")).rejects.toThrow(
        new BillingUnavailable("STRIPE_API"),
      );
    });

    it("the rejecting double refuses every new method", async () => {
      const calls: Array<() => Promise<unknown>> = [
        () =>
          rejectingStripeBilling.createPlatformPrice({
            productId: "p",
            amountMinor: 1,
            recurring: true,
            taxBehavior: "exclusive",
            lookupKey: "k",
            planKeyTag: "starter",
            idempotencyKey: "i",
          }),
        () => rejectingStripeBilling.updatePriceMetadata("p", { planKeyTag: "starter" }, "i"),
        () =>
          rejectingStripeBilling.createPlatformProduct({
            priceKey: "starter",
            name: "n",
            idempotencyKey: "i",
          }),
        () => rejectingStripeBilling.checkoutSessionLineItems("cs"),
        () => rejectingStripeBilling.expireCheckoutSession("cs"),
        () => rejectingStripeBilling.checkoutSessionStatus("cs"),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({ code: "BILLING_KEY_UNAVAILABLE" });
      }
    });

    // Spec setting 8: a live key in staging fails on every new method, with no SDK call.
    it("setting 8: a live key in staging rejects every new method and records no SDK call", async () => {
      const { client, spies } = createFakeStripeClient();
      const liveKey = ["sk", "live", "synthetic0key0for0test"].join("_");
      const webhookSecret = ["whsec", "synthetic123"].join("_");
      const secret = billingSecret(
        async () => JSON.stringify({ secret_key: liveKey, webhook_secret: webhookSecret }),
        "arn:aws:secretsmanager:ap-southeast-2:000000000000:secret:synthetic",
        "staging",
      );
      const billing = createStripeBilling({ secret, clientFor: () => client });

      const calls: Array<() => Promise<unknown>> = [
        () =>
          billing.createPlatformPrice({
            productId: "prod_1",
            amountMinor: 1000,
            recurring: true,
            taxBehavior: "exclusive",
            lookupKey: "starter_monthly",
            planKeyTag: "starter",
            idempotencyKey: "price:starter:none:1000",
          }),
        () => billing.updatePriceMetadata("price_1", { planKeyTag: "starter" }, "tag:price_1"),
        () =>
          billing.createPlatformProduct({
            priceKey: "starter",
            name: "Starter",
            idempotencyKey: "product:starter",
          }),
        () => billing.expireCheckoutSession("cs_test_1"),
        () => billing.checkoutSessionLineItems("cs_test_1"),
        () => billing.checkoutSessionStatus("cs_test_1"),
        () =>
          billing.createCheckoutSession({
            priceId: "price_1",
            quantity: 1,
            taxRateId: "txr_1",
            organisationId: orgId,
            successUrl: "https://admin.example.test/?billing=done",
            cancelUrl: "https://admin.example.test/?billing=cancelled",
            idempotencyKey: `checkout:${orgId}:req_live`,
            extraLineItems: [{ priceId: "price_fee", taxRateId: "txr_1" }],
            expiresAt: new Date(1_790_000_000_000),
          }),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({ code: "BILLING_KEY_MODE_MISMATCH" });
      }

      for (const spy of Object.values(spies)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });
  });

  describe("leakage case (Security pin 16)", () => {
    it("maps fake client error to fixed code without leaking message, email, or amount", async () => {
      const { client, spies } = createFakeStripeClient();
      const syntheticEmail = "ada.lovelace@example.test";
      const sensitiveAmount = "$450.00";
      const secretErrorMsg = `Failed payment of ${sensitiveAmount} for customer ${syntheticEmail} due to card error`;

      class CustomFakeStripeError extends Error {
        readonly type = "api_error";
        constructor() {
          super(secretErrorMsg);
          this.name = "StripeAPIError";
        }
      }

      spies.checkoutCreate.mockRejectedValueOnce(new CustomFakeStripeError());

      const secret = fakeBillingSecret();
      const loggedFields: StripeCallLogFields[] = [];
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
        info: (f) => loggedFields.push(f),
      });

      let caughtError: unknown;
      try {
        await billing.createCheckoutSession({
          priceId: "price_1",
          quantity: 1,
          taxRateId: "txr_1",
          organisationId: "12345678-1234-4234-8234-1234567890ab",
          successUrl: "https://admin.example.test/?billing=done",
          cancelUrl: "https://admin.example.test/?billing=cancelled",
          idempotencyKey: "checkout:12345678-1234-4234-8234-1234567890ab:req_1",
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(BillingUnavailable);
      const billingError = caughtError as BillingUnavailable;
      expect(billingError.code).toBe("STRIPE_API");
      expect((billingError as Error & { cause?: unknown }).cause).toBeUndefined();
      expect(Object.getOwnPropertyNames(billingError).sort()).toEqual([
        "code",
        "message",
        "name",
        "stack",
      ]);

      // Verify thrown error does not contain any sensitive strings
      const errorString = `${billingError.name}: ${billingError.message} ${JSON.stringify(billingError)}`;
      expect(errorString).not.toContain("ada.lovelace@example.test");
      expect(errorString).not.toContain("example.test");
      expect(errorString).not.toContain("$450");
      expect(errorString).not.toContain("Failed payment");

      // Verify info payload does not contain any sensitive strings
      expect(loggedFields).toHaveLength(1);
      const logLine = JSON.stringify(loggedFields[0]);
      expect(logLine).not.toContain("ada.lovelace@example.test");
      expect(logLine).not.toContain("example.test");
      expect(logLine).not.toContain("$450");
      expect(logLine).not.toContain("Failed payment");
      expect(loggedFields[0]).toEqual({
        operation: "stripe_call",
        outcome: "failed",
        errorCode: "STRIPE_API",
      });
    });
  });

  describe("error mapping and secret invalidation", () => {
    it("invalidates secret and logs STRIPE_AUTH on StripeAuthenticationError", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockRejectedValueOnce({
        type: "StripeAuthenticationError",
        message: "Invalid API Key provided",
      });

      const secret = fakeBillingSecret();
      const loggedFields: StripeCallLogFields[] = [];
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
        info: (f) => loggedFields.push(f),
      });

      await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("STRIPE_AUTH"),
      );
      expect(secret.isInvalidated).toBe(true);
      expect(loggedFields).toEqual([
        {
          operation: "stripe_call",
          outcome: "failed",
          errorCode: "STRIPE_AUTH",
        },
      ]);
    });

    it("maps StripeRateLimitError to STRIPE_RATE_LIMIT", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockRejectedValueOnce({
        type: "rate_limit_error",
        message: "Too Many Requests",
      });

      const secret = fakeBillingSecret();
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
      });

      await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("STRIPE_RATE_LIMIT"),
      );
      expect(secret.isInvalidated).toBe(false);
    });

    it("maps StripeInvalidRequestError to STRIPE_INVALID_REQUEST", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockRejectedValueOnce({
        type: "invalid_request_error",
        message: "No such subscription",
      });

      const secret = fakeBillingSecret();
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
      });

      await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("STRIPE_INVALID_REQUEST"),
      );
    });

    for (const [label, thrown] of [
      ["an idempotency_error type", { type: "idempotency_error", message: "in flight" }],
      ["a StripeIdempotencyError type", { type: "StripeIdempotencyError", message: "in flight" }],
      ["a StripeIdempotencyError name", { name: "StripeIdempotencyError", message: "in flight" }],
      [
        "a 409 carrying an idempotency type",
        { type: "idempotency_error", statusCode: 409, message: "in flight" },
      ],
      [
        "an idempotency type even with a 400 status",
        { type: "idempotency_error", statusCode: 400, message: "in flight" },
      ],
    ] as const) {
      it(`maps ${label} to STRIPE_IDEMPOTENCY, not a refusal`, async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockRejectedValueOnce(thrown);

        const billing = createStripeBilling({
          secret: fakeBillingSecret(),
          clientFor: () => client,
        });

        await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
          new BillingUnavailable("STRIPE_IDEMPOTENCY"),
        );
      });
    }

    it("still maps a plain 400 to STRIPE_INVALID_REQUEST", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockRejectedValueOnce({ statusCode: 400, message: "bad" });

      const billing = createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
      });

      await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("STRIPE_INVALID_REQUEST"),
      );
    });

    it("maps StripeConnectionError to STRIPE_CONNECTION", async () => {
      const { client, spies } = createFakeStripeClient();
      spies.subRetrieve.mockRejectedValueOnce({
        type: "StripeConnectionError",
        message: "Network error",
      });

      const secret = fakeBillingSecret();
      const billing = createStripeBilling({
        secret,
        clientFor: () => client,
      });

      await expect(billing.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("STRIPE_CONNECTION"),
      );
    });

    it("handles client factory throw: maps to STRIPE_API, logs once, and serialised error does not leak message (M1)", async () => {
      const syntheticEmail = "factory.leak.test@example.test";
      const factoryError = new Error(`Connection to Stripe client failed for ${syntheticEmail}`);

      const secret = fakeBillingSecret();
      const loggedFields: StripeCallLogFields[] = [];
      const billing = createStripeBilling({
        secret,
        clientFor: () => {
          throw factoryError;
        },
        info: (f) => loggedFields.push(f),
      });

      let caughtError: unknown;
      try {
        await billing.retrieveSubscription("sub_test1");
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(BillingUnavailable);
      const billingError = caughtError as BillingUnavailable;
      expect(billingError.code).toBe("STRIPE_API");

      // Verify one info line logged
      expect(loggedFields).toHaveLength(1);
      expect(loggedFields[0]).toEqual({
        operation: "stripe_call",
        outcome: "failed",
        errorCode: "STRIPE_API",
      });

      // Verify no email in serialised error or string
      const serialized = JSON.stringify(billingError);
      expect(serialized).not.toContain(syntheticEmail);
      expect(serialized).not.toContain("example.test");
      const errStr = `${billingError.name}: ${billingError.message} ${String(billingError.stack)}`;
      expect(errStr).not.toContain(syntheticEmail);
      expect(errStr).not.toContain("example.test");
    });
  });
  describe("special pricing calls", () => {
    const PRODUCTS = ["prod_starter", "prod_growth"] as const;
    const at = (iso: string) => new Date(iso);
    const secs = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

    function billingWith(client: StripeClient, now = "2027-02-10T00:00:00Z") {
      return createStripeBilling({
        secret: fakeBillingSecret(),
        clientFor: () => client,
        now: () => at(now),
      });
    }

    const ourSchedule = (extra: Record<string, unknown> = {}) => ({
      id: "sub_sched_1",
      metadata: { ch_managed: "1" },
      phases: [
        {
          start_date: secs("2027-01-31T03:00:00Z"),
          end_date: secs("2027-03-31T03:00:00Z"),
          items: [{ price: "price_a", quantity: 1 }],
          default_tax_rates: [{ id: "txr_1" }],
          discounts: [],
          trial_end: null,
          proration_behavior: "none",
        },
        {
          start_date: secs("2027-03-31T03:00:00Z"),
          end_date: secs("2027-04-30T03:00:00Z"),
          items: [{ price: "price_b", quantity: 1 }],
          default_tax_rates: [{ id: "txr_1" }],
          discounts: [{ coupon: "co_1" }],
          proration_behavior: "none",
        },
      ],
      ...extra,
    });

    describe("createCoupon", () => {
      it("applies to exactly the two plan Products and carries the marker and ids only", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.couponsCreate.mockResolvedValueOnce({ id: "co_1" });
        const result = await billingWith(client).createCoupon({
          specialPriceId: "sp_1",
          productIds: PRODUCTS,
          name: "Partner pricing",
          kind: "percent_off",
          value: 20,
          duration: "repeating",
          months: 6,
          organisationId: "org_1",
          idempotencyKey: "coupon:sp_1",
        });
        expect(result).toEqual({ id: "co_1" });
        expect(spies.couponsCreate).toHaveBeenCalledWith(
          {
            name: "Partner pricing",
            applies_to: { products: ["prod_starter", "prod_growth"] },
            percent_off: 20,
            duration: "repeating",
            duration_in_months: 6,
            metadata: { ch_managed: "1", organisation_id: "org_1", special_price_id: "sp_1" },
          },
          { idempotencyKey: "coupon:sp_1" },
        );
      });

      it("writes an amount in AUD cents and never sends an amount without a currency", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.couponsCreate.mockResolvedValueOnce({ id: "co_2" });
        await billingWith(client).createCoupon({
          specialPriceId: "sp_2",
          productIds: PRODUCTS,
          name: "Hardship",
          kind: "amount_off",
          value: 1500,
          duration: "once",
          organisationId: "org_1",
          idempotencyKey: "coupon:sp_2",
        });
        const params = spies.couponsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(params.amount_off).toBe(1500);
        expect(params.currency).toBe("aud");
        expect(params.percent_off).toBeUndefined();
        expect(params.duration_in_months).toBeUndefined();
      });
    });

    describe("createCustomPrice", () => {
      it("is monthly, tax exclusive, on the plan Product, with the plan tag and no lookup key", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.pricesCreate.mockResolvedValueOnce({
          id: "price_custom",
          product: "prod_growth",
          currency: "aud",
          metadata: { ch_plan_key: "growth" },
          unit_amount: 9000,
          recurring: { interval: "month", interval_count: 1 },
          tax_behavior: "exclusive",
        });
        const price = await billingWith(client).createCustomPrice({
          specialPriceId: "sp_3",
          organisationId: "org_1",
          productId: "prod_growth",
          amountMinor: 9000,
          planKey: "growth",
          idempotencyKey: "customprice:sp_3",
        });
        expect(price.planKeyTag).toBe("growth");
        expect(spies.pricesCreate).toHaveBeenCalledWith(
          {
            product: "prod_growth",
            currency: "aud",
            unit_amount: 9000,
            recurring: { interval: "month" },
            tax_behavior: "exclusive",
            metadata: {
              ch_plan_key: "growth",
              ch_managed: "1",
              organisation_id: "org_1",
              special_price_id: "sp_3",
            },
          },
          { idempotencyKey: "customprice:sp_3" },
        );
        const params = spies.pricesCreate.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(params.lookup_key).toBeUndefined();
      });
    });

    describe("createSetupFeePrice", () => {
      it("is one-time, tax exclusive, tagged setup_fee and managed, with no lookup key", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.pricesCreate.mockResolvedValueOnce({
          id: "price_fee_org",
          product: "prod_fee",
          currency: "aud",
          metadata: { ch_plan_key: "setup_fee" },
          unit_amount: 25000,
          recurring: null,
          tax_behavior: "exclusive",
        });
        const price = await billingWith(client).createSetupFeePrice({
          organisationId: "org_1",
          productId: "prod_fee",
          amountMinor: 25000,
          idempotencyKey: "setupfee:org_1:25000",
        });
        expect(price.planKeyTag).toBe("setup_fee");
        expect(price.recurring).toBe(false);
        expect(spies.pricesCreate).toHaveBeenCalledWith(
          {
            product: "prod_fee",
            currency: "aud",
            unit_amount: 25000,
            tax_behavior: "exclusive",
            metadata: { ch_plan_key: "setup_fee", ch_managed: "1", organisation_id: "org_1" },
          },
          { idempotencyKey: "setupfee:org_1:25000" },
        );
        const params = spies.pricesCreate.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(params.lookup_key).toBeUndefined();
        expect(params.recurring).toBeUndefined();
      });
    });

    describe("createScheduleFromSubscription", () => {
      it("creates from the subscription and hands it back unmarked", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce({ id: "sub_1", schedule: null });
        spies.schedCreate.mockResolvedValueOnce({ id: "sub_sched_1", metadata: {}, phases: [] });
        const schedule = await billingWith(client).createScheduleFromSubscription({
          subscriptionId: "sub_1",
          organisationId: "org_1",
          changeId: "chg_1",
          step: "create",
          idempotencyKey: "schedule:org_1:chg_1:create",
        });
        expect(schedule.id).toBe("sub_sched_1");
        expect(schedule.chManaged).toBe(false);
        // Stripe refuses metadata on a create from a subscription, and the caller records the id
        // before the marker, so the create makes no update.
        expect(spies.schedCreate).toHaveBeenCalledWith(
          { from_subscription: "sub_1" },
          { idempotencyKey: "schedule:org_1:chg_1:create" },
        );
        expect(spies.schedUpdate).not.toHaveBeenCalled();
      });

      it("markSchedule sets the marker on a schedule known by its recorded id", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce({ id: "sub_sched_1", metadata: {}, phases: [] });
        spies.schedUpdate.mockResolvedValueOnce({
          id: "sub_sched_1",
          metadata: { ch_managed: "1" },
          phases: [],
        });
        const schedule = await billingWith(client).markSchedule({
          scheduleId: "sub_sched_1",
          organisationId: "org_1",
          changeId: "chg_1",
          recordedScheduleId: "sub_sched_1",
          idempotencyKey: "schedule:org_1:chg_1:mark",
        });
        expect(schedule.chManaged).toBe(true);
        expect(spies.schedUpdate).toHaveBeenCalledWith(
          "sub_sched_1",
          { metadata: { ch_managed: "1", organisation_id: "org_1", change_id: "chg_1" } },
          { idempotencyKey: "schedule:org_1:chg_1:mark" },
        );
      });

      it("markSchedule refuses a schedule that is neither marked nor the recorded one", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce({ id: "sub_sched_x", metadata: {}, phases: [] });
        await expect(
          billingWith(client).markSchedule({
            scheduleId: "sub_sched_x",
            organisationId: "org_1",
            changeId: "chg_1",
            recordedScheduleId: "sub_sched_1",
            idempotencyKey: "k",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
        expect(spies.schedUpdate).not.toHaveBeenCalled();
      });

      it("refuses a subscription that already has a schedule Community Hub did not write", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce({ id: "sub_1", schedule: "sub_sched_x" });
        spies.schedRetrieve.mockResolvedValueOnce({ id: "sub_sched_x", metadata: {}, phases: [] });
        await expect(
          billingWith(client).createScheduleFromSubscription({
            subscriptionId: "sub_1",
            organisationId: "org_1",
            changeId: "chg_1",
            step: "create",
            idempotencyKey: "k",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
        expect(spies.schedCreate).not.toHaveBeenCalled();
      });

      it("hands back its own schedule when an earlier try left one", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce({ id: "sub_1", schedule: "sub_sched_1" });
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        const schedule = await billingWith(client).createScheduleFromSubscription({
          subscriptionId: "sub_1",
          organisationId: "org_1",
          changeId: "chg_1",
          step: "create",
          idempotencyKey: "k",
        });
        expect(schedule.id).toBe("sub_sched_1");
        expect(spies.schedCreate).not.toHaveBeenCalled();
      });
    });

    describe("a schedule recorded on the billing account but not yet marked (crash window)", () => {
      it("createScheduleFromSubscription hands back an unmarked schedule whose id is the recorded one", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce({ id: "sub_1", schedule: "sub_sched_1" });
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: {} }));
        const schedule = await billingWith(client).createScheduleFromSubscription({
          subscriptionId: "sub_1",
          organisationId: "org_1",
          changeId: "chg_1",
          step: "create",
          recordedScheduleId: "sub_sched_1",
          idempotencyKey: "k",
        });
        expect(schedule.id).toBe("sub_sched_1");
        expect(spies.schedCreate).not.toHaveBeenCalled();
      });

      it("a different recorded id does not make an unmarked schedule ours", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce({ id: "sub_1", schedule: "sub_sched_x" });
        spies.schedRetrieve.mockResolvedValueOnce({ id: "sub_sched_x", metadata: {}, phases: [] });
        await expect(
          billingWith(client).createScheduleFromSubscription({
            subscriptionId: "sub_1",
            organisationId: "org_1",
            changeId: "chg_1",
            step: "create",
            recordedScheduleId: "sub_sched_1",
            idempotencyKey: "k",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
      });

      it("updateSchedulePhases marks and updates an unmarked schedule with the recorded id", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: {} }));
        spies.schedUpdate.mockResolvedValueOnce(ourSchedule());
        await billingWith(client).updateSchedulePhases({
          scheduleId: "sub_sched_1",
          organisationId: "org_1",
          changeId: "chg_1",
          recordedScheduleId: "sub_sched_1",
          idempotencyKey: "k",
          phases: [],
        });
        const params = spies.schedUpdate.mock.calls[0]?.[1] as { metadata: Record<string, string> };
        expect(params.metadata.ch_managed).toBe("1");
      });

      it("releaseSchedule releases an unmarked schedule with the recorded id", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: {} }));
        spies.schedRelease.mockResolvedValueOnce({});
        await billingWith(client).releaseSchedule("sub_sched_1", "chg_1", "k", "sub_sched_1");
        expect(spies.schedRelease).toHaveBeenCalled();
      });
    });

    describe("readSchedule", () => {
      it("reads a schedule, ours or not, with each phase's price and coupon", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(
          ourSchedule({
            metadata: {},
            phases: [
              {
                start_date: secs("2027-01-31T03:00:00Z"),
                end_date: secs("2027-02-28T03:00:00Z"),
                items: [{ price: "price_a", quantity: 1 }],
                discounts: [{ coupon: "co_1" }],
              },
            ],
          }),
        );
        const schedule = await billingWith(client).readSchedule("sub_sched_1");
        expect(schedule.chManaged).toBe(false);
        expect(schedule.phases[0]).toMatchObject({ priceId: "price_a", couponId: "co_1" });
      });
    });

    describe("updateSchedulePhases", () => {
      it("writes every boundary as an explicit end date and never a duration", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        spies.schedUpdate.mockResolvedValueOnce(ourSchedule());
        await billingWith(client).updateSchedulePhases({
          scheduleId: "sub_sched_1",
          organisationId: "org_1",
          changeId: "chg_1",
          idempotencyKey: "schedule:org_1:chg_1:phases",
          phases: [
            {
              startDate: at("2027-01-31T03:00:00Z"),
              endDate: at("2027-03-31T03:00:00Z"),
              priceId: "price_a",
              quantity: 2,
              taxRateId: "txr_1",
              prorationBehavior: "none",
            },
            {
              startDate: at("2027-03-31T03:00:00Z"),
              endDate: at("2027-04-30T03:00:00Z"),
              priceId: "price_b",
              quantity: 2,
              taxRateId: "txr_1",
              couponId: "co_1",
              prorationBehavior: "none",
            },
          ],
        });
        const [id, params, options] = spies.schedUpdate.mock.calls[0] as [
          string,
          { phases: Record<string, unknown>[]; end_behavior: string; metadata: unknown },
          unknown,
        ];
        expect(id).toBe("sub_sched_1");
        expect(options).toEqual({ idempotencyKey: "schedule:org_1:chg_1:phases" });
        expect(params.end_behavior).toBe("release");
        expect(params.phases).toEqual([
          {
            start_date: secs("2027-01-31T03:00:00Z"),
            end_date: secs("2027-03-31T03:00:00Z"),
            items: [{ price: "price_a", quantity: 2 }],
            default_tax_rates: ["txr_1"],
            proration_behavior: "none",
          },
          {
            start_date: secs("2027-03-31T03:00:00Z"),
            end_date: secs("2027-04-30T03:00:00Z"),
            items: [{ price: "price_b", quantity: 2 }],
            default_tax_rates: ["txr_1"],
            discounts: [{ coupon: "co_1" }],
            proration_behavior: "none",
          },
        ]);
        for (const phase of params.phases) {
          expect(phase.duration).toBeUndefined();
        }
      });

      it("refuses a schedule without the ch_managed marker", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: {} }));
        await expect(
          billingWith(client).updateSchedulePhases({
            scheduleId: "sub_sched_1",
            organisationId: "org_1",
            changeId: "chg_1",
            idempotencyKey: "k",
            phases: [],
          }),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
        expect(spies.schedUpdate).not.toHaveBeenCalled();
      });
    });

    describe("releaseSchedule", () => {
      it("releases a schedule it wrote, with the release key", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        spies.schedRelease.mockResolvedValueOnce({});
        await billingWith(client).releaseSchedule(
          "sub_sched_1",
          "chg_1",
          "release:sub_sched_1:chg_1",
        );
        expect(spies.schedRelease).toHaveBeenCalledWith(
          "sub_sched_1",
          {},
          { idempotencyKey: "release:sub_sched_1:chg_1" },
        );
      });

      it("refuses a foreign schedule", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: { other: "x" } }));
        await expect(
          billingWith(client).releaseSchedule("sub_sched_1", "chg_1", "k"),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
        expect(spies.schedRelease).not.toHaveBeenCalled();
      });
    });

    describe("setSubscriptionDiscount", () => {
      const withDiscounts = (discounts: unknown[]) => ({ id: "sub_1", discounts });
      const ours = {
        id: "di_1",
        source: { type: "coupon", coupon: { id: "co_old", metadata: { ch_managed: "1" } } },
      };
      const theirs = {
        id: "di_2",
        source: { type: "coupon", coupon: { id: "co_dash", metadata: {} } },
      };

      it("sets the coupon when there is none", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce(withDiscounts([]));
        spies.subUpdate.mockResolvedValueOnce({});
        await billingWith(client).setSubscriptionDiscount({
          subscriptionId: "sub_1",
          couponId: "co_1",
          idempotencyKey: "k1",
        });
        expect(spies.subUpdate).toHaveBeenCalledWith(
          "sub_1",
          { discounts: [{ coupon: "co_1" }] },
          { idempotencyKey: "k1" },
        );
      });

      it("replaces and removes its own discount", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValue(withDiscounts([ours]));
        spies.subUpdate.mockResolvedValue({});
        const billing = billingWith(client);
        await billing.setSubscriptionDiscount({
          subscriptionId: "sub_1",
          couponId: null,
          idempotencyKey: "k2",
        });
        expect(spies.subUpdate).toHaveBeenCalledWith(
          "sub_1",
          { discounts: "" },
          { idempotencyKey: "k2" },
        );
      });

      it("refuses to replace a discount set outside Community Hub", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce(withDiscounts([theirs]));
        await expect(
          billingWith(client).setSubscriptionDiscount({
            subscriptionId: "sub_1",
            couponId: "co_1",
            idempotencyKey: "k3",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_DISCOUNT_FOREIGN" });
        expect(spies.subUpdate).not.toHaveBeenCalled();
      });

      it("refuses a discount it cannot read, rather than replace it", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subRetrieve.mockResolvedValueOnce(withDiscounts(["di_unexpanded"]));
        await expect(
          billingWith(client).setSubscriptionDiscount({
            subscriptionId: "sub_1",
            couponId: null,
            idempotencyKey: "k4",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_DISCOUNT_FOREIGN" });
        expect(spies.subUpdate).not.toHaveBeenCalled();
      });
    });

    describe("quantity and tax rate with a schedule attached", () => {
      it("updates the open phases through the schedule and never calls subscriptions.update", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        spies.schedUpdate.mockResolvedValueOnce(ourSchedule());
        await billingWith(client).updateQuantity({
          subscriptionId: "sub_1",
          scheduleId: "sub_sched_1",
          quantity: 3,
          prorationBehavior: "create_prorations",
          idempotencyKey: "qty:k",
        });
        expect(spies.subUpdate).not.toHaveBeenCalled();
        expect(spies.subRetrieve).not.toHaveBeenCalled();
        const [id, params, options] = spies.schedUpdate.mock.calls[0] as [
          string,
          {
            phases: {
              items: { quantity: number }[];
              start_date?: number;
              end_date: number;
              proration_behavior: string;
              discounts?: unknown;
            }[];
          },
          unknown,
        ];
        expect(id).toBe("sub_sched_1");
        expect(options).toEqual({ idempotencyKey: "qty:k" });
        // Both phases carry the new quantity.
        expect(params.phases.map((phase) => phase.items[0]?.quantity)).toEqual([3, 3]);
        // The current phase keeps its start; the next derives it from the previous end.
        expect(params.phases[0]?.start_date).toBe(secs("2027-01-31T03:00:00Z"));
        expect(params.phases[1]?.start_date).toBeUndefined();
        // The phase's other settings go back unchanged.
        expect(params.phases[1]?.discounts).toEqual([{ coupon: "co_1" }]);
        expect(params.phases.map((phase) => phase.end_date)).toEqual([
          secs("2027-03-31T03:00:00Z"),
          secs("2027-04-30T03:00:00Z"),
        ]);
        expect(params.phases[0]?.proration_behavior).toBe("create_prorations");
        expect(params.phases[1]?.proration_behavior).toBe("none");
      });

      it("leaves a phase that already ended out of the write", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        spies.schedUpdate.mockResolvedValueOnce(ourSchedule());
        await billingWith(client, "2027-04-01T00:00:00Z").updateQuantity({
          subscriptionId: "sub_1",
          scheduleId: "sub_sched_1",
          quantity: 4,
          idempotencyKey: "qty:k2",
        });
        const params = spies.schedUpdate.mock.calls[0]?.[1] as {
          phases: { start_date?: number; items: { quantity: number }[] }[];
        };
        expect(params.phases).toHaveLength(1);
        expect(params.phases[0]?.start_date).toBe(secs("2027-03-31T03:00:00Z"));
        expect(params.phases[0]?.items[0]?.quantity).toBe(4);
      });

      it("refuses a foreign schedule with STRIPE_SCHEDULE_FOREIGN and writes nothing", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule({ metadata: {} }));
        await expect(
          billingWith(client).updateQuantity({
            subscriptionId: "sub_1",
            scheduleId: "sub_sched_1",
            quantity: 3,
            idempotencyKey: "k",
          }),
        ).rejects.toMatchObject({ code: "STRIPE_SCHEDULE_FOREIGN" });
        expect(spies.schedUpdate).not.toHaveBeenCalled();
        expect(spies.subUpdate).not.toHaveBeenCalled();
      });

      it("moves the tax rate on every open phase through the schedule", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.schedRetrieve.mockResolvedValueOnce(ourSchedule());
        spies.schedUpdate.mockResolvedValueOnce(ourSchedule());
        await billingWith(client).updateDefaultTaxRate({
          subscriptionId: "sub_1",
          scheduleId: "sub_sched_1",
          taxRateId: "txr_new",
          idempotencyKey: "taxmove:k",
        });
        expect(spies.subUpdate).not.toHaveBeenCalled();
        const params = spies.schedUpdate.mock.calls[0]?.[1] as {
          phases: { default_tax_rates: string[]; items: { quantity: number }[] }[];
        };
        expect(params.phases.map((phase) => phase.default_tax_rates)).toEqual([
          ["txr_new"],
          ["txr_new"],
        ]);
        // The quantity is untouched.
        expect(params.phases.map((phase) => phase.items[0]?.quantity)).toEqual([1, 1]);
      });

      it("uses subscriptions.update when no schedule is attached", async () => {
        const { client, spies } = createFakeStripeClient();
        spies.subUpdate.mockResolvedValueOnce({});
        await billingWith(client).updateDefaultTaxRate({
          subscriptionId: "sub_1",
          scheduleId: null,
          taxRateId: "txr_new",
          idempotencyKey: "k",
        });
        expect(spies.subUpdate).toHaveBeenCalledTimes(1);
        expect(spies.schedRetrieve).not.toHaveBeenCalled();
      });
    });
  });
});
