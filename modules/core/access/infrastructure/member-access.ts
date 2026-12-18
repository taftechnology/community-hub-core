import type { AppTransaction } from "@community-hub/db";
import { personIsMinor } from "@community-hub/people";

import { parseUuid } from "../domain/role.js";

export type MemberAccess =
  | { readonly kind: "ok"; readonly personId: string }
  | { readonly kind: "blocked"; readonly personId: string | null }
  | { readonly kind: "none" };

/**
 * The per-call re-check of a signed-in parishioner (ADR 0039), in the scoped community:
 * the account's link points to a visible adult contact, and its membership is active. A linked
 * adult whose membership is deactivated is `blocked`. Anything else, such as no link, a hidden
 * contact, a contact who became a minor, or no membership, is `none`.
 */
export async function memberAccess(tx: AppTransaction, userId: string): Promise<MemberAccess> {
  const user = parseUuid(userId);
  const links = await tx<{ person_id: string }[]>`
    select person_id::text as person_id
    from app.user_links
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and user_id = ${user}::uuid
  `;
  const personId = links[0]?.person_id;
  const status = await membershipStatus(tx, user);
  if (personId === undefined) {
    return status === "deactivated" ? { kind: "blocked", personId: null } : { kind: "none" };
  }
  if ((await personIsMinor(tx, personId)) !== false) {
    return { kind: "none" };
  }
  if (status === "active") {
    return { kind: "ok", personId };
  }
  return status === "deactivated" ? { kind: "blocked", personId } : { kind: "none" };
}

export async function membershipStatus(
  tx: AppTransaction,
  userId: string,
): Promise<"active" | "deactivated" | null> {
  const rows = await tx<{ status: string }[]>`
    select status
    from app.organisation_members
    where org_id = current_setting('app.org_id')::uuid
      and user_id = ${userId}::uuid
  `;
  const status = rows[0]?.status;
  return status === "active" || status === "deactivated" ? status : null;
}
