import { websiteGetBody, type WebsiteResponse } from "@community-hub/contracts/website";
import { withAppTransaction } from "@community-hub/db";
import type { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";
import type { WebsiteRecord, WebsiteService } from "@community-hub/website";

import { guardWrite, type CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { checkEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { auditDenied, callerOf, holds, refusal, type Caller } from "./support-actor.js";

/**
 * The staff route behind Website & CMS (spec 2026-12-31-jellycube-host-adapter, part 1). It isn't open
 * to a support session.
 */

type WebsiteSql = Parameters<typeof readSession>[0];

export type WebsiteAdminDeps = {
  readonly checkout: Checkout<WebsiteSql>;
  readonly kms: Parameters<typeof readSession>[1];
  readonly keyArn: string;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
  /** Unset where Jellycube's settings are unset. */
  readonly service: WebsiteService | undefined;
};

const PATTERN = "/v1/website/get";
const DENIED = "website.permission.denied";
const PERMISSIONS = ["website.manage", "website.edit"];
const ENTITLEMENT = "website.jellycube";

const NOTHING = { address: null, publishedAt: null } as const;

function toResponse(website: WebsiteRecord | null): WebsiteResponse {
  return website === null
    ? { ...NOTHING, state: "none" }
    : {
        state: website.state,
        address: website.address,
        publishedAt: website.lastPublishedAt?.toISOString() ?? null,
      };
}

const empty = (status: number) => new Response(null, { status });

export function websiteAdminRoutes(deps: WebsiteAdminDeps): GateRoute[] {
  const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };

  /** The community, once the person may see its website. Otherwise the answer that says no. */
  async function scopeFor(
    slug: string,
    context: RouteContext,
    caller: Caller,
  ): Promise<CommunityScope | Response> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return empty(403);
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const allowed = await deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        for (const permission of PERMISSIONS) {
          if (await holds(tx, caller, permission)) {
            return true;
          }
        }
        await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
        return false;
      }),
    );
    if (!allowed) {
      return refusal(caller);
    }
    if (!(await checkEntitlement(guardDeps, scope, ENTITLEMENT))) {
      return Response.json({ error: "entitlement_missing" }, { status: 403 });
    }
    return (await guardWrite(guardDeps, scope, caller.userId, context)) ?? scope;
  }

  async function answer(request: Request, context: RouteContext): Promise<Response> {
    if (
      request.headers.get("x-community-hub-hostname")?.toLowerCase() !==
      deps.apiHostname.toLowerCase()
    ) {
      return empty(404);
    }
    const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return empty(415);
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return empty(400);
    }
    const parsed = websiteGetBody.safeParse(raw);
    if (!parsed.success) {
      return empty(400);
    }
    const caller = await callerOf(deps, request, context.pattern);
    if (caller === null) {
      return empty(401);
    }
    const scope = await scopeFor(parsed.data.communitySlug, context, caller);
    if (scope instanceof Response) {
      return scope;
    }
    return Response.json(
      deps.service === undefined
        ? ({ ...NOTHING, state: "not_set_up" } satisfies WebsiteResponse)
        : toResponse(await deps.service.read(scope)),
    );
  }

  return [
    {
      method: "POST",
      pattern: PATTERN,
      surface: "tenant",
      billing: "read",
      handle: async (request, context) => {
        const response = await answer(request, context);
        response.headers.set("cache-control", "no-store");
        deps.log("request", {
          path: context.pattern,
          status: response.status,
          requestId: getRequestContext().requestId,
        });
        return response;
      },
    },
  ];
}
