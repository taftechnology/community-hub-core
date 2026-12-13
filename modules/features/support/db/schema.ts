// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as an argument instead.
import type { encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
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

export interface SupportSchemaRefs {
  readonly encryptedColumn: typeof encryptedColumn;
}

export function supportTables(app: PgSchema, refs: SupportSchemaRefs) {
  const supportRequests = app
    .table(
      "support_requests",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        reference: text("reference").notNull(),
        // The identity user ID of the sender, kept as is. No foreign key, as bulletins.author_user_id.
        createdByUserId: uuid("created_by_user_id").notNull(),
        category: text("category").notNull(),
        status: text("status").notNull(),
        // Sealed under the community key by the repository. Never filtered, sorted or aggregated.
        // Null only once the text is removed (subject_removed_at is then set).
        subject: refs.encryptedColumn("subject", { label: "support.requests.subject" }),
        // The repository writes every timestamp from its injected clock, so none has a default.
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
        closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
        // Set when the subject is removed (the ciphertext is deleted, not hidden), from the injected clock.
        subjectRemovedAt: timestamp("subject_removed_at", { withTimezone: true, mode: "date" }),
        subjectRemovedByKind: text("subject_removed_by_kind"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a message reference its request with the community, so it cannot name another
        // community's request.
        unique("support_requests_community_id_unique").on(t.orgId, t.communityId, t.id),
        // A reference is unique across the organisation's communities, which is what the
        // operator console will be given.
        unique("support_requests_reference_unique").on(t.orgId, t.reference),
        check(
          "support_requests_reference_format",
          sql`${t.reference} ~ '^SR-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$'`,
        ),
        check(
          "support_requests_category",
          sql`${t.category} in ('question', 'problem', 'access', 'billing', 'other')`,
        ),
        check("support_requests_status", sql`${t.status} in ('open', 'answered', 'closed')`),
        check(
          "support_requests_closed_at",
          sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`,
        ),
        // The size bound names the column by its identifier: the encrypted-column lint keeps a
        // ciphertext column out of every sql template, and a length check does not read the text.
        check(
          "support_requests_subject_len",
          sql`octet_length(${sql.identifier("subject")}) <= 700`,
        ),
        // The text and its marker always agree: a value is null exactly when it was removed. The
        // check names the column by its identifier, as the length checks do.
        check(
          "support_requests_subject_removed",
          sql`(${sql.identifier("subject")} is null) = (${t.subjectRemovedAt} is not null)`,
        ),
        check(
          "support_requests_subject_removed_by_kind",
          sql`(${t.subjectRemovedByKind} is not null) = (${t.subjectRemovedAt} is not null) and (${t.subjectRemovedByKind} is null or ${t.subjectRemovedByKind} in ('staff', 'operator'))`,
        ),
        index("support_requests_sender_idx").on(
          t.orgId,
          t.communityId,
          t.createdByUserId,
          t.createdAt.desc().nullsFirst(),
          t.id.desc().nullsFirst(),
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const supportRequestMessages = app
    .table(
      "support_request_messages",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        requestId: uuid("request_id").notNull(),
        authorKind: text("author_kind").notNull(),
        authorUserId: uuid("author_user_id").notNull(),
        // Sealed under the community key by the repository. Never filtered, sorted or aggregated.
        // Null only once the text is removed (removed_at is then set).
        body: refs.encryptedColumn("body", { label: "support.request_messages.body" }),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        removedAt: timestamp("removed_at", { withTimezone: true, mode: "date" }),
        removedByKind: text("removed_by_kind"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.requestId],
          foreignColumns: [supportRequests.orgId, supportRequests.communityId, supportRequests.id],
          name: "support_request_messages_request_fk",
        }).onDelete("restrict"),
        check(
          "support_request_messages_author_kind",
          sql`${t.authorKind} in ('staff', 'operator')`,
        ),
        check(
          "support_request_messages_body_removed",
          sql`(${sql.identifier("body")} is null) = (${t.removedAt} is not null)`,
        ),
        check(
          "support_request_messages_removed_by_kind",
          sql`(${t.removedByKind} is not null) = (${t.removedAt} is not null) and (${t.removedByKind} is null or ${t.removedByKind} in ('staff', 'operator'))`,
        ),
        check(
          "support_request_messages_body_len",
          sql`octet_length(${sql.identifier("body")}) <= 20100`,
        ),
        index("support_request_messages_thread_idx").on(
          t.orgId,
          t.communityId,
          t.requestId,
          t.createdAt,
          t.id,
        ),
        index("support_request_messages_author_idx").on(
          t.orgId,
          t.communityId,
          t.authorUserId,
          t.createdAt,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { supportRequests, supportRequestMessages };
}
