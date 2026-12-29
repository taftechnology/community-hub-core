import type { AppTransaction } from "@community-hub/db";

import { activeUntilSql, shownMemberships } from "./held.js";

/**
 * The contacts with an Active membership on `today`, the community's own day, each once: what
 * Broadcast Messages sends "Active members" to. Ids only. With `personId`, about that contact
 * alone: [personId] or [].
 */
export async function activeMemberIds(
  tx: AppTransaction,
  input: { readonly today: string; readonly personId?: string },
): Promise<string[]> {
  const rows = await tx<{ person_id: string }[]>`
    select distinct m.person_id::text as person_id
    ${shownMemberships(tx)}
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      and m.status = 'active'
      and ${activeUntilSql(tx)} >= ${input.today}::date
      ${input.personId === undefined ? tx`` : tx`and m.person_id = ${input.personId}::uuid`}
  `;
  return rows.map((row) => row.person_id);
}
