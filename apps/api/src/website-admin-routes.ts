import {
  websiteAddressCheckBody,
  websiteCreateBody,
  websiteGetBody,
  websiteRemoveBody,
  type WebsiteAddressCheckResponse,
  type WebsiteErrorName,
  type WebsiteErrorResponse,
  type WebsiteResponse,
} from "@community-hub/contracts/website";
import { withAppTransaction } from "@community-hub/db";
import type { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";
import {
  isWebsiteLabel,
  WebsiteError,
  type WebsiteService,
  type WebsiteView,
} from "@community-hub/website";

import { guardWrite, type CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { checkEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { auditDenied, callerOf, holds, refusal, type Caller } from "./support-actor.js";

/**
 * The staff routes behind Website & CMS (spec 2026-12-31-jellycube-host-adapter, part 1). No route
 * here is open to a support session: an operator doesn't change a parish's website.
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

const BASE = "/v1/website";
const DENIED = "website.permission.denied";
const MANAGE = "website.manage";
const EDIT = "website.edit";
const ENTITLEMENT = "website.jellycube";

const NOTHING = {
  label: null,
  address: null,
  problem: null,
  percent: null,
  stage: null,
  publishedAt: null,
  reachable: true,
} as const;

function toResponse(view: WebsiteView, suggestedLabel: string): WebsiteResponse {
  const { website, reachable } = view;
  if (website === null) {
    return { ...NOTHING, state: "none", reachable, suggestedLabel };
  }
  return {
    state: website.state === "requested" ? "building" : website.state,
    label: website.label,
    address: website.address,
    problem: website.problem,
    percent: website.percent,
    stage: website.stage,
    publishedAt: website.lastPublishedAt?.toISOString() ?? null,
    reachable,
    suggestedLabel,
  };
}

const STATUS: Readonly<Record<WebsiteErrorName, number>> = {
  not_set_up: 503,
  unreachable: 503,
  already_exists: 409,
  published: 409,
  busy: 409,
  address_taken: 409,
  address_invalid: 400,
  limit_reached: 409,
  refused: 502,
};

function failure(code: WebsiteErrorName, suggestions: readonly string[] = []): Response {
  const body: WebsiteErrorResponse = { code, suggestions: [...suggestions] };
  return Response.json(body, { status: STATUS[code] });
}

const empty = (status: number) => new Response(null, { status });

type Work<T> = (input: {
  readonly body: T;
  readonly caller: Caller;
  readonly scope: CommunityScope;
  readonly service: WebsiteService;
  readonly suggestedLabel: string;
}) => Promise<Response>;

export function websiteAdminRoutes(deps: WebsiteAdminDeps): GateRoute[] {
  const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };

  /** The community, once the person may do this in it. Otherwise the answer that says no. */
  async function scopeFor(
    slug: string,
    permissions: readonly string[],
    context: RouteContext,
    caller: Caller,
  ): Promise<{ scope: CommunityScope; suggestedLabel: string } | Response> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return empty(403);
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const allowed = await deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        for (const permission of permissions) {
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
    const blocked = await guardWrite(guardDeps, scope, caller.userId, context);
    return blocked ?? { scope, suggestedLabel: isWebsiteLabel(found.slug) ? found.slug : "" };
  }

  async function answer<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    permissions: readonly string[],
    work: Work<T>,
  ): Promise<Response> {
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
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return empty(400);
    }
    const caller = await callerOf(deps, request, context.pattern);
    if (caller === null) {
      return empty(401);
    }
    const allowed = await scopeFor(parsed.data.communitySlug, permissions, context, caller);
    if (allowed instanceof Response) {
      return allowed;
    }
    const { service } = deps;
    if (service === undefined) {
      return context.pattern === `${BASE}/get`
        ? Response.json({
            ...NOTHING,
            state: "not_set_up",
            suggestedLabel: "",
          } satisfies WebsiteResponse)
        : failure("not_set_up");
    }
    try {
      return await work({ ...allowed, body: parsed.data, caller, service });
    } catch (error) {
      if (!(error instanceof WebsiteError)) {
        throw error;
      }
      return error.code === "not_found" ? empty(404) : failure(error.code, error.suggestions);
    }
  }

  function route<T extends { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    permissions: readonly string[],
    work: Work<T>,
  ): GateRoute {
    return {
      method: "POST",
      pattern: `${BASE}/${path}`,
      surface: "tenant",
      billing,
      handle: async (request, context) => {
        const response = await answer(request, context, schema, permissions, work);
        response.headers.set("cache-control", "no-store");
        deps.log("request", {
          path: context.pattern,
          status: response.status,
          requestId: getRequestContext().requestId,
        });
        return response;
      },
    };
  }

  return [
    route(
      "get",
      "read",
      websiteGetBody,
      [MANAGE, EDIT],
      async ({ scope, service, suggestedLabel }) =>
        Response.json(toResponse(await service.read(scope), suggestedLabel)),
    ),
    route(
      "address/check",
      "read",
      websiteAddressCheckBody,
      [MANAGE],
      async ({ body, scope, service }) => {
        const { available, reason, suggestions } = await service.checkAddress(scope, body.label);
        const response: WebsiteAddressCheckResponse = {
          available,
          reason: reason ?? null,
          suggestions: [...suggestions],
        };
        return Response.json(response);
      },
    ),
    route(
      "create",
      "write",
      websiteCreateBody,
      [MANAGE],
      async ({ body, caller, scope, service, suggestedLabel }) =>
        Response.json(
          toResponse(
            await service.create(scope, { label: body.label, userId: caller.userId }),
            suggestedLabel,
          ),
        ),
    ),
    route(
      "remove",
      "write",
      websiteRemoveBody,
      [MANAGE],
      async ({ caller, scope, service, suggestedLabel }) =>
        Response.json(
          toResponse(await service.remove(scope, { userId: caller.userId }), suggestedLabel),
        ),
    ),
  ];
}
