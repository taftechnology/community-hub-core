// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as an argument instead.
import type { blindIndexColumn, encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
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

export const BROADCAST_STATUSES = ["scheduled", "sending", "sent", "stopped"] as const;
export const RECIPIENT_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed",
  "unsure",
  "skipped",
] as const;

export interface CommunicationsSchemaRefs {
  readonly encryptedColumn: typeof encryptedColumn;
  readonly blindIndexColumn: typeof blindIndexColumn;
}

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const tally = (name: string) => integer(name).notNull().default(0);

export function communicationsTables(app: PgSchema, refs: CommunicationsSchemaRefs) {
  const broadcasts = app
    .table(
      "broadcasts",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        // Made by the browser, so a double click or a retry queues one message.
        clientKey: uuid("client_key").notNull(),
        createdBy: uuid("created_by").notNull(),
        status: text("status").notNull(),
        stopReason: text("stop_reason"),
        // Sealed under the community key by the repository. Never filtered, sorted or
        // aggregated. Null only once the message is deleted (deleted_at is then set).
        subject: refs.encryptedColumn("subject", { label: "communications.broadcasts.subject" }),
        body: refs.encryptedColumn("body", { label: "communications.broadcasts.body" }),
        scheduledAt: tz("scheduled_at").notNull(),
        startedAt: tz("started_at"),
        finishedAt: tz("finished_at"),
        deletedAt: tz("deleted_at"),
        nextAttemptAt: tz("next_attempt_at").notNull(),
        leaseToken: uuid("lease_token"),
        leaseUntil: tz("lease_until"),
        peopleCount: tally("people_count"),
        sentCount: tally("sent_count"),
        failedCount: tally("failed_count"),
        unsureCount: tally("unsure_count"),
        notSentCount: tally("not_sent_count"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a recipient row reference its message together with the community.
        unique("broadcasts_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("broadcasts_client_key_unique").on(t.orgId, t.communityId, t.clientKey),
        check("broadcasts_status", sql`${t.status} in ('scheduled', 'sending', 'sent', 'stopped')`),
        check(
          "broadcasts_text_deleted",
          sql`(${sql.identifier("subject")} is null) = (${t.deletedAt} is not null) and (${sql.identifier("body")} is null) = (${t.deletedAt} is not null)`,
        ),
        // The due predicate of app.claim_due_broadcasts.
        index("broadcasts_due_idx")
          .on(t.nextAttemptAt, t.id)
          .where(sql`${t.status} in ('scheduled', 'sending') and ${t.deletedAt} is null`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One row a person a message. It holds no address. No foreign key to the person: the two
  // deletion functions remove a deleted contact's rows.
  const broadcastRecipients = app
    .table(
      "broadcast_recipients",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        broadcastId: uuid("broadcast_id").notNull(),
        personId: uuid("person_id").notNull(),
        status: text("status").notNull(),
        attemptedAt: tz("attempted_at"),
        // SHA-256 of the unsubscribe token.
        tokenHash: bytea("token_hash"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.broadcastId, t.personId] }),
        unique("broadcast_recipients_token_hash_unique").on(t.tokenHash),
        foreignKey({
          columns: [t.orgId, t.communityId, t.broadcastId],
          foreignColumns: [broadcasts.orgId, broadcasts.communityId, broadcasts.id],
          name: "broadcast_recipients_broadcast_fk",
        }).onDelete("restrict"),
        check(
          "broadcast_recipients_status",
          sql`${t.status} in ('pending', 'sending', 'sent', 'failed', 'unsure', 'skipped')`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // The permanent block list. A block outlives its contact.
  const emailUnsubscribes = app
    .table(
      "email_unsubscribes",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // Copied from the contact's own email_bidx in SQL, so the two always match. Null when
        // the contact has no address left: the block then holds by person_id.
        emailBidx: refs.blindIndexColumn("email_bidx", { purpose: "people.email" }),
        personId: uuid("person_id").notNull(),
        createdAt: tz("created_at").notNull(),
        source: text("source").notNull(),
      },
      (t) => [
        unique("email_unsubscribes_unique")
          .on(t.orgId, t.communityId, t.emailBidx, t.personId)
          .nullsNotDistinct(),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { broadcasts, broadcastRecipients, emailUnsubscribes };
}
