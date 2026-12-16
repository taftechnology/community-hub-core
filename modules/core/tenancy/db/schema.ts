import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  text,
  timestamp,
  unique,
  uuid,
  type PgSchema,
} from "drizzle-orm/pg-core";

export function platformTables(platform: PgSchema) {
  const organisations = platform.table(
    "organisations",
    {
      id: uuid("id").primaryKey(),
      slug: text("slug").notNull(),
      region: text("region").notNull(),
      kind: text("kind").notNull(),
      name: text("name"),
      // Null for every organisation that existed before migration 0047: no record gives a reliable
      // creation date. Set to now() for new rows by the column default.
      createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    },
    (t) => [
      unique("organisations_slug_unique").on(t.slug),
      check("organisations_region_au", sql`${t.region} = 'au'`),
      check("organisations_kind", sql`${t.kind} in ('implicit', 'explicit')`),
      check("organisations_slug_label", sql`${t.slug} ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'`),
      check(
        "organisations_name_length",
        sql`${t.name} is null or char_length(${t.name}) between 1 and 120`,
      ),
    ],
  );

  // Add-only: the platform role can insert and read types, never change or remove one.
  const communityTypes = platform.table(
    "community_types",
    {
      key: text("key").primaryKey(),
      label: text("label").notNull(),
      defaultVerticalPack: text("default_vertical_pack").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      check("community_types_key", sql`${t.key} ~ '^[a-z][a-z0-9-]{1,31}$'`),
      check("community_types_label", sql`char_length(${t.label}) between 1 and 60`),
      check("community_types_pack", sql`${t.defaultVerticalPack} in ('faith-church')`),
    ],
  );

  const communities = platform.table(
    "communities",
    {
      id: uuid("id").primaryKey(),
      organisationId: uuid("organisation_id")
        .notNull()
        .references(() => organisations.id),
      slug: text("slug").notNull(),
      region: text("region").notNull(),
      name: text("name"),
      typeKey: text("type_key")
        .notNull()
        .default("church")
        .references(() => communityTypes.key),
      verticalPack: text("vertical_pack").notNull().default("faith-church"),
      suspendedAt: timestamp("suspended_at", { withTimezone: true }),
      suspendedReason: text("suspended_reason"),
    },
    (t) => [
      unique("communities_slug_unique").on(t.slug),
      index("communities_organisation_id_idx").on(t.organisationId),
      check("communities_region_au", sql`${t.region} = 'au'`),
      check("communities_slug_label", sql`${t.slug} ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'`),
      check(
        "communities_name_length",
        sql`${t.name} is null or char_length(${t.name}) between 1 and 120`,
      ),
      check("communities_vertical_pack", sql`${t.verticalPack} in ('faith-church')`),
      check(
        "communities_suspended_reason",
        sql`${t.suspendedReason} is null or ${t.suspendedReason} in ('non_payment', 'client_request', 'abuse', 'other')`,
      ),
      check(
        "communities_suspended_pair",
        sql`(${t.suspendedAt} is null) = (${t.suspendedReason} is null)`,
      ),
    ],
  );

  // Append-only history of suspend and unsuspend. operator_user_id has no foreign key because
  // platform must not reference identity.
  const communitySuspensionEvents = platform.table(
    "community_suspension_events",
    {
      id: uuid("id").primaryKey(),
      communityId: uuid("community_id")
        .notNull()
        .references(() => communities.id),
      action: text("action").notNull(),
      reason: text("reason"),
      operatorUserId: uuid("operator_user_id").notNull(),
      occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      index("community_suspension_events_community_id_idx").on(t.communityId, t.occurredAt),
      check("community_suspension_events_action", sql`${t.action} in ('suspend', 'unsuspend')`),
      check(
        "community_suspension_events_reason",
        sql`(${t.reason} is not null) = (${t.action} = 'suspend') and (${t.reason} is null or ${t.reason} in ('non_payment', 'client_request', 'abuse', 'other'))`,
      ),
    ],
  );

  // Connected account id to community, for the Stripe Connect webhook (Giving, ADR 0033). The
  // webhook finds the community here before any row-level scope exists, so it has no org_id and
  // the app role has no privilege on it (rule 2). Written only by tenancy's public API.
  const givingAccounts = platform.table(
    "giving_accounts",
    {
      providerAccountId: text("provider_account_id").primaryKey(),
      communityId: uuid("community_id")
        .notNull()
        .references(() => communities.id),
      // Set by an operator once Stripe's own donor emails are off for this account (spec
      // "Payments set-up"). The operator id has no foreign key because platform must not
      // reference identity.
      stripeEmailsOffConfirmedAt: timestamp("stripe_emails_off_confirmed_at", {
        withTimezone: true,
      }),
      stripeEmailsOffConfirmedBy: uuid("stripe_emails_off_confirmed_by"),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      unique("giving_accounts_community_unique").on(t.communityId),
      check("giving_accounts_account_id", sql`${t.providerAccountId} ~ '^[A-Za-z0-9_]{1,64}$'`),
      check(
        "giving_accounts_stripe_emails_pair",
        sql`(${t.stripeEmailsOffConfirmedAt} is null) = (${t.stripeEmailsOffConfirmedBy} is null)`,
      ),
    ],
  );

  // The default receipt wording, set in the ops console. At most one row.
  const givingReceiptDefault = platform.table(
    "giving_receipt_default",
    {
      singleton: boolean("singleton").primaryKey().notNull().default(true),
      wording: text("wording").notNull(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
      updatedBy: uuid("updated_by").notNull(),
    },
    (t) => [
      check("giving_receipt_default_singleton", sql`${t.singleton}`),
      check(
        "giving_receipt_default_wording_len",
        sql`char_length(${t.wording}) between 1 and 2000`,
      ),
    ],
  );

  return {
    organisations,
    communities,
    communityTypes,
    communitySuspensionEvents,
    givingAccounts,
    givingReceiptDefault,
  };
}
