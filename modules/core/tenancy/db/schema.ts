import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  type PgSchema,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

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

  // The App Registry (architecture §13, spec 2026-12-16-app-registry): one row per store app. No
  // personal data and no org_id. `mode` is fixed to 'directory' and `region` to 'au' by checks until
  // white-label apps and other regions are decided. Arrays cannot carry a foreign key, so the save
  // path checks every community type against platform.community_types and every alias against the
  // other apps' keys and aliases.
  const mobileApps = platform.table(
    "mobile_apps",
    {
      id: uuid("id").primaryKey(),
      key: text("key").notNull(),
      aliases: text("aliases")
        .array()
        .notNull()
        .default(sql`'{}'::text[]`),
      name: text("name").notNull(),
      mode: text("mode").notNull().default("directory"),
      region: text("region").notNull().default("au"),
      communityTypes: text("community_types").array().notNull(),
      vertical: text("vertical").notNull(),
      bundleIds: jsonb("bundle_ids")
        .notNull()
        .default(sql`'{}'::jsonb`),
      pushAppId: text("push_app_id"),
      minSupportedVersion: text("min_supported_version").notNull(),
      version: integer("version").notNull().default(1),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      unique("mobile_apps_key_unique").on(t.key),
      check("mobile_apps_key", sql`${t.key} ~ '^[a-z0-9-]{3,40}$'`),
      check(
        "mobile_apps_aliases",
        sql`cardinality(${t.aliases}) <= 10 and array_to_string(${t.aliases}, ',') ~ '^([a-z0-9-]{3,40}(,[a-z0-9-]{3,40})*)?$'`,
      ),
      check("mobile_apps_name_len", sql`char_length(${t.name}) between 1 and 60`),
      check("mobile_apps_mode", sql`${t.mode} = 'directory'`),
      check("mobile_apps_region", sql`${t.region} = 'au'`),
      check(
        "mobile_apps_community_types",
        sql`cardinality(${t.communityTypes}) between 1 and 10 and array_to_string(${t.communityTypes}, ',') ~ '^[a-z][a-z0-9-]{1,31}(,[a-z][a-z0-9-]{1,31})*$'`,
      ),
      check("mobile_apps_vertical", sql`${t.vertical} ~ '^[a-z][a-z0-9-]{1,31}$'`),
      check("mobile_apps_bundle_ids", sql`jsonb_typeof(${t.bundleIds}) = 'object'`),
      check(
        "mobile_apps_push_app_id_len",
        sql`${t.pushAppId} is null or char_length(${t.pushAppId}) between 1 and 64`,
      ),
      check(
        "mobile_apps_min_supported_version",
        sql`${t.minSupportedVersion} ~ '^[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$'`,
      ),
      check("mobile_apps_version", sql`${t.version} >= 1`),
    ],
  );

  // One row per community listed on an app. Nothing appears in an app until a row is `live`.
  // updated_by_operator_id has no foreign key because platform must not reference identity. The
  // coordinates are stored to two decimal places (about 1 km) by the column type.
  const appListings = platform.table(
    "app_listings",
    {
      id: uuid("id").primaryKey(),
      appId: uuid("app_id")
        .notNull()
        .references(() => mobileApps.id),
      communityId: uuid("community_id")
        .notNull()
        .references(() => communities.id),
      status: text("status").notNull().default("draft"),
      featured: boolean("featured").notNull().default(false),
      sortOrder: integer("sort_order").notNull().default(0),
      suburb: text("suburb"),
      state: text("state"),
      postcode: text("postcode"),
      streetAddress: text("street_address"),
      latitude: numeric("latitude", { precision: 5, scale: 2 }),
      longitude: numeric("longitude", { precision: 5, scale: 2 }),
      verified: boolean("verified").notNull().default(false),
      version: integer("version").notNull().default(1),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
      updatedByOperatorId: uuid("updated_by_operator_id"),
    },
    (t) => [
      unique("app_listings_app_community_unique").on(t.appId, t.communityId),
      index("app_listings_community_id_idx").on(t.communityId),
      index("app_listings_app_status_idx").on(t.appId, t.status),
      check("app_listings_status", sql`${t.status} in ('draft', 'live', 'hidden')`),
      check("app_listings_sort_order", sql`${t.sortOrder} between 0 and 9999`),
      check(
        "app_listings_suburb_len",
        sql`${t.suburb} is null or char_length(${t.suburb}) between 1 and 80`,
      ),
      check(
        "app_listings_state",
        sql`${t.state} is null or ${t.state} in ('ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA')`,
      ),
      check("app_listings_postcode", sql`${t.postcode} is null or ${t.postcode} ~ '^[0-9]{4}$'`),
      check(
        "app_listings_street_address_len",
        sql`${t.streetAddress} is null or char_length(${t.streetAddress}) between 1 and 200`,
      ),
      check(
        "app_listings_latitude",
        sql`${t.latitude} is null or ${t.latitude} between -90 and 90`,
      ),
      check(
        "app_listings_longitude",
        sql`${t.longitude} is null or ${t.longitude} between -180 and 180`,
      ),
      check(
        "app_listings_live_location",
        sql`${t.status} <> 'live' or (${t.suburb} is not null and ${t.state} is not null and ${t.latitude} is not null and ${t.longitude} is not null)`,
      ),
      check("app_listings_version", sql`${t.version} >= 1`),
    ],
  );

  // The library of website templates. Jellycube keeps the file and this table keeps the rest.
  const websiteTemplates = platform.table(
    "website_templates",
    {
      id: uuid("id").primaryKey(),
      name: text("name").notNull(),
      fileName: text("file_name").notNull(),
      sizeBytes: integer("size_bytes").notNull(),
      state: text("state").notNull().default("receiving"),
      problem: text("problem"),
      detail: text("detail"),
      // Jellycube's id, once it has taken the file.
      providerTemplateId: text("provider_template_id"),
      // A JPEG.
      cover: bytea("cover"),
      // The audit row of the upload, which holds the operator. No foreign key:
      // platform must not reference identity.
      operatorEventId: uuid("operator_event_id").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      unique("website_templates_provider_template_id_unique").on(t.providerTemplateId),
      check("website_templates_name_len", sql`char_length(${t.name}) between 1 and 80`),
      check("website_templates_file_name_len", sql`char_length(${t.fileName}) between 1 and 200`),
      check("website_templates_size_bytes", sql`${t.sizeBytes} between 1 and 67108864`),
      check(
        "website_templates_state",
        sql`${t.state} in ('receiving', 'sending', 'checking', 'ready', 'failed')`,
      ),
      check(
        "website_templates_problem",
        sql`${t.problem} is null or ${t.problem} in ('refused', 'check_failed', 'unreachable', 'interrupted')`,
      ),
      check(
        "website_templates_problem_pair",
        sql`(${t.problem} is not null) = (${t.state} = 'failed')`,
      ),
      check(
        "website_templates_detail",
        sql`${t.detail} is null or (${t.state} = 'failed' and char_length(${t.detail}) between 1 and 500)`,
      ),
      check(
        "website_templates_provider_id_pair",
        sql`${t.providerTemplateId} is not null or ${t.state} not in ('checking', 'ready')`,
      ),
      check(
        "website_templates_cover_len",
        sql`${t.cover} is null or octet_length(${t.cover}) between 1 and 524288`,
      ),
    ],
  );

  // A zip on its way to Jellycube. The pieces are deleted once it has been sent.
  const websiteTemplatePieces = platform.table(
    "website_template_pieces",
    {
      templateId: uuid("template_id")
        .notNull()
        .references(() => websiteTemplates.id, { onDelete: "cascade" }),
      position: smallint("position").notNull(),
      bytes: bytea("bytes").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.templateId, t.position] }),
      check("website_template_pieces_position", sql`${t.position} between 0 and 63`),
      check(
        "website_template_pieces_bytes_len",
        sql`octet_length(${t.bytes}) between 1 and 1048576`,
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
    mobileApps,
    appListings,
    websiteTemplates,
    websiteTemplatePieces,
  };
}
