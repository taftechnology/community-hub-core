import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blindIndexColumn, encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import communicationsModule from "../module.manifest.js";
import { BROADCAST_STATUSES, RECIPIENT_STATUSES, communicationsTables } from "./schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tables = communicationsTables(pgSchema("app"), { encryptedColumn, blindIndexColumn });

// Restated from the spec's Data section, so a change to the manifest alone fails this test.
const INTERNAL = [
  "broadcasts.org_id",
  "broadcasts.community_id",
  "broadcasts.id",
  "broadcasts.client_key",
  "broadcasts.created_by",
  "broadcasts.status",
  "broadcasts.stop_reason",
  "broadcasts.scheduled_at",
  "broadcasts.started_at",
  "broadcasts.finished_at",
  "broadcasts.deleted_at",
  "broadcasts.next_attempt_at",
  "broadcasts.lease_token",
  "broadcasts.lease_until",
  "broadcasts.people_count",
  "broadcasts.sent_count",
  "broadcasts.failed_count",
  "broadcasts.unsure_count",
  "broadcasts.not_sent_count",
  "broadcast_recipients.org_id",
  "broadcast_recipients.community_id",
  "broadcast_recipients.broadcast_id",
  "broadcast_recipients.person_id",
  "broadcast_recipients.status",
  "broadcast_recipients.attempted_at",
  "broadcast_recipients.token_hash",
  "email_unsubscribes.org_id",
  "email_unsubscribes.community_id",
  "email_unsubscribes.person_id",
  "email_unsubscribes.created_at",
  "email_unsubscribes.source",
];
const CLASSES: Record<string, string> = {
  ...Object.fromEntries(INTERNAL.map((column) => [column, "internal"])),
  "broadcasts.subject": "confidential",
  "broadcasts.body": "confidential",
  "email_unsubscribes.email_bidx": "confidential-blind",
};

describe("communications schema", () => {
  it("has org_id and community_id on all three tables", () => {
    expect(Object.keys(tables)).toEqual(["broadcasts", "broadcastRecipients", "emailUnsubscribes"]);
    for (const table of Object.values(tables)) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, as the spec's Data section says", () => {
    const declared = [
      ["broadcasts", tables.broadcasts],
      ["broadcast_recipients", tables.broadcastRecipients],
      ["email_unsubscribes", tables.emailUnsubscribes],
    ].flatMap(([name, table]) =>
      Object.values(getTableColumns(table as typeof tables.broadcasts)).map(
        (c) => `${name as string}.${c.name}`,
      ),
    );
    expect(Object.keys(CLASSES).sort()).toEqual(declared.sort());
    expect(communicationsModule.dataClasses).toEqual(CLASSES);
  });

  it("seals the subject and message under their own labels and holds no readable address", () => {
    expect(labelOf(tables.broadcasts.subject)).toBe("communications.broadcasts.subject");
    expect(labelOf(tables.broadcasts.body)).toBe("communications.broadcasts.body");
    for (const table of Object.values(tables)) {
      expect(Object.values(getTableColumns(table)).map((c) => c.name)).not.toContain("email");
    }
  });

  it("declares the permission and the feature, and no event or website key", () => {
    expect(communicationsModule.key).toBe("communications");
    expect(communicationsModule.permissions).toEqual(["broadcasts.send"]);
    expect(communicationsModule.features).toEqual(["communications.email"]);
    expect(communicationsModule.publishes).toEqual([]);
    expect(communicationsModule.subscribes).toEqual([]);
    expect(communicationsModule.website).toBeUndefined();
  });

  it("has the four message statuses and the six recipient statuses", () => {
    expect(BROADCAST_STATUSES).toEqual(["scheduled", "sending", "sent", "stopped"]);
    expect(RECIPIENT_STATUSES).toEqual([
      "pending",
      "sending",
      "sent",
      "failed",
      "unsure",
      "skipped",
    ]);
  });

  it("has no db value import in the schema source", () => {
    const source = readFileSync(path.join(HERE, "schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});

describe("broadcasts migration 0062 text", () => {
  const sql = readFileSync(
    path.resolve(HERE, "../../../../packages/db/drizzle/0062_broadcasts.sql"),
    "utf8",
  );

  it("enables and forces row level security on all three tables, with a community policy each", () => {
    for (const table of ["broadcasts", "broadcast_recipients", "email_unsubscribes"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });
});
