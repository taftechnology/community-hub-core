// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as an argument instead.
import type { blindIndexColumn, encryptedColumn } from "@community-hub/db";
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

export const BROADCAST_STATUSES = ["scheduled", "sending", "sent", "stopped"] as const;
export const RECIPIENT_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed",
  "unsure",
  "skipped",
] as const;

export const BROADCAST_KINDS = ["message", "announcement"] as const;
export const ANNOUNCEMENT_ITEM_TYPES = ["bulletin", "notice", "event"] as const;
export const ANNOUNCEMENT_CHANNELS = ["email", "push"] as const;
export const PUSH_PLATFORMS = ["ios", "android"] as const;
export const ANNOUNCEMENT_AUDIENCES = ["everyone", "contacts", "all_groups", "groups"] as const;
// A message goes to everyone or to the people who RSVP'd to one event, whose id is then the only
// entry of audience_ids.
export const BROADCAST_AUDIENCES = [...ANNOUNCEMENT_AUDIENCES, "event_rsvps"] as const;
export const ANNOUNCEMENT_OUTCOMES = ["queued", "skipped"] as const;
export const MAX_AUDIENCE_CONTACTS = 500;
export const MAX_AUDIENCE_GROUPS = 100;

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
const audienceIdList = () =>
  uuid("audience_ids")
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`);

// The ids an audience names: the chosen contacts or groups, or the one event. The limits are
// MAX_AUDIENCE_CONTACTS and MAX_AUDIENCE_GROUPS, written out because a check takes no parameter.
function audienceIdsShape(audience: PgColumn, ids: PgColumn, more: SQL = sql``): SQL {
  return sql`array_position(${ids}, null) is null and case ${audience} when 'contacts' then cardinality(${ids}) between 1 and 500 when 'groups' then cardinality(${ids}) between 1 and 100 when 'event_rsvps' then cardinality(${ids}) = 1${more} else cardinality(${ids}) = 0 end`;
}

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
        // aggregated. Null once a message is deleted (deleted_at is then set), and always for an
        // announcement, whose text is read from its item.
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
        kind: text("kind").notNull().default("message"),
        itemType: text("item_type"),
        itemId: uuid("item_id"),
        audience: text("audience").notNull().default("everyone"),
        audienceIds: audienceIdList(),
        // A push is one notification a phone, and only an announcement can be one. Its counts
        // count phones.
        channel: text("channel").notNull().default("email"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a recipient row reference its message together with the community.
        unique("broadcasts_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("broadcasts_client_key_unique").on(t.orgId, t.communityId, t.clientKey),
        check("broadcasts_status", sql`${t.status} in ('scheduled', 'sending', 'sent', 'stopped')`),
        check(
          "broadcasts_text_deleted",
          sql`case when ${t.kind} = 'announcement' then ${sql.identifier("subject")} is null and ${sql.identifier("body")} is null else (${sql.identifier("subject")} is null) = (${t.deletedAt} is not null) and (${sql.identifier("body")} is null) = (${t.deletedAt} is not null) end`,
        ),
        check("broadcasts_kind", sql`${t.kind} in ('message', 'announcement')`),
        check("broadcasts_item_type", sql`${t.itemType} in ('bulletin', 'notice', 'event')`),
        check(
          "broadcasts_item",
          sql`(${t.kind} = 'announcement') = (${t.itemType} is not null) and (${t.itemType} is null) = (${t.itemId} is null)`,
        ),
        check(
          "broadcasts_audience",
          // "members" is wider than BROADCAST_AUDIENCES: the code that writes it comes with plan
          // task 6 of docs/plans/2026-12-27-membership.md.
          sql`${t.audience} in ('everyone', 'contacts', 'all_groups', 'groups', 'event_rsvps', 'members') and (${t.kind} = 'message' or ${t.audience} not in ('event_rsvps', 'members'))`,
        ),
        check(
          "broadcasts_audience_ids",
          audienceIdsShape(
            t.audience,
            t.audienceIds,
            sql` when 'members' then cardinality(${t.audienceIds}) = 0`,
          ),
        ),
        check(
          "broadcasts_channel",
          sql`${t.channel} in ('email', 'push') and (${t.channel} = 'email' or ${t.kind} = 'announcement')`,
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

  // The permanent block list. A block outlives its contact. Only a confirmed newsletter sign-up
  // lifts one.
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
        // A lifted block does not count. Unsubscribing again clears it.
        liftedAt: tz("lifted_at"),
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

  // One row an item a channel: the switch on a bulletin, notice or event, and what came of it.
  // No foreign key to the item, which belongs to engagement.
  const announcements = app
    .table(
      "announcements",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        itemType: text("item_type").notNull(),
        itemId: uuid("item_id").notNull(),
        channel: text("channel").notNull(),
        enabled: boolean("enabled").notNull(),
        audience: text("audience").notNull(),
        audienceIds: audienceIdList(),
        // Null until the item first goes live. It never changes back.
        outcome: text("outcome"),
        broadcastId: uuid("broadcast_id"),
        setBy: uuid("set_by").notNull(),
        updatedAt: tz("updated_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.itemType, t.itemId, t.channel] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.broadcastId],
          foreignColumns: [broadcasts.orgId, broadcasts.communityId, broadcasts.id],
          name: "announcements_broadcast_fk",
        }).onDelete("restrict"),
        check("announcements_item_type", sql`${t.itemType} in ('bulletin', 'notice', 'event')`),
        check("announcements_channel", sql`${t.channel} in ('email', 'push')`),
        check(
          "announcements_audience",
          sql`${t.audience} in ('everyone', 'contacts', 'all_groups', 'groups')`,
        ),
        check("announcements_audience_ids", audienceIdsShape(t.audience, t.audienceIds)),
        check("announcements_outcome", sql`${t.outcome} in ('queued', 'skipped')`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One row a sign-up. Until it is confirmed it holds the sealed name and address; once
  // confirmed it names the contact instead and is the consent record. No foreign key to the
  // person: the two deletion functions remove a deleted contact's rows.
  const newsletterSignUps = app
    .table(
      "newsletter_sign_ups",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        email: refs.encryptedColumn("email", {
          label: "communications.newsletter_sign_ups.email",
        }),
        givenName: refs.encryptedColumn("given_name", {
          label: "communications.newsletter_sign_ups.given_name",
        }),
        familyName: refs.encryptedColumn("family_name", {
          label: "communications.newsletter_sign_ups.family_name",
        }),
        // Required: a check says so, because the lint rule refuses a call on a blind index column.
        emailBidx: refs.blindIndexColumn("email_bidx", { purpose: "people.email" }),
        // SHA-256 of the confirmation token.
        tokenHash: bytea("token_hash").notNull(),
        personId: uuid("person_id"),
        wordingVersion: integer("wording_version").notNull(),
        createdAt: tz("created_at").notNull(),
        confirmedAt: tz("confirmed_at"),
        endedAt: tz("ended_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("newsletter_sign_ups_token_hash_unique").on(t.tokenHash),
        check(
          "newsletter_sign_ups_state",
          sql`case when ${t.confirmedAt} is null then ${sql.identifier("email")} is not null and ${sql.identifier("given_name")} is not null and ${sql.identifier("family_name")} is not null and ${t.personId} is null and ${t.endedAt} is null else ${sql.identifier("email")} is null and ${sql.identifier("given_name")} is null and ${sql.identifier("family_name")} is null and ${t.personId} is not null end`,
        ),
        check("newsletter_sign_ups_email_bidx", sql`${sql.identifier("email_bidx")} is not null`),
        // The limits by address and by community.
        index("newsletter_sign_ups_address_idx").on(
          t.orgId,
          t.communityId,
          t.emailBidx,
          t.createdAt,
        ),
        index("newsletter_sign_ups_created_idx").on(t.orgId, t.communityId, t.createdAt),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One row a phone a community. A row is a yes; a no deletes it. No foreign key to the person:
  // the two deletion functions remove a deleted contact's phones.
  const pushDevices = app
    .table(
      "push_devices",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        appKey: text("app_key").notNull(),
        platform: text("platform").notNull(),
        // Apple's or Google's. Clear, because a phone is looked up by it and it is sent; useless
        // without our keys. Never logged or shown to staff.
        token: text("token").notNull(),
        // Null when signed out.
        personId: uuid("person_id"),
        optedInAt: tz("opted_in_at").notNull(),
        lastSeenAt: tz("last_seen_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("push_devices_token_unique").on(
          t.orgId,
          t.communityId,
          t.appKey,
          t.platform,
          t.token,
        ),
        check("push_devices_platform", sql`${t.platform} in ('ios', 'android')`),
        check("push_devices_token_len", sql`char_length(${t.token}) between 1 and 1024`),
        index("push_devices_person_idx")
          .on(t.orgId, t.communityId, t.personId)
          .where(sql`${t.personId} is not null`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // One row a phone a notification. No foreign key to the phone: one may be deleted while its
  // notification is being sent.
  const pushRecipients = app
    .table(
      "push_recipients",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        broadcastId: uuid("broadcast_id").notNull(),
        deviceId: uuid("device_id").notNull(),
        status: text("status").notNull(),
        retryAt: tz("retry_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.broadcastId, t.deviceId] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.broadcastId],
          foreignColumns: [broadcasts.orgId, broadcasts.communityId, broadcasts.id],
          name: "push_recipients_broadcast_fk",
        }).onDelete("restrict"),
        check(
          "push_recipients_status",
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

  return {
    broadcasts,
    broadcastRecipients,
    emailUnsubscribes,
    announcements,
    newsletterSignUps,
    pushDevices,
    pushRecipients,
  };
}
