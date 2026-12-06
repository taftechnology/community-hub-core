import { describe, expect, it } from "vitest";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import engagementModule from "../module.manifest.js";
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
      permissions: ["service_times.manage", "bulletins.manage"],
      website: { collections: ["engagement.service_times", "engagement.bulletins"] },
      dataClasses: {
        "service_times.org_id": "internal",
        "service_times.community_id": "internal",
        "service_times.content_html": "public",
        "service_times.version": "internal",
        "service_times.created_at": "internal",
        "service_times.updated_at": "internal",
        ...BULLETIN_CLASSES,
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
    ];
    expect(Object.keys(engagementModule.dataClasses ?? {}).sort()).toEqual(expectedColumns.sort());
  });

  it("registers engagement.permission.denied as an audit action and purpose", () => {
    expect(isAuditAction("engagement.permission.denied")).toBe(true);
    expect(isAuditPurpose("engagement.permission.denied")).toBe(true);
  });
});
