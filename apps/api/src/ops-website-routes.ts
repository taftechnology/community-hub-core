import {
  opsWebsiteAssignBody,
  opsWebsitesAvailableBody,
  opsWebsitesListBody,
  opsWebsiteUnassignBody,
  type OpsWebsite,
  type OpsWebsiteError,
  type OpsWebsitesAvailableResponse,
  type OpsWebsitesListResponse,
} from "@community-hub/contracts/website";
import { recordPlatformOperatorEvent, type startOperatorEnrolment } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findOrganisationCommunity, getOrganisation } from "@community-hub/tenancy";
import type { WebsiteRecord, WebsiteService } from "@community-hub/website";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { COMMUNITIES_EDIT, COMMUNITIES_VIEW } from "./ops-community-routes.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  jsonResponse,
  requireOperator,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];

export type OpsWebsiteDeps = {
  checkout: Checkout<OpsSql>;
  now: () => Date;
  log: (message: string) => void;
  // Unset where Jellycube's settings are unset.
  service: WebsiteService | undefined;
};

const viewRule: OpsRule = { permission: COMMUNITIES_VIEW };
const editRule: OpsRule = { permission: COMMUNITIES_EDIT };

const error = (code: OpsWebsiteError) =>
  jsonResponse(code === "not_found" ? 404 : code === "unavailable" ? 503 : 409, { error: code });

const toWebsite = (website: WebsiteRecord): OpsWebsite => ({
  siteId: website.siteId,
  state: website.state,
  address: website.address,
  publishedAt: website.lastPublishedAt?.toISOString() ?? null,
});

// Which website a community has (spec 2026-12-31-jellycube-host-adapter, part 1). The Community Hub
// team builds websites in Jellycube and gives them out here.
//
// A change follows the ops write order of the community edits: Origin, operator session and role,
// body, the community, then the operator event before anything changes. Like those edits it takes no
// ticket and no fresh passkey. The event holds ids only.
export function opsWebsiteRoutes(deps: OpsWebsiteDeps, guard: OpsGuardDeps): GateRoute[] {
  const findCommunity = (body: { organisationId: string; communityId: string }) =>
    deps.checkout("platform", (sql) =>
      findOrganisationCommunity(sql as Parameters<typeof findOrganisationCommunity>[0], body),
    );

  type Body = { organisationId: string; communityId: string; siteId: string };

  async function change(
    request: Request,
    schema: typeof opsWebsiteAssignBody,
    action: "website_assign" | "website_unassign",
    run: (
      service: WebsiteService,
      scope: { orgId: string; communityId: string },
      input: { siteId: string; label: string; operatorUserId: string },
    ) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, editRule);
    if (operator instanceof Response) {
      return operator;
    }
    const body: Body | undefined = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    if (deps.service === undefined) {
      return error("not_set_up");
    }
    let stage = "read";
    try {
      const community = await findCommunity(body);
      if (community === null) {
        return error("not_found");
      }
      stage = "event";
      await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          operatorUserId: operator.userId,
          action,
          targetOrganisationId: community.organisationId,
          targetCommunityId: community.id,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
      stage = "change";
      return await run(
        deps.service,
        { orgId: community.organisationId, communityId: community.id },
        { siteId: body.siteId, label: community.slug, operatorUserId: operator.userId },
      );
    } catch {
      deps.log(`ops_${action}_failed:${stage}`);
      return error("unavailable");
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/websites/list",
      surface: "ops",
      billing: "exempt",
      // What is known here. Jellycube isn't asked, so the page never waits for it.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsWebsitesListBody);
        if (body === undefined) {
          return empty(400);
        }
        const { service } = deps;
        if (service === undefined) {
          return jsonResponse(200, {
            setUp: false,
            websites: [],
          } satisfies OpsWebsitesListResponse);
        }
        try {
          const organisation = await deps.checkout("platform", (sql) =>
            getOrganisation(sql, body.organisationId),
          );
          if (organisation === null) {
            return error("not_found");
          }
          const websites: OpsWebsitesListResponse["websites"] = [];
          for (const { id } of organisation.communities) {
            const website = await service.read({ orgId: organisation.id, communityId: id });
            if (website !== null) {
              websites.push({ communityId: id, website: toWebsite(website) });
            }
          }
          return jsonResponse(200, { setUp: true, websites } satisfies OpsWebsitesListResponse);
        } catch {
          deps.log("ops_websites_list_failed");
          return error("unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/websites/available",
      surface: "ops",
      billing: "exempt",
      // The list covers every community, so only an operator who may assign reads it, and it names no
      // community. It can also find the community's own website, when the answer to an assign got lost.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, editRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsWebsitesAvailableBody);
        if (body === undefined) {
          return empty(400);
        }
        if (deps.service === undefined) {
          return error("not_set_up");
        }
        try {
          const community = await findCommunity(body);
          if (community === null) {
            return error("not_found");
          }
          const found = await deps.service.available(
            { orgId: community.organisationId, communityId: community.id },
            operator.userId,
          );
          if (!found.ok) {
            return error(found.error);
          }
          const { website, sites } = found.value;
          return jsonResponse(200, {
            website: website === null ? null : toWebsite(website),
            sites: sites.map((site) => ({
              siteId: site.siteId,
              name: site.name,
              createdAt: site.createdAt.toISOString(),
              published: site.published,
            })),
          } satisfies OpsWebsitesAvailableResponse);
        } catch {
          deps.log("ops_websites_available_failed");
          return error("unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/websites/assign",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        change(request, opsWebsiteAssignBody, "website_assign", async (service, scope, input) => {
          const result = await service.assign(scope, input);
          return result.ok ? jsonResponse(200, toWebsite(result.value)) : error(result.error);
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/websites/unassign",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        change(
          request,
          opsWebsiteUnassignBody,
          "website_unassign",
          async (service, scope, { siteId, operatorUserId }) => {
            const result = await service.unassign(scope, { siteId, operatorUserId });
            return result.ok ? empty(204) : error(result.error);
          },
        ),
    },
  ];
}
