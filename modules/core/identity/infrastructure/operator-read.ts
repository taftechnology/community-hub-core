import type { KmsPort } from "@community-hub/crypto";
import type { Sql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { isPlatformRoleKey, type PlatformRoleKey } from "../domain/platform-roles.js";
import { findUserByEmail } from "./email-lookup.js";
import type { OperatorAction } from "./operator.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EVENT_LIMIT = 100;
const FIRST_PAGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
// Microsecond-exact text form of occurred_at, so a cursor never loses precision to a JS Date.
const MICROS_UTC = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export type OperatorRoleStatus = "active" | "pending" | "window_closed" | "revoked";

export type OperatorRosterRole = {
  roleKey: PlatformRoleKey;
  status: OperatorRoleStatus;
  /** When the enrolment window ends (or ended) for a role that is not yet active; null once active. */
  enrolmentExpiresAt: Date | null;
};

/** One row per user with a live grant. Holds IDs, roles and counts only, never an address. */
export type OperatorRosterRow = {
  userId: string;
  roles: OperatorRosterRole[];
  passkeyCount: number;
  lastSignedInAt: Date | null;
  grantedAt: Date;
  /** Set only on a revoked operator (no live grant): when their last roles were revoked. */
  revokedAt: Date | null;
  isYou: boolean;
};

export type ListOperatorsInput = {
  viewerUserId: string;
  /** The ops relying-party ID; only passkeys registered for it are counted. */
  opsRpId: string;
  now: Date;
  /** Also list users whose every grant is revoked, after the live ones. */
  includeRevoked?: boolean | undefined;
};

type RosterQueryRow = {
  user_id: string;
  role_key: string;
  granted_at: Date;
  enrolment_expires_at: Date;
  activated: boolean;
  passkey_count: number;
  last_signed_in_at: Date | null;
};

/** Every user with at least one grant that is not revoked, newest grant first. */
export async function listOperators(
  sql: Sql,
  input: ListOperatorsInput,
): Promise<OperatorRosterRow[]> {
  const rows = await sql<RosterQueryRow[]>`
    select
      g.user_id,
      g.role_key,
      g.granted_at,
      g.enrolment_expires_at,
      g.activated_at is not null as activated,
      (
        select count(*)::int from identity.passkey_credentials p
        where p.user_id = g.user_id and p.rp_id = ${input.opsRpId}
      ) as passkey_count,
      (
        select max(e.occurred_at) from identity.operator_events e
        where e.user_id = g.user_id and e.action = 'signed_in'
      ) as last_signed_in_at
    from identity.operator_grants g
    where g.revoked_at is null
    order by g.granted_at desc, g.id desc
  `;
  const byUser = new Map<string, OperatorRosterRow>();
  for (const row of rows) {
    if (!isPlatformRoleKey(row.role_key)) {
      continue;
    }
    const status: OperatorRoleStatus = row.activated
      ? "active"
      : row.enrolment_expires_at > input.now
        ? "pending"
        : "window_closed";
    const role: OperatorRosterRole = {
      roleKey: row.role_key,
      status,
      enrolmentExpiresAt: row.activated ? null : row.enrolment_expires_at,
    };
    const existing = byUser.get(row.user_id);
    if (existing === undefined) {
      byUser.set(row.user_id, {
        userId: row.user_id,
        roles: [role],
        passkeyCount: row.passkey_count,
        lastSignedInAt: row.last_signed_in_at,
        grantedAt: row.granted_at,
        revokedAt: null,
        isYou: row.user_id === input.viewerUserId,
      });
    } else {
      existing.roles.push(role);
    }
  }
  const live = [...byUser.values()];
  if (input.includeRevoked !== true) {
    return live;
  }

  // A user with grants and no live one: every role they had revoked (each once), and the latest time.
  const revoked = await sql<
    {
      user_id: string;
      role_key: string;
      granted_at: Date;
      revoked_at: Date;
      last_signed_in_at: Date | null;
    }[]
  >`
    select
      g.user_id,
      g.role_key,
      min(g.granted_at) as granted_at,
      max(g.revoked_at) as revoked_at,
      (
        select max(e.occurred_at) from identity.operator_events e
        where e.user_id = g.user_id and e.action = 'signed_in'
      ) as last_signed_in_at
    from identity.operator_grants g
    where g.revoked_at is not null
      and not exists (
        select 1 from identity.operator_grants l
        where l.user_id = g.user_id and l.revoked_at is null
      )
    group by g.user_id, g.role_key
    order by max(g.revoked_at) desc, g.user_id, g.role_key
  `;
  const gone = new Map<string, OperatorRosterRow>();
  for (const row of revoked) {
    if (!isPlatformRoleKey(row.role_key)) {
      continue;
    }
    const role: OperatorRosterRole = {
      roleKey: row.role_key,
      status: "revoked",
      enrolmentExpiresAt: null,
    };
    const existing = gone.get(row.user_id);
    if (existing === undefined) {
      gone.set(row.user_id, {
        userId: row.user_id,
        roles: [role],
        passkeyCount: 0,
        lastSignedInAt: row.last_signed_in_at,
        grantedAt: row.granted_at,
        revokedAt: row.revoked_at,
        isYou: row.user_id === input.viewerUserId,
      });
    } else {
      existing.roles.push(role);
      if (row.granted_at < existing.grantedAt) {
        existing.grantedAt = row.granted_at;
      }
      if (existing.revokedAt === null || row.revoked_at > existing.revokedAt) {
        existing.revokedAt = row.revoked_at;
      }
    }
  }
  return [...live, ...gone.values()];
}

/**
 * The user ID of the operator with this address, or null for an unknown address and for a user with no live grant.
 * The address is used for the blind-index lookup only and is never returned.
 */
export async function findOperatorByEmail(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { email: string },
): Promise<{ userId: string } | null> {
  const user = await findUserByEmail(sql, kms, keyArn, input);
  if (user === null) {
    return null;
  }
  const live = await sql<{ id: string }[]>`
    select id from identity.operator_grants
    where user_id = ${user.userId} and revoked_at is null
    limit 1
  `;
  return live.length === 0 ? null : { userId: user.userId };
}

/**
 * Whether the account holds a live platform grant. A parishioner's delete route refuses such an
 * account (ADR 0040), as it refuses one that holds a role.
 */
export async function isLiveOperator(sql: Sql, input: { userId: string }): Promise<boolean> {
  const live = await sql<{ id: string }[]>`
    select id from identity.operator_grants
    where user_id = ${input.userId} and revoked_at is null
    limit 1
  `;
  return live.length > 0;
}

export type OperatorEventRow = {
  id: string;
  userId: string;
  actorUserId: string | null;
  targetUserId: string | null;
  targetOrganisationId: string | null;
  targetCommunityId: string | null;
  action: OperatorAction;
  roleKey: PlatformRoleKey | null;
  ticketReference: string | null;
  requestId: string | null;
  occurredAt: Date;
};

export type ListOperatorEventsInput = {
  subjectId?: string | undefined;
  /** Only events whose target organisation is this one. */
  organisationId?: string | undefined;
  /** Only this action. An explicit action is returned even when it is routine. */
  action?: string | undefined;
  includeRoutine: boolean;
  cursor?: string | undefined;
  limit: number;
  now: Date;
};

export type ListOperatorEventsResult = {
  items: OperatorEventRow[];
  nextCursor: string | null;
};

type EventQueryRow = {
  id: string;
  user_id: string;
  actor_user_id: string | null;
  target_user_id: string | null;
  target_organisation_id: string | null;
  target_community_id: string | null;
  action: string;
  role_key: PlatformRoleKey | null;
  ticket_reference: string | null;
  request_id: string | null;
  occurred_at: Date;
  occurred_at_text: string;
};

type Position = { t: string; i: string };

/** Opaque to callers: a base64url pair of (occurred_at, id). It holds no personal data. */
function encodeCursor(position: Position): string {
  return Buffer.from(JSON.stringify(position), "utf8").toString("base64url");
}

// The pattern alone accepts month 13 or 31 February, which the database cast then refuses. A real
// date survives a round trip through Date; the microsecond digits are not part of that check.
function isRealTimestamp(t: string): boolean {
  const date = new Date(`${t.slice(0, 23)}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString() === `${t.slice(0, 23)}Z`;
}

function decodeCursor(cursor: string): Position {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && "t" in parsed && "i" in parsed) {
      const { t, i } = parsed;
      if (
        typeof t === "string" &&
        typeof i === "string" &&
        TIMESTAMP_REGEX.test(t) &&
        isRealTimestamp(t) &&
        UUID_REGEX.test(i)
      ) {
        return { t, i };
      }
    }
  } catch {
    // Falls through to the single rejection below.
  }
  throw new IdentityError("invalid_input");
}

function microsText(date: Date): string {
  // Date has millisecond precision; pad to the microsecond form the cursor uses.
  return date.toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

const TICKET_PATTERN = /^[A-Za-z0-9-]{3,32}$/;

export type HasOperatorEventInput = {
  operatorUserId: string;
  action: OperatorAction;
  targetOrganisationId: string;
  targetCommunityId: string;
  ticketReference: string;
};

/**
 * Whether this operator has an event of this action on this ticket in this organisation and community,
 * at any time. One existence read; it returns a yes or no and no row. A malformed id or
 * ticket throws IdentityError("invalid_input").
 */
export async function hasOperatorEvent(sql: Sql, input: HasOperatorEventInput): Promise<boolean> {
  if (
    !UUID_REGEX.test(input.operatorUserId) ||
    !UUID_REGEX.test(input.targetOrganisationId) ||
    !UUID_REGEX.test(input.targetCommunityId) ||
    !TICKET_PATTERN.test(input.ticketReference)
  ) {
    throw new IdentityError("invalid_input");
  }
  const rows = await sql<{ found: number }[]>`
    select 1 as found
    from identity.operator_events e
    where e.user_id = ${input.operatorUserId}::uuid
      and e.action = ${input.action}
      and e.target_organisation_id = ${input.targetOrganisationId}::uuid
      and e.target_community_id = ${input.targetCommunityId}::uuid
      and e.ticket_reference = ${input.ticketReference}
    limit 1
  `;
  return rows.length > 0;
}

/**
 * Operator events, newest first, by keyset on (occurred_at, id) descending (index operator_events_occurred_at_id_idx).
 * The first page covers the last 30 days; a cursor goes further back without a window.
 * nextCursor is returned whenever an older row exists, also past the 30 days.
 */
export async function listOperatorEvents(
  sql: Sql,
  input: ListOperatorEventsInput,
): Promise<ListOperatorEventsResult> {
  if (input.subjectId !== undefined && !UUID_REGEX.test(input.subjectId)) {
    throw new IdentityError("invalid_input");
  }
  if (input.organisationId !== undefined && !UUID_REGEX.test(input.organisationId)) {
    throw new IdentityError("invalid_input");
  }
  const after = input.cursor === undefined ? null : decodeCursor(input.cursor);
  const limit = Math.min(Math.max(Math.trunc(input.limit), 1), MAX_EVENT_LIMIT);
  const windowStart = new Date(input.now.getTime() - FIRST_PAGE_DAYS * DAY_MS);

  const subject = input.subjectId;
  const subjectClause =
    subject === undefined
      ? sql``
      : sql`and (e.user_id = ${subject}::uuid or e.actor_user_id = ${subject}::uuid or e.target_user_id = ${subject}::uuid)`;
  const organisationClause =
    input.organisationId === undefined
      ? sql``
      : sql`and e.target_organisation_id = ${input.organisationId}::uuid`;
  const actionClause = input.action === undefined ? sql`` : sql`and e.action = ${input.action}`;
  // Naming an action overrides the routine exclusion: asking for sign-ins returns them.
  const routineClause =
    input.includeRoutine || input.action !== undefined
      ? sql``
      : sql`and e.action not in ('signed_in', 'signed_out')`;
  const cursorClause =
    after === null
      ? sql`and e.occurred_at > ${windowStart.toISOString()}::timestamptz`
      : sql`and (e.occurred_at, e.id) < (${after.t}::timestamptz, ${after.i}::uuid)`;

  const rows = await sql<EventQueryRow[]>`
    select
      e.id, e.user_id, e.actor_user_id, e.target_user_id, e.target_organisation_id,
      e.target_community_id, e.action, e.role_key, e.ticket_reference, e.request_id,
      e.occurred_at,
      to_char(e.occurred_at at time zone 'UTC', ${MICROS_UTC}) as occurred_at_text
    from identity.operator_events e
    where true
      ${subjectClause}
      ${organisationClause}
      ${actionClause}
      ${routineClause}
      ${cursorClause}
    order by e.occurred_at desc, e.id desc
    limit ${limit + 1}
  `;

  const hasMore = rows.length > limit;
  const kept = rows.slice(0, limit);
  const last = kept[kept.length - 1];
  const lastPosition: Position =
    last !== undefined
      ? { t: last.occurred_at_text, i: last.id }
      : { t: microsText(windowStart), i: MAX_UUID };

  let nextCursor: string | null = null;
  if (hasMore) {
    nextCursor = encodeCursor(lastPosition);
  } else if (after === null) {
    // The first page stops at 30 days, so older rows may exist beyond what it returned.
    const older = await sql<{ id: string }[]>`
      select e.id from identity.operator_events e
      where (e.occurred_at, e.id) < (${lastPosition.t}::timestamptz, ${lastPosition.i}::uuid)
        ${subjectClause}
        ${organisationClause}
        ${actionClause}
        ${routineClause}
      limit 1
    `;
    nextCursor = older.length === 0 ? null : encodeCursor(lastPosition);
  }

  return {
    items: kept.map((row) => ({
      id: row.id,
      userId: row.user_id,
      actorUserId: row.actor_user_id,
      targetUserId: row.target_user_id,
      targetOrganisationId: row.target_organisation_id,
      targetCommunityId: row.target_community_id,
      action: row.action as OperatorAction,
      roleKey: row.role_key,
      ticketReference: row.ticket_reference,
      requestId: row.request_id,
      occurredAt: row.occurred_at,
    })),
    nextCursor,
  };
}
