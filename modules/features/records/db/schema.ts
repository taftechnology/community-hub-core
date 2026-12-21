// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column: the sealed fields are plain
// bytea written by the regional service under the community key or a request's own key.
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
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

  return { certificateRequests, certificateRequestKeys };
}
