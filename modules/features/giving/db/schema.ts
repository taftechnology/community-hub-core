// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as an argument instead.
import type { blindIndexColumn, encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export interface GivingSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
  readonly encryptedColumn: typeof encryptedColumn;
  readonly blindIndexColumn: typeof blindIndexColumn;
}

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

// All amounts are integer cents in AUD. A gift is A$1 to A$100,000 (100 to 10000000 cents); a
// campaign goal is up to A$10,000,000 (1000000000 cents) (spec "Campaigns", "Checkout"), so every
// amount fits an int4. The bounds are written into each check as literals.

export function givingTables(app: PgSchema, refs: GivingSchemaRefs) {
  const givingCampaigns = app
    .table(
      "giving_campaigns",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        title: text("title").notNull(),
        description: text("description").notNull(),
        slug: text("slug").notNull(),
        status: text("status").notNull(),
        goalCents: integer("goal_cents"),
        startDate: date("start_date", { mode: "string" }),
        endDate: date("end_date", { mode: "string" }),
        presetAmountsCents: integer("preset_amounts_cents")
          .array()
          .notNull()
          .default(sql`'{}'::integer[]`),
        allowRecurring: boolean("allow_recurring").notNull().default(false),
        showGoal: boolean("show_goal").notNull().default(false),
        showRaised: boolean("show_raised").notNull().default(false),
        // name, description and icon file id for each split, at most eight.
        splits: jsonb("splits")
          .notNull()
          .default(sql`'[]'::jsonb`),
        // The identity user ID, kept as is. No foreign key, as bulletins.author_user_id.
        authorUserId: uuid("author_user_id").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        deletedAt: tz("deleted_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a row in another table reference its campaign together with the community.
        unique("giving_campaigns_community_id_unique").on(t.orgId, t.communityId, t.id),
        // A deleted campaign frees its slug (spec "Delete").
        uniqueIndex("giving_campaigns_slug_unique")
          .on(t.orgId, t.communityId, t.slug)
          .where(sql`${t.deletedAt} is null`),
        index("giving_campaigns_list_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc().nullsFirst(),
          t.id,
        ),
        check("giving_campaigns_title_len", sql`char_length(${t.title}) between 1 and 120`),
        // The title is sent to Stripe as a line description and must carry no personal data.
        check(
          "giving_campaigns_title_no_personal_data",
          sql`${t.title} !~ '@' and ${t.title} !~ '://' and ${t.title} !~ '[0-9]{7}'`,
        ),
        check(
          "giving_campaigns_description_len",
          sql`char_length(${t.description}) between 1 and 10000`,
        ),
        check(
          "giving_campaigns_slug_format",
          sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(${t.slug}) <= 120`,
        ),
        check("giving_campaigns_status", sql`${t.status} in ('active', 'inactive')`),
        check(
          "giving_campaigns_goal",
          sql`${t.goalCents} is null or ${t.goalCents} between 100 and 1000000000`,
        ),
        check(
          "giving_campaigns_dates",
          sql`${t.startDate} is null or ${t.endDate} is null or ${t.endDate} >= ${t.startDate}`,
        ),
        check(
          "giving_campaigns_presets",
          sql`cardinality(${t.presetAmountsCents}) <= 8 and 100 <= all(${t.presetAmountsCents}) and 10000000 >= all(${t.presetAmountsCents})`,
        ),
        check(
          "giving_campaigns_splits",
          sql`jsonb_typeof(${t.splits}) = 'array' and jsonb_array_length(${t.splits}) <= 8`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // The payment ledger (architecture 14.3). A recurring gift has one row per paid PaymentIntent. A
  // gift added by hand has the provider `manual` and nothing of a provider (ADR 0055).
  const payments = app
    .table(
      "payments",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        reference: text("reference").notNull(),
        purpose: text("purpose").notNull(),
        purposeId: uuid("purpose_id").notNull(),
        amountCents: integer("amount_cents").notNull(),
        currency: text("currency").notNull().default("aud"),
        provider: text("provider").notNull().default("givingjar"),
        providerAccountId: text("provider_account_id"),
        checkoutSessionId: text("checkout_session_id"),
        paymentIntentId: text("payment_intent_id"),
        status: text("status").notNull(),
        createdAt: tz("created_at").notNull(),
        settledAt: tz("settled_at"),
        refundedCents: integer("refunded_cents").notNull().default(0),
        reviewReason: text("review_reason"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("payments_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("payments_reference_unique").on(t.orgId, t.reference),
        // A PaymentIntent is recorded once, so a replayed event cannot count a gift twice.
        uniqueIndex("payments_payment_intent_unique")
          .on(t.orgId, t.paymentIntentId)
          .where(sql`${t.paymentIntentId} is not null`),
        // The thank-you read finds a payment by its session id under RLS.
        uniqueIndex("payments_checkout_session_unique")
          .on(t.orgId, t.communityId, t.checkoutSessionId)
          .where(sql`${t.checkoutSessionId} is not null`),
        index("payments_list_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc().nullsFirst(),
          t.id,
        ),
        check("payments_reference_len", sql`char_length(${t.reference}) between 8 and 64`),
        check("payments_purpose", sql`${t.purpose} in ('donation', 'membership', 'order')`),
        check("payments_amount", sql`${t.amountCents} between 100 and 10000000`),
        check("payments_currency", sql`${t.currency} = 'aud'`),
        check("payments_provider", sql`${t.provider} in ('givingjar', 'manual')`),
        check(
          "payments_provider_account",
          sql`${t.provider} = 'manual' or ${t.providerAccountId} is not null`,
        ),
        // A gift added by hand is paid when it is made and never reaches a provider.
        check(
          "payments_manual",
          sql`${t.provider} <> 'manual' or (${t.providerAccountId} is null and ${t.checkoutSessionId} is null and ${t.paymentIntentId} is null and ${t.status} = 'paid' and ${t.refundedCents} = 0 and ${t.purpose} = 'donation')`,
        ),
        check(
          "payments_status",
          sql`${t.status} in ('pending', 'paid', 'failed', 'expired', 'review', 'disputed', 'dispute_lost')`,
        ),
        check(
          "payments_refunded",
          sql`${t.refundedCents} >= 0 and ${t.refundedCents} <= ${t.amountCents}`,
        ),
        check(
          "payments_review_reason",
          sql`(${t.status} = 'review') = (${t.reviewReason} is not null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // The id is the idempotency source for the GivingJar refund call (spec "Refund").
  const paymentRefunds = app
    .table(
      "payment_refunds",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        paymentId: uuid("payment_id").notNull(),
        amountCents: integer("amount_cents").notNull(),
        status: text("status").notNull(),
        providerRefundId: text("provider_refund_id"),
        requestedBy: uuid("requested_by").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [payments.orgId, payments.communityId, payments.id],
          name: "payment_refunds_payment_fk",
        }).onDelete("restrict"),
        // At most one open refund per payment, so a second refund of another amount waits.
        uniqueIndex("payment_refunds_one_pending")
          .on(t.orgId, t.paymentId)
          .where(sql`${t.status} = 'pending'`),
        index("payment_refunds_payment_idx").on(t.orgId, t.communityId, t.paymentId, t.createdAt),
        check("payment_refunds_amount", sql`${t.amountCents} between 1 and 10000000`),
        check("payment_refunds_status", sql`${t.status} in ('pending', 'done', 'failed')`),
        check(
          "payment_refunds_done",
          sql`${t.status} <> 'done' or ${t.providerRefundId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One row per provider event, written in the same transaction as the event's effect. No
  // payload and no payload hash is kept (spec "Data").
  const paymentEvents = app
    .table(
      "payment_events",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        paymentId: uuid("payment_id"),
        providerEventId: text("provider_event_id").notNull(),
        type: text("type").notNull(),
        receivedAt: tz("received_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.providerEventId] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [payments.orgId, payments.communityId, payments.id],
          name: "payment_events_payment_fk",
        }).onDelete("restrict"),
        index("payment_events_payment_idx").on(t.orgId, t.communityId, t.paymentId),
        check(
          "payment_events_provider_event_id_len",
          sql`char_length(${t.providerEventId}) between 1 and 255`,
        ),
        check("payment_events_type_len", sql`char_length(${t.type}) between 1 and 100`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const givingRecurring = app
    .table(
      "giving_recurring",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        campaignId: uuid("campaign_id").notNull(),
        providerSubscriptionId: text("provider_subscription_id"),
        interval: text("interval").notNull(),
        amountCents: integer("amount_cents").notNull(),
        status: text("status").notNull(),
        nextPaymentAt: tz("next_payment_at"),
        cancelledAt: tz("cancelled_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("giving_recurring_community_id_unique").on(t.orgId, t.communityId, t.id),
        foreignKey({
          columns: [t.orgId, t.communityId, t.campaignId],
          foreignColumns: [givingCampaigns.orgId, givingCampaigns.communityId, givingCampaigns.id],
          name: "giving_recurring_campaign_fk",
        }).onDelete("restrict"),
        uniqueIndex("giving_recurring_subscription_unique")
          .on(t.orgId, t.providerSubscriptionId)
          .where(sql`${t.providerSubscriptionId} is not null`),
        index("giving_recurring_campaign_idx").on(t.orgId, t.communityId, t.campaignId, t.status),
        check("giving_recurring_interval", sql`${t.interval} in ('week', 'month', 'year')`),
        check("giving_recurring_amount", sql`${t.amountCents} between 100 and 10000000`),
        check(
          "giving_recurring_status",
          sql`${t.status} in ('pending', 'active', 'past_due', 'cancelled')`,
        ),
        check(
          "giving_recurring_cancelled_at",
          sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const donations = app
    .table(
      "donations",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        campaignId: uuid("campaign_id").notNull(),
        paymentId: uuid("payment_id").notNull(),
        frequency: text("frequency").notNull(),
        recurringId: uuid("recurring_id"),
        // name and cents for each split.
        splits: jsonb("splits"),
        anonymous: boolean("anonymous").notNull().default(false),
        // Sealed under the community key by the repository, from Stripe's customer details. Never
        // filtered, sorted or aggregated (rule 3): "top donors" groups by the blind index.
        donorName: refs.encryptedColumn("donor_name", { label: "giving.donations.donor_name" }),
        donorEmail: refs.encryptedColumn("donor_email", { label: "giving.donations.donor_email" }),
        donorEmailBidx: refs.blindIndexColumn("donor_email_bidx", {
          purpose: "giving.donor_email",
        }),
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
        method: text("method").notNull().default("card"),
        // The adult contact staff linked, or null. Clear, because the list by contact looks it up
        // (ADR 0055). A trigger in the migration refuses anyone else.
        personId: uuid("person_id"),
        // True once an erasure cleared the link. The gift is then no longer matched by its address
        // to anyone else who shares it. Only the erasing functions set it.
        donorErased: boolean("donor_erased").notNull().default(false),
        note: refs.encryptedColumn("note", { label: "giving.donations.note" }),
        // Who added a gift by hand and when. Null for online gifts.
        enteredBy: uuid("entered_by"),
        enteredAt: tz("entered_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a row in another table reference its gift together with the community.
        unique("donations_community_id_unique").on(t.orgId, t.communityId, t.id),
        // One donation per paid payment: a recurring gift's later payments each get their own.
        unique("donations_payment_unique").on(t.orgId, t.paymentId),
        foreignKey({
          columns: [t.orgId, t.communityId, t.campaignId],
          foreignColumns: [givingCampaigns.orgId, givingCampaigns.communityId, givingCampaigns.id],
          name: "donations_campaign_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [payments.orgId, payments.communityId, payments.id],
          name: "donations_payment_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.recurringId],
          foreignColumns: [givingRecurring.orgId, givingRecurring.communityId, givingRecurring.id],
          name: "donations_recurring_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.communityId, refs.persons.id],
          name: "donations_person_fk",
        }).onDelete("restrict"),
        index("donations_person_idx").on(t.orgId, t.communityId, t.personId),
        index("donations_campaign_idx").on(t.orgId, t.communityId, t.campaignId),
        index("donations_email_idx")
          .on(t.orgId, t.communityId, t.donorEmailBidx)
          .where(sql`${t.donorEmailBidx} is not null`),
        check("donations_frequency", sql`${t.frequency} in ('once', 'week', 'month', 'year')`),
        check(
          "donations_recurring_frequency",
          sql`${t.frequency} <> 'once' or ${t.recurringId} is null`,
        ),
        check(
          "donations_email_pair",
          sql`(${sql.identifier("donor_email")} is null) = (${t.donorEmailBidx} is null)`,
        ),
        check(
          "donations_email_bidx_len",
          sql`${t.donorEmailBidx} is null or octet_length(${t.donorEmailBidx}) = 32`,
        ),
        check("donations_deleted", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        check("donations_method", sql`${t.method} in ('card', 'cash', 'cheque', 'bank')`),
        check("donations_entered", sql`(${t.enteredAt} is null) = (${t.enteredBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const givingReceipts = app
    .table(
      "giving_receipts",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        paymentId: uuid("payment_id").notNull(),
        number: text("number").notNull(),
        status: text("status").notNull(),
        sentAt: tz("sent_at"),
        attempts: integer("attempts").notNull().default(0),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [payments.orgId, payments.communityId, payments.id],
          name: "giving_receipts_payment_fk",
        }).onDelete("restrict"),
        // One receipt per paid payment, and a number is never reused in a community.
        unique("giving_receipts_payment_unique").on(t.orgId, t.paymentId),
        unique("giving_receipts_number_unique").on(t.communityId, t.number),
        check("giving_receipts_number_len", sql`char_length(${t.number}) between 1 and 40`),
        // `held` is a receipt that was not emailed.
        check("giving_receipts_status", sql`${t.status} in ('pending', 'sent', 'failed', 'held')`),
        check("giving_receipts_sent_at", sql`(${t.status} = 'sent') = (${t.sentAt} is not null)`),
        check("giving_receipts_attempts", sql`${t.attempts} >= 0`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const givingSettings = app
    .table(
      "giving_settings",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        providerAccountId: text("provider_account_id"),
        accountStatus: text("account_status").notNull().default("not_set_up"),
        requirementsDue: integer("requirements_due").notNull().default(0),
        statusCheckedAt: tz("status_checked_at"),
        legalName: text("legal_name"),
        abn: text("abn"),
        isDgr: boolean("is_dgr").notNull().default(false),
        receiptPrefix: text("receipt_prefix").notNull().default("R"),
        // The next receipt number. Allocated by an UPDATE ... RETURNING in the paid transaction,
        // so numbers are gap-free.
        receiptNextNumber: integer("receipt_next_number").notNull().default(1),
        wording: text("wording"),
        useDefaultWording: boolean("use_default_wording").notNull().default(true),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        check(
          "giving_settings_account_status",
          sql`${t.accountStatus} in ('not_set_up', 'in_progress', 'ready', 'restricted')`,
        ),
        check("giving_settings_requirements_due", sql`${t.requirementsDue} >= 0`),
        check(
          "giving_settings_legal_name_len",
          sql`${t.legalName} is null or char_length(${t.legalName}) between 1 and 120`,
        ),
        check("giving_settings_abn", sql`${t.abn} is null or ${t.abn} ~ '^[0-9]{11}$'`),
        // No tax claim without an ABN (spec "Tax wording rule").
        check("giving_settings_dgr_needs_abn", sql`not ${t.isDgr} or ${t.abn} is not null`),
        check("giving_settings_receipt_prefix", sql`${t.receiptPrefix} ~ '^[A-Za-z0-9]{1,10}$'`),
        check("giving_settings_receipt_next_number", sql`${t.receiptNextNumber} >= 1`),
        check(
          "giving_settings_wording_len",
          sql`${t.wording} is null or char_length(${t.wording}) between 1 and 2000`,
        ),
        check(
          "giving_settings_wording_chosen",
          sql`${t.useDefaultWording} or ${t.wording} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // The public checkout's counter: one row for each keyed hash of an IP, community and minute. The
  // hash is an HMAC under a key held in the giving secret, so the table holds no address. A row is
  // deleted when it is more than two minutes old, on every check (spec "Checkout", check 2).
  const givingRateLimits = app
    .table(
      "giving_rate_limits",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        keyHash: bytea("key_hash").notNull(),
        windowStart: tz("window_start").notNull(),
        count: integer("count").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId, t.keyHash, t.windowStart] }),
        check("giving_rate_limits_key_hash_len", sql`octet_length(${t.keyHash}) = 32`),
        check("giving_rate_limits_count", sql`${t.count} >= 1`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One press of "Email statements" (ADR 0057). The year is named by the year it ends in.
  const givingStatementRuns = app
    .table(
      "giving_statement_runs",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        financialYear: integer("financial_year").notNull(),
        startedBy: uuid("started_by").notNull(),
        startedAt: tz("started_at").notNull(),
        endedAt: tz("ended_at"),
        endReason: text("end_reason"),
        stoppedBy: uuid("stopped_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("giving_statement_runs_community_id_unique").on(t.orgId, t.communityId, t.id),
        // One run at a time for a community.
        uniqueIndex("giving_statement_runs_one_open")
          .on(t.orgId, t.communityId)
          .where(sql`${t.endedAt} is null`),
        check(
          "giving_statement_runs_end_reason",
          sql`${t.endReason} in ('finished', 'stopped', 'too_old')`,
        ),
        check(
          "giving_statement_runs_ended",
          sql`(${t.endedAt} is null) = (${t.endReason} is null)`,
        ),
        check(
          "giving_statement_runs_stopped_by",
          sql`(${t.endReason} is not distinct from 'stopped') = (${t.stoppedBy} is not null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One statement to one donor. The donor is a linked contact, or an address known by one of its
  // gifts, so no address is copied here and no text of a statement is kept.
  const givingStatements = app
    .table(
      "giving_statements",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        // Null for one sent singly.
        runId: uuid("run_id"),
        financialYear: integer("financial_year").notNull(),
        personId: uuid("person_id"),
        donationId: uuid("donation_id"),
        status: text("status").notNull(),
        statusAt: tz("status_at").notNull(),
        // Staff asked for it although one was sent, or a gift was on another's.
        again: boolean("again").notNull().default(false),
        totalCents: integer("total_cents"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("giving_statements_community_id_unique").on(t.orgId, t.communityId, t.id),
        foreignKey({
          columns: [t.orgId, t.communityId, t.runId],
          foreignColumns: [
            givingStatementRuns.orgId,
            givingStatementRuns.communityId,
            givingStatementRuns.id,
          ],
          name: "giving_statements_run_fk",
        }).onDelete("restrict"),
        // Erasing a contact removes the record that they were sent a statement.
        foreignKey({
          columns: [t.orgId, t.communityId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.communityId, refs.persons.id],
          name: "giving_statements_person_fk",
        }).onDelete("cascade"),
        // Gifts are never hard-deleted. A path that did would have to decide what becomes of the
        // record of a send, or the donor could be sent to again.
        foreignKey({
          columns: [t.orgId, t.communityId, t.donationId],
          foreignColumns: [donations.orgId, donations.communityId, donations.id],
          name: "giving_statements_donation_fk",
        }).onDelete("restrict"),
        // One queued statement for a contact and year. An address is kept single by the lock that
        // starting and sending take, because its rows may name different gifts.
        uniqueIndex("giving_statements_one_queued")
          .on(t.orgId, t.communityId, t.financialYear, t.personId)
          .where(sql`${t.status} in ('waiting', 'sending')`),
        index("giving_statements_queue_idx")
          .on(t.orgId, t.communityId, t.runId, t.status, t.statusAt, t.id)
          .where(sql`${t.status} in ('waiting', 'sending')`),
        index("giving_statements_person_idx")
          .on(t.orgId, t.communityId, t.personId, t.financialYear)
          .where(sql`${t.personId} is not null`),
        index("giving_statements_donation_idx")
          .on(t.orgId, t.communityId, t.donationId, t.financialYear)
          .where(sql`${t.donationId} is not null`),
        check("giving_statements_donor", sql`num_nonnulls(${t.personId}, ${t.donationId}) = 1`),
        check(
          "giving_statements_status",
          sql`${t.status} in ('waiting', 'sending', 'sent', 'failed', 'unsure')`,
        ),
        check(
          "giving_statements_waiting_run",
          sql`${t.status} <> 'waiting' or ${t.runId} is not null`,
        ),
        check("giving_statements_total", sql`${t.totalCents} >= 0`),
        check(
          "giving_statements_sent_total",
          sql`${t.status} <> 'sent' or ${t.totalCents} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // The gifts on a sent statement, so that one linked later isn't stated to a second donor.
  const givingStatementGifts = app
    .table(
      "giving_statement_gifts",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        statementId: uuid("statement_id").notNull(),
        donationId: uuid("donation_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.statementId, t.donationId] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.statementId],
          foreignColumns: [
            givingStatements.orgId,
            givingStatements.communityId,
            givingStatements.id,
          ],
          name: "giving_statement_gifts_statement_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.donationId],
          foreignColumns: [donations.orgId, donations.communityId, donations.id],
          name: "giving_statement_gifts_donation_fk",
        }).onDelete("restrict"),
        index("giving_statement_gifts_donation_idx").on(t.orgId, t.communityId, t.donationId),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return {
    givingStatementRuns,
    givingStatements,
    givingStatementGifts,
    givingCampaigns,
    payments,
    paymentRefunds,
    paymentEvents,
    givingRecurring,
    donations,
    givingReceipts,
    givingSettings,
    givingRateLimits,
  };
}
