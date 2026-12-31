import { sql, type SQL } from "drizzle-orm";
import {
  check,
  index,
  pgPolicy,
  primaryKey,
  smallint,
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
        // Our id for this attempt, and the key that keeps a retry from making a second website.
        siteRef: uuid("site_ref").notNull(),
        siteId: text("site_id"),
        label: text("label").notNull(),
        address: text("address"),
        state: text("state").notNull().default("requested"),
        problem: text("problem"),
        percent: smallint("percent"),
        stage: text("stage"),
        firstPublishedAt: timestamp("first_published_at", { withTimezone: true, mode: "date" }),
        lastPublishedAt: timestamp("last_published_at", { withTimezone: true, mode: "date" }),
        requestedByUserId: uuid("requested_by_user_id").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // When Jellycube was last asked about it.
        checkedAt: timestamp("checked_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        // One website for each community.
        primaryKey({ columns: [t.orgId, t.communityId] }),
        uniqueIndex("websites_site_ref_unique").on(t.siteRef),
        uniqueIndex("websites_site_id_unique")
          .on(t.siteId)
          .where(sql`${t.siteId} is not null`),
        index("websites_checked_idx").on(t.checkedAt),
        check(
          "websites_state",
          sql`${t.state} in ('requested', 'building', 'ready', 'failed', 'suspended', 'removing')`,
        ),
        check(
          "websites_problem",
          sql`${t.problem} is null or ${t.problem} in ('build_failed', 'address_taken', 'address_invalid', 'limit_reached', 'refused')`,
        ),
        check("websites_problem_pair", sql`(${t.problem} is not null) = (${t.state} = 'failed')`),
        check(
          "websites_site_id_pair",
          sql`${t.siteId} is not null or ${t.state} in ('requested', 'failed')`,
        ),
        check(
          "websites_label",
          sql`${t.label} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(${t.label}) between 3 and 63`,
        ),
        check(
          "websites_address",
          sql`${t.address} is null or (${t.address} ~ '^https://[^/]+$' and char_length(${t.address}) <= 300)`,
        ),
        check("websites_percent", sql`${t.percent} is null or ${t.percent} between 0 and 100`),
        check("websites_stage_len", sql`${t.stage} is null or char_length(${t.stage}) <= 80`),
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
