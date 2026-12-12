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
};

describe("engagement manifest", () => {
  it("declares the engagement module manifest with all data classes (pin 25)", () => {
    expect(engagementModule).toEqual({
      key: "engagement",
      version: 1,
      requires: ["core.usage", "core.files"],
      publishes: [],
      subscribes: [],
      ports: [],
      features: ["module.engagement"],
      permissions: [
        "service_times.manage",
        "bulletins.manage",
        "notices.manage",
        "notices.approve",
      ],
      website: {
        collections: ["engagement.service_times", "engagement.bulletins", "engagement.notices"],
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
    ];
    expect(Object.keys(engagementModule.dataClasses ?? {}).sort()).toEqual(expectedColumns.sort());
  });

  // Pin 12: every column of the notices table is classified, with the class the spec gives.
  it("classifies every column of app.notices as the spec says (pin 12)", () => {
    const app = pgSchema("app");
    const tables = engagementTables(app, {
      files: app.table("files", {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
      }),
    });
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
