import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { AccessError } from "../domain/error.js";
import { parseUuid } from "../domain/role.js";
import { authoriseSecondFactorReset } from "./second-factor-reset.js";

export type MemberStatus = "active" | "deactivated";

export type SetMemberStatusInput = {
  readonly now: Date;
  readonly userId: string;
  readonly status: MemberStatus;
  readonly actorUserId: string;
  /**
   * Set by Block and Unblock on Contact Details. The target is then refused when it holds any role,
   * in the organisation or in any community: such an account is managed in Users & Roles.
   */
  readonly fromApp?: boolean | undefined;
};

const DEACTIVATED = "access.member.deactivated";
const REACTIVATED = "access.member.reactivated";

/**
 * Updates an organisation member's status under the organisation lock using D2 authorisation.
 * Writes an ids-only audit row only when the status changes; repeat calls are no-ops.
 */
export async function setMemberStatus(
  tx: AppTransaction,
  input: SetMemberStatusInput,
): Promise<void> {
  void input.now;
  const userId = parseUuid(input.userId);
  const actorUserId = parseUuid(input.actorUserId);
  const purpose = input.status === "deactivated" ? DEACTIVATED : REACTIVATED;

  const authorised = await authoriseSecondFactorReset(tx, {
    actorUserId,
    targetUserId: userId,
    purpose,
  });
  if (authorised === "self_reset") {
    throw new AccessError("self");
  }
  if (authorised === "not_found") {
    throw new AccessError("not_found");
  }
  if (authorised === "forbidden") {
    throw new AccessError("forbidden");
  }

  if (input.fromApp === true && (await holdsAnyRole(tx, userId))) {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: actorUserId,
      action: "access.permission.denied",
      purpose,
      targetIds: [userId],
    });
    throw new AccessError("forbidden");
  }

  const updated = await tx<{ user_id: string }[]>`
    update app.organisation_members
    set status = ${input.status}
    where org_id = current_setting('app.org_id')::uuid
      and user_id = ${userId}::uuid
      and status is distinct from ${input.status}
    returning user_id::text as user_id
  `;
  if (updated.length === 0) {
    return;
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: purpose,
    purpose,
    targetIds: [userId],
  });
}

/** True when the account holds any role in this organisation, at organisation or community level. */
export async function holdsAnyRole(tx: AppTransaction, userId: string): Promise<boolean> {
  const rows = await tx<{ held: boolean }[]>`
    select (
      exists (
        select 1 from app.organisation_role_grants
        where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid
      ) or exists (
        select 1 from app.community_role_grants
        where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid
      )
    ) as held
  `;
  return rows[0]?.held ?? false;
}
