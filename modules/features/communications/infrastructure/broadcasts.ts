import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import { openCommunityKeySession, type CommunityKeySession } from "@community-hub/people";

import { BROADCAST_STATUSES } from "../db/schema.js";
import {
  parseMessageAudience,
  sameAudience,
  type AudienceChoice,
  type BroadcastAudience,
} from "../domain/announcement.js";
import { parseBody, parseSchedule, parseSubject } from "../domain/broadcast.js";
import { BroadcastsError } from "../domain/error.js";

// The labels the two sealed columns are bound to (the same labels the schema columns declare).
export const SUBJECT_LABEL = "communications.broadcasts.subject";
export const BODY_LABEL = "communications.broadcasts.body";

export const BROADCAST_PAGE_SIZE = 25;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What every function needs. The transaction is scoped to the organisation and community
// (withAppTransaction); the scope is named here too so every query states it as well as RLS.
export interface BroadcastContext {
  orgId: string;
  communityId: string;
  // The signed-in staff member.
  userId: string;
  kms: KmsPort;
  keyArn: string;
  // Every timestamp is written from this clock, never from the database.
  now: Date;
}

export type BroadcastStatus = (typeof BROADCAST_STATUSES)[number];

export interface CreateBroadcastInput {
  // Made by the browser, so a double click or a retry queues one message.
  clientKey: unknown;
  subject: unknown;
  body: unknown;
  // A Date, or null to send now.
  scheduledAt: unknown;
  // { audience: "event_rsvps", ids: [eventId] }, { audience: "members", ids: [] }, or left out
  // for everyone.
  audience?: unknown;
}

export interface CreatedBroadcast {
  id: string;
  // False when this key had already made the message.
  created: boolean;
}

export interface BroadcastSummary {
  id: string;
  status: BroadcastStatus;
  stopReason: string | null;
  // Null once the message is deleted.
  subject: string | null;
  audience: BroadcastAudience;
  // The event whose RSVPs the message is for; null for any other audience.
  eventId: string | null;
  // The staff member's user id. The route shows their name.
  createdBy: string;
  scheduledAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  counts: { people: number; sent: number; failed: number; unsure: number; notSent: number };
}

export interface BroadcastDetail extends BroadcastSummary {
  body: string | null;
  deletedAt: Date | null;
  // How many people may already have it: sent, unsure, and anyone in hand.
  mayHaveIt: number;
}

export interface BroadcastPage {
  broadcasts: BroadcastSummary[];
  nextCursor: string | null;
  // The cards, over every message still in the history.
  totals: { total: number; sent: number; scheduled: number };
}

interface StoredBroadcast {
  id: string;
  status: BroadcastStatus;
  stop_reason: string | null;
  subject: Uint8Array | null;
  body: Uint8Array | null;
  created_by: string;
  scheduled_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  deleted_at: Date | null;
  people_count: number;
  sent_count: number;
  failed_count: number;
  unsure_count: number;
  not_sent_count: number;
  audience: BroadcastAudience;
  audience_ids: string[];
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new BroadcastsError("invalid_input");
  }
  return value.toLowerCase();
}

async function audit(
  tx: AppTransaction,
  ctx: BroadcastContext,
  action: "communications.broadcast.queued" | "communications.broadcast.deleted",
  broadcastId: string,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: ctx.userId,
    action,
    purpose: action,
    targetIds: [ctx.orgId, ctx.communityId, broadcastId],
  });
}

async function open(
  session: CommunityKeySession,
  label: string,
  rowId: string,
  bytes: Uint8Array | null,
): Promise<string | null> {
  return bytes === null ? null : session.open({ label, rowId, bytes: new Uint8Array(bytes) });
}

// Whether a retry asks for the time the message has. "Send now" (null) does once that time has come.
function sameTime(stored: Date, asked: unknown, now: Date): boolean {
  if (asked === null) {
    return stored.getTime() <= now.getTime();
  }
  return asked instanceof Date && asked.getTime() === stored.getTime();
}

// The message this key already made, or null. The same key with other text, another time or
// another audience is refused, and so is the key of a deleted message, whose text can no longer
// be compared.
async function alreadyMade(
  tx: AppTransaction,
  ctx: BroadcastContext,
  clientKey: string,
  subject: string,
  body: string,
  scheduledAt: unknown,
  audience: AudienceChoice,
): Promise<CreatedBroadcast | null> {
  const rows = await tx<
    {
      id: string;
      subject: Uint8Array | null;
      body: Uint8Array | null;
      scheduled_at: Date;
      audience: BroadcastAudience;
      audience_ids: string[];
    }[]
  >`
    select id::text as id, subject, body, scheduled_at, audience,
      audience_ids::text[] as audience_ids
    from app.broadcasts
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and client_key = ${clientKey}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const session = await openCommunityKeySession(tx, ctx.kms, ctx.keyArn, { create: false });
  if (
    !sameTime(row.scheduled_at, scheduledAt, ctx.now) ||
    !sameAudience({ audience: row.audience, ids: row.audience_ids }, audience) ||
    (await open(session, SUBJECT_LABEL, row.id, row.subject)) !== subject ||
    (await open(session, BODY_LABEL, row.id, row.body)) !== body
  ) {
    throw new BroadcastsError("key_reused");
  }
  return { id: row.id, created: false };
}

// Queues one message, to be sent now or at its scheduled time.
export async function createBroadcast(
  tx: AppTransaction,
  ctx: BroadcastContext,
  input: CreateBroadcastInput,
): Promise<CreatedBroadcast> {
  const clientKey = parseId(input.clientKey);
  const subject = parseSubject(input.subject);
  const body = parseBody(input.body);
  const audience = parseMessageAudience(input.audience);

  // Looked up before the schedule is checked: a retry of a scheduled message still answers when
  // its time is by then less than 5 minutes ahead.
  const existing = await alreadyMade(
    tx,
    ctx,
    clientKey,
    subject,
    body,
    input.scheduledAt,
    audience,
  );
  if (existing !== null) {
    return existing;
  }
  const scheduledAt = parseSchedule(input.scheduledAt, ctx.now);

  const id = newId();
  const session = await openCommunityKeySession(tx, ctx.kms, ctx.keyArn, { create: true });
  const sealedSubject = await session.seal({ label: SUBJECT_LABEL, rowId: id, value: subject });
  const sealedBody = await session.seal({ label: BODY_LABEL, rowId: id, value: body });
  // A second request with the same key waits here for the first, then inserts nothing.
  const inserted = await tx`
    insert into app.broadcasts
      (org_id, community_id, id, client_key, created_by, status, subject, body, scheduled_at,
       next_attempt_at, audience, audience_ids)
    values (${ctx.orgId}::uuid, ${ctx.communityId}::uuid, ${id}::uuid, ${clientKey}::uuid,
      ${ctx.userId}::uuid, 'scheduled', ${sealedSubject}, ${sealedBody}, ${scheduledAt},
      ${scheduledAt}, ${audience.audience}, ${[...audience.ids]}::uuid[])
    on conflict (org_id, community_id, client_key) do nothing
    returning id
  `;
  if (inserted.length === 0) {
    const winner = await alreadyMade(
      tx,
      ctx,
      clientKey,
      subject,
      body,
      input.scheduledAt,
      audience,
    );
    if (winner === null) {
      throw new Error("a broadcast could not be queued");
    }
    return winner;
  }
  await audit(tx, ctx, "communications.broadcast.queued", id);
  return { id, created: true };
}

function summary(row: StoredBroadcast, subject: string | null): BroadcastSummary {
  return {
    id: row.id,
    status: row.status,
    stopReason: row.stop_reason,
    subject,
    audience: row.audience,
    eventId: row.audience === "event_rsvps" ? (row.audience_ids[0] ?? null) : null,
    createdBy: row.created_by,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    counts: {
      people: row.people_count,
      sent: row.sent_count,
      failed: row.failed_count,
      unsure: row.unsure_count,
      notSent: row.not_sent_count,
    },
  };
}

// The history, newest first, 25 to a page. Announcements are not in it: they show on their item.
// Ids are UUIDv7, so their order is the order the messages were written, and the cursor is the
// last id of the page.
export async function listBroadcasts(
  tx: AppTransaction,
  ctx: BroadcastContext,
  input: { status?: unknown; cursor?: unknown } = {},
): Promise<BroadcastPage> {
  let status: BroadcastStatus | null = null;
  if (input.status !== undefined && input.status !== null) {
    status = BROADCAST_STATUSES.find((candidate) => candidate === input.status) ?? null;
    if (status === null) {
      throw new BroadcastsError("invalid_input");
    }
  }
  const cursor = input.cursor === undefined || input.cursor === null ? null : parseId(input.cursor);

  const totals = await tx<{ total: number; sent: number; scheduled: number }[]>`
    select count(*)::int as total,
      count(*) filter (where status = 'sent')::int as sent,
      count(*) filter (where status = 'scheduled')::int as scheduled
    from app.broadcasts
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and kind = 'message'
      and deleted_at is null
  `;
  const rows = await tx<StoredBroadcast[]>`
    select id::text as id, status, stop_reason, subject, created_by::text as created_by,
      scheduled_at, started_at, finished_at, people_count, sent_count, failed_count,
      unsure_count, not_sent_count, audience, audience_ids::text[] as audience_ids
    from app.broadcasts
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and kind = 'message'
      and deleted_at is null
      ${status === null ? tx`` : tx`and status = ${status}`}
      ${cursor === null ? tx`` : tx`and id < ${cursor}::uuid`}
    order by id desc
    limit ${BROADCAST_PAGE_SIZE + 1}
  `;
  const page = rows.slice(0, BROADCAST_PAGE_SIZE);
  const broadcasts: BroadcastSummary[] = [];
  if (page.length > 0) {
    // One key unwrap for the whole page.
    const session = await openCommunityKeySession(tx, ctx.kms, ctx.keyArn, { create: false });
    for (const row of page) {
      broadcasts.push(summary(row, await open(session, SUBJECT_LABEL, row.id, row.subject)));
    }
  }
  return {
    broadcasts,
    nextCursor: rows.length > BROADCAST_PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
    totals: totals[0] ?? { total: 0, sent: 0, scheduled: 0 },
  };
}

// One message. A deleted one answers with its facts and no text.
export async function readBroadcast(
  tx: AppTransaction,
  ctx: BroadcastContext,
  input: { broadcastId: unknown },
): Promise<BroadcastDetail> {
  const broadcastId = parseId(input.broadcastId);
  const rows = await tx<StoredBroadcast[]>`
    select id::text as id, status, stop_reason, subject, body, created_by::text as created_by,
      scheduled_at, started_at, finished_at, deleted_at, people_count, sent_count, failed_count,
      unsure_count, not_sent_count, audience, audience_ids::text[] as audience_ids
    from app.broadcasts
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and kind = 'message'
      and id = ${broadcastId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new BroadcastsError("not_found");
  }
  // Counted from the recipient rows, which are ahead of the stored counts while a message is
  // sending. The stored counts stand once the rows are purged after a year.
  const live = await tx<{ n: number }[]>`
    select count(*)::int as n from app.broadcast_recipients
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and broadcast_id = ${broadcastId}::uuid
      and status in ('sending', 'sent', 'unsure')
  `;
  const mayHaveIt = Math.max(live[0]?.n ?? 0, row.sent_count + row.unsure_count);
  let subject: string | null = null;
  let body: string | null = null;
  if (row.deleted_at === null) {
    const session = await openCommunityKeySession(tx, ctx.kms, ctx.keyArn, { create: false });
    subject = await open(session, SUBJECT_LABEL, row.id, row.subject);
    body = await open(session, BODY_LABEL, row.id, row.body);
  }
  return { ...summary(row, subject), body, deletedAt: row.deleted_at, mayHaveIt };
}

// How many staff messages started this calendar month in the zone. Announcements don't count;
// a message deleted since it started does.
export async function countBroadcastsStarted(
  tx: AppTransaction,
  ctx: BroadcastContext,
  input: { timeZone: string },
): Promise<number> {
  const rows = await tx<{ n: number }[]>`
    with month as (
      select date_trunc('month', ${ctx.now}::timestamptz at time zone ${input.timeZone}) as first
    )
    select count(*)::int as n
    from app.broadcasts, month
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and kind = 'message'
      and started_at >= month.first at time zone ${input.timeZone}
      and started_at < (month.first + interval '1 month') at time zone ${input.timeZone}
  `;
  return rows[0]?.n ?? 0;
}

// Removes the text and the history entry. A scheduled message is thereby cancelled and a sending
// one stopped: both end as 'stopped', and the sender no longer claims them. The recipient rows
// stay, so the unsubscribe links already sent keep working. Deleting twice changes nothing.
/**
 * Stops the waiting messages to an event's RSVPs when the event is deleted (ADR 0056), in the
 * delete's transaction. A restored event starts none of them again.
 */
export async function stopEventMessages(
  tx: AppTransaction,
  scope: { orgId: string; communityId: string },
  input: { eventId: string; now: Date },
): Promise<void> {
  const stopped = await tx<{ id: string }[]>`
    update app.broadcasts
    set status = 'stopped', stop_reason = 'event_deleted', finished_at = ${input.now}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and kind = 'message'
      and audience = 'event_rsvps'
      and audience_ids = array[${input.eventId}]::uuid[]
      and status in ('scheduled', 'sending')
      and deleted_at is null
    returning id
  `;
  for (const { id } of stopped) {
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: "communications.broadcast.stopped",
      purpose: "communications.broadcast.stopped",
      targetIds: [scope.orgId, scope.communityId, id],
    });
  }
}

export async function deleteBroadcast(
  tx: AppTransaction,
  ctx: BroadcastContext,
  input: { broadcastId: unknown },
): Promise<void> {
  const broadcastId = parseId(input.broadcastId);
  const changed = await tx`
    update app.broadcasts set
      subject = null,
      body = null,
      deleted_at = ${ctx.now},
      stop_reason = case when status in ('scheduled', 'sending') then 'deleted' else stop_reason end,
      finished_at = case when status in ('scheduled', 'sending') then ${ctx.now} else finished_at end,
      status = case when status in ('scheduled', 'sending') then 'stopped' else status end
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${broadcastId}::uuid
      and kind = 'message'
      and deleted_at is null
    returning id
  `;
  if (changed.length > 0) {
    await audit(tx, ctx, "communications.broadcast.deleted", broadcastId);
    return;
  }
  const found = await tx`
    select 1 from app.broadcasts
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and kind = 'message'
      and id = ${broadcastId}::uuid
  `;
  if (found.length === 0) {
    throw new BroadcastsError("not_found");
  }
}
