import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  text,
  timestamp,
  unique,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

export function billingTables(platform: PgSchema, refs: { organisationId: PgColumn }) {
  const billingAccounts = platform.table(
    "billing_accounts",
    {
      organisationId: uuid("organisation_id").primaryKey(),
      mode: text("mode").notNull(),
      stripeCustomerId: text("stripe_customer_id"),
      stripeSubscriptionId: text("stripe_subscription_id"),
      stripeStatus: text("stripe_status"),
      planLookupKey: text("plan_lookup_key"),
      quantity: integer("quantity"),
      currentPeriodEnd: timestamp("current_period_end", {
        withTimezone: true,
        mode: "date",
      }),
      trialEnd: timestamp("trial_end", {
        withTimezone: true,
        mode: "date",
      }),
      trialUsedAt: timestamp("trial_used_at", {
        withTimezone: true,
        mode: "date",
      }),
      unpaidSince: timestamp("unpaid_since", {
        withTimezone: true,
        mode: "date",
      }),
      graceUntil: timestamp("grace_until", {
        withTimezone: true,
        mode: "date",
      }),
      taxRateId: text("tax_rate_id"),
      syncedAt: timestamp("synced_at", {
        withTimezone: true,
        mode: "date",
      }),
      // The Price of the subscription as last applied. An ID, not personal data.
      stripePriceId: text("stripe_price_id"),
      setupFeePaidAt: timestamp("setup_fee_paid_at", {
        withTimezone: true,
        mode: "date",
      }),
      checkoutSessionId: text("checkout_session_id"),
      checkoutSessionExpiresAt: timestamp("checkout_session_expires_at", {
        withTimezone: true,
        mode: "date",
      }),
    },
    (t) => [
      foreignKey({
        columns: [t.organisationId],
        foreignColumns: [refs.organisationId],
        name: "billing_accounts_organisation_fk",
      }).onDelete("restrict"),
      unique("billing_accounts_stripe_customer_id_unique").on(t.stripeCustomerId),
      unique("billing_accounts_stripe_subscription_id_unique").on(t.stripeSubscriptionId),
      check("billing_accounts_mode", sql`${t.mode} in ('self_serve', 'invoiced')`),
      check(
        "billing_accounts_checkout_session_pair",
        sql`(${t.checkoutSessionId} is null) = (${t.checkoutSessionExpiresAt} is null)`,
      ),
    ],
  );

  const billingSettings = platform.table(
    "billing_settings",
    {
      id: uuid("id").primaryKey(),
      gstRateBps: integer("gst_rate_bps").notNull(),
      pricesIncludeGst: boolean("prices_include_gst").notNull(),
      trialDays: integer("trial_days").notNull(),
      graceDays: integer("grace_days").notNull(),
      stripeTaxRateId: text("stripe_tax_rate_id"),
      note: text("note").notNull(),
      createdAt: timestamp("created_at", {
        withTimezone: true,
        mode: "date",
      }).notNull(),
    },
    (t) => [
      check("billing_settings_gst_rate_bps", sql`${t.gstRateBps} >= 0 and ${t.gstRateBps} <= 5000`),
      check("billing_settings_trial_days", sql`${t.trialDays} >= 0 and ${t.trialDays} <= 90`),
      check("billing_settings_grace_days", sql`${t.graceDays} >= 0 and ${t.graceDays} <= 30`),
      check("billing_settings_note", sql`char_length(${t.note}) <= 200 and ${t.note} ~ '^[ -~]+$'`),
    ],
  );

  const billingStripeEvents = platform.table(
    "billing_stripe_events",
    {
      eventId: text("event_id").primaryKey(),
      type: text("type").notNull(),
      outcome: text("outcome").notNull(),
      receivedAt: timestamp("received_at", {
        withTimezone: true,
        mode: "date",
      }).notNull(),
      processedAt: timestamp("processed_at", {
        withTimezone: true,
        mode: "date",
      }),
    },
    (t) => [
      check(
        "billing_stripe_events_outcome",
        sql`${t.outcome} in ('received', 'processed', 'ignored')`,
      ),
    ],
  );

  // Append-only: UPDATE, DELETE and TRUNCATE are revoked from the platform role (migration).
  const planPrices = platform.table(
    "plan_prices",
    {
      id: uuid("id").primaryKey(),
      priceKey: text("price_key").notNull(),
      amountMinor: integer("amount_minor").notNull(),
      currency: text("currency").notNull(),
      stripePriceId: text("stripe_price_id").notNull(),
      previousStripePriceId: text("previous_stripe_price_id"),
      reason: text("reason").notNull(),
      // No foreign key: the operator is an identity row.
      operatorUserId: uuid("operator_user_id").notNull(),
      createdAt: timestamp("created_at", {
        withTimezone: true,
        mode: "date",
      }).notNull(),
    },
    (t) => [
      check("plan_prices_price_key", sql`${t.priceKey} in ('starter', 'growth', 'setup_fee')`),
      check(
        "plan_prices_amount_minor",
        sql`${t.amountMinor} >= 1 and ${t.amountMinor} <= 10000000`,
      ),
      check("plan_prices_currency", sql`${t.currency} = 'AUD'`),
      check("plan_prices_reason", sql`${t.reason} in ('tagged', 'created', 'changed', 'synced')`),
      index("plan_prices_key_created_idx").on(t.priceKey, t.createdAt.desc(), t.id.desc()),
    ],
  );

  // Insert only: UPDATE, DELETE and TRUNCATE are revoked from the platform role (migration).
  const stripeProducts = platform.table(
    "stripe_products",
    {
      priceKey: text("price_key").primaryKey(),
      stripeProductId: text("stripe_product_id").notNull(),
      createdAt: timestamp("created_at", {
        withTimezone: true,
        mode: "date",
      }).notNull(),
    },
    (t) => [
      check("stripe_products_price_key", sql`${t.priceKey} in ('starter', 'growth', 'setup_fee')`),
    ],
  );

  return {
    billingAccounts,
    billingSettings,
    billingStripeEvents,
    planPrices,
    stripeProducts,
    plan_prices: planPrices,
    stripe_products: stripeProducts,
    billing_accounts: billingAccounts,
    billing_settings: billingSettings,
    billing_stripe_events: billingStripeEvents,
  };
}
