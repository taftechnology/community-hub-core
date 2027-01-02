// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column: the sealed fields are plain
// bytea written by the regional service under the community key or a request's own key.
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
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

export interface RecordsSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly id: PgColumn;
  };
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const CERTIFICATE_STATUSES = [
  "PENDING",
  "PROCESSING",
  "COMPLETED",
  "CANCELLED",
  "REJECTED",
] as const;
export const CERTIFICATE_DELIVERY_METHODS = ["EMAIL", "PICKUP"] as const;

export function recordsTables(app: PgSchema, refs: RecordsSchemaRefs) {
  const certificateRequests = app
    .table(
      "certificate_requests",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        referenceNo: text("reference_no").notNull(),
        contactId: uuid("contact_id").notNull(),
        // The member's account id, kept as is. No foreign key across schemas.
        userId: uuid("user_id").notNull(),
        isChild: boolean("is_child").notNull(),
        documentType: bytea("document_type"),
        details: bytea("details"),
        childDetails: bytea("child_details"),
        deliveryMethod: text("delivery_method").notNull(),
        status: text("status").notNull(),
        estimatedDays: integer("estimated_days").notNull(),
        fileId: uuid("file_id"),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of the key table's composite foreign key.
        unique("certificate_requests_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("certificate_requests_reference_unique").on(t.orgId, t.communityId, t.referenceNo),
        // One PDF belongs to one request; NULLs do not clash.
        unique("certificate_requests_file_unique").on(t.orgId, t.communityId, t.fileId),
        // RESTRICT: a delete path that forgets a contact's requests fails instead of leaving a
        // request with no requester.
        foreignKey({
          columns: [t.orgId, t.contactId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "certificate_requests_contact_fk",
        }).onDelete("restrict"),
        // Same organisation and community, so a file from another community cannot be referenced.
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "certificate_requests_file_fk",
        }).onDelete("restrict"),
        index("certificate_requests_newest_idx").on(t.orgId, t.communityId, t.createdAt.desc()),
        index("certificate_requests_contact_idx").on(
          t.orgId,
          t.communityId,
          t.contactId,
          t.createdAt.desc(),
        ),
        index("certificate_requests_status_idx").on(t.orgId, t.communityId, t.status),
        check("certificate_requests_reference_shape", sql`${t.referenceNo} ~ '^REQ-[A-Z0-9]{6}$'`),
        check(
          "certificate_requests_status",
          sql`${t.status} in ('PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED', 'REJECTED')`,
        ),
        check("certificate_requests_delivery", sql`${t.deliveryMethod} in ('EMAIL', 'PICKUP')`),
        check("certificate_requests_estimated_days", sql`${t.estimatedDays} between 0 and 365`),
        // A child's fields are never under the community key, and an adult's never under a
        // request key: the flag, the three columns and the key row always agree.
        check(
          "certificate_requests_child_shape",
          sql`(${t.isChild} = false and ${t.documentType} is not null and ${t.details} is not null and ${t.childDetails} is null) or (${t.isChild} = true and ${t.childDetails} is not null and ${t.documentType} is null and ${t.details} is null)`,
        ),
        check(
          "certificate_requests_completed_file",
          sql`${t.status} <> 'COMPLETED' or ${t.fileId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const certificateRequestKeys = app
    .table(
      "certificate_request_keys",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        requestId: uuid("request_id").notNull(),
        wrapped: bytea("wrapped").notNull(),
        keyVersion: text("key_version").notNull(),
        parentKeyId: uuid("parent_key_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("certificate_request_keys_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("certificate_request_keys_request_unique").on(t.orgId, t.requestId),
        // Deleting a request destroys its key.
        foreignKey({
          columns: [t.orgId, t.communityId, t.requestId],
          foreignColumns: [
            certificateRequests.orgId,
            certificateRequests.communityId,
            certificateRequests.id,
          ],
          name: "certificate_request_keys_request_fk",
        }).onDelete("cascade"),
        check("certificate_request_keys_key_version", sql`${t.keyVersion} = '1'`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // Parish records (spec 2026-12-27-records). The title is about the parish, not a person, so it is
  // clear: the list searches it. Upcoming, Due and Overdue are never stored.
  const records = app
    .table(
      "records",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        title: text("title").notNull(),
        dueDate: date("due_date", { mode: "string" }).notNull(),
        notifyBeforeDays: integer("notify_before_days").notNull(),
        remindOn: date("remind_on", { mode: "string" }).generatedAlwaysAs(
          sql`due_date - notify_before_days`,
        ),
        autoRenewal: boolean("auto_renewal").notNull(),
        // Null while the record is open.
        closedAs: text("closed_as"),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        remindedAt: tz("reminded_at"),
        reminderNextAt: tz("reminder_next_at"),
        reminderAttempts: integer("reminder_attempts").notNull().default(0),
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of the document table's composite foreign key.
        unique("records_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        index("records_newest_idx").on(t.orgId, t.communityId, t.createdAt.desc()),
        check("records_title", sql`char_length(${t.title}) between 1 and 255`),
        check("records_notify_before_days", sql`${t.notifyBeforeDays} between 0 and 365`),
        check("records_closed_as", sql`${t.closedAs} in ('completed', 'renewed')`),
        check("records_reminder_attempts", sql`${t.reminderAttempts} >= 0`),
        check("records_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const recordDocuments = app
    .table(
      "record_documents",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        recordId: uuid("record_id").notNull(),
        fileId: uuid("file_id").notNull(),
        // The uploader's file name, sealed under the community key.
        name: bytea("name").notNull(),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("record_documents_file_id_unique").on(t.fileId),
        // RESTRICT: a delete that forgets the documents fails instead of leaving their files.
        foreignKey({
          columns: [t.orgId, t.communityId, t.recordId],
          foreignColumns: [records.orgId, records.communityId, records.id],
          name: "record_documents_record_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "record_documents_file_fk",
        }).onDelete("restrict"),
        index("record_documents_record_idx").on(t.orgId, t.communityId, t.recordId),
        index("record_documents_newest_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc(),
          t.id.desc(),
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.recordId} in (select p.id from app.records p)`),
      ],
    )
    .enableRLS();

  return { certificateRequests, certificateRequestKeys, records, recordDocuments };
}
