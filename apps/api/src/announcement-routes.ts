import { holdsPermission } from "@community-hub/access";
import { countAudience, readAnnouncements } from "@community-hub/communications";
import {
  announcementsAudienceCountBody,
  type AnnouncementItemType,
  type AnnouncementsAudienceCountResponse,
} from "@community-hub/contracts/announcements";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { itemExists } from "@community-hub/engagement";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { audienceMembers } from "./audience-members.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";

// How many people an item's email would reach (spec docs/specs/2026-12-23-announcement-email.md).
// Counts only. A support session is not accepted here.

type AnnouncementSql = Parameters<typeof readSession>[0];

const PATTERN = "/v1/announcements/audience-count";
const DENIED = "engagement.permission.denied";
const ENTITLEMENTS: readonly EntitlementKey[] = ["module.engagement", "communications.email"];
// Who may publish each kind of item.
const PUBLISH: Record<AnnouncementItemType, readonly string[]> = {
  bulletin: ["bulletins.manage"],
  notice: ["notices.manage", "notices.approve"],
  event: ["events.manage"],
};

export type AnnouncementRouteDeps = {
  checkout: Checkout<AnnouncementSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  enabled: () => boolean;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

async function holdsAny(
  tx: AppTransaction,
  userId: string,
  permissions: readonly string[],
): Promise<boolean> {
  for (const permission of permissions) {
    if (await holdsPermission(tx, userId, permission)) {
      return true;
    }
  }
  return false;
}

export function announcementRoutes(deps: AnnouncementRouteDeps): GateRoute[] {
  async function answer(request: Request): Promise<Response> {
    if (
      request.headers.get("x-community-hub-hostname")?.toLowerCase() !==
      deps.apiHostname.toLowerCase()
    ) {
      return empty(404);
    }
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    ) {
      return empty(415);
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return empty(400);
    }
    const parsed = announcementsAudienceCountBody.safeParse(raw);
    if (!parsed.success) {
      return empty(400);
    }
    const body = parsed.data;
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const session =
      token === undefined
        ? null
        : await deps.checkout("identity", (sql) =>
            readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
          );
    if (session === null) {
      return empty(401);
    }
    const found = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql, body.communitySlug),
    );
    if (found === null) {
      return empty(403);
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    for (const key of ENTITLEMENTS) {
      const blocked = await guardEntitlement(guardDeps, scope, key);
      if (blocked !== null) {
        return blocked;
      }
    }
    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const { userId } = session;
        const allowed =
          (await holdsAny(
            tx,
            userId,
            "itemType" in body ? PUBLISH[body.itemType] : Object.values(PUBLISH).flat(),
          )) &&
          // Choosing needs people.view. An item's stored audience is counted without it.
          ("itemType" in body ||
            body.audience === "everyone" ||
            (await holdsPermission(tx, userId, "people.view")));
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: userId,
            action: DENIED,
            purpose: DENIED,
            targetIds: [scope.orgId, scope.communityId],
          });
          return empty(403);
        }
        let choice;
        if ("itemType" in body) {
          if (!(await itemExists(tx, scope, { type: body.itemType, id: body.itemId }))) {
            return empty(404);
          }
          const stored = (
            await readAnnouncements(tx, scope, {
              type: body.itemType,
              itemIds: [body.itemId],
              withIds: true,
            })
          ).get(body.itemId.toLowerCase());
          choice = {
            audience: stored?.audience ?? ("everyone" as const),
            ids: stored?.ids ?? [],
          };
        } else {
          choice = { audience: body.audience, ids: body.ids };
        }
        const count = await countAudience(tx, scope, choice, audienceMembers);
        return Response.json(
          { ...count, sendingEnabled: deps.enabled() } satisfies AnnouncementsAudienceCountResponse,
          { headers: { "cache-control": "private, no-store" } },
        );
      }),
    );
  }

  return [
    {
      method: "POST",
      pattern: PATTERN,
      surface: "tenant",
      billing: "read",
      handle: async (request: Request) => {
        let response: Response;
        try {
          response = await answer(request);
        } catch {
          response = empty(500);
        }
        deps.log("request", {
          path: PATTERN,
          status: response.status,
          requestId: getRequestContext().requestId,
        });
        return response;
      },
    },
  ];
}
