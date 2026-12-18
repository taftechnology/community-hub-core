import { type AppTransaction } from "@community-hub/db";

import { parseUuid } from "../domain/role.js";
import { holdsAnyRole } from "./member-status.js";

export type AppMember = {
  /** The linked account, as an opaque id. Never an address. */
  readonly userId: string;
  readonly state: "signed_in" | "blocked";
};

/**
 * What Contact Details shows for the Parish Hub app line (ADR 0039). Only an organisation owner or
 * admin sees it, the same staff the Deactivate and Reactivate actions allow. The contact must be
 * linked to an account in this community, the account must have a `mobile_app` membership, and it
 * must hold no role. Anything else is `null`, and the caller cannot tell the cases apart.
 */
export async function readAppMember(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly personId: string },
): Promise<AppMember | null> {
  const actorUserId = parseUuid(input.actorUserId);
  const personId = parseUuid(input.personId);

  const staff = await tx<{ ok: boolean }[]>`
    select exists (
      select 1
      from app.organisation_role_grants
      join app.organisation_members
        on organisation_members.org_id = organisation_role_grants.org_id
       and organisation_members.user_id = organisation_role_grants.user_id
       and organisation_members.status = 'active'
      where organisation_role_grants.org_id = current_setting('app.org_id')::uuid
        and organisation_role_grants.user_id = ${actorUserId}::uuid
        and organisation_role_grants.role_key in ('org_owner', 'org_admin')
    ) as ok
  `;
  if (staff[0]?.ok !== true) {
    return null;
  }

  const rows = await tx<{ user_id: string; status: string; source: string }[]>`
    select organisation_members.user_id::text as user_id,
           organisation_members.status,
           organisation_members.source
    from app.user_links
    join app.organisation_members
      on organisation_members.org_id = user_links.org_id
     and organisation_members.user_id = user_links.user_id
    where user_links.org_id = current_setting('app.org_id')::uuid
      and user_links.community_id = current_setting('app.community_id')::uuid
      and user_links.person_id = ${personId}::uuid
  `;
  const row = rows[0];
  if (row === undefined || row.source !== "mobile_app" || (await holdsAnyRole(tx, row.user_id))) {
    return null;
  }

  return {
    userId: row.user_id,
    state: row.status === "deactivated" ? "blocked" : "signed_in",
  };
}
