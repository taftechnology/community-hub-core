import { sql, type SQL } from "drizzle-orm";
import {
  check,
  date,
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

export interface EngagementSchemaRefs {
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

export function engagementTables(app: PgSchema, refs: EngagementSchemaRefs) {
  const serviceTimes = app
    .table(
      "service_times",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        contentHtml: text("content_html").default("").notNull(),
        version: integer("version").default(1).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        check("service_times_content_html_len", sql`char_length(${t.contentHtml}) <= 20000`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const bulletins = app
    .table(
      "bulletins",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        title: text("title").notNull(),
        kind: text("kind").notNull(),
        bodyHtml: text("body_html"),
        fileId: uuid("file_id"),
        status: text("status").notNull(),
        publishDate: date("publish_date", { mode: "string" }).notNull(),
        publishAt: timestamp("publish_at", { withTimezone: true, mode: "date" }),
        publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
        publicObjectKey: text("public_object_key"),
        views: integer("views").default(0).notNull(),
        downloads: integer("downloads").default(0).notNull(),
        // The identity user ID, kept as is. No foreign key: the list shows "Unknown" when the
        // user no longer resolves.
        authorUserId: uuid("author_user_id").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // One file, one bulletin.
        unique("bulletins_file_id_unique").on(t.fileId),
        // Same organisation and community, so a file from another community cannot be referenced.
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "bulletins_file_fk",
        }).onDelete("restrict"),
        check("bulletins_title_len", sql`char_length(${t.title}) between 1 and 255`),
        check("bulletins_kind", sql`${t.kind} in ('pdf', 'text')`),
        check(
          "bulletins_status",
          sql`${t.status} in ('draft', 'scheduled', 'published', 'archived')`,
        ),
        check("bulletins_views", sql`${t.views} >= 0`),
        check("bulletins_downloads", sql`${t.downloads} >= 0`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return {
    serviceTimes,
    bulletins,
  };
}
