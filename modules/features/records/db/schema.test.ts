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

const RECORD_COLUMNS = [
  "org_id",
  "community_id",
  "id",
  "version",
  "title",
  "due_date",
  "notify_before_days",
  "remind_on",
  "auto_renewal",
  "closed_as",
  "created_by",
  "created_at",
  "updated_at",
  "reminded_at",
  "reminder_next_at",
  "reminder_attempts",
  "deleted_at",
  "deleted_by",
];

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
  ...Object.fromEntries(RECORD_COLUMNS.map((column) => [`records.${column}`, "internal"])),
  "record_documents.org_id": "internal",
  "record_documents.community_id": "internal",
  "record_documents.id": "internal",
  "record_documents.record_id": "internal",
  "record_documents.file_id": "internal",
  "record_documents.name": "confidential",
  "record_documents.created_by": "internal",
  "record_documents.created_at": "internal",
};

describe("records schema", () => {
  it("has org_id and community_id on every table", () => {
    for (const table of Object.values(tables())) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, as the spec's Data section says", () => {
    const { certificateRequests, certificateRequestKeys, records, recordDocuments } = tables();
    const declared = [
      ...Object.values(getTableColumns(records)).map((c) => `records.${c.name}`),
      ...Object.values(getTableColumns(recordDocuments)).map((c) => `record_documents.${c.name}`),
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

  it("declares the two permissions, the Records plan key, and no event or website key", () => {
    expect(recordsModule.key).toBe("records");
    expect(recordsModule.permissions).toEqual(["certifications.manage", "records.manage"]);
    expect(recordsModule.features).toEqual(["module.records"]);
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

describe("records migration 0071 text", () => {
  const sql = readFileSync(
    path.resolve(HERE, "../../../../packages/db/drizzle/0071_records.sql"),
    "utf8",
  );

  it("enables and forces row level security on both tables, with one community policy each", () => {
    for (const table of ["records", "record_documents"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });

  it("restricts both keys of a document and grants updates by column", () => {
    expect(sql).toContain(
      'FOREIGN KEY ("org_id","community_id","record_id") REFERENCES "app"."records"("org_id","community_id","id") ON DELETE restrict',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict',
    );
    expect(sql).toContain("REVOKE UPDATE, TRUNCATE ON TABLE app.records, app.record_documents");
    expect(sql).toContain("GRANT DELETE ON TABLE app.records, app.record_documents TO app");
  });
});
