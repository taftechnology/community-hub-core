import type { Sql } from "postgres";

export type CommunityLookup = {
  id: string;
  organisationId: string;
  slug: string;
  name: string | null;
  suspended: boolean;
};

// One community, only when it belongs to the organisation. Used by the ops admin session route.
export async function findOrganisationCommunity(
  sql: Sql,
  input: { organisationId: string; communityId: string },
): Promise<CommunityLookup | null> {
  const rows = await sql<
    { id: string; organisation_id: string; slug: string; name: string | null; suspended: boolean }[]
  >`
    select id::text as id, organisation_id::text as organisation_id, slug, name,
           suspended_at is not null as suspended
    from platform.communities
    where id = ${input.communityId}::uuid
      and organisation_id = ${input.organisationId}::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        id: row.id,
        organisationId: row.organisation_id,
        slug: row.slug,
        name: row.name,
        suspended: row.suspended,
      };
}
