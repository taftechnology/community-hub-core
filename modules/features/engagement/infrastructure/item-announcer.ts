import type { AppTransaction } from "@community-hub/db";

// What engagement tells about an item that may be emailed. apps/api connects it to the module
// that sends; engagement knows nothing of email.

export type AnnouncedItemType = "bulletin" | "notice" | "event";

export interface ItemLiveChange {
  readonly type: AnnouncedItemType;
  readonly id: string;
  /** Whether it was live before this write, read from the locked row. */
  readonly wasLive: boolean;
  /** When it went or will go live; null for a draft, rejected, inactive or deleted item. */
  readonly liveAt: Date | null;
  /** Bulletins only: the time still ahead that it was scheduled for before this write. */
  readonly wasDueAt: Date | null;
  /** The event has ended, or the notice has expired. */
  readonly over: boolean;
  /** The staff member; null only for publishing on time. */
  readonly actorUserId: string | null;
  /** The write's `announcement`, as it came. */
  readonly request?: unknown;
  readonly now: Date;
}

export interface ItemAnnouncer {
  /**
   * Called inside the write's transaction, after the item's lock and write. Throwing rolls the
   * item back.
   */
  changed(
    tx: AppTransaction,
    scope: { readonly orgId: string; readonly communityId: string },
    change: ItemLiveChange,
  ): Promise<void>;
}

/** Who made a write whose other arguments name nobody, and what they asked about its email. */
export interface ItemWriter {
  readonly actorUserId?: string;
  readonly announcement?: unknown;
}

/** The community's saved time zone, or null before it has one. */
export type CommunityZoneReader = (
  tx: AppTransaction,
  scope: { readonly orgId: string; readonly communityId: string },
) => Promise<string | null>;
