import {
  createBroadcastSender,
  type AudienceMembers,
  type BroadcastSender,
  type BroadcastSenderDeps,
} from "@community-hub/communications";
import { getProfile } from "@community-hub/community-info";
import { activeGroupMemberIds } from "@community-hub/groups";

import { activeMembersPort } from "./audience-members.js";
import type { Checkout } from "./checkout.js";
import { blockedReason, recordedCommunityName } from "./community-gate.js";
import { startSenderTimer, type SenderTimer } from "./sender-timer.js";

// The broadcast sender inside the service (ADR 0046): what it asks of the service, and its timer.

type AppSql = Parameters<Parameters<BroadcastSenderDeps["app"]>[0]>[0];

export function createApiBroadcastSender(
  options: Omit<
    BroadcastSenderDeps,
    "app" | "blocked" | "community" | "communityName" | "members"
  > & {
    readonly checkout: Checkout<unknown>;
    // Engagement's half of the member ports. Groups' and Membership's are wired here.
    readonly events: Pick<AudienceMembers, "rsvpPersonIds" | "eventExists">;
  },
): BroadcastSender {
  const { checkout, events, ...deps } = options;
  return createBroadcastSender({
    ...deps,
    app: (run) => checkout("app", (sql) => run(sql as AppSql)),
    blocked: (scope, needs) =>
      blockedReason(checkout, deps.now, scope, [
        "communications.email",
        ...(needs.engagement ? ["module.engagement"] : []),
        ...(needs.membership ? ["module.membership"] : []),
      ]),
    members: {
      ...events,
      // The transaction is already in the scope, so row security does the rest.
      groupMemberIds: (tx, _scope, input) => activeGroupMemberIds(tx, input),
      activeMemberIds: activeMembersPort(deps.now),
    },
    async community(tx, scope) {
      const profile = await getProfile(tx, scope);
      return {
        name: profile?.siteTitle || null,
        postalAddress: profile?.mailingAddress ?? null,
        replyTo: profile?.generalEmail ?? null,
        website: profile?.website ?? null,
      };
    },
    communityName: (scope) => recordedCommunityName(checkout, scope),
  });
}

export type BroadcastTimer = SenderTimer;

export { recordedCommunityName };

// One pass at a time, and an hourly purge of old recipient rows.
export function startBroadcastTimer(options: {
  readonly sender: BroadcastSender;
  readonly log: (
    message: "broadcast_pass_failed" | "broadcast_purge_failed",
    fields: { errorClass: string },
  ) => void;
}): BroadcastTimer {
  return startSenderTimer({
    sender: options.sender,
    log: (step, fields) => options.log(`broadcast_${step}_failed`, fields),
  });
}
