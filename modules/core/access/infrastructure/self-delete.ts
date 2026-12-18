import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { AccessError } from "../domain/error.js";
import { parseUuid } from "../domain/role.js";

const SELF_DELETED = "access.member.self_deleted";

export type SelfDeleteResult = {
  /** The contact that was deleted. */
  readonly personId: string;
  /** Whether the account still has a membership or a role in any organisation. */
  readonly accountStillUsed: boolean;
};

function messageOf(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("message" in current && typeof current.message === "string") {
      return current.message;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return null;
}

/**
 * Deletes the parishioner's contact and what hangs off it in the scoped community, through
 * `app.self_delete_member` (ADR 0040), the only caller of that function. The function's refusals
 * become `staff_account`, `sole_guardian` and `not_linked`. One audit row carries the account id
 * and the contact id only. The caller closes the account when `accountStillUsed` is false.
 */
export async function selfDeleteMember(
  tx: AppTransaction,
  input: { readonly userId: string },
): Promise<SelfDeleteResult> {
  const userId = parseUuid(input.userId);
  const links = await tx<{ person_id: string }[]>`
    select person_id::text as person_id
    from app.user_links
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and user_id = ${userId}::uuid
  `;
  const personId = links[0]?.person_id;
  if (personId === undefined) {
    throw new AccessError("not_linked");
  }

  let stillUsed: boolean;
  try {
    const rows = await tx<{ still_used: boolean }[]>`
      select app.self_delete_member(${userId}::uuid) as still_used
    `;
    stillUsed = rows[0]?.still_used === true;
  } catch (error) {
    const message = messageOf(error);
    if (message === "staff_account" || message === "sole_guardian" || message === "not_linked") {
      throw new AccessError(message);
    }
    throw error;
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: userId,
    action: SELF_DELETED,
    purpose: SELF_DELETED,
    targetIds: [userId, personId],
  });
  return { personId, accountStillUsed: stillUsed };
}
