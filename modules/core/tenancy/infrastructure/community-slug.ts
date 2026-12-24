import type { Sql } from "postgres";

/** The community's slug, which its app address is built from; null for no such community. */
export async function readCommunitySlug(sql: Sql, communityId: string): Promise<string | null> {
  const rows = await sql<{ slug: string }[]>`
    select slug from platform.communities where id = ${communityId}::uuid
  `;
  return rows[0]?.slug ?? null;
}
