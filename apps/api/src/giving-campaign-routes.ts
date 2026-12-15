import {
  givingCampaignsCreateBody,
  givingCampaignsDeleteBody,
  givingCampaignsGetBody,
  givingCampaignsListBody,
  givingCampaignsUpdateBody,
  type GivingCampaignDetail,
  type GivingCampaignRow,
  type GivingCampaignsCreateBody,
  type GivingCampaignsDeleteResponse,
  type GivingCampaignsListResponse,
} from "@community-hub/contracts/giving";
import {
  type CampaignDetail,
  type CampaignInput,
  type CampaignListRow,
  type CampaignRepository,
} from "@community-hub/giving";

import type { GateRoute } from "./gate.js";
import { givingKit, type GivingRouteDeps } from "./giving-route-kit.js";

const VIEW = "giving.view";
const MANAGE = "giving.manage";
const BASE = "/v1/giving/campaigns";

const SAVED = "giving.campaign.saved";
const DELETED = "giving.campaign.deleted";

/** What the campaign routes need from a request's database connection. Built per request. */
export type GivingCampaignPorts = {
  campaigns: Pick<CampaignRepository, "list" | "get" | "create" | "update" | "remove">;
};

export type GivingCampaignRouteDeps = GivingRouteDeps<GivingCampaignPorts>;

function toRow(record: CampaignListRow): GivingCampaignRow {
  return {
    id: record.id,
    title: record.title,
    slug: record.slug,
    status: record.status,
    goalCents: record.goalCents,
    raisedCents: record.raisedCents,
    donors: record.donors,
    donations: record.donations,
    startDate: record.startDate,
    endDate: record.endDate,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toDetail(record: CampaignDetail): GivingCampaignDetail {
  return {
    ...toRow(record),
    isActive: record.storedStatus === "active",
    description: record.description,
    presetAmountsCents: [...record.presetAmountsCents],
    allowRecurring: record.allowRecurring,
    showGoal: record.showGoal,
    showRaised: record.showRaised,
    splits: record.splits.map((s) => ({
      name: s.name,
      description: s.description,
      iconFileId: s.iconFileId,
    })),
    splitTotals: record.splitTotals.map((t) => ({ name: t.name, cents: t.cents })),
  };
}

/** The fields the form sends, as the repository takes them. Nothing about the slug or totals. */
function writeInput(body: GivingCampaignsCreateBody): CampaignInput {
  return {
    title: body.title,
    description: body.description,
    status: body.status,
    goalCents: body.goalCents ?? null,
    startDate: body.startDate ?? null,
    endDate: body.endDate ?? null,
    presetAmountsCents: body.presetAmountsCents,
    allowRecurring: body.allowRecurring,
    showGoal: body.showGoal,
    showRaised: body.showRaised,
    splits: body.splits.map((s) => ({
      name: s.name,
      description: s.description ?? null,
      iconFileId: s.iconFileId ?? null,
    })),
  };
}

export function givingCampaignRoutes(deps: GivingCampaignRouteDeps): GateRoute[] {
  const { handle } = givingKit(deps);

  const list: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingCampaignsListBody,
      VIEW,
      async ({ body, scope, ports }) => {
        const result = await ports.campaigns.list(scope, {
          ...(body.search === undefined ? {} : { search: body.search }),
          ...(body.status === undefined ? {} : { status: body.status }),
          ...(body.page === undefined ? {} : { page: body.page }),
        });
        const answer: GivingCampaignsListResponse = {
          campaigns: result.campaigns.map(toRow),
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
        };
        return Response.json(answer);
      },
      // An operator holds giving.manage, never giving.view: the campaign screens need manage.
      { supportPermission: MANAGE },
    );

  const getOne: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingCampaignsGetBody,
      VIEW,
      async ({ body, scope, ports }) =>
        Response.json(toDetail(await ports.campaigns.get(scope, body.id))),
      { supportPermission: MANAGE },
    );

  const create: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingCampaignsCreateBody,
      MANAGE,
      async ({ body, userId, scope, ports, audit }) => {
        const saved = await ports.campaigns.create(
          scope,
          writeInput(body),
          { userId },
          { onCommitting: (tx, row) => audit(tx, SAVED, [row.id]) },
        );
        return Response.json(toDetail(saved));
      },
    );

  const update: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingCampaignsUpdateBody,
      MANAGE,
      async ({ body, scope, ports, audit }) => {
        const saved = await ports.campaigns.update(
          scope,
          {
            ...writeInput(body),
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
          },
          { onCommitting: (tx, row) => audit(tx, SAVED, [row.id]) },
        );
        return Response.json(toDetail(saved));
      },
    );

  const remove: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingCampaignsDeleteBody,
      MANAGE,
      async ({ body, scope, ports, audit }) => {
        const removed = await ports.campaigns.remove(scope, body.id, {
          onCommitting: (tx, id) => audit(tx, DELETED, [id]),
        });
        const answer: GivingCampaignsDeleteResponse = {
          deleted: true,
          donations: removed.donations,
        };
        return Response.json(answer);
      },
    );

  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: "read", handle: list },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    {
      method: "POST",
      pattern: `${BASE}/create`,
      surface: "tenant",
      billing: "write",
      largeBody: "giving",
      handle: create,
    },
    {
      method: "POST",
      pattern: `${BASE}/update`,
      surface: "tenant",
      billing: "write",
      largeBody: "giving",
      handle: update,
    },
    {
      method: "POST",
      pattern: `${BASE}/delete`,
      surface: "tenant",
      billing: "write",
      handle: remove,
    },
  ];
}
