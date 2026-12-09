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

export const STARTER_PRICE_ID = "price_starter_a1";
export const GROWTH_PRICE_ID = "price_growth_b2";
export const SETUP_PRICE_ID = "price_setup_c3";

function latest(stripePriceId: string, amountMinor: number, reason = "tagged") {
  return {
    stripePriceId,
    amountMinor,
    currency: "AUD",
    reason,
    createdAt: "2026-12-06T01:00:00.000Z",
  };
}

export const priceList = {
  prices: [
    {
      priceKey: "starter",
      lookupKey: "ch_plan_starter",
      latest: latest(STARTER_PRICE_ID, 20_000),
      olderPriceCount: 2,
      unknownPriceCount: 1,
    },
    {
      priceKey: "growth",
      lookupKey: "ch_plan_growth",
      latest: latest(GROWTH_PRICE_ID, 50_000),
      olderPriceCount: 0,
      unknownPriceCount: 0,
    },
    {
      priceKey: "setup_fee",
      lookupKey: "setup_fee",
      latest: latest(SETUP_PRICE_ID, 150_000),
      olderPriceCount: 0,
      unknownPriceCount: 0,
    },
  ],
};

export const untaggedList = {
  prices: priceList.prices.map((row) => ({
    ...row,
    latest: null,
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
    ...directory,
    ...extra,
  };
}
