import {
  opsAppCreateBody,
  opsAppDetail,
  opsAppGetBody,
  opsAppListingsEligibleBody,
  opsAppListingsEligibleResponse,
  opsAppListingsListBody,
  opsAppListingsListResponse,
  opsAppListingSetBody,
  opsAppsListBody,
  opsAppsListResponse,
  opsAppSavedResponse,
  opsAppUpdateBody,
} from "@community-hub/contracts/app-registry";
import { newId } from "@community-hub/db";
import { listEntitledCommunities } from "@community-hub/entitlements";
import {
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  createApp,
  findCommunityOrganisationId,
  getApp,
  listApps,
  listEligibleCommunities,
  listListings,
  setListing,
  updateApp,
} from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { DIRECTORY_ENTITLEMENT } from "./app-directory.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  jsonResponse,
  requireOperator,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type PlatformSql = Parameters<typeof listApps>[0];
type EntitlementSql = Parameters<typeof listEntitledCommunities>[0];

export type OpsAppDeps = {
  checkout: Checkout<OpsSql>;
  now: () => Date;
  log: (message: string) => void;
};

export const APPS_VIEW = "ops.apps.view";
export const APPS_MANAGE = "ops.apps.manage";

const viewRule: OpsRule = { permission: APPS_VIEW };
const manageRule: OpsRule = { permission: APPS_MANAGE };

const STATUS = {
  not_found: 404,
  version_conflict: 409,
  alias_taken: 409,
  unknown_community_type: 400,
  community_not_eligible: 409,
  entitlement_missing: 409,
  community_suspended: 409,
  location_required: 400,
} as const;

type ErrorCode = keyof typeof STATUS;

function failure(code: ErrorCode, field?: "key" | "aliases"): Response {
  return jsonResponse(STATUS[code], field === undefined ? { error: code } : { error: code, field });
}

// Routes for the App Registry in the ops console (spec 2026-12-16-app-registry). Reads need
// `ops.apps.view`; writes need `ops.apps.manage` and a ticket reference, and no fresh passkey, as
// `/v1/ops/communities/update` takes none: this is directory metadata. Every write records its
// operator event BEFORE it changes anything, and the event holds IDs and a ticket only: no name,
// alias, suburb or coordinate. A failure is logged by stage only.
export function opsAppRoutes(deps: OpsAppDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetAppId: string;
    targetCommunityId?: string;
    ticketReference: string;
  }): Promise<string | null> {
    try {
      return await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
    } catch {
      deps.log(`ops_app_event_failed:${input.action}`);
      return null;
    }
  }

  const platform = <T>(run: (sql: PlatformSql) => Promise<T>): Promise<T> =>
    deps.checkout("platform", (sql) => run(sql as PlatformSql));

  function route(
    pattern: string,
    rule: OpsRule,
    work: (request: Request, operatorUserId: string) => Promise<Response>,
  ): GateRoute {
    return {
      method: "POST",
      pattern,
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, rule);
        if (operator instanceof Response) {
          return operator;
        }
        try {
          return await work(request, operator.userId);
        } catch {
          deps.log(`ops_app_failed:${pattern}`);
          return jsonResponse(503, { error: "unavailable" });
        }
      },
    };
  }

  return [
    route("/v1/ops/apps/list", viewRule, async (request) => {
      if ((await readJson(request, opsAppsListBody)) === undefined) return empty(400);
      const apps = await platform((sql) => listApps(sql));
      return jsonResponse(200, opsAppsListResponse.parse({ apps }));
    }),
    route("/v1/ops/apps/get", viewRule, async (request) => {
      const body = await readJson(request, opsAppGetBody);
      if (body === undefined) return empty(400);
      const app = await platform((sql) => getApp(sql, body.appId));
      return app === null ? failure("not_found") : jsonResponse(200, opsAppDetail.parse(app));
    }),
    route("/v1/ops/apps/create", manageRule, async (request, operatorUserId) => {
      const body = await readJson(request, opsAppCreateBody);
      if (body === undefined) return empty(400);
      const id = newId();
      const recorded = await recordEvent({
        operatorUserId,
        action: "app_create",
        targetAppId: id,
        ticketReference: body.ticketReference,
      });
      if (recorded === null) return jsonResponse(503, { error: "unavailable" });
      const result = await platform((sql) =>
        createApp(sql, {
          id,
          key: body.key,
          name: body.name,
          aliases: body.aliases,
          communityTypes: body.communityTypes,
          vertical: body.vertical,
          bundleIds: body.bundleIds,
          pushAppId: body.pushAppId,
          minSupportedVersion: body.minSupportedVersion,
          now: deps.now(),
        }),
      );
      return result.ok
        ? jsonResponse(201, opsAppSavedResponse.parse({ id: result.id, version: result.version }))
        : failure(result.error, result.field);
    }),
    route("/v1/ops/apps/update", manageRule, async (request, operatorUserId) => {
      const body = await readJson(request, opsAppUpdateBody);
      if (body === undefined) return empty(400);
      const recorded = await recordEvent({
        operatorUserId,
        action: "app_update",
        targetAppId: body.appId,
        ticketReference: body.ticketReference,
      });
      if (recorded === null) return jsonResponse(503, { error: "unavailable" });
      const result = await platform((sql) =>
        updateApp(sql, {
          id: body.appId,
          version: body.version,
          name: body.name,
          aliases: body.aliases,
          communityTypes: body.communityTypes,
          vertical: body.vertical,
          bundleIds: body.bundleIds,
          pushAppId: body.pushAppId,
          minSupportedVersion: body.minSupportedVersion,
          now: deps.now(),
        }),
      );
      return result.ok
        ? jsonResponse(200, opsAppSavedResponse.parse({ id: result.id, version: result.version }))
        : failure(result.error, result.field);
    }),
    route("/v1/ops/apps/listings/list", viewRule, async (request) => {
      const body = await readJson(request, opsAppListingsListBody);
      if (body === undefined) return empty(400);
      const listings = await platform((sql) =>
        listListings(sql, {
          appId: body.appId,
          ...(body.status === undefined ? {} : { status: body.status }),
        }),
      );
      return jsonResponse(200, opsAppListingsListResponse.parse({ listings }));
    }),
    route("/v1/ops/apps/listings/eligible", viewRule, async (request) => {
      const body = await readJson(request, opsAppListingsEligibleBody);
      if (body === undefined) return empty(400);
      const communities = await platform((sql) => listEligibleCommunities(sql, body));
      return jsonResponse(200, opsAppListingsEligibleResponse.parse({ communities }));
    }),
    route("/v1/ops/apps/listings/set", manageRule, async (request, operatorUserId) => {
      const body = await readJson(request, opsAppListingSetBody);
      if (body === undefined) return empty(400);
      const recorded = await recordEvent({
        operatorUserId,
        action: "app_listing_set",
        targetAppId: body.appId,
        targetCommunityId: body.communityId,
        ticketReference: body.ticketReference,
      });
      if (recorded === null) return jsonResponse(503, { error: "unavailable" });
      const now = deps.now();
      // The entitlement is read only when the listing is going live, and fresh (no cache): the
      // operator is told the plan's answer now.
      let entitled = false;
      if (body.status === "live") {
        entitled = await platform(async (sql) => {
          const organisationId = await findCommunityOrganisationId(sql, body.communityId);
          if (organisationId === null) return false;
          const held = await listEntitledCommunities(sql as EntitlementSql, {
            communities: [{ organisationId, communityId: body.communityId }],
            key: DIRECTORY_ENTITLEMENT,
            now,
          });
          return held.has(body.communityId);
        });
      }
      const result = await platform((sql) =>
        setListing(sql, {
          id: newId(),
          appId: body.appId,
          communityId: body.communityId,
          version: body.version,
          status: body.status,
          featured: body.featured,
          sortOrder: body.sortOrder,
          suburb: body.suburb,
          state: body.state,
          postcode: body.postcode,
          streetAddress: body.streetAddress,
          latitude: body.latitude,
          longitude: body.longitude,
          verified: body.verified,
          operatorUserId,
          now,
          entitled,
        }),
      );
      return result.ok
        ? jsonResponse(200, opsAppSavedResponse.parse({ id: result.id, version: result.version }))
        : failure(result.error);
    }),
  ];
}
