import type { AppTransaction } from "@community-hub/db";

import { holdsPermission } from "./holds-permission.js";

/**
 * Users with an active organisation membership who hold `permission` in the transaction's
 * community, ordered by user id. Candidates come from both grant tables, joined to active members;
 * each is then decided by holdsPermission, so custom roles and bundles count exactly as they do
 * everywhere else.
 */
export async function listMembersHoldingPermission(
  tx: AppTransaction,
  permission: string,
): Promise<string[]> {
  const rows = await tx<{ user_id: string }[]>`
    select distinct g.user_id::text as user_id
    from (
      select user_id, org_id from app.organisation_role_grants
      where org_id = current_setting('app.org_id')::uuid
      union
      select user_id, org_id from app.community_role_grants
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
    ) g
    join app.organisation_members m
      on m.org_id = g.org_id and m.user_id = g.user_id and m.status = 'active'
    order by user_id
  `;
  const holders: string[] = [];
  for (const row of rows) {
    if (await holdsPermission(tx, row.user_id, permission)) {
      holders.push(row.user_id);
    }
  }
  return holders;
}
