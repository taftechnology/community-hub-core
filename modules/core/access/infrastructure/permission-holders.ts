import type { AppTransaction } from "@community-hub/db";
import { decide } from "@community-hub/policy";

/**
 * The users of the transaction's organisation who hold one organisation-level permission, for
 * example `billing.manage`. Only active members count. The organisation is the one the
 * transaction is scoped to (`app.org_id`); row-level security keeps every read inside it. Returns
 * user ids only, in a stable order, never an address.
 *
 * A community role or a custom role never carries a billing permission (the policy catalogue has
 * none), so this reads organisation role grants only. A permission outside that scope returns
 * nobody here rather than guessing.
 */
export async function listPermissionHolders(
  tx: AppTransaction,
  permission: string,
): Promise<string[]> {
  const rows = await tx<{ user_id: string; role_key: string }[]>`
    select organisation_role_grants.user_id::text as user_id, organisation_role_grants.role_key
    from app.organisation_role_grants
    join app.organisation_members
      on organisation_members.org_id = organisation_role_grants.org_id
     and organisation_members.user_id = organisation_role_grants.user_id
     and organisation_members.status = 'active'
    where organisation_role_grants.org_id = current_setting('app.org_id')::uuid
    order by organisation_role_grants.user_id
  `;
  const holders = new Set<string>();
  for (const row of rows) {
    if (
      decide({
        permission,
        organisationRoleKeys: [row.role_key],
        communityRoleKeys: [],
        customPermissions: [],
        guardianView: false,
        personScoped: false,
      })
    ) {
      holders.add(row.user_id);
    }
  }
  return [...holders];
}
