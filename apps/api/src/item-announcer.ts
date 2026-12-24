import {
  itemChanged,
  type AnnouncementItems,
  type AnnouncementSettingInput,
} from "@community-hub/communications";
import { readCommunityFacts } from "@community-hub/community-info";
import {
  readItemForEmail,
  type CommunityZoneReader,
  type ItemAnnouncer,
} from "@community-hub/engagement";

// Connects engagement's items to the communications module, inside the item's own transaction
// (spec docs/specs/2026-12-23-announcement-email.md, "How it works"). Neither module imports the
// other.

/** What a route passes as a write's `announcement`. */
export interface AnnouncementRequest {
  readonly setting?: AnnouncementSettingInput | undefined;
  /** The request carried `emailConfirmed: true`. */
  readonly confirmed: boolean;
  /** The request carried `pushConfirmed: true`. Neither stands for the other. */
  readonly pushConfirmed?: boolean | undefined;
  readonly actorKind: "user" | "support";
}

export type AnnouncementRefusalCode =
  "announcement_needs_staff" | "email_confirm_required" | "push_confirm_required";

/** Thrown inside the write's transaction, so the item is left as it was. */
export class AnnouncementRefusal extends Error {
  constructor(readonly code: AnnouncementRefusalCode) {
    super(code);
    this.name = "AnnouncementRefusal";
  }
}

export function createItemAnnouncer(
  options: {
    /** Whether push can be sent now for this community. Without it, never. */
    readonly pushReady?: (scope: { communityId: string }) => Promise<boolean>;
  } = {},
): ItemAnnouncer {
  return {
    async changed(tx, scope, change) {
      const request = change.request as AnnouncementRequest | undefined;
      const actorKind = request?.actorKind ?? "user";
      const setting = request?.setting;
      const { email, push } = await itemChanged(tx, scope, {
        type: change.type,
        id: change.id,
        wasLive: change.wasLive,
        liveAt: change.liveAt,
        wasDueAt: change.wasDueAt,
        over: change.over,
        actorUserId: change.actorUserId,
        actorKind,
        ...(setting === undefined ? {} : { setting }),
        // An item going live while it can't be sent is settled as never sent.
        pushEnabled: (await options.pushReady?.(scope)) ?? false,
        now: change.now,
      });
      // Publishing on time asks nobody: it was asked when the bulletin was scheduled.
      if (change.actorUserId === null) {
        return;
      }
      if (
        actorKind === "support" &&
        (email !== "none" || push !== "none" || setting !== undefined)
      ) {
        throw new AnnouncementRefusal("announcement_needs_staff");
      }
      if (email !== "none" && request?.confirmed !== true) {
        throw new AnnouncementRefusal("email_confirm_required");
      }
      // Email first: a client that lacks both confirmations learns of each in turn.
      if (push !== "none" && request?.pushConfirmed !== true) {
        throw new AnnouncementRefusal("push_confirm_required");
      }
    },
  };
}

/** The community's saved time zone, read in the caller's transaction. */
export const savedZoneIn: CommunityZoneReader = async (tx, scope) => {
  const facts = await readCommunityFacts(tx, scope);
  return typeof facts.timeZone === "string" && facts.timeZone !== "" ? facts.timeZone : null;
};

/** Reads an item for the sender, in the sender's transaction. */
export function createAnnouncementItems(options: {
  /** The base address of the public files, for a PDF bulletin's link. */
  readonly publicBaseUrl: string;
}): AnnouncementItems {
  return {
    read: async (tx, scope, input) =>
      readItemForEmail(tx, scope, {
        ...input,
        timeZone: await savedZoneIn(tx, scope),
        publicBaseUrl: options.publicBaseUrl,
      }),
  };
}
