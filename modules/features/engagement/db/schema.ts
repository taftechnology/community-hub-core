import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  time,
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

// Deleted items and what belongs to them are hidden from `app` unless the transaction asked
// (ADR 0056). An unset or empty setting means no.
function shownDeleted(deletedAt: PgColumn): SQL {
  return sql`${deletedAt} is null or current_setting('app.show_deleted', true) = 'on'`;
}

function hideDeleted(shown: SQL) {
  return pgPolicy("hide_deleted", {
    as: "restrictive",
    for: "all",
    to: "app",
    using: shown,
    withCheck: shown,
  });
}

export interface EngagementSchemaRefs {
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
  readonly persons: {
    readonly orgId: PgColumn;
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
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
        deletedBy: uuid("deleted_by"),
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
        check("bulletins_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const notices = app
    .table(
      "notices",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        title: text("title").notNull(),
        bodyHtml: text("body_html").notNull(),
        link: text("link"),
        category: text("category").notNull(),
        priority: text("priority").notNull(),
        publishDate: date("publish_date", { mode: "string" }).notNull(),
        expiryDate: date("expiry_date", { mode: "string" }),
        isActive: boolean("is_active").notNull(),
        approvalStatus: text("approval_status").notNull(),
        // Identity user IDs, kept as they are. No foreign key: the list shows "Unknown" when the
        // user no longer resolves.
        approvedBy: uuid("approved_by"),
        approvedAt: timestamp("approved_at", { withTimezone: true, mode: "date" }),
        rejectReason: text("reject_reason"),
        pinnedAt: timestamp("pinned_at", { withTimezone: true, mode: "date" }),
        authorUserId: uuid("author_user_id").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        // Counted by the view route only, never taken from a request body.
        views: integer("views").default(0).notNull(),
        // The version used by update, approve and reject. Pin, unpin and a counted view leave it.
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        index("notices_list_idx").on(
          t.orgId,
          t.communityId,
          t.publishDate.desc().nullsFirst(),
          t.id,
        ),
        check("notices_title_len", sql`char_length(${t.title}) between 1 and 30`),
        check("notices_body_html_len", sql`char_length(${t.bodyHtml}) between 1 and 20000`),
        check("notices_link_https", sql`${t.link} is null or ${t.link} like 'https://%'`),
        check("notices_link_len", sql`${t.link} is null or char_length(${t.link}) <= 2048`),
        check(
          "notices_category",
          sql`${t.category} in ('announcement', 'ministry', 'facility', 'event', 'general', 'emergency')`,
        ),
        check("notices_priority", sql`${t.priority} in ('high', 'medium', 'low')`),
        check(
          "notices_approval_status",
          sql`${t.approvalStatus} in ('pending', 'approved', 'rejected')`,
        ),
        check(
          "notices_expiry_after_publish",
          sql`${t.expiryDate} is null or ${t.expiryDate} >= ${t.publishDate}`,
        ),
        check(
          "notices_approved_by",
          sql`(${t.approvalStatus} = 'approved') = (${t.approvedBy} is not null)`,
        ),
        check("notices_approved_stamp", sql`(${t.approvedBy} is null) = (${t.approvedAt} is null)`),
        check(
          "notices_reject_reason",
          sql`${t.rejectReason} is null or ${t.approvalStatus} = 'rejected'`,
        ),
        check(
          "notices_reject_reason_len",
          sql`${t.rejectReason} is null or char_length(${t.rejectReason}) between 1 and 500`,
        ),
        check("notices_views", sql`${t.views} >= 0`),
        check("notices_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const events = app
    .table(
      "events",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        title: text("title").notNull(),
        description: text("description"),
        categories: text("categories").array().default([]).notNull(),
        tags: text("tags").array().default([]).notNull(),
        startDate: date("start_date", { mode: "string" }),
        startTime: time("start_time"),
        endDate: date("end_date", { mode: "string" }),
        endTime: time("end_time"),
        locationType: text("location_type").default("physical").notNull(),
        address: text("address"),
        city: text("city"),
        state: text("state"),
        postcode: text("postcode"),
        onlinePlatform: text("online_platform"),
        meetingLink: text("meeting_link"),
        capacity: integer("capacity"),
        requireRsvp: boolean("require_rsvp").default(true).notNull(),
        externalTicketingUrl: text("external_ticketing_url"),
        videoUrl: text("video_url"),
        status: text("status").notNull(),
        publishAt: timestamp("publish_at", { withTimezone: true, mode: "date" }),
        // Counted by the view route only, never taken from a request body.
        views: integer("views").default(0).notNull(),
        // The identity user ID, kept as is. No foreign key: the list shows "Unknown" when the
        // user no longer resolves.
        authorUserId: uuid("author_user_id").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("events_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        index("events_list_idx").on(t.orgId, t.communityId, t.startDate.desc().nullsFirst(), t.id),
        check("events_title_len", sql`char_length(${t.title}) between 1 and 255`),
        check(
          "events_description_len",
          sql`${t.description} is null or char_length(${t.description}) <= 5000`,
        ),
        check("events_categories_len", sql`cardinality(${t.categories}) <= 20`),
        check("events_tags_len", sql`cardinality(${t.tags}) <= 20`),
        check(
          "events_end_after_start",
          sql`${t.startDate} is null or ${t.endDate} is null or ${t.endDate} >= ${t.startDate}`,
        ),
        check("events_location_type", sql`${t.locationType} in ('physical', 'online', 'hybrid')`),
        check("events_address_len", sql`${t.address} is null or char_length(${t.address}) <= 255`),
        check("events_city_len", sql`${t.city} is null or char_length(${t.city}) <= 255`),
        check("events_state_len", sql`${t.state} is null or char_length(${t.state}) <= 255`),
        check(
          "events_postcode_len",
          sql`${t.postcode} is null or char_length(${t.postcode}) <= 20`,
        ),
        check(
          "events_online_platform_len",
          sql`${t.onlinePlatform} is null or char_length(${t.onlinePlatform}) <= 255`,
        ),
        check(
          "events_meeting_link_https",
          sql`${t.meetingLink} is null or ${t.meetingLink} like 'https://%'`,
        ),
        check(
          "events_meeting_link_len",
          sql`${t.meetingLink} is null or char_length(${t.meetingLink}) <= 2048`,
        ),
        check("events_capacity", sql`${t.capacity} is null or ${t.capacity} between 1 and 100000`),
        check(
          "events_external_ticketing_url_https",
          sql`${t.externalTicketingUrl} is null or ${t.externalTicketingUrl} like 'https://%'`,
        ),
        check(
          "events_external_ticketing_url_len",
          sql`${t.externalTicketingUrl} is null or char_length(${t.externalTicketingUrl}) <= 2048`,
        ),
        check(
          "events_video_url_https",
          sql`${t.videoUrl} is null or ${t.videoUrl} like 'https://%'`,
        ),
        check(
          "events_video_url_len",
          sql`${t.videoUrl} is null or char_length(${t.videoUrl}) <= 2048`,
        ),
        check("events_status", sql`${t.status} in ('draft', 'published')`),
        check("events_publish_at", sql`(${t.status} = 'published') = (${t.publishAt} is not null)`),
        check(
          "events_published_complete",
          sql`${t.status} = 'draft' or (${t.startDate} is not null and ${t.endDate} is not null and ${t.description} is not null and cardinality(${t.categories}) >= 1)`,
        ),
        check("events_views", sql`${t.views} >= 0`),
        check("events_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const eventRsvps = app
    .table(
      "event_rsvps",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        eventId: uuid("event_id").notNull(),
        personId: uuid("person_id").notNull(),
        status: text("status").notNull(),
        // Null for a public RSVP (source = 'public'); the pair check below keeps the two in step.
        addedByUserId: uuid("added_by_user_id"),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        source: text("source").notNull().default("staff"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        uniqueIndex("event_rsvps_event_person_unique").on(t.orgId, t.eventId, t.personId),
        index("event_rsvps_event_status_idx").on(t.orgId, t.communityId, t.eventId, t.status),
        foreignKey({
          columns: [t.orgId, t.communityId, t.eventId],
          foreignColumns: [events.orgId, events.communityId, events.id],
          name: "event_rsvps_event_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "event_rsvps_person_fk",
        }).onDelete("restrict"),
        check(
          "event_rsvps_status",
          sql`${t.status} in ('attending', 'maybe', 'pending', 'declined')`,
        ),
        check("event_rsvps_source", sql`${t.source} in ('staff', 'public', 'member', 'app_guest')`),
        check(
          "event_rsvps_source_actor",
          sql`(${t.source} = 'staff') = (${t.addedByUserId} is not null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.eventId} in (select p.id from app.events p)`),
      ],
    )
    .enableRLS();

  // The pictures of an event (spec 2026-12-25-event-images). A public copy exists only for a
  // picture a person confirmed shows no child; the database refuses a key without that.
  const eventPictures = app
    .table(
      "event_pictures",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        eventId: uuid("event_id").notNull(),
        role: text("role").notNull(),
        position: integer("position").notNull(),
        fileId: uuid("file_id").notNull(),
        alt: text("alt"),
        publicObjectKey: text("public_object_key"),
        noChildrenConfirmedAt: timestamp("no_children_confirmed_at", {
          withTimezone: true,
          mode: "date",
        }),
        noChildrenConfirmedByUserId: uuid("no_children_confirmed_by_user_id"),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("event_pictures_file_id_unique").on(t.fileId),
        uniqueIndex("event_pictures_one_banner")
          .on(t.orgId, t.eventId)
          .where(sql`${t.role} = 'banner'`),
        index("event_pictures_event_idx").on(t.orgId, t.communityId, t.eventId),
        foreignKey({
          columns: [t.orgId, t.communityId, t.eventId],
          foreignColumns: [events.orgId, events.communityId, events.id],
          name: "event_pictures_event_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "event_pictures_file_fk",
        }).onDelete("restrict"),
        check("event_pictures_role", sql`${t.role} in ('banner', 'gallery')`),
        check("event_pictures_position", sql`${t.position} between 0 and 11`),
        check(
          "event_pictures_alt_len",
          sql`${t.alt} is null or char_length(${t.alt}) between 1 and 200`,
        ),
        check(
          "event_pictures_confirmation_pair",
          sql`(${t.noChildrenConfirmedAt} is null) = (${t.noChildrenConfirmedByUserId} is null)`,
        ),
        check(
          "event_pictures_public_needs_confirmation",
          sql`${t.publicObjectKey} is null or ${t.noChildrenConfirmedAt} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.eventId} in (select p.id from app.events p)`),
      ],
    )
    .enableRLS();

  return {
    serviceTimes,
    bulletins,
    notices,
    events,
    eventRsvps,
    eventPictures,
  };
}
