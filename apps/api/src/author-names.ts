import type { readSession } from "@community-hub/identity";
import type { AppTransaction } from "@community-hub/db";
import { readLinkedContacts } from "@community-hub/people";

/** What the lookup needs of a route's dependencies: the key port and the key it opens. */
export type AuthorNameDeps = {
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
};

export const UNKNOWN_AUTHOR = "Unknown";

/**
 * The name the Users & Roles list shows for each user: the name of the contact their user link
 * names, for an adult only. A user with no link, a link to a minor or to a person who cannot be
 * shown is "Unknown".
 */
export async function authorNames(
  tx: AppTransaction,
  deps: AuthorNameDeps,
  actorUserId: string,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  const names = new Map<string, string>();
  if (ids.length === 0) {
    return names;
  }
  const links = await tx<{ user_id: string; person_id: string }[]>`
    select user_id::text as user_id, person_id::text as person_id
    from app.user_links
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and user_id = any(${ids}::uuid[])
  `;
  if (links.length === 0) {
    return names;
  }
  const contacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
    personIds: [...new Set(links.map((link) => link.person_id))],
    includePhone: false,
    actorUserId,
    childView: "presence",
  });
  for (const link of links) {
    const contact = contacts.get(link.person_id);
    if (contact !== undefined && !contact.minor) {
      names.set(link.user_id, `${contact.given} ${contact.family}`.trim());
    }
  }
  return names;
}
