import type { AppTransaction } from "@community-hub/db";

import type { AudienceScope } from "./audience.js";
import { hashUnsubscribeToken } from "./sender.js";

// Writes the block an unsubscribe link asks for (spec 2026-12-23-broadcast-messages,
// "Unsubscribe"), in the link's own community: the person it was sent to, and their address as it
// is now, copied from the contact in SQL. A contact with no address, or none left, is blocked by
// person. A block that was lifted is set again, and the confirmed newsletter of that contact and
// that address ends (spec 2026-12-23-announcement-email). False when the recipient row is gone, so
// nothing was blocked. True a second time too, and the first end time stays.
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
      on conflict (org_id, community_id, email_bidx, person_id) do update
        set lifted_at = null, created_at = excluded.created_at
        where app.email_unsubscribes.lifted_at is not null
    ), ended as (
      update app.newsletter_sign_ups s set ended_at = ${input.now}
      from recipient r
      where s.org_id = r.org_id
        and s.community_id = r.community_id
        and s.confirmed_at is not null
        and s.ended_at is null
        and (s.person_id = r.person_id or s.email_bidx = r.email_bidx)
    )
    select exists (select 1 from recipient) as found
  `;
  return rows[0]?.found === true;
}
