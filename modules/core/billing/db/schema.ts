import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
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
      // The setup fee for this organisation: 0 waives it, above 0 reduces it, null is the list fee.
      setupFeeOverrideMinor: integer("setup_fee_override_minor"),
      setupFeeOverrideReason: text("setup_fee_override_reason"),
      // The schedule Community Hub created and that is still attached (ADR 0036). An ID.
      stripeScheduleId: text("stripe_schedule_id"),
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
      check(
        "billing_accounts_setup_fee_override",
        sql`(${t.setupFeeOverrideMinor} is null) = (${t.setupFeeOverrideReason} is null) and (${t.setupFeeOverrideMinor} is null or ${t.setupFeeOverrideMinor} >= 0) and (${t.setupFeeOverrideReason} is null or ${t.setupFeeOverrideReason} in ('partner', 'hardship', 'promotion', 'migration', 'other'))`,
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

  // Special pricing for one organisation (spec "ops-special-pricing"). Platform table: no org_id.
  const specialPrices = platform.table(
    "special_prices",
    {
      id: uuid("id").primaryKey(),
      organisationId: uuid("organisation_id").notNull(),
      kind: text("kind").notNull(),
      percentOff: integer("percent_off"),
      // The amount off each monthly bill, or the custom price per community, in AUD cents.
      amountMinor: integer("amount_minor"),
      planKey: text("plan_key").notNull(),
      duration: text("duration").notNull(),
      durationMonths: integer("duration_months"),
      starts: text("starts").notNull(),
      startsOn: date("starts_on", { mode: "string" }),
      reason: text("reason").notNull(),
      // On the client's invoice, so public to the client.
      invoiceLabel: varchar("invoice_label", { length: 40 }).notNull(),
      state: text("state").notNull(),
      failureCode: text("failure_code"),
      endsOn: date("ends_on", { mode: "string" }),
      // When the special price starts to apply and when it returns to the list price: the start and end
      // of its schedule phase (or its coupon's first invoice and last period). The states are derived from
      // these and from what Stripe reports.
      startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }),
      endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }),
      setNoticeSentAt: timestamp("set_notice_sent_at", { withTimezone: true, mode: "date" }),
      setNoticeRecipients: integer("set_notice_recipients"),
      endNoticeSentAt: timestamp("end_notice_sent_at", { withTimezone: true, mode: "date" }),
      endNoticeRecipients: integer("end_notice_recipients"),
      // The claim on sending the ending notice: only the caller that sets it sends, and it goes stale
      // after ten minutes.
      endSendClaimedAt: timestamp("end_send_claimed_at", { withTimezone: true, mode: "date" }),
      stripeCouponId: text("stripe_coupon_id"),
      stripePriceId: text("stripe_price_id"),
      stripeScheduleId: text("stripe_schedule_id"),
      // No foreign key: the operator is an identity row.
      createdBy: uuid("created_by").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
      cancelledBy: uuid("cancelled_by"),
      cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
      foreignKey({
        columns: [t.organisationId],
        foreignColumns: [refs.organisationId],
        name: "special_prices_organisation_fk",
      }).onDelete("restrict"),
      check("special_prices_kind", sql`${t.kind} in ('percent_off', 'amount_off', 'custom_price')`),
      check("special_prices_plan_key", sql`${t.planKey} in ('starter', 'growth')`),
      check("special_prices_duration", sql`${t.duration} in ('once', 'months', 'forever')`),
      check("special_prices_starts", sql`${t.starts} in ('next_invoice', 'on_date')`),
      check(
        "special_prices_state",
        sql`${t.state} in ('waiting', 'scheduled', 'active', 'ending', 'ended', 'cancelled', 'failed')`,
      ),
      check(
        "special_prices_reason",
        sql`${t.reason} in ('partner', 'hardship', 'promotion', 'migration', 'other')`,
      ),
      // S11: the name on the client's invoices.
      check("special_prices_invoice_label", sql`${t.invoiceLabel} ~ '^[A-Za-z0-9 ]{1,40}$'`),
      check(
        "special_prices_value",
        sql`(${t.kind} = 'percent_off') = (${t.percentOff} is not null) and (${t.kind} = 'percent_off') = (${t.amountMinor} is null) and (${t.percentOff} is null or (${t.percentOff} >= 1 and ${t.percentOff} <= 100)) and (${t.amountMinor} is null or ${t.amountMinor} > 0)`,
      ),
      check(
        "special_prices_duration_months",
        sql`(${t.duration} = 'months') = (${t.durationMonths} is not null) and (${t.durationMonths} is null or (${t.durationMonths} >= 2 and ${t.durationMonths} <= 36))`,
      ),
      check(
        "special_prices_starts_on",
        sql`(${t.starts} = 'on_date') = (${t.startsOn} is not null)`,
      ),
      // S3: exactly 100% off is allowed for at most 12 months.
      check(
        "special_prices_full_discount",
        sql`not (${t.kind} = 'percent_off' and ${t.percentOff} = 100) or (${t.duration} in ('once', 'months') and coalesce(${t.durationMonths}, 1) <= 12)`,
      ),
      check(
        "special_prices_notice_pairs",
        sql`(${t.setNoticeSentAt} is null) = (${t.setNoticeRecipients} is null) and (${t.endNoticeSentAt} is null) = (${t.endNoticeRecipients} is null)`,
      ),
      // One open special price per organisation. The cross-table rule is the billing_accounts row lock.
      uniqueIndex("special_prices_open_unique")
        .on(t.organisationId)
        .where(sql`${t.state} in ('waiting', 'scheduled', 'active', 'ending')`),
      index("special_prices_organisation_idx").on(t.organisationId, t.createdAt.desc()),
    ],
  );

  const priceMoveRuns = platform.table(
    "price_move_runs",
    {
      id: uuid("id").primaryKey(),
      planKey: text("plan_key").notNull(),
      toStripePriceId: text("to_stripe_price_id").notNull(),
      ticketReference: text("ticket_reference").notNull(),
      createdBy: uuid("created_by").notNull(),
      // Who may continue the run now: the starter, or whoever resumed it last.
      drivenBy: uuid("driven_by").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
      finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
      check("price_move_runs_plan_key", sql`${t.planKey} in ('starter', 'growth')`),
      check("price_move_runs_ticket", sql`${t.ticketReference} ~ '^[A-Za-z0-9-]{3,32}$'`),
    ],
  );

  // One move of one organisation to a plan's current Price (spec "Price moves").
  const priceMoves = platform.table(
    "price_moves",
    {
      id: uuid("id").primaryKey(),
      organisationId: uuid("organisation_id").notNull(),
      runId: uuid("run_id"),
      planKey: text("plan_key").notNull(),
      fromStripePriceId: text("from_stripe_price_id").notNull(),
      toStripePriceId: text("to_stripe_price_id").notNull(),
      fromAmountMinor: integer("from_amount_minor").notNull(),
      toAmountMinor: integer("to_amount_minor").notNull(),
      quantity: integer("quantity").notNull(),
      state: text("state").notNull(),
      sendClaimedAt: timestamp("send_claimed_at", { withTimezone: true, mode: "date" }),
      failureCode: text("failure_code"),
      noticeSentAt: timestamp("notice_sent_at", { withTimezone: true, mode: "date" }),
      noticeRecipients: integer("notice_recipients"),
      startsOn: date("starts_on", { mode: "string" }),
      stripeScheduleId: text("stripe_schedule_id"),
      createdBy: uuid("created_by").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
      cancelledBy: uuid("cancelled_by"),
      cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
      foreignKey({
        columns: [t.organisationId],
        foreignColumns: [refs.organisationId],
        name: "price_moves_organisation_fk",
      }).onDelete("restrict"),
      foreignKey({
        columns: [t.runId],
        foreignColumns: [priceMoveRuns.id],
        name: "price_moves_run_fk",
      }).onDelete("restrict"),
      check("price_moves_plan_key", sql`${t.planKey} in ('starter', 'growth')`),
      check(
        "price_moves_state",
        sql`${t.state} in ('queued', 'noticing', 'noticed', 'scheduled', 'applied', 'cancelled', 'failed')`,
      ),
      check(
        "price_moves_amounts",
        sql`${t.fromAmountMinor} > 0 and ${t.toAmountMinor} > 0 and ${t.quantity} >= 1`,
      ),
      check(
        "price_moves_notice_pair",
        sql`(${t.noticeSentAt} is null) = (${t.noticeRecipients} is null)`,
      ),
      // S4: the start is at least 30 days after the notice, counted in Sydney days.
      check(
        "price_moves_notice_days",
        sql`${t.startsOn} is null or ${t.noticeSentAt} is null or ${t.startsOn} >= ((${t.noticeSentAt} at time zone 'Australia/Sydney')::date + 30)`,
      ),
      // S9: a rerun never notices an organisation twice for the same Price.
      unique("price_moves_organisation_target_unique").on(t.organisationId, t.toStripePriceId),
      uniqueIndex("price_moves_open_unique")
        .on(t.organisationId)
        .where(sql`${t.state} in ('queued', 'noticing', 'noticed', 'scheduled')`),
      index("price_moves_run_idx").on(t.runId),
    ],
  );

  return {
    billingAccounts,
    billingSettings,
    billingStripeEvents,
    planPrices,
    stripeProducts,
    specialPrices,
    priceMoves,
    priceMoveRuns,
    special_prices: specialPrices,
    price_moves: priceMoves,
    price_move_runs: priceMoveRuns,
    plan_prices: planPrices,
    stripe_products: stripeProducts,
    billing_accounts: billingAccounts,
    billing_settings: billingSettings,
    billing_stripe_events: billingStripeEvents,
  };
}
