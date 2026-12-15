import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  serviceTimesGetBody,
  serviceTimesSaveBody,
  type ServiceTimesGetBody,
  type ServiceTimesSaveBody,
} from "@community-hub/contracts/service-times";
import { withAppTransaction } from "@community-hub/db";
import { getServiceTimes, saveServiceTimes, ServiceTimesError } from "@community-hub/engagement";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";
import {
  auditDenied,
  auditWrite,
  callerOf,
  holds,
  refusal,
  supportInScope,
  type Caller,
} from "./support-actor.js";

type EngagementSql = Parameters<typeof readSession>[0];

const DENIED = "engagement.permission.denied";
const MANAGE = "service_times.manage";
const ENGAGEMENT_ENTITLEMENT: EntitlementKey = "module.engagement";

type Scope = { orgId: string; communityId: string };

export type EngagementLog = (message: string, fields?: Record<string, unknown>) => void;

export type EngagementDeps = {
  checkout: Checkout<EngagementSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: EngagementLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  if (raw === null || raw === "") {
    return undefined;
  }
  return raw.toLowerCase();
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (raw === null) {
    return false;
  }
  return raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function parse<T>(
  request: Request,
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
): Promise<T | undefined> {
  if (!jsonMediaType(request)) {
    return undefined;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

export function engagementRoutes(deps: EngagementDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  function foreignHost(request: Request): Response | undefined {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  async function sessionCaller(
    request: Request,
    context: RouteContext,
  ): Promise<Caller | Response> {
    const caller = await callerOf(deps, request, context.pattern);
    return caller === null ? empty(401) : caller;
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    caller: Caller,
  ): Promise<Scope | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return caller.kind === "support" ? empty(404) : null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    if (!supportInScope(caller, scope)) {
      return empty(404);
    }

    const blockedEntitlement = await guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      ENGAGEMENT_ENTITLEMENT,
    );
    if (blockedEntitlement !== null) {
      return blockedEntitlement;
    }

    const blockedBilling = await guardWrite(
      {
        checkout: deps.checkout,
        now: deps.now,
        guardLog: deps.guardLog,
      },
      scope,
      caller.userId,
      context,
      caller.kind === "support" ? { always: true } : {},
    );
    if (blockedBilling !== null) {
      return blockedBilling;
    }
    return scope;
  }

  type Prepared<T> =
    { ok: true; body: T; actor: Caller; scope: Scope } | { ok: false; response: Response };

  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
  ): Promise<Prepared<T>> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return { ok: false, response: finish(request, hidden) };
    }
    const body = await parse(request, schema);
    if (body === undefined) {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const actor = await sessionCaller(request, context);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const scope = await communityScope(body.communitySlug, context, actor);
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return { ok: true, body, actor, scope };
  }

  async function get(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare<ServiceTimesGetBody>(request, context, serviceTimesGetBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const allowed = await holds(tx, actor, MANAGE);
          if (!allowed) {
            await auditDenied(tx, actor, scope, { action: DENIED, purpose: DENIED });
            return finish(request, refusal(actor));
          }

          const result = await getServiceTimes(tx);
          return finish(request, Response.json(result));
        }),
      );
    } catch {
      return finish(request, empty(500));
    }
  }

  async function save(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare<ServiceTimesSaveBody>(request, context, serviceTimesSaveBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const allowed = await holds(tx, actor, MANAGE);
          if (!allowed) {
            await auditDenied(tx, actor, scope, { action: DENIED, purpose: DENIED });
            return finish(request, refusal(actor));
          }

          const result = await saveServiceTimes(tx, {
            html: body.html,
            expectedVersion: body.version,
            now: deps.now(),
            actorUserId: actor.userId,
            actorKind: actor.kind,
          });
          await auditWrite(tx, actor, context.pattern, scope.communityId, null);
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof ServiceTimesError) {
        if (error.code === "version_conflict") {
          return finish(request, empty(409));
        }
        if (error.code === "invalid_input") {
          return finish(request, empty(400));
        }
      }
      return finish(request, empty(500));
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/engagement/service-times/get",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => get(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/engagement/service-times/save",
      surface: "tenant",
      billing: "write",
      largeBody: "content",
      handle: (request, context) => save(request, context),
    },
  ];
}
