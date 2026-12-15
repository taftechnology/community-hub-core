import type { Sql } from "postgres";

export async function listCommunityIds(sql: Sql, organisationId: string): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select id
    from platform.communities
    where organisation_id = ${organisationId}::uuid
  `;
  return rows.map((row) => row.id);
}

/** A community's display name, or null when it has none (or no such community). */
export async function readCommunityName(sql: Sql, communityId: string): Promise<string | null> {
  const rows = await sql<{ name: string | null }[]>`
    select name from platform.communities where id = ${communityId}::uuid
  `;
  return rows[0]?.name ?? null;
}
