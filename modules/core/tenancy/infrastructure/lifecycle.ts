import { newId } from "@community-hub/db";
import type { TransactionSql } from "postgres";

import { isUuid } from "../domain/community-input.js";
import { isSuspensionReason, type SuspensionReason } from "../domain/suspension.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

// Suspend and unsuspend a community (spec D3). Every function takes the platform-role connection
// and runs one transaction. Nothing here touches the app or identity schemas.

export type SuspendResult =
  | { ok: true; organisationId: string }
  | { ok: false; error: "not_found" | "already_suspended" | "reason_invalid" };

export type UnsuspendResult =
  { ok: true; organisationId: string } | { ok: false; error: "not_found" | "not_suspended" };

type LockedCommunity = { organisation_id: string; suspended_at: Date | null };

// The row is locked for the rest of the transaction, so two suspends (or a suspend and an
// unsuspend) of one community run one after the other, and the history never gets two rows
// for one change.
async function lockCommunity(
  tx: TransactionSql,
  communityId: string,
): Promise<LockedCommunity | undefined> {
  const rows = await tx<LockedCommunity[]>`
    select organisation_id, suspended_at
    from platform.communities
    where id = ${communityId}::uuid
    for update
  `;
  return rows[0];
}

export async function suspendCommunity(
  db: PlatformDb,
  input: { communityId: string; reason: SuspensionReason; operatorUserId: string; now: Date },
): Promise<SuspendResult> {
  if (!isUuid(input.communityId)) {
    return { ok: false, error: "not_found" };
  }
  if (!isSuspensionReason(input.reason)) {
    return { ok: false, error: "reason_invalid" };
  }
  return inTransaction(db, async (tx): Promise<SuspendResult> => {
    const community = await lockCommunity(tx, input.communityId);
    if (community === undefined) {
      return { ok: false, error: "not_found" };
    }
    if (community.suspended_at !== null) {
      return { ok: false, error: "already_suspended" };
    }
    await tx`
      update platform.communities
      set suspended_at = ${input.now}, suspended_reason = ${input.reason}
      where id = ${input.communityId}::uuid
    `;
    await tx`
      insert into platform.community_suspension_events
        (id, community_id, action, reason, operator_user_id, occurred_at)
      values (${newId()}::uuid, ${input.communityId}::uuid, 'suspend', ${input.reason},
              ${input.operatorUserId}::uuid, ${input.now})
    `;
    return { ok: true, organisationId: community.organisation_id };
  });
}

export async function unsuspendCommunity(
  db: PlatformDb,
  input: { communityId: string; operatorUserId: string; now: Date },
): Promise<UnsuspendResult> {
  if (!isUuid(input.communityId)) {
    return { ok: false, error: "not_found" };
  }
  return inTransaction(db, async (tx): Promise<UnsuspendResult> => {
    const community = await lockCommunity(tx, input.communityId);
    if (community === undefined) {
      return { ok: false, error: "not_found" };
    }
    if (community.suspended_at === null) {
      return { ok: false, error: "not_suspended" };
    }
    await tx`
      update platform.communities
      set suspended_at = null, suspended_reason = null
      where id = ${input.communityId}::uuid
    `;
    await tx`
      insert into platform.community_suspension_events
        (id, community_id, action, reason, operator_user_id, occurred_at)
      values (${newId()}::uuid, ${input.communityId}::uuid, 'unsuspend', null,
              ${input.operatorUserId}::uuid, ${input.now})
    `;
    return { ok: true, organisationId: community.organisation_id };
  });
}

// The read the suspend routes make before they write anything: which organisation the community is
// in, and whether it is suspended. Null when there is no such community.
export async function findCommunityLifecycle(
  db: PlatformDb,
  communityId: string,
): Promise<{ organisationId: string; suspended: boolean } | null> {
  if (!isUuid(communityId)) {
    return null;
  }
  const rows = await db<{ organisation_id: string; suspended: boolean }[]>`
    select organisation_id, suspended_at is not null as suspended
    from platform.communities
    where id = ${communityId}::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { organisationId: row.organisation_id, suspended: row.suspended };
}

// The staff write guard's question. It is per community, matched on the organisation as well, so a
// sibling community of a suspended one is not suspended, and an id under the wrong organisation is
// never reported as suspended. An unknown community is not suspended: the caller found it first.
export async function isCommunitySuspended(
  db: PlatformDb,
  scope: { orgId: string; communityId: string },
): Promise<boolean> {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    return false;
  }
  const rows = await db<{ suspended: boolean }[]>`
    select suspended_at is not null as suspended
    from platform.communities
    where id = ${scope.communityId}::uuid and organisation_id = ${scope.orgId}::uuid
  `;
  return rows[0]?.suspended === true;
}

// How many communities an organisation has and how many of them are suspended. The billing
// reconcile asks whether all of them are.
export async function organisationSuspensionState(
  db: PlatformDb,
  organisationId: string,
): Promise<{ communities: number; suspended: number }> {
  if (!isUuid(organisationId)) {
    return { communities: 0, suspended: 0 };
  }
  const rows = await db<{ communities: number; suspended: number }[]>`
    select count(*)::int as communities,
           count(suspended_at)::int as suspended
    from platform.communities
    where organisation_id = ${organisationId}::uuid
  `;
  return rows[0] ?? { communities: 0, suspended: 0 };
}
