import { encryptedColumn } from "@community-hub/db";
import { getTableColumns } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { supportTables } from "../db/schema.js";
import supportModule from "../module.manifest.js";

describe("support manifest", () => {
  it("declares the support module with a class for every column of both tables (pin 6)", () => {
    expect(supportModule).toEqual({
      key: "support",
      version: 1,
      requires: ["core.people", "core.access"],
      publishes: [],
      subscribes: [],
      ports: [],
      features: [],
      permissions: [],
      dataClasses: {
        "support_requests.org_id": "internal",
        "support_requests.community_id": "internal",
        "support_requests.id": "internal",
        "support_requests.reference": "internal",
        "support_requests.created_by_user_id": "internal",
        "support_requests.category": "internal",
        "support_requests.status": "internal",
        "support_requests.subject": "confidential",
        "support_requests.created_at": "internal",
        "support_requests.updated_at": "internal",
        "support_requests.closed_at": "internal",
        "support_requests.subject_removed_at": "internal",
        "support_requests.subject_removed_by_kind": "internal",
        "support_request_messages.org_id": "internal",
        "support_request_messages.community_id": "internal",
        "support_request_messages.id": "internal",
        "support_request_messages.request_id": "internal",
        "support_request_messages.author_kind": "internal",
        "support_request_messages.author_user_id": "internal",
        "support_request_messages.body": "confidential",
        "support_request_messages.created_at": "internal",
        "support_request_messages.removed_at": "internal",
        "support_request_messages.removed_by_kind": "internal",
      },
    });
  });

  it("lists exactly the columns of the schema, and only subject and body are confidential (pin 6)", () => {
    const tables = supportTables(pgSchema("app"), { encryptedColumn });
    const schemaKeys = [
      ...Object.values(getTableColumns(tables.supportRequests)).map(
        (column) => `support_requests.${column.name}`,
      ),
      ...Object.values(getTableColumns(tables.supportRequestMessages)).map(
        (column) => `support_request_messages.${column.name}`,
      ),
    ];
    const classes = supportModule.dataClasses;
    expect(Object.keys(classes ?? {}).sort()).toEqual([...schemaKeys].sort());
    const confidential = Object.entries(classes ?? {})
      .filter(([, value]) => value === "confidential")
      .map(([key]) => key)
      .sort();
    expect(confidential).toEqual(["support_request_messages.body", "support_requests.subject"]);
    for (const [key, value] of Object.entries(classes ?? {})) {
      if (!confidential.includes(key)) {
        expect(value, key).toBe("internal");
      }
    }
  });
});
