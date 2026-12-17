// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column (spec Data section).
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export interface MobileHomeSchemaRefs {
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

export const WELCOME_STYLES = ["text", "picture"] as const;

export function mobileHomeTables(app: PgSchema, refs: MobileHomeSchemaRefs) {
  const mobileHome = app
    .table(
      "mobile_home",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        logoFileId: uuid("logo_file_id"),
        logoPublicKey: text("logo_public_key"),
        welcomeShow: boolean("welcome_show").notNull().default(true),
        welcomeStyle: text("welcome_style").notNull().default("text"),
        welcomeTitle: text("welcome_title"),
        welcomeDescription: text("welcome_description"),
        welcomeShowTag: boolean("welcome_show_tag").notNull().default(true),
        welcomePictureFileId: uuid("welcome_picture_file_id"),
        welcomePicturePublicKey: text("welcome_picture_public_key"),
        // The tile and navigation shapes are validated by the contract on save. SQL never
        // filters, sorts or aggregates inside them.
        tiles: jsonb("tiles").notNull(),
        navigation: jsonb("navigation").notNull(),
        version: integer("version").notNull().default(1),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // The identity user id, kept as is. No foreign key, as bulletins.author_user_id.
        updatedByUserId: uuid("updated_by_user_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        // Same organisation and community, so a file from another community cannot be referenced.
        foreignKey({
          columns: [t.orgId, t.communityId, t.logoFileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "mobile_home_logo_file_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.welcomePictureFileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "mobile_home_welcome_picture_file_fk",
        }).onDelete("restrict"),
        check("mobile_home_welcome_style", sql`${t.welcomeStyle} in ('text', 'picture')`),
        check(
          "mobile_home_welcome_title_len",
          sql`${t.welcomeTitle} is null or char_length(${t.welcomeTitle}) <= 80`,
        ),
        check(
          "mobile_home_welcome_description_len",
          sql`${t.welcomeDescription} is null or char_length(${t.welcomeDescription}) <= 300`,
        ),
        check(
          "mobile_home_tiles_array",
          sql`jsonb_typeof(${t.tiles}) = 'array' and jsonb_array_length(${t.tiles}) <= 40`,
        ),
        check(
          "mobile_home_navigation_array",
          sql`jsonb_typeof(${t.navigation}) = 'array' and jsonb_array_length(${t.navigation}) <= 6`,
        ),
        check("mobile_home_version", sql`${t.version} >= 1`),
        check(
          "mobile_home_logo_pair",
          sql`${t.logoPublicKey} is null or ${t.logoFileId} is not null`,
        ),
        check(
          "mobile_home_welcome_picture_pair",
          sql`${t.welcomePicturePublicKey} is null or ${t.welcomePictureFileId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const mobileHomePosts = app
    .table(
      "mobile_home_posts",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        title: text("title").notNull(),
        text: text("text").notNull(),
        pictureFileId: uuid("picture_file_id"),
        picturePublicKey: text("picture_public_key"),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        createdByUserId: uuid("created_by_user_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.pictureFileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "mobile_home_posts_picture_file_fk",
        }).onDelete("restrict"),
        index("mobile_home_posts_newest_idx").on(t.communityId, t.createdAt.desc()),
        check("mobile_home_posts_title_len", sql`char_length(${t.title}) between 1 and 120`),
        check("mobile_home_posts_text_len", sql`char_length(${t.text}) between 1 and 5000`),
        check(
          "mobile_home_posts_picture_pair",
          sql`${t.picturePublicKey} is null or ${t.pictureFileId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { mobileHome, mobileHomePosts };
}
