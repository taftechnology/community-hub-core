import type { AudienceMembers } from "@community-hub/communications";
import { eventExists, eventRsvpPersonIds } from "@community-hub/engagement";
import { activeGroupMemberIds } from "@community-hub/groups";
import { activeMemberIds, DEFAULT_MEMBERSHIP_ZONE, todayIn } from "@community-hub/membership";

import { savedZoneIn } from "./item-announcer.js";

/** Membership's port: Active by the community's own day at the time it is asked. */
export function activeMembersPort(now: () => Date): AudienceMembers["activeMemberIds"] {
  return async (tx, scope, input) => {
    const today = todayIn(now(), (await savedZoneIn(tx, scope)) ?? DEFAULT_MEMBERSHIP_ZONE);
    return activeMemberIds(tx, { today, ...input });
  };
}

/** The member ports of an audience, for the routes' counts. The transaction is already scoped. */
export function audienceMembers(now: () => Date): AudienceMembers {
  return {
    rsvpPersonIds: eventRsvpPersonIds,
    eventExists,
    groupMemberIds: (tx, _scope, input) => activeGroupMemberIds(tx, input),
    activeMemberIds: activeMembersPort(now),
  };
}
