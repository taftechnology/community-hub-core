import {
  createBroadcastSender,
  type AudienceMembers,
  type BroadcastSender,
  type BroadcastSenderDeps,
  type CommunityBlock,
} from "@community-hub/communications";
import { getProfile } from "@community-hub/community-info";
import { readSnapshot } from "@community-hub/entitlements";
import { evaluate } from "@community-hub/entitlements-eval";
import { activeGroupMemberIds } from "@community-hub/groups";
import { readCommunityName } from "@community-hub/tenancy";

import { assertCommunityWritable, type CommunityScope, writeRefusal } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { COMMUNITY_NAME_FALLBACK } from "./forms-mail.js";

// The broadcast sender inside the service (ADR 0046): what it asks of the service, and its timer.

const IDLE_MS = 10_000;
const PURGE_EVERY_MS = 60 * 60_000;

type AppSql = Parameters<Parameters<BroadcastSenderDeps["app"]>[0]>[0];

// Why the community can't send, or null. A failed read throws: it must never stop a message, as
// the routes' entitlement guard, which answers "no" to any error, would.
async function blockedReason(
  checkout: Checkout<unknown>,
  now: () => Date,
  scope: CommunityScope,
  needs: { engagement: boolean },
): Promise<CommunityBlock | null> {
  try {
    await assertCommunityWritable({ checkout, now }, scope);
  } catch (error) {
    const status = writeRefusal(error)?.status;
    if (status === 402) {
      return "read_only";
    }
    if (status === 423) {
      return "suspended";
    }
    throw error;
  }
  const at = now();
  const snapshot = await checkout("platform", (sql) =>
    readSnapshot(sql as Parameters<typeof readSnapshot>[0], {
      organisationId: scope.orgId,
      communityId: scope.communityId,
      now: at,
    }),
  );
  const keys = ["communications.email", ...(needs.engagement ? ["module.engagement"] : [])];
  return keys.every((key) => evaluate(snapshot, key, at).ok) ? null : "no_plan";
}

// The community's own name, for one with no Site Title.
export async function recordedCommunityName(
  checkout: Checkout<unknown>,
  scope: CommunityScope,
): Promise<string> {
  const name = await checkout("platform", (sql) =>
    readCommunityName(sql as Parameters<typeof readCommunityName>[0], scope.communityId),
  );
  return name ?? COMMUNITY_NAME_FALLBACK;
}

export function createApiBroadcastSender(
  options: Omit<
    BroadcastSenderDeps,
    "app" | "blocked" | "community" | "communityName" | "members"
  > & {
    readonly checkout: Checkout<unknown>;
    // Engagement's half of the member ports. Groups' half is wired here.
    readonly events: Pick<AudienceMembers, "rsvpPersonIds" | "eventExists">;
  },
): BroadcastSender {
  const { checkout, events, ...deps } = options;
  return createBroadcastSender({
    ...deps,
    app: (run) => checkout("app", (sql) => run(sql as AppSql)),
    blocked: (scope, needs) => blockedReason(checkout, deps.now, scope, needs),
    members: {
      ...events,
      // The transaction is already in the scope, so row security does the rest.
      groupMemberIds: (tx, _scope, input) => activeGroupMemberIds(tx, input),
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

export interface BroadcastTimer {
  // Stops claiming, and resolves when the email in hand is recorded.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

// One pass at a time: the next at once while there is work, otherwise after 10 seconds. Once an
// hour it also purges old recipient rows.
export function startBroadcastTimer(options: {
  readonly sender: BroadcastSender;
  readonly log: (
    message: "broadcast_pass_failed" | "broadcast_purge_failed",
    fields: { errorClass: string },
  ) => void;
}): BroadcastTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();
  let purgedAt = Number.NEGATIVE_INFINITY;

  async function tick(): Promise<void> {
    if (Date.now() - purgedAt >= PURGE_EVERY_MS) {
      purgedAt = Date.now();
      try {
        await options.sender.purge();
      } catch (error) {
        options.log("broadcast_purge_failed", { errorClass: errorClassOf(error) });
      }
    }
    let worked = false;
    try {
      worked = await options.sender.pass(() => stopped);
    } catch (error) {
      options.log("broadcast_pass_failed", { errorClass: errorClassOf(error) });
    }
    schedule(worked ? 0 : IDLE_MS);
  }

  function schedule(ms: number): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      inHand = tick();
    }, ms);
    timer.unref();
  }

  schedule(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return inHand;
    },
  };
}
