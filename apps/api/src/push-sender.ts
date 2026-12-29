import type { ClientHttp2Session } from "node:http2";

import {
  createPushSender,
  type AudienceMembers,
  type PushItems,
  type PushSender,
} from "@community-hub/communications";
import { getProfile } from "@community-hub/community-info";
import { readItemForPush } from "@community-hub/engagement";
import { activeGroupMemberIds } from "@community-hub/groups";
import { readCommunitySlug } from "@community-hub/tenancy";

import { activeMembersPort } from "./audience-members.js";
import type { Checkout } from "./checkout.js";
import { blockedReason, recordedCommunityName } from "./community-gate.js";
import { savedZoneIn } from "./item-announcer.js";
import { createAppleProvider } from "./push/apple.js";
import { createGoogleProvider } from "./push/google.js";
import type { PushKeys, PushSettings } from "./push/push-settings.js";
import { startSenderTimer, type SenderTimer } from "./sender-timer.js";

// The push sender inside the service (ADR 0048): what it asks of the service, and its timer.

// What the community needs from its plan, checked before every batch.
export const PUSH_PLAN_KEYS = ["communications.push", "module.engagement", "mobile.listing"];
// A moment for the service to settle before the first look.
const FIRST_AFTER_MS = 10_000;

type PushSenderOptions = Parameters<typeof createPushSender>[0];
type AppSql = Parameters<Parameters<PushSenderOptions["app"]>[0]>[0];

const items: PushItems = {
  read: async (tx, scope, input) =>
    readItemForPush(tx, scope, { ...input, timeZone: await savedZoneIn(tx, scope) }),
};

export interface ApiPushSender extends PushSender {
  // Closes the connection to Apple.
  close(): void;
}

export function createApiPushSender(options: {
  readonly checkout: Checkout<unknown>;
  /** Null when the keys are missing or wrong: nothing is sent, and what waits still ends. */
  readonly keys: PushKeys | null;
  readonly settings: PushSettings;
  readonly now: () => Date;
  /** `COMMUNITY_HOST_ZONE`. Unset, a push would have no community address: none is sent. */
  readonly communityHostZone: string | undefined;
  // Engagement's half of the member ports, which no push audience asks. Groups' and
  // Membership's are wired here.
  readonly events: Pick<AudienceMembers, "rsvpPersonIds" | "eventExists">;
  readonly keyRefused: PushSenderOptions["keyRefused"];
  /** For tests, to stand-ins for Apple and Google. Never set from the environment or the keys. */
  readonly transport?: {
    readonly appleConnect?: (origin: string) => ClientHttp2Session;
    readonly googleFetch?: typeof fetch;
  };
}): ApiPushSender {
  const { checkout, keys, settings, now, communityHostZone: zone, transport } = options;
  const apple =
    keys === null
      ? null
      : createAppleProvider({
          keys: keys.apple,
          now,
          ...(transport?.appleConnect === undefined ? {} : { connect: transport.appleConnect }),
        });
  const google =
    keys === null
      ? null
      : createGoogleProvider({
          keys: keys.google,
          now,
          ...(transport?.googleFetch === undefined ? {} : { fetch: transport.googleFetch }),
        });

  const sender = createPushSender({
    app: (run) => checkout("app", (sql) => run(sql as AppSql)),
    items,
    members: {
      ...options.events,
      groupMemberIds: (tx, _scope, input) => activeGroupMemberIds(tx, input),
      // No push goes to members: only the port's shape asks for it.
      activeMemberIds: activeMembersPort(now),
    },
    async routes(scope) {
      const apps = await settings.apps(scope.communityId);
      if (zone === undefined || apple === null || google === null || apps.length === 0) {
        return null;
      }
      const topics = new Map(apps.map((app) => [app.key, app.iosBundleId]));
      return ({ appKey, platform }) => {
        const topic = topics.get(appKey);
        if (topic === undefined) {
          return null;
        }
        if (platform === "android") {
          return { provider: google, topic: null };
        }
        return topic === null ? null : { provider: apple, topic };
      };
    },
    blocked: (scope) => blockedReason(checkout, now, scope, PUSH_PLAN_KEYS),
    siteTitle: async (tx, scope) => (await getProfile(tx, scope))?.siteTitle || null,
    async facts(scope) {
      const slug = await checkout("platform", (sql) =>
        readCommunitySlug(sql as Parameters<typeof readCommunitySlug>[0], scope.communityId),
      );
      return {
        name: await recordedCommunityName(checkout, scope),
        // Never sent when the zone is unset: `routes` answers null then.
        siteUrl: zone === undefined ? "" : `https://${slug ?? ""}.${zone}`,
      };
    },
    ...(options.keyRefused === undefined ? {} : { keyRefused: options.keyRefused }),
    now,
  });

  return { ...sender, close: () => apple?.close() };
}

export function startPushTimer(options: {
  readonly sender: ApiPushSender;
  readonly log: (
    message: "push_pass_failed" | "push_purge_failed",
    fields: { errorClass: string },
  ) => void;
}): SenderTimer {
  const timer = startSenderTimer({
    sender: options.sender,
    log: (step, fields) => options.log(`push_${step}_failed`, fields),
    firstAfterMs: FIRST_AFTER_MS,
  });
  return {
    async stop() {
      await timer.stop();
      options.sender.close();
    },
  };
}
