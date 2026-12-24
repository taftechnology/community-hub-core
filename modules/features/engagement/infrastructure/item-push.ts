// What one item is at this moment, for its notification (spec
// docs/specs/2026-12-24-push-and-inbox.md, "When it goes, and to whom"). "live" is decided by the
// public lists' own rule, so only an item anyone can read is ever sent. The email's reader answers
// when an item that isn't public yet will be. Nothing here locks an item.
import type { AppTransaction } from "@community-hub/db";

import { usableZone } from "../domain/announcement-times.js";
import { readItemForEmail, type ItemEmailScope } from "./item-email.js";
import type { AnnouncedItemType } from "./item-announcer.js";
import { readPublicTitlesIn } from "./public-reads.js";

export type ItemForPush =
  | { readonly state: "live"; readonly title: string }
  // It now goes live then.
  | { readonly state: "later"; readonly at: Date }
  // Due, and not public yet: a scheduled bulletin still waiting to be published.
  | { readonly state: "pending" }
  | { readonly state: "gone" };

const SOON_MS = 60_000;

export async function readItemForPush(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: {
    readonly type: AnnouncedItemType;
    readonly id: string;
    readonly now: Date;
    /** The community's saved zone; anything unusable counts as Sydney. */
    readonly timeZone: string | null;
  },
): Promise<ItemForPush> {
  const { type, id, now } = input;
  const item = await readItemForEmail(tx, scope, { ...input, website: null, publicBaseUrl: "" });
  if (item.state === "gone") {
    return { state: "gone" };
  }
  if (item.state === "later") {
    return item.at.getTime() > now.getTime() + SOON_MS ? item : { state: "pending" };
  }
  const timeZone = usableZone(input.timeZone);
  const titles = await readPublicTitlesIn(tx, scope, { type, ids: [id], now, timeZone });
  const title = titles.get(id);
  if (title !== undefined) {
    return { state: "live", title };
  }
  if (type === "bulletin") {
    const due = await tx`
      select 1 from app.bulletins
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${id}::uuid
        and status = 'scheduled'
    `;
    if (due.length > 0) {
      return { state: "pending" };
    }
  }
  return { state: "gone" };
}
