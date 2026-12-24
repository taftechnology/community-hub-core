import type { AudienceMembers } from "@community-hub/communications";
import { eventExists, eventRsvpPersonIds } from "@community-hub/engagement";
import { activeGroupMemberIds } from "@community-hub/groups";

/** The member ports of an audience, for the routes' counts. The transaction is already scoped. */
export const audienceMembers: AudienceMembers = {
  rsvpPersonIds: eventRsvpPersonIds,
  eventExists,
  groupMemberIds: (tx, _scope, input) => activeGroupMemberIds(tx, input),
};
