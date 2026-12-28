// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructor comes in as an argument. A membership's
// sealed notes are plain bytea written by the regional service under the community key; a payer's
// details use the encrypted column type.
// The fixed lists are written out in the checks here and in domain/values.ts; db/schema.test.ts
// keeps them equal.
import type { encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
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

function communityIsolation(t: { orgId: PgColumn; communityId: PgColumn }) {
  return pgPolicy("community_isolation", {
    for: "all",
    using: communityPredicate(t.orgId, t.communityId),
    withCheck: communityPredicate(t.orgId, t.communityId),
  });
}

export interface MembershipSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly id: PgColumn;
  };
  readonly payments: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
  readonly encryptedColumn: typeof encryptedColumn;
}

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const day = (name: string) => date(name, { mode: "string" });

export function membershipTables(app: PgSchema, refs: MembershipSchemaRefs) {
  const membershipPlans = app
    .table(
      "membership_plans",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        status: text("status").notNull(),
        name: text("name").notNull(),
        type: text("type").notNull(),
        priceCents: integer("price_cents").notNull(),
        // The month the year starts in: a part-year price only.
        termStartMonth: integer("term_start_month"),
        partYearPrice: boolean("part_year_price").notNull(),
        description: text("description"),
        features: text("features")
          .array()
          .notNull()
          .default(sql`'{}'::text[]`),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        deletedAt: tz("deleted_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of a term's composite foreign key.
        unique("membership_plans_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        // Whatever the capitals; a deleted plan's name is free again.
        uniqueIndex("membership_plans_name_unique")
          .on(t.orgId, t.communityId, sql`lower(${t.name})`)
          .where(sql`${t.deletedAt} is null`),
        check("membership_plans_version", sql`${t.version} >= 1`),
        check("membership_plans_name_len", sql`char_length(${t.name}) between 1 and 120`),
        // The name is sent to Stripe as a line description and must carry no personal data.
        check(
          "membership_plans_name_no_personal_data",
          sql`${t.name} !~ '@' and ${t.name} !~ '://' and ${t.name} !~ '[0-9]{7}'`,
        ),
        check("membership_plans_status", sql`${t.status} in ('draft', 'published')`),
        check("membership_plans_type", sql`${t.type} in ('monthly', 'annual')`),
        check("membership_plans_price", sql`${t.priceCents} between 0 and 10000000`),
        check("membership_plans_start_month", sql`${t.termStartMonth} between 1 and 12`),
        // Only an Annual plan has a part-year price, and only that has a month the year starts in.
        check(
          "membership_plans_part_year",
          sql`${t.partYearPrice} = (${t.termStartMonth} is not null) and (not ${t.partYearPrice} or ${t.type} = 'annual')`,
        ),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const memberships = app
    .table(
      "memberships",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        number: integer("number").notNull(),
        personId: uuid("person_id").notNull(),
        status: text("status").notNull(),
        emailsEnabled: boolean("emails_enabled").notNull().default(true),
        notes: bytea("notes"),
        // Null when the person joined online: no staff author.
        createdBy: uuid("created_by"),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("memberships_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("memberships_number_unique").on(t.orgId, t.communityId, t.number),
        // The key does not name the community: the trigger memberships_visible_adult does.
        // RESTRICT: a delete path that forgets a contact's memberships fails loudly.
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "memberships_person_fk",
        }).onDelete("restrict"),
        index("memberships_person_idx").on(t.orgId, t.communityId, t.personId),
        index("memberships_newest_idx").on(t.orgId, t.communityId, t.createdAt.desc(), t.id.desc()),
        check("memberships_version", sql`${t.version} >= 1`),
        check("memberships_number", sql`${t.number} >= 1`),
        check("memberships_status", sql`${t.status} in ('pending', 'active', 'inactive')`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const membershipTerms = app
    .table(
      "membership_terms",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        membershipId: uuid("membership_id").notNull(),
        planId: uuid("plan_id").notNull(),
        // The plan's name and type as they were when the term was made.
        planName: text("plan_name").notNull(),
        planType: text("plan_type").notNull(),
        startsOn: day("starts_on").notNull(),
        endsOn: day("ends_on").notNull(),
        amountCents: integer("amount_cents").notNull(),
        invoiceNumber: integer("invoice_number").notNull(),
        // When the "Membership expired" activity line was written.
        expiredNotedAt: tz("expired_noted_at"),
        // Null when the person joined online: no staff author.
        createdBy: uuid("created_by"),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of an email's foreign key: the term together with its membership.
        unique("membership_terms_membership_id_unique").on(
          t.orgId,
          t.communityId,
          t.membershipId,
          t.id,
        ),
        unique("membership_terms_invoice_unique").on(t.orgId, t.communityId, t.invoiceNumber),
        unique("membership_terms_start_unique").on(t.orgId, t.membershipId, t.startsOn),
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId],
          foreignColumns: [memberships.orgId, memberships.communityId, memberships.id],
          name: "membership_terms_membership_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.planId],
          foreignColumns: [membershipPlans.orgId, membershipPlans.communityId, membershipPlans.id],
          name: "membership_terms_plan_fk",
        }).onDelete("restrict"),
        index("membership_terms_plan_idx").on(t.orgId, t.communityId, t.planId),
        check("membership_terms_plan_type", sql`${t.planType} in ('monthly', 'annual')`),
        check("membership_terms_dates", sql`${t.endsOn} >= ${t.startsOn}`),
        check("membership_terms_amount", sql`${t.amountCents} between 0 and 10000000`),
        check("membership_terms_invoice_number", sql`${t.invoiceNumber} >= 1`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const membershipEmails = app
    .table(
      "membership_emails",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        membershipId: uuid("membership_id").notNull(),
        termId: uuid("term_id").notNull(),
        kind: text("kind").notNull(),
        status: text("status").notNull(),
        reason: text("reason"),
        attempts: integer("attempts").notNull().default(0),
        nextAttemptAt: tz("next_attempt_at").notNull(),
        attemptedAt: tz("attempted_at"),
        createdAt: tz("created_at").notNull(),
        // A line staff removed. The row stays, so the email does not go again.
        hiddenAt: tz("hidden_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("membership_emails_term_kind_unique").on(t.orgId, t.termId, t.kind),
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId],
          foreignColumns: [memberships.orgId, memberships.communityId, memberships.id],
          name: "membership_emails_membership_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId, t.termId],
          foreignColumns: [
            membershipTerms.orgId,
            membershipTerms.communityId,
            membershipTerms.membershipId,
            membershipTerms.id,
          ],
          name: "membership_emails_term_fk",
        }).onDelete("restrict"),
        index("membership_emails_membership_idx").on(t.orgId, t.communityId, t.membershipId),
        index("membership_emails_newest_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc(),
          t.id.desc(),
        ),
        check("membership_emails_kind", sql`${t.kind} in ('welcome', 'renewal', 'expired')`),
        check(
          "membership_emails_status",
          sql`${t.status} in ('waiting', 'sent', 'failed', 'not_sent')`,
        ),
        check(
          "membership_emails_reason",
          sql`${t.reason} in ('no_address', 'contact_unavailable', 'switched_off', 'too_late')`,
        ),
        // An email that was not sent says why, and no other has a reason.
        check(
          "membership_emails_reason_given",
          sql`(${t.status} = 'not_sent') = (${t.reason} is not null)`,
        ),
        check("membership_emails_attempts", sql`${t.attempts} >= 0`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const membershipSettings = app
    .table(
      "membership_settings",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // Locked while a number is taken.
        nextNumber: integer("next_number").notNull().default(1),
        nextInvoiceNumber: integer("next_invoice_number").notNull().default(1),
        // A null subject or body is the original words.
        welcomeEnabled: boolean("welcome_enabled").notNull().default(true),
        welcomeSubject: text("welcome_subject"),
        welcomeBody: text("welcome_body"),
        renewalEnabled: boolean("renewal_enabled").notNull().default(true),
        renewalSubject: text("renewal_subject"),
        renewalBody: text("renewal_body"),
        expiredEnabled: boolean("expired_enabled").notNull().default(true),
        expiredSubject: text("expired_subject"),
        expiredBody: text("expired_body"),
        pricesIncludeGst: boolean("prices_include_gst").notNull().default(false),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        check("membership_settings_next_number", sql`${t.nextNumber} >= 1`),
        check("membership_settings_next_invoice_number", sql`${t.nextInvoiceNumber} >= 1`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  // A monthly plan's repeating payment. Never deleted: a row with no membership is either a payer
  // staff still have to match or, when the trigger membership_subscriptions_lost_membership has
  // marked it, one to cancel. The trigger persons_hidden_cancel_repeats on app.persons marks it too
  // when the member's contact is hidden.
  const membershipSubscriptions = app
    .table(
      "membership_subscriptions",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        membershipId: uuid("membership_id"),
        planId: uuid("plan_id").notNull(),
        providerAccountId: text("provider_account_id").notNull(),
        providerSubscriptionId: text("provider_subscription_id").notNull(),
        amountCents: integer("amount_cents").notNull(),
        status: text("status").notNull(),
        nextPaymentAt: tz("next_payment_at"),
        cancelRequestedAt: tz("cancel_requested_at"),
        cancelledAt: tz("cancelled_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of a request's composite foreign key.
        unique("membership_subscriptions_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("membership_subscriptions_provider_unique").on(
          t.orgId,
          t.communityId,
          t.providerAccountId,
          t.providerSubscriptionId,
        ),
        // At most one live repeat for a membership.
        uniqueIndex("membership_subscriptions_live_unique")
          .on(t.orgId, t.communityId, t.membershipId)
          .where(sql`${t.cancelRequestedAt} is null and ${t.cancelledAt} is null`),
        // The migration says ON DELETE SET NULL (membership_id), which Drizzle cannot express:
        // only that column is cleared, never the scope.
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId],
          foreignColumns: [memberships.orgId, memberships.communityId, memberships.id],
          name: "membership_subscriptions_membership_fk",
        }).onDelete("set null"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.planId],
          foreignColumns: [membershipPlans.orgId, membershipPlans.communityId, membershipPlans.id],
          name: "membership_subscriptions_plan_fk",
        }).onDelete("restrict"),
        index("membership_subscriptions_membership_idx").on(t.orgId, t.communityId, t.membershipId),
        check("membership_subscriptions_amount", sql`${t.amountCents} between 100 and 10000000`),
        check(
          "membership_subscriptions_status",
          sql`${t.status} in ('pending', 'active', 'past_due', 'cancelled')`,
        ),
        check(
          "membership_subscriptions_cancelled_at",
          sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
        ),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  // Wrapper avoids @community-hub/no-encrypted-column-query false positive on .notNull() in table definitions.
  const requiredEncrypted = {
    encryptedColumn: <TName extends string, TLabel extends string>(
      name: TName,
      config: { label: TLabel },
    ) => refs.encryptedColumn(name, config).notNull(),
  };

  // One row for each online request and each repeating payment. It outlives the membership and the
  // contact, linked to nobody (spec "What is kept").
  const membershipPayments = app
    .table(
      "membership_payments",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        state: text("state").notNull(),
        attentionReason: text("attention_reason"),
        paymentId: uuid("payment_id"),
        membershipId: uuid("membership_id"),
        termId: uuid("term_id"),
        subscriptionId: uuid("subscription_id"),
        planId: uuid("plan_id").notNull(),
        // As the payer saw them.
        planName: text("plan_name").notNull(),
        planType: text("plan_type").notNull(),
        startsOn: day("starts_on").notNull(),
        endsOn: day("ends_on").notNull(),
        amountCents: integer("amount_cents").notNull(),
        gstIncluded: boolean("gst_included").notNull(),
        invoiceNumber: integer("invoice_number"),
        // Sealed under the community key. Never filtered, sorted or aggregated (rule 3); the
        // email's blind index is worked out when the request is matched and is not stored.
        name: requiredEncrypted.encryptedColumn("name", {
          label: "membership.membership_payments.name",
        }),
        email: requiredEncrypted.encryptedColumn("email", {
          label: "membership.membership_payments.email",
        }),
        phone: refs.encryptedColumn("phone", { label: "membership.membership_payments.phone" }),
        notes: refs.encryptedColumn("notes", { label: "membership.membership_payments.notes" }),
        // Null until there is a receipt to send.
        receiptStatus: text("receipt_status"),
        receiptAttempts: integer("receipt_attempts").notNull().default(0),
        receiptNextAt: tz("receipt_next_at"),
        receiptSentAt: tz("receipt_sent_at"),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [refs.payments.orgId, refs.payments.communityId, refs.payments.id],
          name: "membership_payments_payment_fk",
        }).onDelete("restrict"),
        // The migration says ON DELETE SET NULL (membership_id) and SET NULL (term_id), which
        // Drizzle cannot express: only that column is cleared.
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId],
          foreignColumns: [memberships.orgId, memberships.communityId, memberships.id],
          name: "membership_payments_membership_fk",
        }).onDelete("set null"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.membershipId, t.termId],
          foreignColumns: [
            membershipTerms.orgId,
            membershipTerms.communityId,
            membershipTerms.membershipId,
            membershipTerms.id,
          ],
          name: "membership_payments_term_fk",
        }).onDelete("set null"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.subscriptionId],
          foreignColumns: [
            membershipSubscriptions.orgId,
            membershipSubscriptions.communityId,
            membershipSubscriptions.id,
          ],
          name: "membership_payments_subscription_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.planId],
          foreignColumns: [membershipPlans.orgId, membershipPlans.communityId, membershipPlans.id],
          name: "membership_payments_plan_fk",
        }).onDelete("restrict"),
        uniqueIndex("membership_payments_payment_unique")
          .on(t.orgId, t.communityId, t.paymentId)
          .where(sql`${t.paymentId} is not null`),
        uniqueIndex("membership_payments_invoice_unique")
          .on(t.orgId, t.communityId, t.invoiceNumber)
          .where(sql`${t.invoiceNumber} is not null`),
        index("membership_payments_membership_idx").on(
          t.orgId,
          t.communityId,
          t.membershipId,
          t.termId,
        ),
        check("membership_payments_state", sql`${t.state} in ('waiting', 'done', 'attention')`),
        check(
          "membership_payments_attention_reason",
          sql`${t.attentionReason} in ('no_single_contact', 'already_has_plan', 'amount_differs', 'second_repeat', 'membership_gone')`,
        ),
        check(
          "membership_payments_reason_given",
          sql`(${t.state} = 'attention') = (${t.attentionReason} is not null)`,
        ),
        // The term's key is not checked without a membership, so a term needs one.
        check(
          "membership_payments_term_membership",
          sql`${t.termId} is null or ${t.membershipId} is not null`,
        ),
        check("membership_payments_plan_type", sql`${t.planType} in ('monthly', 'annual')`),
        check("membership_payments_dates", sql`${t.endsOn} >= ${t.startsOn}`),
        check("membership_payments_amount", sql`${t.amountCents} between 0 and 10000000`),
        check("membership_payments_invoice_number", sql`${t.invoiceNumber} >= 1`),
        check(
          "membership_payments_receipt_status",
          sql`${t.receiptStatus} in ('pending', 'sent', 'failed')`,
        ),
        check(
          "membership_payments_receipt_sent_at",
          sql`(${t.receiptStatus} is not distinct from 'sent') = (${t.receiptSentAt} is not null)`,
        ),
        check("membership_payments_receipt_attempts", sql`${t.receiptAttempts} >= 0`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  return {
    membershipSubscriptions,
    membershipPayments,
    membershipPlans,
    memberships,
    membershipTerms,
    membershipEmails,
    membershipSettings,
  };
}
