import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import recordsModule from "../module.manifest.js";
import { CERTIFICATE_DELIVERY_METHODS, CERTIFICATE_STATUSES, recordsTables } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(HERE, "../../../../packages/db/drizzle/0056_certifications.sql");

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", { orgId: uuid("org_id"), id: uuid("id") });
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return recordsTables(app, { persons, files });
}

// The classification of every column, restated here from the spec's Data section so a change to
// the manifest alone fails this test.
const CLASSES: Record<string, string> = {
  "certificate_requests.org_id": "internal",
  "certificate_requests.community_id": "internal",
  "certificate_requests.id": "internal",
  "certificate_requests.reference_no": "internal",
  "certificate_requests.contact_id": "internal",
  "certificate_requests.user_id": "internal",
  "certificate_requests.is_child": "internal",
  "certificate_requests.document_type": "restricted",
  "certificate_requests.details": "restricted",
  "certificate_requests.child_details": "restricted",
  "certificate_requests.delivery_method": "internal",
  "certificate_requests.status": "internal",
  "certificate_requests.estimated_days": "internal",
  "certificate_requests.file_id": "internal",
  "certificate_requests.created_at": "internal",
  "certificate_requests.updated_at": "internal",
  "certificate_request_keys.org_id": "internal",
  "certificate_request_keys.community_id": "internal",
  "certificate_request_keys.id": "internal",
  "certificate_request_keys.request_id": "internal",
  "certificate_request_keys.wrapped": "internal",
  "certificate_request_keys.key_version": "internal",
  "certificate_request_keys.parent_key_id": "internal",
};

describe("records schema", () => {
  it("has org_id and community_id on both tables", () => {
    for (const table of Object.values(tables())) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, as the spec's Data section says", () => {
    const { certificateRequests, certificateRequestKeys } = tables();
    const declared = [
      ...Object.values(getTableColumns(certificateRequests)).map(
        (c) => `certificate_requests.${c.name}`,
      ),
      ...Object.values(getTableColumns(certificateRequestKeys)).map(
        (c) => `certificate_request_keys.${c.name}`,
      ),
    ];
    expect(Object.keys(recordsModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    expect(recordsModule.dataClasses).toEqual(CLASSES);
  });

  it("holds every sealed column as restricted and no column as public", () => {
    for (const column of ["document_type", "details", "child_details"]) {
      expect(recordsModule.dataClasses?.[`certificate_requests.${column}`]).toBe("restricted");
    }
    expect(Object.values(recordsModule.dataClasses ?? {})).not.toContain("public");
  });

  it("declares the one permission and no feature, event or website key", () => {
    expect(recordsModule.key).toBe("records");
    expect(recordsModule.permissions).toEqual(["certifications.manage"]);
    expect(recordsModule.features).toEqual([]);
    expect(recordsModule.publishes).toEqual([]);
    expect(recordsModule.subscribes).toEqual([]);
    expect(recordsModule.website).toBeUndefined();
  });

  it("has the five statuses and the two delivery methods", () => {
    expect(CERTIFICATE_STATUSES).toEqual([
      "PENDING",
      "PROCESSING",
      "COMPLETED",
      "CANCELLED",
      "REJECTED",
    ]);
    expect(CERTIFICATE_DELIVERY_METHODS).toEqual(["EMAIL", "PICKUP"]);
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(path.join(HERE, "schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("certifications migration 0055 text", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("enables and forces row level security on both tables, with one community policy each", () => {
    for (const table of ["certificate_requests", "certificate_request_keys"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });

  it("restricts the contact, restricts the file and cascades the key", () => {
    expect(sql).toContain(
      'FOREIGN KEY ("org_id","contact_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("org_id","community_id","request_id") REFERENCES "app"."certificate_requests"("org_id","community_id","id") ON DELETE cascade',
    );
  });

  it("grants the app role four updatable columns on requests and none on keys", () => {
    expect(sql).toContain("REVOKE UPDATE, TRUNCATE ON TABLE app.certificate_requests FROM app");
    expect(sql).toContain(
      "GRANT UPDATE (status, estimated_days, file_id, updated_at) ON app.certificate_requests TO app",
    );
    expect(sql).toContain("REVOKE UPDATE, TRUNCATE ON TABLE app.certificate_request_keys FROM app");
  });
});
