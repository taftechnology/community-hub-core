import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blindIndexColumn, encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns, type SQL } from "drizzle-orm";
import { getTableConfig, PgDialect, pgSchema } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import communicationsModule from "../module.manifest.js";
import {
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_CHANNELS,
  ANNOUNCEMENT_ITEM_TYPES,
  ANNOUNCEMENT_OUTCOMES,
  BROADCAST_AUDIENCES,
  BROADCAST_KINDS,
  BROADCAST_STATUSES,
  MAX_AUDIENCE_CONTACTS,
  MAX_AUDIENCE_GROUPS,
  RECIPIENT_STATUSES,
  communicationsTables,
} from "./schema.js";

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
  "email_unsubscribes.lifted_at",
  "broadcasts.kind",
  "broadcasts.item_type",
  "broadcasts.item_id",
  "broadcasts.audience",
  "broadcasts.audience_ids",
  "announcements.org_id",
  "announcements.community_id",
  "announcements.item_type",
  "announcements.item_id",
  "announcements.channel",
  "announcements.enabled",
  "announcements.audience",
  "announcements.audience_ids",
  "announcements.outcome",
  "announcements.broadcast_id",
  "announcements.set_by",
  "announcements.updated_at",
  "newsletter_sign_ups.org_id",
  "newsletter_sign_ups.community_id",
  "newsletter_sign_ups.id",
  "newsletter_sign_ups.token_hash",
  "newsletter_sign_ups.person_id",
  "newsletter_sign_ups.wording_version",
  "newsletter_sign_ups.created_at",
  "newsletter_sign_ups.confirmed_at",
  "newsletter_sign_ups.ended_at",
  "broadcasts.channel",
  "push_devices.org_id",
  "push_devices.community_id",
  "push_devices.id",
  "push_devices.app_key",
  "push_devices.platform",
  "push_devices.token",
  "push_devices.person_id",
  "push_devices.opted_in_at",
  "push_devices.last_seen_at",
  "push_recipients.org_id",
  "push_recipients.community_id",
  "push_recipients.broadcast_id",
  "push_recipients.device_id",
  "push_recipients.status",
  "push_recipients.retry_at",
];
const CLASSES: Record<string, string> = {
  ...Object.fromEntries(INTERNAL.map((column) => [column, "internal"])),
  "broadcasts.subject": "confidential",
  "broadcasts.body": "confidential",
  "email_unsubscribes.email_bidx": "confidential-blind",
  "newsletter_sign_ups.email": "confidential",
  "newsletter_sign_ups.given_name": "confidential",
  "newsletter_sign_ups.family_name": "confidential",
  "newsletter_sign_ups.email_bidx": "confidential-blind",
};

describe("communications schema", () => {
  it("has org_id and community_id on all seven tables", () => {
    expect(Object.keys(tables)).toEqual([
      "broadcasts",
      "broadcastRecipients",
      "emailUnsubscribes",
      "announcements",
      "newsletterSignUps",
      "pushDevices",
      "pushRecipients",
    ]);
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
      ["announcements", tables.announcements],
      ["newsletter_sign_ups", tables.newsletterSignUps],
      ["push_devices", tables.pushDevices],
      ["push_recipients", tables.pushRecipients],
    ].flatMap(([name, table]) =>
      Object.values(getTableColumns(table as typeof tables.broadcasts)).map(
        (c) => `${name as string}.${c.name}`,
      ),
    );
    expect(Object.keys(CLASSES).sort()).toEqual(declared.sort());
    expect(communicationsModule.dataClasses).toEqual(CLASSES);
  });

  it("seals every text and address under its own label and holds no readable address", () => {
    expect(labelOf(tables.broadcasts.subject)).toBe("communications.broadcasts.subject");
    expect(labelOf(tables.broadcasts.body)).toBe("communications.broadcasts.body");
    const { email, givenName, familyName } = tables.newsletterSignUps;
    expect([email, givenName, familyName].map((column) => labelOf(column))).toEqual([
      "communications.newsletter_sign_ups.email",
      "communications.newsletter_sign_ups.given_name",
      "communications.newsletter_sign_ups.family_name",
    ]);
    const readable = Object.values(tables).filter((table) => table !== tables.newsletterSignUps);
    for (const table of readable) {
      expect(Object.values(getTableColumns(table)).map((c) => c.name)).not.toContain("email");
    }
  });

  it("declares the permission and the feature, and no event or website key", () => {
    expect(communicationsModule.key).toBe("communications");
    expect(communicationsModule.permissions).toEqual(["broadcasts.send"]);
    expect(communicationsModule.features).toEqual(["communications.email", "communications.push"]);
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

  it("has the audiences, item types and limits of the spec", () => {
    expect(BROADCAST_KINDS).toEqual(["message", "announcement"]);
    expect(ANNOUNCEMENT_ITEM_TYPES).toEqual(["bulletin", "notice", "event"]);
    expect(ANNOUNCEMENT_CHANNELS).toEqual(["email", "push"]);
    expect(ANNOUNCEMENT_AUDIENCES).toEqual(["everyone", "contacts", "all_groups", "groups"]);
    expect(BROADCAST_AUDIENCES).toEqual([...ANNOUNCEMENT_AUDIENCES, "event_rsvps"]);
    expect(ANNOUNCEMENT_OUTCOMES).toEqual(["queued", "skipped"]);
    expect([MAX_AUDIENCE_CONTACTS, MAX_AUDIENCE_GROUPS]).toEqual([500, 100]);
  });

  // "members" is in the database first: the code that writes it comes with plan task 6 of Membership.
  it("lets the database hold a message to members, with no ids, and never an announcement", () => {
    const app = pgSchema("app");
    const { broadcasts, announcements } = communicationsTables(app, {
      encryptedColumn,
      blindIndexColumn,
    });
    const dialect = new PgDialect();
    const text = (checks: { name: string; value: SQL }[], name: string) =>
      dialect.sqlToQuery(checks.find((c) => c.name === name)!.value).sql;
    const audience = text(getTableConfig(broadcasts).checks, "broadcasts_audience");
    const list = audience.slice(audience.indexOf(" in ("), audience.indexOf(")"));
    expect([...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([
      ...BROADCAST_AUDIENCES,
      "members",
    ]);
    expect(audience).toContain("not in ('event_rsvps', 'members')");
    expect(text(getTableConfig(broadcasts).checks, "broadcasts_audience_ids")).toContain(
      "when 'members' then cardinality",
    );
    expect(text(getTableConfig(announcements).checks, "announcements_audience")).not.toContain(
      "members",
    );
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

describe("announcement email migration 0063 text", () => {
  const sql = readFileSync(
    path.resolve(HERE, "../../../../packages/db/drizzle/0063_announcement_email.sql"),
    "utf8",
  );

  it("enables and forces row level security on both new tables, with a community policy each", () => {
    for (const table of ["announcements", "newsletter_sign_ups"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });
});

describe("push notifications migration 0065 text", () => {
  const sql = readFileSync(
    path.resolve(HERE, "../../../../packages/db/drizzle/0065_push_notifications.sql"),
    "utf8",
  );

  it("enables and forces row level security on both new tables, with a community policy each", () => {
    for (const table of ["push_devices", "push_recipients"]) {
      expect(sql).toContain(`ALTER TABLE "app"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "app"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY "community_isolation" ON "app"."${table}"`);
    }
  });
});
