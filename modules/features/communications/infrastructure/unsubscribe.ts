import type { AppTransaction } from "@community-hub/db";

import type { AudienceScope } from "./audience.js";
import { hashUnsubscribeToken } from "./sender.js";

// Writes the block an unsubscribe link asks for (spec 2026-12-23-broadcast-messages,
// "Unsubscribe"), in the link's own community: the person it was sent to, and their address as it
// is now, copied from the contact in SQL. A contact with no address, or none left, is blocked by
// person. False when the recipient row is gone, so nothing was blocked. True a second time too.
export async function blockRecipient(
  tx: AppTransaction,
  scope: AudienceScope,
  input: { broadcastId: string; token: string; now: Date },
): Promise<boolean> {
  const rows = await tx<{ found: boolean }[]>`
    with recipient as (
      select r.org_id, r.community_id, r.person_id, p.email_bidx
      from app.broadcast_recipients r
      left join app.persons p
        on p.org_id = r.org_id and p.community_id = r.community_id and p.id = r.person_id
      where r.org_id = ${scope.orgId}::uuid
        and r.community_id = ${scope.communityId}::uuid
        and r.broadcast_id = ${input.broadcastId}::uuid
        and r.token_hash = ${hashUnsubscribeToken(input.token)}
    ), blocked as (
      insert into app.email_unsubscribes
        (org_id, community_id, email_bidx, person_id, created_at, source)
      select org_id, community_id, email_bidx, person_id, ${input.now}, 'link' from recipient
      on conflict do nothing
    )
    select exists (select 1 from recipient) as found
  `;
  return rows[0]?.found === true;
}
