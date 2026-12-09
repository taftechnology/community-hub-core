import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { AccessError } from "../domain/error.js";
import { parseUuid } from "../domain/role.js";
import { authoriseSecondFactorReset } from "./second-factor-reset.js";

export type MemberRemovalInput = {
  readonly actorUserId: string;
  readonly userId: string;
};

const REMOVED = "access.member.removed";

/**
 * Authorises removing a member from the organisation (D2) under the organisation lock, which it
 * takes before it reads the actor's roles. A refusal writes `access.permission.denied` with the
 * removal purpose and throws; the route maps the error and the denial row commits.
 */
export async function authoriseMemberRemoval(
  tx: AppTransaction,
  input: MemberRemovalInput,
): Promise<void> {
  const authorised = await authoriseSecondFactorReset(tx, {
    actorUserId: parseUuid(input.actorUserId),
    targetUserId: parseUuid(input.userId),
    purpose: REMOVED,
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
}

/**
 * Removes the member from the organisation through `app.remove_organisation_member`, the only
 * caller of that function: every grant and link they hold in every community of the organisation,
 * then their membership row. Their person record, account and sessions stay. A user with no
 * membership row is `not_found`. Writes one audit row that carries the user id only.
 */
export async function removeMember(tx: AppTransaction, input: MemberRemovalInput): Promise<void> {
  const userId = parseUuid(input.userId);
  const actorUserId = parseUuid(input.actorUserId);

  const rows = await tx<{ removed: number }[]>`
    select app.remove_organisation_member(${userId}::uuid)::int as removed
  `;
  if ((rows[0]?.removed ?? 0) === 0) {
    throw new AccessError("not_found");
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: REMOVED,
    purpose: REMOVED,
    targetIds: [userId],
  });
}
