import { currentSettings, insertSettings, type StripeBilling } from "@community-hub/billing";
import { newId, type createPlatformSql } from "@community-hub/db";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";

type PlatformSql = ReturnType<typeof createPlatformSql>;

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
    "people.directory",
    "people.households",
    "groups.basic",
    "communications.email",
    "giving.one_off",
  ],
} as const;

/** The seven lookup keys `billing-admin seed-test-catalogue` makes, with its placeholder test-mode amounts in cents. */
export const CATALOGUE = [
  { key: "starter_monthly", name: "Starter", cents: 1000 },
  { key: "growth_monthly", name: "Growth", cents: 2000 },
  { key: "ecommerce_monthly", name: "Ecommerce", cents: 500 },
  { key: "website_monthly", name: "Website", cents: 500 },
  { key: "mobile_monthly", name: "Mobile", cents: 500 },
  { key: "branded_monthly", name: "Branded", cents: 500 },
  { key: "sms_pack_monthly", name: "SMS Pack", cents: 500 },
] as const;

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

  const settings = await currentSettings(platform);
  const taxBehavior = settings?.pricesIncludeGst === false ? "exclusive" : "inclusive";
  for (const item of CATALOGUE) {
    const product = await stripe.ensureProduct({
      name: item.name,
      lookupKey: item.key,
      idempotencyKey: `seed:product:${item.key}`,
    });
    await stripe.ensurePrice({
      productId: product.id,
      lookupKey: item.key,
      currency: "aud",
      unitAmount: item.cents,
      interval: "month",
      taxBehavior,
      idempotencyKey: `seed:price:${item.key}`,
    });
  }
}
