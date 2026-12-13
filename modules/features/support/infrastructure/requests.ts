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

// open: waiting on support. answered: waiting on the staff member. closed: no more messages.
export type SupportStatus = "open" | "answered" | "closed";

// Who removed a piece of text: the staff member who wrote it, or Community Hub support. The
// database stores the second as "operator"; nothing outside this module sees that word.
export type TextRemovedBy = "staff" | "support";

export interface RemovedMarker {
  by: TextRemovedBy;
  at: Date;
}

// What every operator function needs. The transaction is scoped to the organisation and community
// that the located lookup named. The operator's id is the audit actor and the answer's author id; it
// is never returned.
export interface OperatorContext {
  orgId: string;
  communityId: string;
  operatorUserId: string;
  kms: KmsPort;
  keyArn: string;
  now: Date;
}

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
  // Null once the subject is removed (subjectRemoved says by whom and when).
  subject: string | null;
  subjectRemoved: RemovedMarker | null;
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
  // "you" is the sender's own message; "support" is an operator's. The operator is never named.
  messages: {
    id: string;
    author: "you" | "support";
    body: string | null;
    removed: RemovedMarker | null;
    createdAt: Date;
  }[];
}

// The operator's view of one request. Its messages are "staff" (the community's person) or
// "support" (an operator, never named).
export interface OperatorRequestDetail {
  request: RequestSummary & { closedAt: Date | null };
  messages: {
    id: string;
    author: "staff" | "support";
    body: string | null;
    removed: RemovedMarker | null;
    createdAt: Date;
  }[];
}

interface StoredRequest {
  id: string;
  reference: string;
  category: SupportCategory;
  subject: Uint8Array | null;
  status: SupportStatus;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  subject_removed_at: Date | null;
  subject_removed_by_kind: "staff" | "operator" | null;
}

interface StoredMessage {
  id: string;
  author_kind: "staff" | "operator";
  body: Uint8Array | null;
  created_at: Date;
  removed_at: Date | null;
  removed_by_kind: "staff" | "operator" | null;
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

type StaffScope = Pick<SupportContext, "orgId" | "communityId" | "userId">;

async function audit(
  tx: AppTransaction,
  ctx: StaffScope,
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
    targetIds: [ctx.orgId, ctx.communityId, requestId],
  });
}

// The same row shape for an operator: actor kind "support", the operator's id, ids only. The
// removal row also names the message when the text removed was a message.
async function auditAsSupport(
  tx: AppTransaction,
  ctx: Pick<OperatorContext, "orgId" | "communityId" | "operatorUserId">,
  action:
    | "support.request.opened_by_support"
    | "support.request.answered"
    | "support.request.closed"
    | "support.text.removed",
  requestId: string,
  messageId?: string,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "support",
    actorId: ctx.operatorUserId,
    action,
    purpose: action,
    targetIds:
      messageId === undefined
        ? [ctx.orgId, ctx.communityId, requestId]
        : [ctx.orgId, ctx.communityId, requestId, messageId],
  });
}

function markerOf(at: Date | null, kind: "staff" | "operator" | null): RemovedMarker | null {
  if (at === null || kind === null) {
    return null;
  }
  return { by: kind === "operator" ? "support" : "staff", at };
}

// Who sent the requested request, read without any ciphertext. A request that does not exist here
// answers "not found" and writes nothing. A colleague's request writes one denial row (ids only)
// and answers the same "not found". The denial row is in the caller's transaction: a caller that
// wants it kept catches the error inside that transaction and lets it commit.
async function assertOwnRequest(
  tx: AppTransaction,
  ctx: StaffScope,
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

// A removed subject has no ciphertext and is never opened.
async function openSubject(
  tx: AppTransaction,
  ctx: Pick<SupportContext, "kms" | "keyArn">,
  row: StoredRequest,
): Promise<string | null> {
  if (row.subject === null) {
    return null;
  }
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

async function openBody(
  tx: AppTransaction,
  ctx: Pick<SupportContext, "kms" | "keyArn">,
  row: StoredMessage,
): Promise<string | null> {
  if (row.body === null) {
    return null;
  }
  const body = await openCommunityField(tx, ctx.kms, ctx.keyArn, {
    label: BODY_LABEL,
    rowId: row.id,
    bytes: new Uint8Array(row.body),
  });
  if (body === null) {
    throw new Error("a stored message is empty");
  }
  return body;
}

async function summary(
  tx: AppTransaction,
  ctx: Pick<SupportContext, "kms" | "keyArn">,
  row: StoredRequest,
): Promise<RequestSummary> {
  return {
    id: row.id,
    reference: row.reference,
    category: row.category,
    subject: await openSubject(tx, ctx, row),
    subjectRemoved: markerOf(row.subject_removed_at, row.subject_removed_by_kind),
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
    select id::text as id, reference, category, subject, status, created_at, updated_at, closed_at,
           subject_removed_at, subject_removed_by_kind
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
    select id::text as id, reference, category, subject, status, created_at, updated_at, closed_at,
           subject_removed_at, subject_removed_by_kind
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
  const stored = await tx<StoredMessage[]>`
    select id::text as id, author_kind, body, created_at, removed_at, removed_by_kind
    from app.support_request_messages
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and request_id = ${requestId}::uuid
    order by created_at asc, id asc
  `;
  const messages: RequestDetail["messages"] = [];
  for (const message of stored) {
    messages.push({
      id: message.id,
      author: message.author_kind === "operator" ? "support" : "you",
      body: await openBody(tx, ctx, message),
      removed: markerOf(message.removed_at, message.removed_by_kind),
      createdAt: message.created_at,
    });
  }
  return {
    request: { ...(await summary(tx, ctx, row)), closedAt: row.closed_at },
    messages,
  };
}

// A follow-up message on one of the sender's requests: an open one, or an answered one, which it
// sets back to open. Refused with request_closed when the request is closed, and rate_limited at the 31st follow-up in a rolling hour.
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
  if (request.status === "closed") {
    throw new SupportError("request_closed");
  }

  await lockUser(tx, ctx.userId);
  // Every request starts with one message by its sender. Those belong to the create, so the
  // follow-ups are this person's staff messages in the window (an answer they gave as an operator
  // is not one) less their requests in the window.
  const since = windowStart(ctx.now);
  const messageCount = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.support_request_messages
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and author_kind = 'staff'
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
    set status = 'open', updated_at = ${ctx.now}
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

// Locks one request row of this community, whoever sent it, and answers its status. The lock comes
// before the status is read, so an answer racing a close either lands first or finds it closed.
async function lockRequest(
  tx: AppTransaction,
  ctx: Pick<OperatorContext, "orgId" | "communityId">,
  requestId: string,
): Promise<SupportStatus> {
  const locked = await tx<{ status: SupportStatus }[]>`
    select status
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${requestId}::uuid
    for update
  `;
  const request = locked[0];
  if (request === undefined) {
    throw new SupportError("not_found");
  }
  return request.status;
}

// An operator reads one request: its subject and its whole thread, opened inside this scoped
// transaction. Writes one audit row (actor kind "support", the operator's id, ids only) in the
// same transaction, so a read that cannot be audited returns nothing. Text that was removed is
// null and is not opened. Nothing is written to the request.
export async function operatorGetRequest(
  tx: AppTransaction,
  ctx: OperatorContext,
  input: { requestId: unknown },
): Promise<OperatorRequestDetail> {
  const requestId = parseRequestId(input.requestId);
  const rows = await tx<StoredRequest[]>`
    select id::text as id, reference, category, subject, status, created_at, updated_at, closed_at,
           subject_removed_at, subject_removed_by_kind
    from app.support_requests
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${requestId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new SupportError("not_found");
  }
  const stored = await tx<StoredMessage[]>`
    select id::text as id, author_kind, body, created_at, removed_at, removed_by_kind
    from app.support_request_messages
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and request_id = ${requestId}::uuid
    order by created_at asc, id asc
  `;
  const messages: OperatorRequestDetail["messages"] = [];
  for (const message of stored) {
    messages.push({
      id: message.id,
      author: message.author_kind === "operator" ? "support" : "staff",
      body: await openBody(tx, ctx, message),
      removed: markerOf(message.removed_at, message.removed_by_kind),
      createdAt: message.created_at,
    });
  }
  const detail = {
    request: { ...(await summary(tx, ctx, row)), closedAt: row.closed_at },
    messages,
  };
  await auditAsSupport(tx, ctx, "support.request.opened_by_support", requestId);
  return detail;
}

// An operator's answer. Sets the request to answered. Refused with request_closed on a closed
// request, with nothing written.
export async function operatorAddMessage(
  tx: AppTransaction,
  ctx: OperatorContext,
  input: { requestId: unknown; message: unknown },
): Promise<{ id: string; createdAt: Date }> {
  const requestId = parseRequestId(input.requestId);
  const message = parseMessage(input.message);
  const status = await lockRequest(tx, ctx, requestId);
  if (status === "closed") {
    throw new SupportError("request_closed");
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
      'operator', ${ctx.operatorUserId}::uuid, ${body}, ${ctx.now}
    )
  `;
  await tx`
    update app.support_requests
    set status = 'answered', updated_at = ${ctx.now}
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${requestId}::uuid
  `;
  await auditAsSupport(tx, ctx, "support.request.answered", requestId);
  return { id: messageId, createdAt: ctx.now };
}

// An operator closes a request. Closing a closed request changes nothing and writes no audit row.
export async function operatorCloseRequest(
  tx: AppTransaction,
  ctx: OperatorContext,
  input: { requestId: unknown },
): Promise<void> {
  const requestId = parseRequestId(input.requestId);
  const status = await lockRequest(tx, ctx, requestId);
  if (status === "closed") {
    return;
  }
  await tx`
    update app.support_requests
    set status = 'closed', updated_at = ${ctx.now}, closed_at = ${ctx.now}
    where org_id = ${ctx.orgId}::uuid
      and community_id = ${ctx.communityId}::uuid
      and id = ${requestId}::uuid
  `;
  await auditAsSupport(tx, ctx, "support.request.closed", requestId);
}

export type RemoveTextTarget =
  | { kind: "subject"; requestId: unknown }
  | { kind: "message"; requestId: unknown; messageId: unknown };

// Removes one piece of text for good: the ciphertext becomes null and the marker records who and
// when. The staff actor may remove only text they wrote (their own request's subject, their own
// message); an operator may remove any text of a request in this community. A message must belong
// to the named request. Text already removed changes nothing, writes no audit row and answers
// alreadyRemoved. Allowed on a closed request. The request's status and updated_at are not touched.
//
// Two entry points share one body: removeStaffText (staff, public entry) can only ever act as staff and
// enforces ownership; operatorRemoveText (ops entry) acts as an operator. Neither takes the actor.
export async function removeStaffText(
  tx: AppTransaction,
  ctx: Pick<SupportContext, "orgId" | "communityId" | "now">,
  input: { userId: string; target: RemoveTextTarget },
): Promise<{ alreadyRemoved: boolean }> {
  return removeTextAs(tx, ctx, { actor: "staff", userId: input.userId, target: input.target });
}

export async function operatorRemoveText(
  tx: AppTransaction,
  ctx: Pick<OperatorContext, "orgId" | "communityId" | "operatorUserId" | "now">,
  input: { target: RemoveTextTarget },
): Promise<{ alreadyRemoved: boolean }> {
  return removeTextAs(tx, ctx, {
    actor: "operator",
    userId: ctx.operatorUserId,
    target: input.target,
  });
}

async function removeTextAs(
  tx: AppTransaction,
  ctx: Pick<SupportContext, "orgId" | "communityId" | "now">,
  input: { actor: "staff" | "operator"; userId: string; target: RemoveTextTarget },
): Promise<{ alreadyRemoved: boolean }> {
  const requestId = parseRequestId(input.target.requestId);
  const messageId = input.target.kind === "message" ? parseRequestId(input.target.messageId) : null;
  const scope = { orgId: ctx.orgId, communityId: ctx.communityId, userId: input.userId };
  const staff = input.actor === "staff";
  if (staff) {
    await assertOwnRequest(tx, scope, requestId);
  }
  // Lock the request first, as the answer and the close do, so two removals line up.
  await lockRequest(tx, ctx, requestId);

  let alreadyRemoved: boolean;
  if (messageId === null) {
    const rows = await tx<{ subject_removed_at: Date | null }[]>`
      select subject_removed_at
      from app.support_requests
      where org_id = ${ctx.orgId}::uuid
        and community_id = ${ctx.communityId}::uuid
        and id = ${requestId}::uuid
    `;
    alreadyRemoved = rows[0]?.subject_removed_at != null;
    if (!alreadyRemoved) {
      await tx`
        update app.support_requests
        set subject = null, subject_removed_at = ${ctx.now},
            subject_removed_by_kind = ${input.actor}
        where org_id = ${ctx.orgId}::uuid
          and community_id = ${ctx.communityId}::uuid
          and id = ${requestId}::uuid
      `;
    }
  } else {
    const rows = await tx<
      { author_kind: "staff" | "operator"; author_user_id: string; removed_at: Date | null }[]
    >`
      select author_kind, author_user_id::text as author_user_id, removed_at
      from app.support_request_messages
      where org_id = ${ctx.orgId}::uuid
        and community_id = ${ctx.communityId}::uuid
        and request_id = ${requestId}::uuid
        and id = ${messageId}::uuid
    `;
    const message = rows[0];
    if (
      message === undefined ||
      (staff && (message.author_kind !== "staff" || message.author_user_id !== input.userId))
    ) {
      throw new SupportError("not_found");
    }
    alreadyRemoved = message.removed_at !== null;
    if (!alreadyRemoved) {
      await tx`
        update app.support_request_messages
        set body = null, removed_at = ${ctx.now}, removed_by_kind = ${input.actor}
        where org_id = ${ctx.orgId}::uuid
          and community_id = ${ctx.communityId}::uuid
          and request_id = ${requestId}::uuid
          and id = ${messageId}::uuid
      `;
    }
  }
  if (alreadyRemoved) {
    return { alreadyRemoved: true };
  }
  const targetIds =
    messageId === null
      ? [ctx.orgId, ctx.communityId, requestId]
      : [ctx.orgId, ctx.communityId, requestId, messageId];
  await appendAuditEvent(tx, {
    actorKind: staff ? "user" : "support",
    actorId: input.userId,
    action: "support.text.removed",
    purpose: "support.text.removed",
    targetIds,
  });
  return { alreadyRemoved: false };
}
