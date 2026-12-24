import {
  appendAuditEvent,
  withAppTransaction,
  withUnscopedAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import type { Sql } from "postgres";

import type { AnnouncementItemType, BroadcastAudience } from "../domain/announcement.js";
import type { AudienceScope } from "./audience.js";

// The lease on a queued message (ADR 0046), shared by the email sender and the push sender. Both
// queue on app.broadcasts; each has a recipient table of its own. Nothing here logs.

// Runs one piece of work on the app role's pool. It only ever holds one transaction.
export type QueueApp = <T>(run: (sql: Sql) => Promise<T>) => Promise<T>;

export type RecipientTable = "broadcast_recipients" | "push_recipients";

export interface Claim {
  scope: AudienceScope;
  id: string;
  lease: string;
}

export interface Leased {
  scheduled_at: Date;
  started_at: Date | null;
  // Null for an announcement: its text is the item's.
  subject: Uint8Array | null;
  body: Uint8Array | null;
  kind: "message" | "announcement";
  item_type: AnnouncementItemType | null;
  item_id: string | null;
  audience: BroadcastAudience;
  audience_ids: string[];
}

// For the definer functions alone: each works across communities, refuses a scope, and answers
// with ids or a count.
export function unscoped<T>(
  app: QueueApp,
  run: Parameters<typeof withUnscopedAppTransaction<T>>[1],
) {
  return app((sql) => withUnscopedAppTransaction(sql, run));
}

export function scoped<T>(app: QueueApp, claim: Claim, run: (tx: AppTransaction) => Promise<T>) {
  return app((sql) => withAppTransaction(sql, claim.scope, run));
}

// Leases one due message of one channel.
export async function claimOne(
  app: QueueApp,
  claim: "claim_due_broadcasts" | "claim_due_pushes",
): Promise<Claim | null> {
  const rows = await unscoped(app, (tx) =>
    tx.unsafe<{ org_id: string; community_id: string; id: string; lease: string }[]>(
      `select org_id::text as org_id, community_id::text as community_id,
         broadcast_id::text as id, lease_token::text as lease
       from app.${claim}(1)`,
    ),
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        scope: { orgId: row.org_id, communityId: row.community_id },
        id: row.id,
        lease: row.lease,
      };
}

// Takes the broadcast's row lock and extends the lease, or answers null when this sender no longer
// holds the message or it was deleted. The lock makes a staff delete and a send take turns. The
// lease is on the database's clock, as the claim functions write it.
export async function renew(
  tx: AppTransaction,
  claim: Claim,
  statuses: string[],
): Promise<Leased | null> {
  const rows = await tx<Leased[]>`
    update app.broadcasts
    set lease_until = now() + interval '2 minutes'
    where org_id = ${claim.scope.orgId}::uuid
      and community_id = ${claim.scope.communityId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and lease_until > now()
      and deleted_at is null
      and status in ${tx(statuses)}
    returning scheduled_at, started_at, subject, body, kind, item_type, item_id::text as item_id,
      audience, audience_ids::text[] as audience_ids
  `;
  return rows[0] ?? null;
}

// The counts, from the recipient rows. With a lease, only while it still holds the message.
export async function refreshCounts(
  tx: AppTransaction,
  table: RecipientTable,
  scope: AudienceScope,
  id: string,
  lease?: string,
): Promise<void> {
  await tx`
    update app.broadcasts b
    set (people_count, sent_count, failed_count, unsure_count, not_sent_count) = (
      select count(*),
        count(*) filter (where r.status = 'sent'),
        count(*) filter (where r.status = 'failed'),
        count(*) filter (where r.status = 'unsure'),
        count(*) filter (where r.status in ('pending', 'skipped'))
      from ${tx(`app.${table}`)} r
      where r.org_id = b.org_id and r.broadcast_id = b.id
    )
    where b.org_id = ${scope.orgId}::uuid
      and b.id = ${id}::uuid
      ${lease === undefined ? tx`` : tx`and b.lease_token = ${lease}::uuid`}
  `;
}

// Lets the message go: the counts, then 'sent' when nobody is left. `again` moves it to the back of
// the line; null leaves its time alone.
export async function settle(
  tx: AppTransaction,
  table: RecipientTable,
  claim: Claim,
  now: Date,
  again: Date | null,
) {
  await refreshCounts(tx, table, claim.scope, claim.id, claim.lease);
  await tx`
    update app.broadcasts b
    set status = case when b.status = 'sending' and left_over.none then 'sent' else b.status end,
      finished_at = case
        when b.status = 'sending' and left_over.none then ${now}::timestamptz
        else b.finished_at
      end,
      next_attempt_at = coalesce(${again}::timestamptz, b.next_attempt_at),
      lease_token = null,
      lease_until = null
    from (
      select not exists (
        select 1 from ${tx(`app.${table}`)} r
        where r.org_id = ${claim.scope.orgId}::uuid
          and r.broadcast_id = ${claim.id}::uuid
          and r.status in ('pending', 'sending')
      ) as none
    ) left_over
    where b.org_id = ${claim.scope.orgId}::uuid
      and b.id = ${claim.id}::uuid
      and b.lease_token = ${claim.lease}::uuid
  `;
}

// Stops the message, audits it under the name the caller gives for its item (null for a message),
// and lets it go. `end` closes the recipient rows first, where the channel does that.
export async function stopQueued(
  tx: AppTransaction,
  table: RecipientTable,
  claim: Claim,
  now: Date,
  reason: string,
  actionFor: (itemId: string | null) => string,
  end?: () => Promise<void>,
) {
  const stopped = await tx`
    update app.broadcasts
    set status = 'stopped', stop_reason = ${reason}, finished_at = ${now}
    where org_id = ${claim.scope.orgId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and status in ('scheduled', 'sending')
      and deleted_at is null
    returning item_id::text as item_id
  `;
  const row = stopped[0];
  if (row !== undefined) {
    const itemId = row.item_id as string | null;
    const action = actionFor(itemId);
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action,
      purpose: action,
      targetIds: [
        claim.scope.orgId,
        claim.scope.communityId,
        ...(itemId === null ? [] : [itemId]),
        claim.id,
      ],
    });
    await end?.();
  }
  await settle(tx, table, claim, now, null);
}

// Moves the message to the time its item now goes live, and lets it go. The queue waits for both
// times.
export async function postpone(
  tx: AppTransaction,
  table: RecipientTable,
  claim: Claim,
  now: Date,
  at: Date,
) {
  await tx`
    update app.broadcasts set scheduled_at = ${at}
    where org_id = ${claim.scope.orgId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and status in ('scheduled', 'sending')
  `;
  await settle(tx, table, claim, now, at);
}

// A phone that is no longer waited for. One marked and never answered may have had its
// notification.
export async function endPushRecipients(
  tx: AppTransaction,
  scope: AudienceScope,
  broadcastId: string,
): Promise<void> {
  await tx`
    update app.push_recipients
    set status = case when status = 'sending' then 'unsure' else 'skipped' end, retry_at = null
    where org_id = ${scope.orgId}::uuid
      and broadcast_id = ${broadcastId}::uuid
      and status in ('pending', 'sending')
  `;
}
