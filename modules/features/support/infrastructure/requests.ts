import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import { openCommunityField, sealCommunityField } from "@community-hub/people";

import { decodeCursor, encodeCursor } from "../domain/cursor.js";
import { SupportError } from "../domain/error.js";
import { generateReference, type RandomBytes } from "../domain/reference.js";
import {
  parseCategory,
  parseMessage,
  parseRequestId,
  parseSubject,
  type SupportCategory,
} from "../domain/validate.js";

// The labels the two sealed columns are bound to (the same labels the schema columns declare).
const SUBJECT_LABEL = "support.requests.subject";
const BODY_LABEL = "support.request_messages.body";

export const SUPPORT_PAGE_SIZE = 25;
export const CREATE_LIMIT_PER_HOUR = 5;
export const FOLLOW_UP_LIMIT_PER_HOUR = 30;
const WINDOW_MS = 3_600_000;
// One try, then up to three more when a reference is already taken.
const REFERENCE_ATTEMPTS = 4;

// What every function needs. The transaction is scoped to the organisation and community
// (withAppTransaction); the scope is named here too so every query states it as well as RLS.
export interface SupportContext {
  orgId: string;
  communityId: string;
  // The signed-in sender. Every row is filtered to this person.
  userId: string;
  kms: KmsPort;
  keyArn: string;
  // Every timestamp is written from this clock, never from the database.
  now: Date;
  // The random source for references. Left out, the platform's secure generator is used.
  random?: RandomBytes;
}

export type SupportStatus = "open" | "closed";

export interface CreatedRequest {
  id: string;
  reference: string;
  status: SupportStatus;
  createdAt: Date;
}

export interface RequestSummary {
  id: string;
  reference: string;
  category: SupportCategory;
  subject: string;
  status: SupportStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface RequestPage {
  requests: RequestSummary[];
  nextCursor: string | null;
}

export interface RequestDetail {
  request: RequestSummary & { closedAt: Date | null };
  messages: { id: string; body: string; createdAt: Date }[];
}

interface StoredRequest {
  id: string;
  reference: string;
  category: SupportCategory;
  subject: Uint8Array;
  status: SupportStatus;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

function isReferenceCollision(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { code, constraint_name: constraint } = error as {
    code?: string;
    constraint_name?: string;
  };
  return code === "23505" && constraint === "support_requests_reference_unique";
}

function windowStart(now: Date): Date {
  return new Date(now.getTime() - WINDOW_MS);
}

// One advisory lock per user, held to the end of the transaction, so two parallel sends by the
// same person line up and the second one counts the first.
async function lockUser(tx: AppTransaction, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`support:${userId}`}, 0))`;
}

function targets(ctx: SupportContext, requestId: string): string[] {
  return [ctx.orgId, ctx.communityId, requestId];
}

async function audit(
  tx: AppTransaction,
  ctx: SupportContext,
  action:
    | "support.request.created"
    | "support.request.message_added"
    | "support.request.closed"
    | "support.permission.denied",
  requestId: string,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: ctx.userId,
    action,
    purpose: action,
    targetIds: targets(ctx, requestId),
  });
}

// Who sent the requested request, read without any ciphertext. A request that does not exist here
// answers "not found" and writes nothing. A colleague's request writes one denial row (ids only)
// and answers the same "not found". The denial row is in the caller's transaction: a caller that
// wants it kept catches the error inside that transaction and lets it commit.
async function assertOwnRequest(
  tx: AppTransaction,
  ctx: SupportContext,
  requestId: string,
): Promise<void> {
  const owners = await tx<{ created_by_user_id: string }[]>`
    select created_by_user_id::text as created_by_user_id
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${requestId}::uuid
  `;
  const owner = owners[0];
  if (owner === undefined) {
    throw new SupportError("not_found");
  }
  if (owner.created_by_user_id !== ctx.userId) {
    await audit(tx, ctx, "support.permission.denied", requestId);
    throw new SupportError("not_found");
  }
}

async function openSubject(
  tx: AppTransaction,
  ctx: SupportContext,
  row: StoredRequest,
): Promise<string> {
  const subject = await openCommunityField(tx, ctx.kms, ctx.keyArn, {
    label: SUBJECT_LABEL,
    rowId: row.id,
    bytes: new Uint8Array(row.subject),
  });
  if (subject === null) {
    throw new Error("a stored subject is empty");
  }
  return subject;
}

async function summary(
  tx: AppTransaction,
  ctx: SupportContext,
  row: StoredRequest,
): Promise<RequestSummary> {
  return {
    id: row.id,
    reference: row.reference,
    category: row.category,
    subject: await openSubject(tx, ctx, row),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Creates a request and its first message. Refused (rate_limited) at the sixth request in a
// rolling hour for this person in this community; nothing is written then.
export async function createRequest(
  tx: AppTransaction,
  ctx: SupportContext,
  input: { category: unknown; subject: unknown; message: unknown },
): Promise<CreatedRequest> {
  const category = parseCategory(input.category);
  const subject = parseSubject(input.subject);
  const message = parseMessage(input.message);

  await lockUser(tx, ctx.userId);
  const recent = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and created_at > ${windowStart(ctx.now)}
  `;
  if ((recent[0]?.count ?? 0) >= CREATE_LIMIT_PER_HOUR) {
    throw new SupportError("rate_limited");
  }

  const requestId = newId();
  const messageId = newId();
  const sealedSubject = await sealCommunityField(tx, ctx.kms, ctx.keyArn, {
    label: SUBJECT_LABEL,
    rowId: requestId,
    value: subject,
  });
  const sealedBody = await sealCommunityField(tx, ctx.kms, ctx.keyArn, {
    label: BODY_LABEL,
    rowId: messageId,
    value: message,
  });
  if (sealedSubject === null || sealedBody === null) {
    throw new Error("a value could not be sealed");
  }

  let reference: string | null = null;
  for (let attempt = 0; attempt < REFERENCE_ATTEMPTS && reference === null; attempt += 1) {
    const candidate = generateReference(ctx.random);
    try {
      await tx.savepoint("support_reference", async (sp) => {
        await sp`
          insert into app.support_requests (
            org_id, community_id, id, reference, created_by_user_id, category, status, subject,
            created_at, updated_at, closed_at
          ) values (
            ${ctx.orgId}::uuid, ${ctx.communityId}::uuid, ${requestId}::uuid, ${candidate},
            ${ctx.userId}::uuid, ${category}, 'open', ${sealedSubject},
            ${ctx.now}, ${ctx.now}, null
          )
        `;
      });
      reference = candidate;
    } catch (error) {
      if (!isReferenceCollision(error)) {
        throw error;
      }
    }
  }
  if (reference === null) {
    throw new Error("a support reference could not be made");
  }

  await tx`
    insert into app.support_request_messages (
      org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at
    ) values (
      ${ctx.orgId}::uuid, ${ctx.communityId}::uuid, ${messageId}::uuid, ${requestId}::uuid,
      'staff', ${ctx.userId}::uuid, ${sealedBody}, ${ctx.now}
    )
  `;
  await audit(tx, ctx, "support.request.created", requestId);
  return { id: requestId, reference, status: "open", createdAt: ctx.now };
}

// The sender's own requests in this community, newest first, 25 to a page. A community with no
// community key has no requests, so nothing is opened and no key is made.
export async function listRequests(
  tx: AppTransaction,
  ctx: SupportContext,
  input: { cursor?: unknown } = {},
): Promise<RequestPage> {
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor);
  const after =
    cursor === null ? tx`` : tx`and (created_at, id) < (${cursor.createdAt}, ${cursor.id}::uuid)`;
  const rows = await tx<StoredRequest[]>`
    select id::text as id, reference, category, subject, status, created_at, updated_at, closed_at
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      ${after}
    order by created_at desc, id desc
    limit ${SUPPORT_PAGE_SIZE + 1}
  `;
  const page = rows.slice(0, SUPPORT_PAGE_SIZE);
  const requests: RequestSummary[] = [];
  for (const row of page) {
    requests.push(await summary(tx, ctx, row));
  }
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > SUPPORT_PAGE_SIZE && last !== undefined
      ? encodeCursor({ createdAt: last.created_at, id: last.id })
      : null;
  return { requests, nextCursor };
}

// One request of the sender's and the thread of their messages. Anything else is "not found".
export async function getRequest(
  tx: AppTransaction,
  ctx: SupportContext,
  input: { requestId: unknown },
): Promise<RequestDetail> {
  const requestId = parseRequestId(input.requestId);
  await assertOwnRequest(tx, ctx, requestId);
  const rows = await tx<StoredRequest[]>`
    select id::text as id, reference, category, subject, status, created_at, updated_at, closed_at
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and id = ${requestId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new SupportError("not_found");
  }
  const stored = await tx<{ id: string; body: Uint8Array; created_at: Date }[]>`
    select id::text as id, body, created_at
    from app.support_request_messages
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and request_id = ${requestId}::uuid
    order by created_at asc, id asc
  `;
  const messages: RequestDetail["messages"] = [];
  for (const message of stored) {
    const body = await openCommunityField(tx, ctx.kms, ctx.keyArn, {
      label: BODY_LABEL,
      rowId: message.id,
      bytes: new Uint8Array(message.body),
    });
    if (body === null) {
      throw new Error("a stored message is empty");
    }
    messages.push({ id: message.id, body, createdAt: message.created_at });
  }
  return {
    request: { ...(await summary(tx, ctx, row)), closedAt: row.closed_at },
    messages,
  };
}

// A follow-up message on one of the sender's open requests. Refused with request_closed when the
// request is closed, and rate_limited at the 31st follow-up in a rolling hour.
export async function addMessage(
  tx: AppTransaction,
  ctx: SupportContext,
  input: { requestId: unknown; message: unknown },
): Promise<{ id: string; createdAt: Date }> {
  const requestId = parseRequestId(input.requestId);
  const message = parseMessage(input.message);
  await assertOwnRequest(tx, ctx, requestId);

  // The row lock first: a follow-up racing a close either lands first or finds the request closed.
  const locked = await tx<{ status: SupportStatus }[]>`
    select status
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and id = ${requestId}::uuid
    for update
  `;
  const request = locked[0];
  if (request === undefined) {
    throw new SupportError("not_found");
  }
  if (request.status !== "open") {
    throw new SupportError("request_closed");
  }

  await lockUser(tx, ctx.userId);
  // Every request starts with one message by its sender. Those belong to the create, so the
  // follow-ups are this person's messages in the window less their requests in the window.
  const since = windowStart(ctx.now);
  const messageCount = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.support_request_messages
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and author_user_id = ${ctx.userId}::uuid
      and created_at > ${since}
  `;
  const requestCount = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and created_at > ${since}
  `;
  const followUps = (messageCount[0]?.count ?? 0) - (requestCount[0]?.count ?? 0);
  if (followUps >= FOLLOW_UP_LIMIT_PER_HOUR) {
    throw new SupportError("rate_limited");
  }

  const messageId = newId();
  const body = await sealCommunityField(tx, ctx.kms, ctx.keyArn, {
    label: BODY_LABEL,
    rowId: messageId,
    value: message,
  });
  if (body === null) {
    throw new Error("a value could not be sealed");
  }
  await tx`
    insert into app.support_request_messages (
      org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at
    ) values (
      ${ctx.orgId}::uuid, ${ctx.communityId}::uuid, ${messageId}::uuid, ${requestId}::uuid,
      'staff', ${ctx.userId}::uuid, ${body}, ${ctx.now}
    )
  `;
  await tx`
    update app.support_requests
    set updated_at = ${ctx.now}
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and id = ${requestId}::uuid
  `;
  await audit(tx, ctx, "support.request.message_added", requestId);
  return { id: messageId, createdAt: ctx.now };
}

// Closes one of the sender's requests. Closing a closed request changes nothing: closed_at keeps
// the time of the first close.
export async function closeRequest(
  tx: AppTransaction,
  ctx: SupportContext,
  input: { requestId: unknown },
): Promise<void> {
  const requestId = parseRequestId(input.requestId);
  await assertOwnRequest(tx, ctx, requestId);
  const locked = await tx<{ status: SupportStatus }[]>`
    select status
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and id = ${requestId}::uuid
    for update
  `;
  const request = locked[0];
  if (request === undefined) {
    throw new SupportError("not_found");
  }
  if (request.status === "closed") {
    return;
  }
  await tx`
    update app.support_requests
    set status = 'closed', updated_at = ${ctx.now}, closed_at = ${ctx.now}
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and created_by_user_id = ${ctx.userId}::uuid
      and id = ${requestId}::uuid
  `;
  await audit(tx, ctx, "support.request.closed", requestId);
}
