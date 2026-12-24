import type { AppTransaction } from "@community-hub/db";

import type { AnnouncementItemType } from "../domain/announcement.js";
import type { AudienceScope } from "./audience.js";

export interface SentPush {
  id: string;
  type: AnnouncementItemType;
  itemId: string;
  sentAt: Date;
}

// The notifications that went to everyone, newest first, for the app's inbox. One for chosen
// people is never here, because anyone can open that list. The item may no longer be public: the
// caller checks.
export async function listPushesToEveryone(
  tx: AppTransaction,
  scope: AudienceScope,
  input: { since: Date; limit: number },
): Promise<SentPush[]> {
  const rows = await tx<
    { id: string; item_type: AnnouncementItemType; item_id: string; started_at: Date }[]
  >`
    select id::text as id, item_type, item_id::text as item_id, started_at
    from app.broadcasts
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and channel = 'push'
      and kind = 'announcement'
      and audience = 'everyone'
      and started_at > ${input.since}
    order by started_at desc, id
    limit ${input.limit}
  `;
  return rows.map((row) => ({
    id: row.id,
    type: row.item_type,
    itemId: row.item_id,
    sentAt: row.started_at,
  }));
}
