import type { KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { hmac } from "./hmac.js";
import {
  bidxKey,
  computeSessionExpiries,
  insertSession,
  mintWithBidx,
  sessionAccessHash,
} from "./session.js";

// Admin sessions (ADR 0034): a `support` session belongs to an operator's identity user, is bound to
// one organisation and community and to the operator session family that started it, and never
// refreshes. Every read re-checks the live operator family and the operator's active grant.

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDOFF_MS = 60 * 1000;
const HANDOFF_LABEL = "identity.support_handoff";

export type StartSupportSessionInput = {
  operatorFamily: string;
  operatorUserId: string;
  orgId: string;
  communityId: string;
  now: Date;
};

export type SupportSessionRead = {
  userId: string;
  sessionId: string;
  orgId: string;
  communityId: string;
};

export type ClaimedSupportSession = {
  accessToken: string;
  sessionId: string;
  userId: string;
  orgId: string;
  communityId: string;
};

export type EndedSupportSession = {
  sessionId: string;
  userId: string;
  orgId: string;
  communityId: string;
};

// The operator session family behind an ops access token, and when its absolute lifetime ends.
export async function readOperatorFamily(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { accessToken: string; now: Date },
): Promise<{ family: string; userId: string } | null> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return null;
  }
  const rows = await sql<{ refresh_family: string; user_id: string }[]>`
    select refresh_family, user_id
    from identity.sessions
    where access_hash = ${accessHash}
      and kind = 'operator'
      and revoked_at is null
      and access_expires_at > ${input.now.toISOString()}::timestamptz
  `;
  const row = rows[0];
  return row === undefined ? null : { family: row.refresh_family, userId: row.user_id };
}

function randomCode(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

function decodeCode(code: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) {
    return null;
  }
  const raw = new Uint8Array(Buffer.from(code, "base64url"));
  return raw.byteLength === 32 ? raw : null;
}

// Creates the support session and its handoff code. The operator's family must be live and the
// operator must hold an active grant; otherwise it throws `invalid_grant` and writes nothing. The
// session's own tokens are minted and thrown away: the access token is minted again at the claim.
export async function startSupportSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: StartSupportSessionInput,
): Promise<{ sessionId: string; handoffCode: string }> {
  if (
    !UUID_REGEX.test(input.operatorFamily) ||
    !UUID_REGEX.test(input.operatorUserId) ||
    !UUID_REGEX.test(input.orgId) ||
    !UUID_REGEX.test(input.communityId)
  ) {
    throw new IdentityError("invalid_input");
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const now = input.now.toISOString();
  return await sql.begin(async (tx) => {
    const live = await tx<{ absolute_expires_at: Date }[]>`
      select absolute_expires_at
      from identity.sessions
      where refresh_family = ${input.operatorFamily}
        and kind = 'operator'
        and user_id = ${input.operatorUserId}
        and revoked_at is null
        and absolute_expires_at > ${now}::timestamptz
        and exists (
          select 1 from identity.operator_grants g
          where g.user_id = ${input.operatorUserId}
            and g.revoked_at is null
            and g.activated_at is not null
        )
      limit 1
    `;
    const operator = live[0];
    if (operator === undefined) {
      throw new IdentityError("invalid_grant");
    }
    const { kind, accessExpiresAt, refreshExpiresAt, absoluteExpiresAt } = computeSessionExpiries({
      now: input.now,
      kind: "support",
      absoluteExpiresAt: operator.absolute_expires_at,
    });
    const minted = await mintWithBidx(bidx);
    const sessionId = newId();
    await insertSession(tx, {
      id: sessionId,
      userId: input.operatorUserId,
      refreshFamily: newId(),
      accessHash: minted.accessHash,
      refreshHash: minted.refreshHash,
      accessExpiresAt,
      refreshExpiresAt,
      kind,
      absoluteExpiresAt,
      factor: null,
      freshFactorAt: null,
      recoveryUntil: null,
      support: {
        orgId: input.orgId,
        communityId: input.communityId,
        operatorFamily: input.operatorFamily,
      },
    });
    const raw = randomCode();
    const codeHash = await hmac(bidx, HANDOFF_LABEL, raw);
    await tx`
      insert into identity.support_handoffs (id, session_id, code_hash, expires_at)
      values (
        ${newId()}, ${sessionId}, ${codeHash},
        ${new Date(input.now.getTime() + HANDOFF_MS).toISOString()}::timestamptz
      )
    `;
    return { sessionId, handoffCode: Buffer.from(raw).toString("base64url") };
  });
}

// The live check, shared by the claim and every read: the support row is unrevoked, the operator's
// session family has an unrevoked row before its absolute expiry (an idle ops tab whose access token
// has lapsed does not end it), and the operator holds an active grant.
function liveOperator(db: Sql | TransactionSql, now: string) {
  return db`
    exists (
      select 1 from identity.sessions o
      where o.refresh_family = s.operator_family
        and o.kind = 'operator'
        and o.user_id = s.user_id
        and o.revoked_at is null
        and o.absolute_expires_at > ${now}::timestamptz
    )
    and exists (
      select 1 from identity.operator_grants g
      where g.user_id = s.user_id
        and g.revoked_at is null
        and g.activated_at is not null
    )
  `;
}

// Reads which community a handoff code is for, without using the code up. Answers null for an
// unknown, used or expired code. The caller checks the community before it claims the code.
export async function peekSupportHandoff(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { code: string; now: Date },
): Promise<{ orgId: string; communityId: string } | null> {
  const raw = decodeCode(input.code);
  if (raw === null) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const codeHash = await hmac(bidx, HANDOFF_LABEL, raw);
  const rows = await sql<{ support_org_id: string; support_community_id: string }[]>`
    select s.support_org_id, s.support_community_id
    from identity.support_handoffs h
    join identity.sessions s on s.id = h.session_id
    where h.code_hash = ${codeHash}
      and h.used_at is null
      and h.expires_at > ${input.now.toISOString()}::timestamptz
      and s.kind = 'support'
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { orgId: row.support_org_id, communityId: row.support_community_id };
}

// Exchanges a handoff code for the session's access token. The code is used up whatever happens
// next. Answers null for an unknown, used or expired code, and when the operator's session or grant
// is no longer live.
export async function claimSupportHandoff(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { code: string; now: Date },
): Promise<ClaimedSupportSession | null> {
  const raw = decodeCode(input.code);
  if (raw === null) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const codeHash = await hmac(bidx, HANDOFF_LABEL, raw);
  const now = input.now.toISOString();
  const minted = await mintWithBidx(bidx);
  return await sql.begin(async (tx) => {
    const used = await tx<{ session_id: string }[]>`
      update identity.support_handoffs
      set used_at = ${now}::timestamptz
      where code_hash = ${codeHash}
        and used_at is null
        and expires_at > ${now}::timestamptz
      returning session_id
    `;
    const handoff = used[0];
    if (handoff === undefined) {
      return null;
    }
    const rows = await tx<
      { id: string; user_id: string; support_org_id: string; support_community_id: string }[]
    >`
      select s.id, s.user_id, s.support_org_id, s.support_community_id
      from identity.sessions s
      where s.id = ${handoff.session_id}
        and s.kind = 'support'
        and s.revoked_at is null
        and s.access_expires_at > ${now}::timestamptz
        and ${liveOperator(tx, now)}
    `;
    const session = rows[0];
    if (session === undefined) {
      return null;
    }
    await tx`
      update identity.sessions
      set access_hash = ${minted.accessHash}
      where id = ${session.id}
    `;
    return {
      accessToken: minted.accessToken,
      sessionId: session.id,
      userId: session.user_id,
      orgId: session.support_org_id,
      communityId: session.support_community_id,
    };
  });
}

export async function readSupportSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { accessToken: string; now: Date },
): Promise<SupportSessionRead | null> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return null;
  }
  const now = input.now.toISOString();
  const rows = await sql<
    { id: string; user_id: string; support_org_id: string; support_community_id: string }[]
  >`
    select s.id, s.user_id, s.support_org_id, s.support_community_id
    from identity.sessions s
    where s.access_hash = ${accessHash}
      and s.kind = 'support'
      and s.revoked_at is null
      and s.access_expires_at > ${now}::timestamptz
      and ${liveOperator(sql, now)}
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        userId: row.user_id,
        sessionId: row.id,
        orgId: row.support_org_id,
        communityId: row.support_community_id,
      };
}

// The operator's own open admin sessions: live by the same check as a read.
export async function listSupportSessions(
  sql: Sql,
  input: { operatorUserId: string; now: Date },
): Promise<EndedSupportSession[]> {
  const now = input.now.toISOString();
  const rows = await sql<
    { id: string; user_id: string; support_org_id: string; support_community_id: string }[]
  >`
    select s.id, s.user_id, s.support_org_id, s.support_community_id
    from identity.sessions s
    where s.user_id = ${input.operatorUserId}
      and s.kind = 'support'
      and s.revoked_at is null
      and s.access_expires_at > ${now}::timestamptz
      and ${liveOperator(sql, now)}
    order by s.id
  `;
  return rows.map((row) => ({
    sessionId: row.id,
    userId: row.user_id,
    orgId: row.support_org_id,
    communityId: row.support_community_id,
  }));
}

// Ends one support session. `operatorUserId`, when given, limits it to that operator's own session.
// Answers what it ended, or null when it was already ended, unknown or somebody else's.
export async function endSupportSession(
  sql: Sql,
  input: { sessionId: string; now: Date; operatorUserId?: string | undefined },
): Promise<EndedSupportSession | null> {
  if (!UUID_REGEX.test(input.sessionId)) {
    return null;
  }
  const rows = await sql<
    { id: string; user_id: string; support_org_id: string; support_community_id: string }[]
  >`
    update identity.sessions
    set revoked_at = ${input.now.toISOString()}::timestamptz
    where id = ${input.sessionId}
      and kind = 'support'
      and revoked_at is null
      and (${input.operatorUserId ?? null}::uuid is null or user_id = ${input.operatorUserId ?? null}::uuid)
    returning id, user_id, support_org_id, support_community_id
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        sessionId: row.id,
        userId: row.user_id,
        orgId: row.support_org_id,
        communityId: row.support_community_id,
      };
}
