import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { findOrganisationCommunity, type CommunityLookup } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";

type AppSql = Parameters<typeof withAppTransaction>[0];

// What the auth host needs beyond the identity role to claim and end an admin session (ADR 0034):
// the community's slug and name, and the tenant audit row for the end.
export type SupportSessionPorts = {
  findCommunity(input: {
    organisationId: string;
    communityId: string;
  }): Promise<CommunityLookup | null>;
  auditEnded(scope: { orgId: string; communityId: string }, operatorUserId: string): Promise<void>;
};

export function supportSessionPorts(checkout: Checkout<never>): SupportSessionPorts {
  return {
    findCommunity: (input) =>
      checkout("platform", (sql) => findOrganisationCommunity(sql as never, input)),
    auditEnded: async (scope, operatorUserId) => {
      await checkout("app", (sql) =>
        withAppTransaction(sql as unknown as AppSql, scope, (tx) =>
          appendAuditEvent(tx, {
            actorKind: "support",
            actorId: operatorUserId,
            action: "support.session.ended",
            purpose: "support.session.ended",
            targetIds: [scope.communityId],
          }),
        ),
      );
    },
  };
}
