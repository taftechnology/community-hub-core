import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  check,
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

export function filesTables(app: PgSchema) {
  const files = app
    .table(
      "files",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        purpose: text("purpose").notNull(),
        contentType: text("content_type").notNull(),
        sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
        status: text("status").notNull(),
        etag: text("etag"),
        objectKey: text("object_key").notNull(),
        // Null only for a visitor's upload (purpose form_attachment): a visitor has no user id.
        createdBy: uuid("created_by"),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of the bulletins composite foreign key, so a file from another community
        // cannot be referenced.
        unique("files_org_id_community_id_id_unique").on(t.orgId, t.communityId, t.id),
        check(
          "files_created_by",
          sql`${t.createdBy} is not null or ${t.purpose} = 'form_attachment'`,
        ),
        check(
          "files_purpose",
          sql`${t.purpose} in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment', 'life_event_photo', 'record_document', 'volunteer_document', 'product_picture')`,
        ),
        check(
          "files_content_type",
          sql`${t.contentType} in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')`,
        ),
        check(
          "files_purpose_content_type",
          sql`(${t.purpose} in ('bulletin_pdf', 'certificate_pdf') and ${t.contentType} = 'application/pdf') or (${t.purpose} in ('community_logo', 'mobile_home_picture') and ${t.contentType} in ('image/png', 'image/jpeg', 'image/webp')) or (${t.purpose} in ('event_picture', 'life_event_photo', 'product_picture') and ${t.contentType} = 'image/jpeg') or (${t.purpose} = 'form_attachment' and ${t.contentType} in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')) or (${t.purpose} = 'record_document' and ${t.contentType} in ('application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'image/jpeg', 'image/png')) or (${t.purpose} = 'volunteer_document' and ${t.contentType} in ('application/pdf', 'image/jpeg', 'image/png'))`,
        ),
        check("files_size_bytes", sql`${t.sizeBytes} between 1 and 52428800`),
        check("files_status", sql`${t.status} in ('pending', 'checked', 'ready', 'discarded')`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const publicFileRemovals = app
    .table(
      "public_file_removals",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        objectKey: text("object_key").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        // Set on a write-ahead record of a public copy that may still be committing. A drain
        // leaves the row alone until this time has passed. Null means drain at once.
        notBefore: timestamp("not_before", { withTimezone: true, mode: "date" }),
      },
      (t) => [
        primaryKey({ columns: [t.communityId, t.objectKey] }),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { files, publicFileRemovals };
}
