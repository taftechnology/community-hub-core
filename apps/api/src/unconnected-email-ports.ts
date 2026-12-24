import type { AnnouncementItems, AudienceMembers } from "@community-hub/communications";

// NOT CONNECTED. Engagement's item reader and RSVP reader are built in another task. Until they
// are wired in place of these in index.ts, an announcement or an RSVP message fails its pass and
// stops as expired after 48 hours. Delete this file when they are.

function notConnected(): Promise<never> {
  return Promise.reject(new Error("engagement's email readers are not connected"));
}

export const unconnectedItems: AnnouncementItems = { read: notConnected };

export const unconnectedEvents: Pick<AudienceMembers, "rsvpPersonIds" | "eventExists"> = {
  rsvpPersonIds: notConnected,
  eventExists: notConnected,
};
