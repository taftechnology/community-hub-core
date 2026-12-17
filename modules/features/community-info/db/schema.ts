// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column: every field is `internal` until
// a later row publishes it (spec Data section).
import { sql, type SQL } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export interface CommunityInfoSchemaRefs {
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

// The nine values of Laravel's denomination list. A profile field only.
export const DENOMINATIONS = [
  "Catholic",
  "Protestant",
  "Orthodox",
  "Baptist",
  "Methodist",
  "Lutheran",
  "Presbyterian",
  "Episcopal",
  "Other",
] as const;

export function communityInfoTables(app: PgSchema, refs: CommunityInfoSchemaRefs) {
  const communityProfiles = app
    .table(
      "community_profiles",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        siteTitle: text("site_title").notNull(),
        siteDescription: text("site_description"),
        denomination: text("denomination"),
        missionStatement: text("mission_statement"),
        description: text("description"),
        physicalAddress: text("physical_address"),
        mailingAddress: text("mailing_address"),
        phone: text("phone"),
        emergencyPhone: text("emergency_phone"),
        fax: text("fax"),
        generalEmail: text("general_email"),
        website: text("website"),
        timeZone: text("time_zone").notNull(),
        logoFileId: uuid("logo_file_id"),
        logoPublicKey: text("logo_public_key"),
        version: integer("version").notNull().default(1),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // The identity user id, kept as is. No foreign key, as bulletins.author_user_id.
        updatedByUserId: uuid("updated_by_user_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        unique("community_profiles_community_id_unique").on(t.communityId),
        // Same organisation and community, so a file from another community cannot be referenced.
        foreignKey({
          columns: [t.orgId, t.communityId, t.logoFileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "community_profiles_logo_file_fk",
        }).onDelete("restrict"),
        check(
          "community_profiles_site_title_len",
          sql`char_length(${t.siteTitle}) between 1 and 120`,
        ),
        check(
          "community_profiles_site_description_len",
          sql`${t.siteDescription} is null or char_length(${t.siteDescription}) <= 500`,
        ),
        check(
          "community_profiles_denomination",
          sql`${t.denomination} is null or ${t.denomination} in ('Catholic', 'Protestant', 'Orthodox', 'Baptist', 'Methodist', 'Lutheran', 'Presbyterian', 'Episcopal', 'Other')`,
        ),
        check(
          "community_profiles_mission_statement_len",
          sql`${t.missionStatement} is null or char_length(${t.missionStatement}) <= 1000`,
        ),
        check(
          "community_profiles_description_len",
          sql`${t.description} is null or char_length(${t.description}) <= 5000`,
        ),
        check(
          "community_profiles_physical_address_len",
          sql`${t.physicalAddress} is null or char_length(${t.physicalAddress}) <= 300`,
        ),
        check(
          "community_profiles_mailing_address_len",
          sql`${t.mailingAddress} is null or char_length(${t.mailingAddress}) <= 300`,
        ),
        check(
          "community_profiles_phone_shape",
          sql`${t.phone} is null or (char_length(${t.phone}) <= 40 and ${t.phone} ~ '^[0-9 +()-]*$')`,
        ),
        check(
          "community_profiles_emergency_phone_shape",
          sql`${t.emergencyPhone} is null or (char_length(${t.emergencyPhone}) <= 40 and ${t.emergencyPhone} ~ '^[0-9 +()-]*$')`,
        ),
        check(
          "community_profiles_fax_shape",
          sql`${t.fax} is null or (char_length(${t.fax}) <= 40 and ${t.fax} ~ '^[0-9 +()-]*$')`,
        ),
        check(
          "community_profiles_general_email_shape",
          sql`${t.generalEmail} is null or (char_length(${t.generalEmail}) <= 254 and ${t.generalEmail} ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$')`,
        ),
        check(
          "community_profiles_website_shape",
          sql`${t.website} is null or (char_length(${t.website}) <= 300 and ${t.website} ~ '^https?://[^[:space:]]+$')`,
        ),
        check("community_profiles_time_zone_len", sql`char_length(${t.timeZone}) between 1 and 64`),
        check("community_profiles_version", sql`${t.version} >= 1`),
        check(
          "community_profiles_logo_pair",
          sql`${t.logoPublicKey} is null or ${t.logoFileId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { communityProfiles };
}
