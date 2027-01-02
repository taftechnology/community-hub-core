import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import engagementModule from "../module.manifest.js";
import { engagementTables } from "../db/schema.js";
import "../public/index.js";

const BULLETIN_CLASSES = {
  "bulletins.org_id": "internal",
  "bulletins.community_id": "internal",
  "bulletins.id": "internal",
  "bulletins.title": "public",
  "bulletins.kind": "internal",
  "bulletins.body_html": "public",
  "bulletins.file_id": "internal",
  "bulletins.status": "internal",
  "bulletins.publish_date": "public",
  "bulletins.publish_at": "internal",
  "bulletins.published_at": "public",
  "bulletins.public_object_key": "internal",
  "bulletins.views": "internal",
  "bulletins.downloads": "internal",
  "bulletins.author_user_id": "internal",
  "bulletins.created_at": "internal",
  "bulletins.updated_at": "internal",
  "bulletins.deleted_at": "internal",
  "bulletins.deleted_by": "internal",
};

// The spec's Data table: the title, description, link, category, priority and publish date are
// `public` (text a community writes to show on its website); every other column is `internal`.
const NOTICE_CLASSES = {
  "notices.org_id": "internal",
  "notices.community_id": "internal",
  "notices.id": "internal",
  "notices.title": "public",
  "notices.body_html": "public",
  "notices.link": "public",
  "notices.category": "public",
  "notices.priority": "public",
  "notices.publish_date": "public",
  "notices.expiry_date": "internal",
  "notices.is_active": "internal",
  "notices.approval_status": "internal",
  "notices.approved_by": "internal",
  "notices.approved_at": "internal",
  "notices.reject_reason": "internal",
  "notices.pinned_at": "internal",
  "notices.author_user_id": "internal",
  "notices.created_at": "internal",
  "notices.views": "internal",
  "notices.updated_at": "internal",
  "notices.deleted_at": "internal",
  "notices.deleted_by": "internal",
};

const EVENT_CLASSES = {
  "events.org_id": "internal",
  "events.community_id": "internal",
  "events.id": "internal",
  "events.title": "public",
  "events.description": "public",
  "events.categories": "public",
  "events.tags": "public",
  "events.start_date": "public",
  "events.start_time": "public",
  "events.end_date": "public",
  "events.end_time": "public",
  "events.location_type": "public",
  "events.address": "public",
  "events.city": "public",
  "events.state": "public",
  "events.postcode": "public",
  "events.online_platform": "public",
  "events.meeting_link": "public",
  "events.capacity": "public",
  "events.require_rsvp": "public",
  "events.external_ticketing_url": "public",
  "events.video_url": "public",
  "events.status": "internal",
  "events.publish_at": "internal",
  "events.views": "internal",
  "events.author_user_id": "internal",
  "events.created_at": "internal",
  "events.updated_at": "internal",
  "events.deleted_at": "internal",
  "events.deleted_by": "internal",
};

const EVENT_RSVP_CLASSES = {
  "event_rsvps.org_id": "internal",
  "event_rsvps.community_id": "internal",
  "event_rsvps.id": "internal",
  "event_rsvps.event_id": "internal",
  "event_rsvps.person_id": "internal",
  "event_rsvps.status": "internal",
  "event_rsvps.added_by_user_id": "internal",
  "event_rsvps.created_at": "internal",
  "event_rsvps.source": "internal",
};

const EVENT_PICTURE_CLASSES = {
  "event_pictures.org_id": "internal",
  "event_pictures.community_id": "internal",
  "event_pictures.id": "internal",
  "event_pictures.event_id": "internal",
  "event_pictures.role": "internal",
  "event_pictures.position": "internal",
  "event_pictures.file_id": "internal",
  "event_pictures.alt": "public",
  "event_pictures.public_object_key": "internal",
  "event_pictures.no_children_confirmed_at": "internal",
  "event_pictures.no_children_confirmed_by_user_id": "internal",
  "event_pictures.created_at": "internal",
};

function engagementTestRefs(app: ReturnType<typeof pgSchema>) {
  return {
    files: app.table("files", {
      orgId: uuid("org_id").notNull(),
      communityId: uuid("community_id").notNull(),
      id: uuid("id").notNull(),
    }),
    persons: app.table("persons", {
      orgId: uuid("org_id").notNull(),
      id: uuid("id").notNull(),
    }),
  };
}

describe("engagement manifest", () => {
  it("declares the engagement module manifest with all data classes (pin 25)", () => {
    expect(engagementModule).toEqual({
      key: "engagement",
      version: 1,
      requires: ["core.usage", "core.files", "core.people"],
      publishes: [],
      subscribes: [],
      ports: [],
      features: ["module.engagement"],
      permissions: [
        "service_times.manage",
        "bulletins.manage",
        "notices.manage",
        "notices.approve",
        "events.manage",
      ],
      website: {
        collections: [
          "engagement.service_times",
          "engagement.bulletins",
          "engagement.notices",
          "engagement.events",
        ],
      },
      dataClasses: {
        "service_times.org_id": "internal",
        "service_times.community_id": "internal",
        "service_times.content_html": "public",
        "service_times.version": "internal",
        "service_times.created_at": "internal",
        "service_times.updated_at": "internal",
        ...BULLETIN_CLASSES,
        ...NOTICE_CLASSES,
        ...EVENT_CLASSES,
        ...EVENT_RSVP_CLASSES,
        ...EVENT_PICTURE_CLASSES,
      },
    });
  });

  it("dataClasses covers every column of every table of the module and nothing else", () => {
    const expectedColumns = [
      "service_times.org_id",
      "service_times.community_id",
      "service_times.content_html",
      "service_times.version",
      "service_times.created_at",
      "service_times.updated_at",
      ...Object.keys(BULLETIN_CLASSES),
      ...Object.keys(NOTICE_CLASSES),
      ...Object.keys(EVENT_CLASSES),
      ...Object.keys(EVENT_RSVP_CLASSES),
      ...Object.keys(EVENT_PICTURE_CLASSES),
    ];
    expect(Object.keys(engagementModule.dataClasses ?? {}).sort()).toEqual(expectedColumns.sort());
  });

  // Pin 12: every column of the notices table is classified, with the class the spec gives.
  it("classifies every column of app.notices as the spec says (pin 12)", () => {
    const app = pgSchema("app");
    const refs = engagementTestRefs(app);
    const tables = engagementTables(app, refs);
    const columns = Object.values(getTableColumns(tables.notices)).map(
      (column) => `notices.${column.name}`,
    );
    expect(columns.length).toBeGreaterThan(0);
    const classes = engagementModule.dataClasses ?? {};
    for (const column of columns) {
      expect(classes[column], column).toBe(
        (NOTICE_CLASSES as Record<string, string>)[column] ?? "missing",
      );
    }
    expect(Object.keys(NOTICE_CLASSES).sort()).toEqual([...columns].sort());
    const publicColumns = columns.filter((column) => classes[column] === "public");
    expect(publicColumns).toEqual([
      "notices.title",
      "notices.body_html",
      "notices.link",
      "notices.category",
      "notices.priority",
      "notices.publish_date",
    ]);
  });

  it("pin 17: classifies every column of app.events and app.event_rsvps as the spec says, keeping events.views internal", () => {
    const app = pgSchema("app");
    const refs = engagementTestRefs(app);
    const tables = engagementTables(app, refs);
    const classes = engagementModule.dataClasses ?? {};

    const eventCols = Object.values(getTableColumns(tables.events)).map(
      (column) => `events.${column.name}`,
    );
    expect(eventCols.length).toBe(30);
    for (const column of eventCols) {
      expect(classes[column], column).toBe(
        (EVENT_CLASSES as Record<string, string>)[column] ?? "missing",
      );
    }
    expect(Object.keys(EVENT_CLASSES).sort()).toEqual([...eventCols].sort());
    expect(eventCols.filter((column) => classes[column] === "public")).toEqual([
      "events.title",
      "events.description",
      "events.categories",
      "events.tags",
      "events.start_date",
      "events.start_time",
      "events.end_date",
      "events.end_time",
      "events.location_type",
      "events.address",
      "events.city",
      "events.state",
      "events.postcode",
      "events.online_platform",
      "events.meeting_link",
      "events.capacity",
      "events.require_rsvp",
      "events.external_ticketing_url",
      "events.video_url",
    ]);
    expect(classes["events.views"]).toBe("internal");

    const rsvpCols = Object.values(getTableColumns(tables.eventRsvps)).map(
      (column) => `event_rsvps.${column.name}`,
    );
    expect(rsvpCols.length).toBe(9);
    for (const column of rsvpCols) {
      expect(classes[column], column).toBe("internal");
    }
    expect(Object.keys(EVENT_RSVP_CLASSES).sort()).toEqual([...rsvpCols].sort());
  });

  it("pin 20: declares events.manage, engagement.events collection and core.people in requires", () => {
    expect(engagementModule.permissions).toContain("events.manage");
    expect(engagementModule.website?.collections).toContain("engagement.events");
    expect(engagementModule.requires).toContain("core.people");
  });

  // Pin 93 (manifest half): the view counter is internal, never public.
  it("keeps notices.views internal (pin 93)", () => {
    expect(engagementModule.dataClasses?.["notices.views"]).toBe("internal");
  });

  it("declares both notice permissions and the notices collection", () => {
    expect(engagementModule.permissions).toEqual(
      expect.arrayContaining(["notices.manage", "notices.approve"]),
    );
    expect(engagementModule.website?.collections).toContain("engagement.notices");
  });

  it("registers engagement.permission.denied as an audit action and purpose", () => {
    expect(isAuditAction("engagement.permission.denied")).toBe(true);
    expect(isAuditPurpose("engagement.permission.denied")).toBe(true);
  });
});
