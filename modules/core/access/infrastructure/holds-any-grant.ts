import type { AppTransaction } from "@community-hub/db";

export async function holdsAnyGrant(tx: AppTransaction, userId: string): Promise<boolean> {
  const organisationRows = await tx<{ role_key: string }[]>`
    select organisation_role_grants.role_key
    from app.organisation_role_grants
    join app.organisation_members
      on organisation_members.org_id = organisation_role_grants.org_id
     and organisation_members.user_id = organisation_role_grants.user_id
     and organisation_members.status = 'active'
    where organisation_role_grants.user_id = ${userId}::uuid
      and organisation_role_grants.org_id = current_setting('app.org_id')::uuid
  `;
  if (organisationRows.length > 0) {
    return true;
  }
  const communityRows = await tx<{ role_key: string | null; custom_role_id: string | null }[]>`
    select community_role_grants.role_key, community_role_grants.custom_role_id::text as custom_role_id
    from app.community_role_grants
    join app.organisation_members
      on organisation_members.org_id = community_role_grants.org_id
     and organisation_members.user_id = community_role_grants.user_id
     and organisation_members.status = 'active'
    where community_role_grants.user_id = ${userId}::uuid
      and community_role_grants.org_id = current_setting('app.org_id')::uuid
      and community_role_grants.community_id = current_setting('app.community_id')::uuid
  `;
  return communityRows.length > 0;
}
