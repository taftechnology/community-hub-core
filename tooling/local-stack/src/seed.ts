import {
  SEED_CATALOGUE_ITEMS,
  TEST_MODE_PLACEHOLDER_AMOUNTS_CENTS,
} from "@community-hub/api/local-seams";
import { currentSettings, insertSettings, type StripeBilling } from "@community-hub/billing";
import { newId, type createPlatformSql } from "@community-hub/db";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";

type PlatformSql = ReturnType<typeof createPlatformSql>;

const SETUP_FEE_KEY = "setup_fee";
// A placeholder in AUD cents, like the plan amounts.
const SETUP_FEE_PLACEHOLDER_CENTS = 150_000;

/** The plan every rehearsal organisation is put on. The runbook's staging plan, entitlement for entitlement. */
export const STARTER_PLAN = {
  key: "starter",
  lookupKey: "starter_monthly",
  trialEligible: true,
  entitlements: [
    "module.engagement",
    "module.forms",
    "module.content",
    "module.giving",
    "module.records",
    "module.volunteers",
    "module.membership",
    "module.commerce",
    "people.directory",
    "people.households",
    "groups.basic",
    "communications.email",
    "giving.one_off",
    "mobile.listing",
    "communications.push",
  ],
} as const;

/** The second plan, so there is something to tag Prices for. Same entitlements as Starter. */
export const GROWTH_PLAN = {
  key: "growth",
  lookupKey: "growth_monthly",
  trialEligible: false,
} as const;

/**
 * Puts a rehearsal database in the state `billing-admin settings`, `plan` and `seed-test-catalogue`
 * leave a staging one in. It calls the same functions those commands call, in their order (the tax
 * rate is made before the settings row that names it), against the platform role and the fake
 * Stripe's in-memory catalogue. Safe to run again: settings are appended, as the command appends.
 */
export async function seedBilling(platform: PlatformSql, stripe: StripeBilling): Promise<void> {
  const rowId = newId();
  const taxRate = await stripe.createTaxRate({
    percentage: 10,
    inclusive: true,
    country: "AU",
    displayName: "GST",
    idempotencyKey: `taxrate:${rowId}`,
  });
  await insertSettings(platform, {
    id: rowId,
    gstRateBps: 1000,
    pricesIncludeGst: true,
    // The fake settles a payment at once, so a trial would only delay the state the journeys wait for.
    trialDays: 0,
    graceDays: 7,
    stripeTaxRateId: taxRate.id,
    note: "local rehearsal settings",
  });

  await upsertPlan(platform, {
    key: STARTER_PLAN.key,
    entitlements: STARTER_PLAN.entitlements.map((key) => ({ key, limit: null })),
  });
  await setPlanBilling(platform, STARTER_PLAN.key, {
    stripeLookupKey: STARTER_PLAN.lookupKey,
    trialEligible: STARTER_PLAN.trialEligible,
  });

  // Growth, with Starter's entitlements, so the ops console can tag Prices for a plan that is not
  // the one every rehearsal organisation is on. Not trial-eligible; the fake settles a payment at once.
  await upsertPlan(platform, {
    key: GROWTH_PLAN.key,
    entitlements: STARTER_PLAN.entitlements.map((key) => ({ key, limit: null })),
  });
  await setPlanBilling(platform, GROWTH_PLAN.key, {
    stripeLookupKey: GROWTH_PLAN.lookupKey,
    trialEligible: GROWTH_PLAN.trialEligible,
  });

  const settings = await currentSettings(platform);
  const taxBehavior = settings?.pricesIncludeGst === false ? "exclusive" : "inclusive";
  for (const item of SEED_CATALOGUE_ITEMS) {
    const product = await stripe.ensureProduct({
      name: item.name,
      lookupKey: item.key,
      idempotencyKey: `seed:product:${item.key}`,
    });
    await stripe.ensurePrice({
      productId: product.id,
      lookupKey: item.key,
      currency: "aud",
      unitAmount: TEST_MODE_PLACEHOLDER_AMOUNTS_CENTS[item.key]!,
      interval: "month",
      taxBehavior,
      idempotencyKey: `seed:price:${item.key}`,
    });
  }

  // Checkout charges a one-time setup fee Price found by lookup key and tagged `setup_fee`, and
  // refuses to sign anyone up without it. The amount is a placeholder, as the plan amounts are.
  if ((await stripe.findPriceByLookupKey(SETUP_FEE_KEY)) === null) {
    const feeProduct = await stripe.createPlatformProduct({
      priceKey: SETUP_FEE_KEY,
      name: "Setup fee",
      idempotencyKey: `seed:product:${SETUP_FEE_KEY}`,
    });
    await stripe.createPlatformPrice({
      productId: feeProduct.id,
      amountMinor: SETUP_FEE_PLACEHOLDER_CENTS,
      recurring: false,
      taxBehavior,
      lookupKey: SETUP_FEE_KEY,
      planKeyTag: SETUP_FEE_KEY,
      idempotencyKey: `seed:price:${SETUP_FEE_KEY}`,
    });
  }
}
