import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import { lockCallerFamilyIn, PeopleError } from "@community-hub/people";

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
 * `app.self_delete_member` (ADR 0040, ADR 0044), the only caller of that function. The family is
 * locked first, then the caller, the one order every family path uses, so an add cannot slip in
 * between the read of what the parishioner added and the commit. The function's refusals become
 * `staff_account`, `sole_guardian` and `not_linked`. One audit row carries the account id, the
 * contact id and the ids of the family members that went, ids only. The caller closes the account
 * when `accountStillUsed` is false.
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

  // The family, then the caller. A contact that is not a visible adult (staff hid it, or it is a
  // child) cannot add anyone, so there is nothing to wait for: the function below locks and decides
  // as it always did, and every answer for such a contact stays what it was.
  try {
    await lockCallerFamilyIn(tx, personId, "update");
  } catch (error) {
    if (!(error instanceof PeopleError && error.code === "not_found")) {
      throw error;
    }
  }

  const addedBefore = await tx<{ id: string }[]>`
    select id::text as id
    from app.persons
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and added_by_person_id = ${personId}::uuid
    order by id
  `;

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

  // Which of them went: the function decides, so ask the table.
  const remaining = new Set<string>(
    (
      await tx<{ id: string }[]>`
        select id::text as id
        from app.persons
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = any(${addedBefore.map((row) => row.id)}::uuid[])
      `
    ).map((row) => row.id),
  );
  const goneIds = addedBefore.map((row) => row.id).filter((id) => !remaining.has(id));

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: userId,
    action: SELF_DELETED,
    purpose: SELF_DELETED,
    targetIds: [userId, personId, ...goneIds],
  });
  return { personId, accountStillUsed: stillUsed };
}
