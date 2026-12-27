import type { webcrypto } from "node:crypto";
import { deriveKeys, unwrapKmsRoot, type KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { hmac } from "./hmac.js";
import { ensureIdentityKey } from "./identity-key.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import {
  recordSessionEvent,
  type SessionEventMethod,
  type SessionEventWriter,
} from "./session-events.js";

const CONTEXT = { key_kind: "identity", region: "au", key_version: "1" } as const;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_MS = 15 * 60 * 1000;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
// A staff (`tenant`) session ends this long after its last request, and this long after sign-in at
// the latest (ADR 0049).
const STAFF_IDLE_MS = 2 * 60 * 60 * 1000;
const STAFF_MAX_MS = 12 * 60 * 60 * 1000;
// Using a staff session writes to it at most this often.
const STAFF_WRITE_MS = 5 * 60 * 1000;
// A member session lasts 30 days from sign-in and never refreshes (ADR 0039).
export const MEMBER_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export type SessionKind =
  "tenant" | "operator" | "enrolment" | "second_factor" | "support" | "member";

export type SessionFactor = "passkey_uv" | "otp_totp" | "otp_passkey" | "otp_backup_code";

export type SessionTokens = {
  userId: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
};

export type ReadSessionResult = {
  userId: string;
  sessionId: string;
  /** Set only for a `member` session: the organisation and community it is bound to. */
  member?: { orgId: string; communityId: string };
};

export type RevokedSessionRow = {
  kind: SessionKind;
  refreshFamily: string;
};

/**
 * A check that returns false ends the request with no claim, no successor and
 * no replay or family-revoke handling, so callers should refuse only when the
 * session must not continue anyway (revoked grant, past the absolute expiry).
 */
export type RefreshCheck = (
  tx: TransactionSql,
  row: { userId: string; absoluteExpiresAt: Date | null },
) => Promise<boolean>;

export type EndSessionInput = {
  accessToken: string;
  now: Date;
};

function accessExpiresInSeconds(now: Date, accessExpiresAt: Date, kind: SessionKind): number {
  const seconds = Math.floor((accessExpiresAt.getTime() - now.getTime()) / 1000);
  // A staff or member token lasts its whole life (ADR 0039, ADR 0049).
  const wholeLife = kind === "member" || kind === "tenant";
  return Math.max(0, wholeLife ? seconds : Math.min(900, seconds));
}

export function computeSessionExpiries(input: {
  now: Date;
  kind?: SessionKind | undefined;
  absoluteExpiresAt?: Date | undefined;
  factor?: SessionFactor | null | undefined;
}): {
  kind: SessionKind;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  absoluteExpiresAt: Date | null;
} {
  const kind: SessionKind = input.kind ?? "tenant";
  if (kind === "operator" || kind === "support") {
    if (!input.absoluteExpiresAt || input.absoluteExpiresAt.getTime() <= input.now.getTime()) {
      throw new IdentityError("invalid_ceremony");
    }
  } else {
    if (input.absoluteExpiresAt !== undefined) {
      throw new IdentityError("invalid_ceremony");
    }
    if (
      kind !== "tenant" &&
      kind !== "enrolment" &&
      kind !== "second_factor" &&
      kind !== "member"
    ) {
      throw new IdentityError("invalid_ceremony");
    }
  }

  let accessExpiresAt: Date;
  let refreshExpiresAt: Date;
  let absoluteExpiresAt = input.absoluteExpiresAt ?? null;
  if (kind === "support") {
    // An admin session never refreshes. It ends with the operator family's absolute expiry (ADR 0034).
    accessExpiresAt = input.absoluteExpiresAt!;
    refreshExpiresAt = input.absoluteExpiresAt!;
  } else if (kind === "operator") {
    const absMs = input.absoluteExpiresAt!.getTime();
    accessExpiresAt = new Date(Math.min(input.now.getTime() + ACCESS_MS, absMs));
    refreshExpiresAt = new Date(Math.min(input.now.getTime() + REFRESH_MS, absMs));
  } else if (kind === "member") {
    // A member session never refreshes: both expiries are the one 30-day lifetime, with no
    // absolute expiry, so `sessions_absolute_expiry` is unchanged.
    accessExpiresAt = new Date(input.now.getTime() + MEMBER_SESSION_MS);
    refreshExpiresAt = accessExpiresAt;
  } else if (kind === "enrolment" || kind === "second_factor") {
    accessExpiresAt = new Date(input.now.getTime() + ACCESS_MS);
    refreshExpiresAt = accessExpiresAt;
  } else if (input.factor === "otp_backup_code") {
    // The second factor is lost, or somebody else has the code: never extended or renewed.
    accessExpiresAt = new Date(input.now.getTime() + ACCESS_MS);
    refreshExpiresAt = accessExpiresAt;
  } else {
    accessExpiresAt = new Date(input.now.getTime() + STAFF_IDLE_MS);
    refreshExpiresAt = accessExpiresAt;
    absoluteExpiresAt = new Date(input.now.getTime() + STAFF_MAX_MS);
  }

  return { kind, accessExpiresAt, refreshExpiresAt, absoluteExpiresAt };
}

export type CreateSessionTenantInput = {
  userId: string;
  now: Date;
  refreshFamily?: string;
  kind?: "tenant" | undefined;
  absoluteExpiresAt?: Date;
  // A tenant session always has a factor. A tenant row with none is a row from before the second
  // factor, and reads and refresh refuse it.
  factor: SessionFactor;
  freshFactorAt?: Date | null;
  recoveryUntil?: Date | null;
};

export type CreateSessionNonTenantInput = {
  userId: string;
  now: Date;
  refreshFamily?: string;
  kind: "operator" | "enrolment" | "second_factor";
  absoluteExpiresAt?: Date;
  factor?: SessionFactor | null;
  freshFactorAt?: Date | null;
  recoveryUntil?: Date | null;
};

// A member session (ADR 0039) is made only by `createMemberSession`, which also writes its
// `signed_in` row. This shape is for `createSessionWithoutRecord`, a test fixture helper.
export type CreateSessionMemberInput = {
  userId: string;
  now: Date;
  refreshFamily?: string;
  kind: "member";
  member: { orgId: string; communityId: string };
};

// Non-tenant sessions only. A tenant session is a sign-in and has a `signed_in` row (ADR 0026), which
// only `createSessionInTransaction` writes, in the transaction that inserts the session.
export async function createSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: CreateSessionNonTenantInput,
): Promise<SessionTokens> {
  return await createSessionWithoutRecord(sql, kms, keyArn, input);
}

// Internal helper, for test fixtures only; not exported from public/. It inserts any kind of session
// and writes no `signed_in` row, so no sign-in path may call it: they use `createSessionInTransaction`.
export async function createSessionWithoutRecord(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: CreateSessionTenantInput | CreateSessionNonTenantInput | CreateSessionMemberInput,
): Promise<SessionTokens> {
  const { kind, accessExpiresAt, refreshExpiresAt, absoluteExpiresAt } =
    computeSessionExpiries(input);
  const factor = "factor" in input ? input.factor : undefined;
  if (kind === "tenant" && factor === undefined) {
    throw new IdentityError("invalid_ceremony");
  }
  const member = memberBinding(kind, "member" in input ? input.member : undefined);
  const minted = await mint(sql, kms, keyArn);
  const refreshFamily = input.refreshFamily ?? newId();
  await insertSession(sql, {
    id: newId(),
    userId: input.userId,
    refreshFamily,
    accessHash: minted.accessHash,
    refreshHash: minted.refreshHash,
    accessExpiresAt,
    refreshExpiresAt,
    kind,
    absoluteExpiresAt,
    factor: factor ?? null,
    freshFactorAt: "freshFactorAt" in input ? (input.freshFactorAt ?? null) : null,
    recoveryUntil: "recoveryUntil" in input ? (input.recoveryUntil ?? null) : null,
    ...(member === undefined ? {} : { member }),
  });
  return {
    userId: input.userId,
    accessToken: minted.accessToken,
    refreshToken: minted.refreshToken,
    expiresIn: accessExpiresInSeconds(input.now, accessExpiresAt, kind),
  };
}

// A member session carries its binding, and no other kind may.
function memberBinding(
  kind: SessionKind,
  member: { orgId: string; communityId: string } | undefined,
): { orgId: string; communityId: string } | undefined {
  if ((kind === "member") !== (member !== undefined)) {
    throw new IdentityError("invalid_ceremony");
  }
  return member;
}

export type CreateSessionInTransactionInput =
  | (CreateSessionTenantInput & {
      record?: { method: SessionEventMethod } | undefined;
      writeSessionEvent?: SessionEventWriter | undefined;
    })
  | CreateSessionNonTenantInput;

// Internal helper; not exported from public/.
export async function createSessionInTransaction(
  tx: TransactionSql,
  bidx: webcrypto.CryptoKey,
  input: CreateSessionInTransactionInput,
): Promise<SessionTokens> {
  const { kind, accessExpiresAt, refreshExpiresAt, absoluteExpiresAt } =
    computeSessionExpiries(input);
  if (kind === "tenant" && input.factor === undefined) {
    throw new IdentityError("invalid_ceremony");
  }
  const minted = await mintWithBidx(bidx);
  const refreshFamily = input.refreshFamily ?? newId();
  await insertSession(tx, {
    id: newId(),
    userId: input.userId,
    refreshFamily,
    accessHash: minted.accessHash,
    refreshHash: minted.refreshHash,
    accessExpiresAt,
    refreshExpiresAt,
    kind,
    absoluteExpiresAt,
    factor: input.factor ?? null,
    freshFactorAt: input.freshFactorAt ?? null,
    recoveryUntil: input.recoveryUntil ?? null,
  });
  if (kind === "tenant" && "record" in input && input.record !== undefined) {
    const write = input.writeSessionEvent ?? recordSessionEvent;
    await write(tx, {
      userId: input.userId,
      action: "signed_in",
      method: input.record.method,
      refreshFamily,
      occurredAt: input.now,
    });
  }
  return {
    userId: input.userId,
    accessToken: minted.accessToken,
    refreshToken: minted.refreshToken,
    expiresIn: accessExpiresInSeconds(input.now, accessExpiresAt, kind),
  };
}

// Internal helper; not exported from public/.
export async function sessionAccessHash(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  accessToken: string,
): Promise<Uint8Array | null> {
  const raw = decodeToken(accessToken);
  if (raw === null) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  return hmac(bidx, "identity.access", raw);
}

export async function readSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { accessToken: string; now: Date; kinds?: readonly SessionKind[] },
): Promise<ReadSessionResult | null> {
  const raw = decodeToken(input.accessToken);
  if (raw === null) {
    return null;
  }
  const kinds = input.kinds ?? ["tenant"];
  if (kinds.length === 0) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const accessHash = await hmac(bidx, "identity.access", raw);
  const now = input.now.toISOString();
  const rows = await sql<
    {
      id: string;
      user_id: string;
      kind: SessionKind;
      access_expires_at: Date;
      absolute_expires_at: Date | null;
      member_org_id: string | null;
      member_community_id: string | null;
    }[]
  >`
    select id, user_id, kind, access_expires_at, absolute_expires_at, member_org_id,
      member_community_id
    from identity.sessions
    where access_hash = ${accessHash}
      and revoked_at is null
      and access_expires_at > ${now}::timestamptz
      and (absolute_expires_at is null or absolute_expires_at > ${now}::timestamptz)
      and kind = any(${sql.array([...kinds])})
      and (kind <> 'tenant' or factor is not null)
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  if (row.kind === "tenant" && row.absolute_expires_at !== null) {
    await extendStaffSession(sql, {
      sessionId: row.id,
      accessExpiresAt: row.access_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
      now: input.now,
    });
  }
  const read: ReadSessionResult = { userId: row.user_id, sessionId: row.id };
  if (row.member_org_id !== null && row.member_community_id !== null) {
    read.member = { orgId: row.member_org_id, communityId: row.member_community_id };
  }
  return read;
}

// Internal helper; not exported from public/. It takes the row as the read saw it, and the update
// repeats the read's conditions, so it can't bring back a session that ended in between (ADR 0049).
export async function extendStaffSession(
  sql: Sql,
  input: {
    sessionId: string;
    accessExpiresAt: Date;
    absoluteExpiresAt: Date | null;
    now: Date;
  },
): Promise<void> {
  const idleEnd = input.now.getTime() + STAFF_IDLE_MS;
  const end = Math.min(idleEnd, input.absoluteExpiresAt?.getTime() ?? idleEnd);
  if (end - input.accessExpiresAt.getTime() < STAFF_WRITE_MS) {
    return;
  }
  const until = new Date(idleEnd).toISOString();
  // The stored time is compared again here, so requests that read the row together write it once.
  await sql`
    update identity.sessions
    set access_expires_at = least(${until}::timestamptz, absolute_expires_at),
      refresh_expires_at = least(${until}::timestamptz, absolute_expires_at)
    where id = ${input.sessionId}
      and kind = 'tenant'
      and absolute_expires_at is not null
      and revoked_at is null
      and access_expires_at > ${input.now.toISOString()}::timestamptz
      and access_expires_at <= ${new Date(end - STAFF_WRITE_MS).toISOString()}::timestamptz
  `;
}

export async function readSessionWithKind(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { accessToken: string; now: Date; kinds: readonly SessionKind[] },
): Promise<{ userId: string; kind: SessionKind } | null> {
  const raw = decodeToken(input.accessToken);
  if (raw === null) {
    return null;
  }
  if (input.kinds.length === 0) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const accessHash = await hmac(bidx, "identity.access", raw);
  const now = input.now.toISOString();
  const rows = await sql<{ user_id: string; kind: SessionKind }[]>`
    select user_id, kind from identity.sessions
    where access_hash = ${accessHash}
      and revoked_at is null
      and access_expires_at > ${now}::timestamptz
      and kind = any(${sql.array([...input.kinds])})
      and (kind <> 'tenant' or factor is not null)
  `;
  const row = rows[0];
  return row === undefined ? null : { userId: row.user_id, kind: row.kind };
}

export async function refreshSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: {
    refreshToken: string;
    now: Date;
    kinds?: readonly SessionKind[];
    check?: RefreshCheck;
  },
): Promise<SessionTokens | null> {
  const raw = decodeToken(input.refreshToken);
  if (raw === null) {
    return null;
  }
  const kinds = (input.kinds ?? ["tenant"]).filter(
    (k) => k !== "enrolment" && k !== "second_factor" && k !== "support" && k !== "member",
  );
  if (kinds.length === 0) {
    return null;
  }
  const bidx = await bidxKey(sql, kms, keyArn);
  const refreshHash = await hmac(bidx, "identity.refresh", raw);
  const now = input.now.toISOString();
  const located = await sql<{ refresh_family: string; user_id: string; kind: SessionKind }[]>`
    select refresh_family, user_id, kind
    from identity.sessions
    where refresh_hash = ${refreshHash}
      and kind = any(${sql.array([...kinds])})
      and (kind <> 'tenant' or factor is not null)
  `;
  const target = located[0];
  if (target === undefined) {
    return null;
  }
  const family = target.refresh_family;
  const minted = await mint(sql, kms, keyArn);
  const successorId = newId();
  const claimed = await sql.begin(async (tx) => {
    if (target.kind === "tenant") {
      await lockSecondFactor(tx, target.user_id);
    }
    await tx`
      select pg_advisory_xact_lock(hashtextextended('family:' || ${family}::text, 0))
    `;
    if (input.check !== undefined) {
      const candidates = await tx<{ user_id: string; absolute_expires_at: Date | null }[]>`
        select user_id, absolute_expires_at
        from identity.sessions
        where refresh_hash = ${refreshHash}
          and kind = any(${sql.array([...kinds])})
      `;
      const cand = candidates[0];
      if (cand !== undefined) {
        const ok = await input.check(tx, {
          userId: cand.user_id,
          absoluteExpiresAt: cand.absolute_expires_at,
        });
        if (!ok) {
          return null;
        }
      }
    }
    const rows = await tx<
      {
        id: string;
        user_id: string;
        refresh_family: string;
        kind: SessionKind;
        absolute_expires_at: Date | null;
        factor: SessionFactor | null;
        recovery_until: Date | null;
        second_factor_attempts: number;
      }[]
    >`
      update identity.sessions
      set replaced_by = ${successorId}, revoked_at = ${now}::timestamptz
      where refresh_hash = ${refreshHash}
        and refresh_expires_at > ${now}::timestamptz
        and replaced_by is null
        and revoked_at is null
        -- Intentional defence in depth: the locate select already refuses other kinds and a
        -- tenant row with no factor.
        and kind = any(${sql.array([...kinds])})
        and (kind <> 'tenant' or factor is not null)
        and (absolute_expires_at is null or absolute_expires_at > ${now}::timestamptz)
        -- A staff row with none is from before ADR 0049 or a backup-code sign-in.
        and (kind <> 'tenant' or absolute_expires_at is not null)
      returning id, user_id, refresh_family, kind, absolute_expires_at, factor,
        recovery_until, second_factor_attempts
    `;
    const row = rows[0];
    if (row !== undefined) {
      let accessExpiresAt: Date;
      let refreshExpiresAt: Date;
      const absMs = row.absolute_expires_at!.getTime();
      if (row.kind === "operator") {
        accessExpiresAt = new Date(Math.min(input.now.getTime() + ACCESS_MS, absMs));
        refreshExpiresAt = new Date(Math.min(input.now.getTime() + REFRESH_MS, absMs));
      } else {
        accessExpiresAt = new Date(Math.min(input.now.getTime() + STAFF_IDLE_MS, absMs));
        refreshExpiresAt = accessExpiresAt;
      }
      await tx`
        insert into identity.sessions (
          id, user_id, refresh_family, access_hash, refresh_hash,
          access_expires_at, refresh_expires_at, kind, absolute_expires_at, factor,
          recovery_until, second_factor_attempts
        )
        values (
          ${successorId},
          ${row.user_id},
          ${row.refresh_family},
          ${minted.accessHash},
          ${minted.refreshHash},
          ${accessExpiresAt.toISOString()}::timestamptz,
          ${refreshExpiresAt.toISOString()}::timestamptz,
          ${row.kind},
          ${row.absolute_expires_at ? row.absolute_expires_at.toISOString() : null}::timestamptz,
          ${row.factor},
          ${row.recovery_until ? row.recovery_until.toISOString() : null}::timestamptz,
          ${row.second_factor_attempts}
        )
      `;
      return { userId: row.user_id, kind: row.kind, accessExpiresAt };
    }
    const existing = await tx<{ replaced_by: string | null }[]>`
      select replaced_by
      from identity.sessions
      where refresh_hash = ${refreshHash}
        and refresh_expires_at > ${now}::timestamptz
    `;
    if (existing[0]?.replaced_by != null) {
      const revoked = await tx<{ kind: SessionKind; user_id: string; refresh_family: string }[]>`
        update identity.sessions
        set revoked_at = ${now}::timestamptz
        where refresh_family = ${family}
          and revoked_at is null
        returning kind, user_id, refresh_family
      `;
      const tenantRow = revoked.find((r) => r.kind === "tenant");
      if (tenantRow !== undefined) {
        await recordSessionEvent(tx, {
          userId: tenantRow.user_id,
          action: "family_revoked",
          refreshFamily: tenantRow.refresh_family,
          occurredAt: input.now,
        });
      }
    }
    return null;
  });
  if (claimed === null) {
    return null;
  }
  return {
    userId: claimed.userId,
    accessToken: minted.accessToken,
    refreshToken: minted.refreshToken,
    expiresIn: accessExpiresInSeconds(input.now, claimed.accessExpiresAt, claimed.kind),
  };
}

export async function endSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: EndSessionInput,
): Promise<void> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return;
  }

  const rows = await sql<{ id: string; user_id: string; refresh_family: string }[]>`
    select id, user_id, refresh_family
    from identity.sessions
    where access_hash = ${accessHash}
      and kind in ('tenant', 'second_factor')
    limit 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return;
  }

  const nowIso = input.now.toISOString();
  await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(hashtextextended('family:' || ${row.refresh_family}::text, 0))
    `;
    const revoked = await tx<{ kind: SessionKind; user_id: string; refresh_family: string }[]>`
      update identity.sessions
      set revoked_at = ${nowIso}::timestamptz
      where refresh_family = ${row.refresh_family}
        and revoked_at is null
      returning kind, user_id, refresh_family
    `;
    const tenantRow = revoked.find((r) => r.kind === "tenant");
    if (tenantRow !== undefined) {
      await recordSessionEvent(tx, {
        userId: tenantRow.user_id,
        action: "signed_out",
        refreshFamily: tenantRow.refresh_family,
        occurredAt: input.now,
      });
    }
  });
}

// Internal helper; not exported from public/.
export async function endOtherSessions(
  tx: TransactionSql,
  userId: string,
  keepSessionId: string,
  now?: Date,
): Promise<RevokedSessionRow[]> {
  const revokedAt = now ? now.toISOString() : null;
  const rows = await tx<{ kind: SessionKind; refresh_family: string }[]>`
    update identity.sessions
    set revoked_at = coalesce(${revokedAt}::timestamptz, now())
    where user_id = ${userId}
      and id <> ${keepSessionId}
      and kind in ('tenant', 'second_factor')
      and revoked_at is null
    returning kind, refresh_family
  `;
  return rows.map((row) => ({ kind: row.kind, refreshFamily: row.refresh_family }));
}

/**
 * Revokes all live tenant and second_factor sessions for a user under their
 * `2fa:` lock, recording one `signed_out` session event per distinct family.
 * Never touches other users or operator/enrolment sessions.
 */
export async function endAllTenantSessions(sql: Sql, userId: string, now: Date): Promise<void> {
  if (typeof userId !== "string" || !UUID_REGEX.test(userId)) {
    throw new IdentityError("invalid_input");
  }
  const nowIso = now.toISOString();
  await sql.begin(async (tx) => {
    await lockSecondFactor(tx, userId);
    const revoked = await tx<{ kind: SessionKind; refresh_family: string }[]>`
      update identity.sessions
      set revoked_at = ${nowIso}::timestamptz
      where user_id = ${userId}
        and kind in ('tenant', 'second_factor')
        and revoked_at is null
      returning kind, refresh_family
    `;
    const families = new Set(revoked.map((row) => row.refresh_family));
    for (const refreshFamily of families) {
      await recordSessionEvent(tx, {
        userId,
        action: "signed_out",
        refreshFamily,
        occurredAt: now,
      });
    }
  });
}

export async function mintWithBidx(bidx: webcrypto.CryptoKey): Promise<{
  accessToken: string;
  refreshToken: string;
  accessHash: Uint8Array;
  refreshHash: Uint8Array;
}> {
  const accessRaw = randomBytes();
  const refreshRaw = randomBytes();
  return {
    accessToken: Buffer.from(accessRaw).toString("base64url"),
    refreshToken: Buffer.from(refreshRaw).toString("base64url"),
    accessHash: await hmac(bidx, "identity.access", accessRaw),
    refreshHash: await hmac(bidx, "identity.refresh", refreshRaw),
  };
}

async function mint(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
): Promise<{
  accessToken: string;
  refreshToken: string;
  accessHash: Uint8Array;
  refreshHash: Uint8Array;
}> {
  const bidx = await bidxKey(sql, kms, keyArn);
  return mintWithBidx(bidx);
}

export async function insertSession(
  sql: Sql | TransactionSql,
  input: {
    id: string;
    userId: string;
    refreshFamily: string;
    accessHash: Uint8Array;
    refreshHash: Uint8Array;
    accessExpiresAt: Date;
    refreshExpiresAt: Date;
    kind: SessionKind;
    absoluteExpiresAt: Date | null;
    factor: SessionFactor | null;
    freshFactorAt: Date | null;
    recoveryUntil: Date | null;
    support?: { orgId: string; communityId: string; operatorFamily: string } | undefined;
    member?: { orgId: string; communityId: string } | undefined;
  },
): Promise<void> {
  await sql`
    insert into identity.sessions (
      id, user_id, refresh_family, access_hash, refresh_hash,
      access_expires_at, refresh_expires_at, kind, absolute_expires_at,
      factor, fresh_factor_at, recovery_until,
      support_org_id, support_community_id, operator_family,
      member_org_id, member_community_id
    )
    values (
      ${input.id},
      ${input.userId},
      ${input.refreshFamily},
      ${input.accessHash},
      ${input.refreshHash},
      ${input.accessExpiresAt.toISOString()}::timestamptz,
      ${input.refreshExpiresAt.toISOString()}::timestamptz,
      ${input.kind},
      ${input.absoluteExpiresAt ? input.absoluteExpiresAt.toISOString() : null}::timestamptz,
      ${input.factor},
      ${input.freshFactorAt ? input.freshFactorAt.toISOString() : null}::timestamptz,
      ${input.recoveryUntil ? input.recoveryUntil.toISOString() : null}::timestamptz,
      ${input.support?.orgId ?? null},
      ${input.support?.communityId ?? null},
      ${input.support?.operatorFamily ?? null},
      ${input.member?.orgId ?? null},
      ${input.member?.communityId ?? null}
    )
  `;
}

function randomBytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

function decodeToken(token: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    return null;
  }
  const raw = new Uint8Array(Buffer.from(token, "base64url"));
  return raw.byteLength === 32 ? raw : null;
}

export async function bidxKey(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
): Promise<webcrypto.CryptoKey> {
  await ensureIdentityKey(sql, kms, keyArn);
  const keys = await sql<{ wrapped: Uint8Array }[]>`
    select wrapped from identity.identity_keys where region = 'au' limit 1
  `;
  const key = keys[0];
  if (key === undefined) {
    throw new Error("identity key is missing");
  }
  const hkdfKey = await unwrapKmsRoot(kms, keyArn, key.wrapped, CONTEXT);
  const derived = await deriveKeys(hkdfKey);
  return derived.bidx;
}
