import { readCommunityFacts } from "@community-hub/community-info";
import { withAppTransaction } from "@community-hub/db";

type ZoneSql = Parameters<typeof withAppTransaction>[0];

/** The time zone a community saved in Community Info, or null before its first save. */
export async function storedZone(
  sql: ZoneSql,
  scope: { orgId: string; communityId: string },
): Promise<string | null> {
  return withAppTransaction(sql, scope, (tx) => storedZoneIn(tx, scope));
}

/** `storedZone` inside a transaction already scoped to the community, as the webhook needs it. */
export async function storedZoneIn(
  tx: Parameters<typeof readCommunityFacts>[0],
  scope: { orgId: string; communityId: string },
): Promise<string | null> {
  const facts = await readCommunityFacts(tx, scope);
  return typeof facts.timeZone === "string" && facts.timeZone !== "" ? facts.timeZone : null;
}

/**
 * A request body with the community's own zone in place of the browser's. Without a saved zone the
 * body is returned as it came, so a community that has not filled in Community Info is unchanged.
 */
export function withZone<T>(body: T, zone: string | null): T {
  if (zone === null || typeof body !== "object" || body === null || !("timeZone" in body)) {
    return body;
  }
  return { ...body, timeZone: zone };
}
