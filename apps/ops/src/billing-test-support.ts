import type { StubRoutes } from "./test-support.js";

// Synthetic fixtures shared by the plans-and-prices, GST and organisation billing tests.

export const TICKET = "BILL-1234";

export const BILLING_PATHS = {
  options: "/v1/ops/billing/options",
  list: "/v1/ops/billing/prices/list",
  tag: "/v1/ops/billing/prices/tag",
  create: "/v1/ops/billing/prices/create",
  change: "/v1/ops/billing/prices/change",
  sync: "/v1/ops/billing/prices/sync",
  record: "/v1/ops/billing/prices/sync/record",
  settingsGet: "/v1/ops/billing/settings/get",
  settingsChange: "/v1/ops/billing/settings/change",
  orgGet: "/v1/ops/billing/organisations/get",
  applyTax: "/v1/ops/billing/organisations/apply-tax-rate",
  setupPaid: "/v1/ops/billing/organisations/setup-fee-paid",
  specialSet: "/v1/ops/billing/organisations/special-price/set",
  specialCancel: "/v1/ops/billing/organisations/special-price/cancel",
  specialEnd: "/v1/ops/billing/organisations/special-price/end",
  setupFee: "/v1/ops/billing/organisations/setup-fee/override",
  modeSet: "/v1/ops/billing/organisations/mode/set",
  moveStart: "/v1/ops/billing/organisations/price-move/start",
  moveCancel: "/v1/ops/billing/organisations/price-move/cancel",
  movesPreview: "/v1/ops/billing/price-moves/preview",
  movesRun: "/v1/ops/billing/price-moves/run",
  movesCancelRun: "/v1/ops/billing/price-moves/cancel-run",
  movesRuns: "/v1/ops/billing/price-moves/runs/list",
} as const;

export const sampleOptions = {
  challenge: "dGVzdC1jaGFsbGVuZ2U",
  rpId: "ops.example.test",
  userVerification: "required",
};

export const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
export const supportMe = { status: 200, body: { roles: ["platform_support"] } };
export const securityMe = { status: 200, body: { roles: ["platform_security"] } };

export const directory = {
  "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
};

// What the billing route answers for an organisation with no billing record.
export const noBillingRecord = {
  status: 200,
  body: {
    organisationId: "00000000-0000-4000-8000-0000000000a1",
    state: "invoiced",
    mode: "invoiced",
    planKey: null,
    quantity: null,
    stripePriceId: null,
    priceAmountMinor: null,
    taxRateCurrent: false,
    setupFeePaidAt: null,
    currentPeriodEnd: null,
    specialPricing: null,
    setupFeeOverride: { amountMinor: null, reason: null },
    priceMove: null,
    listPriceMinor: null,
    onCurrentPrice: false,
    setupFeePriceMinor: null,
    hasBillingRecord: false,
    planChoices: [],
  },
};

export const STARTER_PRICE_ID = "price_starter_a1";
export const GROWTH_PRICE_ID = "price_growth_b2";
export const SETUP_PRICE_ID = "price_setup_c3";

export const OPERATOR_USER_ID = "99999999-9999-4999-8999-999999999999";

function latest(
  stripePriceId: string,
  amountMinor: number,
  reason = "tagged",
  createdAt = "2026-12-06T01:00:00.000Z",
) {
  return {
    stripePriceId,
    amountMinor,
    currency: "AUD",
    reason,
    createdAt,
  };
}

// A history row as the list answers it: the price row plus the operator's opaque ID.
function entry(
  stripePriceId: string,
  amountMinor: number,
  reason: string,
  createdAt = "2026-12-06T01:00:00.000Z",
) {
  return {
    ...latest(stripePriceId, amountMinor, reason, createdAt),
    operatorUserId: OPERATOR_USER_ID,
  };
}

export const priceList = {
  prices: [
    {
      priceKey: "starter",
      lookupKey: "ch_plan_starter",
      latest: latest(STARTER_PRICE_ID, 20_000, "changed"),
      // Newest first, the first being `latest`.
      history: [
        entry(STARTER_PRICE_ID, 20_000, "changed"),
        entry("price_starter_old", 18_000, "synced", "2026-11-20T00:00:00.000Z"),
        entry("price_starter_first", 15_000, "tagged", "2026-11-01T00:00:00.000Z"),
      ],
      olderPriceCount: 2,
      unknownPriceCount: 1,
    },
    {
      priceKey: "growth",
      lookupKey: "ch_plan_growth",
      latest: latest(GROWTH_PRICE_ID, 50_000),
      history: [entry(GROWTH_PRICE_ID, 50_000, "tagged")],
      olderPriceCount: 0,
      unknownPriceCount: 0,
    },
    {
      priceKey: "setup_fee",
      lookupKey: "setup_fee",
      latest: latest(SETUP_PRICE_ID, 150_000),
      history: [entry(SETUP_PRICE_ID, 150_000, "created")],
      olderPriceCount: 0,
      unknownPriceCount: 0,
    },
  ],
};

export const untaggedList = {
  prices: priceList.prices.map((row) => ({
    ...row,
    latest: null,
    history: [],
    olderPriceCount: 0,
    unknownPriceCount: 0,
  })),
};

export const settingsExclusive = {
  settings: {
    gstRateBps: 1000,
    pricesIncludeGst: false,
    trialDays: 30,
    graceDays: 14,
    createdAt: "2026-12-06T02:00:00.000Z",
  },
};

export function pricesRoutes(
  me: StubRoutes[string],
  list: StubRoutes[string] = { status: 200, body: priceList },
  settings: StubRoutes[string] = { status: 200, body: settingsExclusive },
  extra: StubRoutes = {},
): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    [`POST ${BILLING_PATHS.list}`]: list,
    [`POST ${BILLING_PATHS.settingsGet}`]: settings,
    [`POST ${BILLING_PATHS.options}`]: { status: 200, body: sampleOptions },
    [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [] } },
    ...directory,
    ...extra,
  };
}
