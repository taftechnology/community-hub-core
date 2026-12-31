import { sql, type SQL } from "drizzle-orm";
import {
  check,
  index,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export function websiteTables(app: PgSchema) {
  const websites = app
    .table(
      "websites",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        siteId: text("site_id").notNull(),
        address: text("address").notNull(),
        state: text("state").notNull().default("ready"),
        firstPublishedAt: timestamp("first_published_at", { withTimezone: true, mode: "date" }),
        lastPublishedAt: timestamp("last_published_at", { withTimezone: true, mode: "date" }),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // When Jellycube was last asked about it.
        checkedAt: timestamp("checked_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        // One website for each community.
        primaryKey({ columns: [t.orgId, t.communityId] }),
        // One community for each website.
        uniqueIndex("websites_site_id_unique").on(t.siteId),
        index("websites_checked_idx").on(t.checkedAt),
        check("websites_state", sql`${t.state} in ('ready', 'suspended')`),
        check(
          "websites_address",
          sql`${t.address} ~ '^https://[^/]+$' and char_length(${t.address}) <= 300`,
        ),
        check(
          "websites_published_pair",
          sql`(${t.firstPublishedAt} is null) = (${t.lastPublishedAt} is null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { websites };
}
