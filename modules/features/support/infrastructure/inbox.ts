import type { TransactionSql } from "postgres";

import { decodeInboxCursor, encodeInboxCursor, type InboxCursor } from "../domain/cursor.js";
import { SupportError } from "../domain/error.js";
import { REFERENCE_PATTERN } from "../domain/reference.js";
import { parseRequestId } from "../domain/validate.js";
import type { SupportCategory } from "../domain/validate.js";
import type { SupportStatus } from "./requests.js";

// The operator's view across every community. These three functions call the SQL functions
// app.support_inbox, app.support_find and app.support_locate (migration 0038), which run with the
// table owner's rights and raise when a tenant scope is set. So each takes an UNSCOPED app
// transaction (withUnscopedAppTransaction). They return metadata only: no subject and no message,
// ciphertext or not. Text is read afterwards, inside a scoped transaction, by operatorGetRequest.

export const INBOX_PAGE_SIZE = 25;

export interface InboxRow {
  orgId: string;
  communityId: string;
  id: string;
  reference: string;
  category: SupportCategory;
  status: SupportStatus;
  createdAt: Date;
  updatedAt: Date;
  // Null when the platform row is gone; the console falls back to the slug.
  organisationName: string | null;
  organisationSlug: string | null;
  communityName: string | null;
  communitySlug: string | null;
}

export interface InboxPage {
  requests: InboxRow[];
  nextCursor: string | null;
}

interface StoredInboxRow {
  org_id: string;
  community_id: string;
  id: string;
  reference: string;
  category: SupportCategory;
  status: SupportStatus;
  created_at: Date;
  updated_at: Date;
  organisation_name: string | null;
  organisation_slug: string | null;
  community_name: string | null;
  community_slug: string | null;
}

function toRow(row: StoredInboxRow): InboxRow {
  return {
    orgId: row.org_id,
    communityId: row.community_id,
    id: row.id,
    reference: row.reference,
    category: row.category,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    organisationName: row.organisation_name,
    organisationSlug: row.organisation_slug,
    communityName: row.community_name,
    communitySlug: row.community_slug,
  };
}

function parseStatus(value: unknown): SupportStatus | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (value === "open" || value === "answered" || value === "closed") {
    return value;
  }
  throw new SupportError("invalid_input");
}

// Requests of every organisation and community, most recently updated first, 25 to a page,
// optionally of one status.
export async function inboxList(
  tx: TransactionSql,
  input: { status?: unknown; cursor?: unknown } = {},
): Promise<InboxPage> {
  const status = parseStatus(input.status);
  const cursor: InboxCursor | null =
    input.cursor === undefined ? null : decodeInboxCursor(input.cursor);
  const rows = await tx<StoredInboxRow[]>`
    select org_id::text as org_id, community_id::text as community_id, id::text as id, reference,
           category, status, created_at, updated_at, organisation_name, organisation_slug,
           community_name, community_slug
    from app.support_inbox(
      ${status}::text,
      ${cursor === null ? null : cursor.updatedAt}::timestamptz,
      ${cursor === null ? null : cursor.id}::uuid,
      ${INBOX_PAGE_SIZE + 1}::integer
    )
  `;
  const page = rows.slice(0, INBOX_PAGE_SIZE);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > INBOX_PAGE_SIZE && last !== undefined
      ? encodeInboxCursor({ updatedAt: last.updated_at, id: last.id })
      : null;
  return { requests: page.map(toRow), nextCursor };
}

// Every request that holds this exact reference. A reference is unique inside an organisation, so
// two organisations can hold the same one and both come back.
export async function inboxFind(
  tx: TransactionSql,
  input: { reference: unknown },
): Promise<InboxRow[]> {
  if (typeof input.reference !== "string" || !REFERENCE_PATTERN.test(input.reference)) {
    throw new SupportError("invalid_input");
  }
  const rows = await tx<StoredInboxRow[]>`
    select org_id::text as org_id, community_id::text as community_id, id::text as id, reference,
           category, status, created_at, updated_at, organisation_name, organisation_slug,
           community_name, community_slug
    from app.support_find(${input.reference}::text)
  `;
  return rows.map(toRow);
}

// The community of one request, found by its id and the organisation the caller named. A request
// id paired with another organisation's id finds nothing. The community always comes from here,
// never from the client.
export async function locateRequest(
  tx: TransactionSql,
  input: { orgId: unknown; requestId: unknown },
): Promise<{ communityId: string } | null> {
  const orgId = parseRequestId(input.orgId);
  const requestId = parseRequestId(input.requestId);
  const rows = await tx<{ community_id: string }[]>`
    select community_id::text as community_id
    from app.support_locate(${orgId}::uuid, ${requestId}::uuid)
  `;
  const row = rows[0];
  return row === undefined ? null : { communityId: row.community_id };
}

export type InboxCounts = Record<SupportStatus, number>;

// How many requests hold each status across every community, from app.support_inbox_counts
// (migration 0047). It returns a status and a count and no row data. Every status is present: one
// with no requests is zero. Like the other inbox reads it takes an UNSCOPED app transaction.
export async function inboxCounts(tx: TransactionSql): Promise<InboxCounts> {
  const rows = await tx<{ status: string; count: string | number }[]>`
    select status, count from app.support_inbox_counts()
  `;
  const counts: InboxCounts = { open: 0, answered: 0, closed: 0 };
  for (const row of rows) {
    if (row.status === "open" || row.status === "answered" || row.status === "closed") {
      counts[row.status] = Number(row.count);
    }
  }
  return counts;
}
