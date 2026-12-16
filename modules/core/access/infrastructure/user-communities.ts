import type { TransactionSql } from "postgres";

export type UserCommunity = { id: string; slug: string; label: string };

// The communities a user holds a role in, for the memberships route (ADR 0026). `app.user_role_communities`
// is a definer function that refuses to run inside a tenant scope, so `sql` is an unscoped `app`
// transaction that the caller opened. This opens no transaction itself and takes the user id as an
// argument: the one caller passes the id of the session, never one from the request.
//
// The label is the community's Site Title when it has saved one, else the name Community Hub support
// gave it, else the slug. The list is sorted by label and then by id, ignoring case, so it is the
// same for the same user every time.
/** The one rule for what a community is called in a list: Site Title, else ops name, else slug. */
export function communityLabel(
  siteTitle: string | null | undefined,
  opsName: string | null | undefined,
  slug: string,
): string {
  const title = siteTitle?.trim();
  if (title !== undefined && title !== "") {
    return title;
  }
  const name = opsName?.trim();
  return name !== undefined && name !== "" ? name : slug;
}

export async function listUserCommunities(
  sql: TransactionSql,
  userId: string,
): Promise<UserCommunity[]> {
  const rows = await sql<
    { community_id: string; slug: string; site_title: string | null; name: string | null }[]
  >`
    select community_id, slug, site_title, name from app.user_role_communities(${userId}::uuid)
  `;
  return rows
    .map((row) => ({
      id: row.community_id,
      slug: row.slug,
      label: communityLabel(row.site_title, row.name, row.slug),
    }))
    .sort((a, b) => compareFolded(a.label, b.label) || compareFolded(a.id, b.id));
}

// A code-unit comparison of the lower-cased text: it does not depend on the machine's locale.
function compareFolded(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}
