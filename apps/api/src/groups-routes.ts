import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import {
  addGroupMembersBody,
  archiveGroupBody,
  createGroupBody,
  exportGroupBody,
  GROUP_EXPORT_FILE_NAME,
  listGroupMembersBody,
  listGroupsBody,
  readGroupBody,
  removeGroupMemberBody,
  restoreGroupBody,
  setGroupMemberRoleBody,
  updateGroupBody,
  type AddGroupMembersResponse,
  type GroupDetail,
  type GroupMember,
  type GroupSummary,
  type GroupWriteResponse,
  type ListGroupMembersResponse,
  type ListGroupsResponse,
  type ReadGroupResponse,
  type RemoveGroupMemberResponse,
  type SetGroupMemberRoleResponse,
} from "@community-hub/contracts/groups";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  addMembers,
  archiveGroup,
  createGroup,
  exportRosterCsv,
  GroupsError,
  listGroupsPage,
  readGroupDetail,
  removeMember,
  restoreGroup,
  setMemberRole,
  updateGroup,
  type GroupRecord,
  type UpdateGroupInput,
} from "@community-hub/groups";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type GroupsSql = Parameters<typeof readSession>[0];

const DENIED = "people.permission.denied";
const VIEW = "people.view";
const GROUPS_MANAGE = "groups.manage";
const GROUPS_EXPORT = "groups.export";
const GROUPS_BASIC_ENTITLEMENT: EntitlementKey = "groups.basic";

type Scope = { orgId: string; communityId: string };

export type GroupsLog = (message: string, fields?: Record<string, unknown>) => void;

export type GroupsDeps = {
  checkout: Checkout<GroupsSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: GroupsLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

function empty(status: number): Response {
  return new Response(null, { status });
}

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

// A 409 carries a code the screen turns into a message under the right field. Every other refusal
// is an empty body, so a refusal never says more than its status.
function codedConflict(code: GroupsError["code"]): Response {
  return Response.json({ code }, { status: 409 });
}

function statusForGroups(error: GroupsError): Response {
  switch (error.code) {
    case "duplicate_name":
    case "group_archived":
    case "stale":
    case "already_member":
      return codedConflict(error.code);
    case "person_not_found":
    case "group_not_found":
      return empty(404);
    case "invalid_input":
      return empty(400);
  }
}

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

function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  const match = /^Bearer (\S+)$/i.exec(raw);
  return match?.[1];
}

function summaryOf(group: GroupRecord): GroupSummary {
  return {
    id: group.id,
    name: group.name,
    description: group.description,
    kind: group.kind,
    status: group.status,
    category: group.category,
    colour: group.colour,
    meetingDay: group.meetingDay,
    meetingTime: group.meetingTime,
    createdAt: group.createdAt.toISOString(),
    updatedAt: group.updatedAt.toISOString(),
  };
}

export function groupsRoutes(deps: GroupsDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function sessionUser(request: Request): Promise<{ userId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, {
        accessToken: token,
        now: deps.now(),
      }),
    );
    if (session === null) {
      return empty(401);
    }
    return { userId: session.userId };
  }

  // The view of children for a caller is "admin" only for a Community Admin, read from the caller's
  // role in this community (isCommunityAdmin) and never from the body or from
  // people.restricted.read (ADR 0017). Everyone else is "presence": a child is not listed,
  // counted or found. Each handler below asks isCommunityAdmin itself (pin 42).

  type Handled<T> = {
    tx: AppTransaction;
    body: T;
    userId: string;
  };

  // One route: host, body, session, community, then the entitlement (groups.basic), then billing,
  // then the permissions inside the community's transaction. The entitlement is checked before any
  // permission lookup, so a community without it gets the same empty 403 whoever asks and no
  // permission is read. A GroupsError thrown by the handler leaves the transaction (nothing is
  // written) and answers by its code.
  async function guarded<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    permissions: readonly string[],
    run: (handled: Handled<T>) => Promise<Response>,
  ): Promise<Response> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return finish(request, empty(404));
    }
    const body = await parse(request, schema);
    if (body === undefined) {
      return finish(request, empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }

    const found = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql, body.communitySlug),
    );
    if (found === null) {
      return finish(request, noStore(empty(403)));
    }
    const scope: Scope = { orgId: found.organisationId, communityId: found.id };

    const blockedEntitlement = await guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      GROUPS_BASIC_ENTITLEMENT,
    );
    if (blockedEntitlement !== null) {
      return finish(request, noStore(blockedEntitlement));
    }
    const blockedBilling = await guardWrite(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      actor.userId,
      context,
    );
    if (blockedBilling !== null) {
      return finish(request, noStore(blockedBilling));
    }

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          for (const permission of permissions) {
            const allowed = await holdsPermission(tx, actor.userId, permission);
            if (!allowed) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: DENIED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, noStore(empty(403)));
            }
          }
          return run({ tx, body, userId: actor.userId });
        }),
      );
    } catch (error) {
      if (error instanceof GroupsError) {
        return finish(request, noStore(statusForGroups(error)));
      }
      throw error;
    }
  }

  const crypto = () => ({ kms: deps.kms, keyArn: deps.keyArn });

  function list(request: Request, context: RouteContext): Promise<Response> {
    return guarded(request, context, listGroupsBody, [VIEW], async ({ tx, body, userId }) => {
      const isAdmin = await isCommunityAdmin(tx, userId);
      const result = await listGroupsPage(tx, deps.kms, deps.keyArn, {
        ...(body.search !== undefined ? { search: body.search } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.page !== undefined ? { page: body.page } : {}),
        actorUserId: userId,
        childView: isAdmin ? "admin" : "presence",
      });
      const answer: ListGroupsResponse = {
        items: result.items.map((item) => ({
          ...summaryOf(item),
          memberCount: item.memberCount,
          leaders: item.leaders,
        })),
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
        counts: result.counts,
        categories: result.categories,
      };
      return finish(request, noStore(Response.json(answer)));
    });
  }

  function read(request: Request, context: RouteContext): Promise<Response> {
    return guarded(request, context, readGroupBody, [VIEW], async ({ tx, body, userId }) => {
      const isAdmin = await isCommunityAdmin(tx, userId);
      const detail = await readGroupDetail(tx, deps.kms, deps.keyArn, {
        groupId: body.groupId,
        actorUserId: userId,
        childView: isAdmin ? "admin" : "presence",
      });
      const leaders = detail.members.flatMap((member) =>
        member.kind === "adult" && member.role === "leader"
          ? [
              {
                personId: member.personId,
                givenName: member.givenName,
                familyName: member.familyName,
              },
            ]
          : [],
      );
      const group: GroupDetail = {
        ...summaryOf(detail.group),
        memberCount: detail.members.length,
        leaders,
        location: detail.group.location,
      };
      const answer: ReadGroupResponse = { group };
      return finish(request, noStore(Response.json(answer)));
    });
  }

  function membersList(request: Request, context: RouteContext): Promise<Response> {
    return guarded(request, context, listGroupMembersBody, [VIEW], async ({ tx, body, userId }) => {
      const isAdmin = await isCommunityAdmin(tx, userId);
      const detail = await readGroupDetail(tx, deps.kms, deps.keyArn, {
        groupId: body.groupId,
        actorUserId: userId,
        childView: isAdmin ? "admin" : "presence",
      });
      const members = detail.members.map((member): GroupMember => {
        if (member.kind === "child") {
          return { kind: "child", personId: member.personId, label: member.label };
        }
        return {
          kind: "adult",
          personId: member.personId,
          givenName: member.givenName,
          familyName: member.familyName,
          email: member.email,
          phone: member.phone,
          role: member.role,
          addedAt: member.addedAt.toISOString(),
        };
      });
      const answer: ListGroupMembersResponse = { members };
      return finish(request, noStore(Response.json(answer)));
    });
  }

  function create(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      createGroupBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const now = deps.now();
        const created = await createGroup(
          tx,
          {
            name: body.name,
            kind: body.kind,
            ...(body.description !== undefined ? { description: body.description } : {}),
            ...(body.category !== undefined ? { category: body.category } : {}),
            ...(body.colour !== undefined ? { colour: body.colour } : {}),
            ...(body.location !== undefined ? { location: body.location } : {}),
            ...(body.meetingDay !== undefined ? { meetingDay: body.meetingDay } : {}),
            ...(body.meetingTime !== undefined ? { meetingTime: body.meetingTime } : {}),
            now,
            actorUserId: userId,
          },
          crypto(),
        );
        // The members go in through the batch, in the same transaction, so each adult gets a
        // group_added activity row and one bad id (a child, a hidden or foreign contact) fails the
        // create and writes nothing.
        // Group create takes adults only, whatever the caller: a child's id is refused as a person
        // who does not exist, even for a Community Admin (pin 49).
        if (body.memberIds !== undefined) {
          await addMembers(tx, {
            groupId: created.id,
            personIds: body.memberIds,
            now,
            actorUserId: userId,
            childView: "presence",
          });
        }
        const answer: GroupWriteResponse = { group: summaryOf(created) };
        return finish(request, noStore(Response.json(answer, { status: 201 })));
      },
    );
  }

  function update(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      updateGroupBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const changes: UpdateGroupInput = {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.kind !== undefined ? { kind: body.kind } : {}),
          ...(body.category !== undefined ? { category: body.category } : {}),
          ...(body.colour !== undefined ? { colour: body.colour } : {}),
          ...(body.location !== undefined ? { location: body.location } : {}),
          ...(body.meetingDay !== undefined ? { meetingDay: body.meetingDay } : {}),
          ...(body.meetingTime !== undefined ? { meetingTime: body.meetingTime } : {}),
          expectedUpdatedAt: new Date(body.updatedAt),
          now: deps.now(),
          actorUserId: userId,
        };
        const updated = await updateGroup(tx, body.groupId, changes, crypto());
        const answer: GroupWriteResponse = { group: summaryOf(updated) };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  function archive(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      archiveGroupBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const archived = await archiveGroup(tx, body.groupId, {
          now: deps.now(),
          actorUserId: userId,
        });
        const answer: GroupWriteResponse = { group: summaryOf(archived) };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  function restore(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      restoreGroupBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const restored = await restoreGroup(tx, body.groupId, {
          now: deps.now(),
          actorUserId: userId,
        });
        const answer: GroupWriteResponse = { group: summaryOf(restored) };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  // A child's id is added only for a Community Admin. For anyone else the whole batch answers as it
  // does for a person who does not exist, so the answer never says who is a child (pin 46).
  function membersAdd(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      addGroupMembersBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const isAdmin = await isCommunityAdmin(tx, userId);
        const added = await addMembers(tx, {
          groupId: body.groupId,
          personIds: body.personIds,
          now: deps.now(),
          actorUserId: userId,
          childView: isAdmin ? "admin" : "presence",
        });
        const answer: AddGroupMembersResponse = {
          personIds: added.map((member) => member.personId),
        };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  // A child's removal is a Community Admin's; anyone else gets the 404 of a person who does not
  // exist. A person who is no member is the same 404, so the answer never says who is a child.
  function membersRemove(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      removeGroupMemberBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        const isAdmin = await isCommunityAdmin(tx, userId);
        const removed = await removeMember(tx, {
          groupId: body.groupId,
          personId: body.personId,
          now: deps.now(),
          actorUserId: userId,
          childView: isAdmin ? "admin" : "presence",
        });
        if (!removed) {
          return finish(request, noStore(empty(404)));
        }
        const answer: RemoveGroupMemberResponse = { removed: true };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  // A child's role is never changed, by anyone: the module answers it as a missing person under
  // both views.
  function membersRole(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      setGroupMemberRoleBody,
      [GROUPS_MANAGE, VIEW],
      async ({ tx, body, userId }) => {
        await setMemberRole(tx, {
          groupId: body.groupId,
          personId: body.personId,
          role: body.role,
          now: deps.now(),
          actorUserId: userId,
          childView: "presence",
        });
        const answer: SetGroupMemberRoleResponse = { role: body.role };
        return finish(request, noStore(Response.json(answer)));
      },
    );
  }

  function exportMembers(request: Request, context: RouteContext): Promise<Response> {
    return guarded(
      request,
      context,
      exportGroupBody,
      [GROUPS_EXPORT, VIEW],
      async ({ tx, body, userId }) => {
        const isAdmin = await isCommunityAdmin(tx, userId);
        const csv = await exportRosterCsv(tx, deps.kms, deps.keyArn, {
          groupId: body.groupId,
          childView: isAdmin ? "admin" : "presence",
          actorUserId: userId,
        });
        return finish(
          request,
          noStore(
            new Response(csv, {
              status: 200,
              headers: {
                "content-type": "text/csv; charset=utf-8",
                "content-disposition": `attachment; filename="${GROUP_EXPORT_FILE_NAME}"`,
              },
            }),
          ),
        );
      },
    );
  }

  return [
    {
      method: "POST",
      pattern: "/v1/groups/list",
      surface: "tenant",
      billing: "read",
      handle: list,
    },
    {
      method: "POST",
      pattern: "/v1/groups/read",
      surface: "tenant",
      billing: "read",
      handle: read,
    },
    {
      method: "POST",
      pattern: "/v1/groups/members/list",
      surface: "tenant",
      billing: "read",
      handle: membersList,
    },
    {
      method: "POST",
      pattern: "/v1/groups/export",
      surface: "tenant",
      billing: "read",
      handle: exportMembers,
    },
    {
      method: "POST",
      pattern: "/v1/groups/create",
      surface: "tenant",
      billing: "write",
      handle: create,
    },
    {
      method: "POST",
      pattern: "/v1/groups/update",
      surface: "tenant",
      billing: "write",
      handle: update,
    },
    {
      method: "POST",
      pattern: "/v1/groups/archive",
      surface: "tenant",
      billing: "write",
      handle: archive,
    },
    {
      method: "POST",
      pattern: "/v1/groups/restore",
      surface: "tenant",
      billing: "write",
      handle: restore,
    },
    {
      method: "POST",
      pattern: "/v1/groups/members/add",
      surface: "tenant",
      billing: "write",
      handle: membersAdd,
    },
    {
      method: "POST",
      pattern: "/v1/groups/members/remove",
      surface: "tenant",
      billing: "write",
      handle: membersRemove,
    },
    {
      method: "POST",
      pattern: "/v1/groups/members/role",
      surface: "tenant",
      billing: "write",
      handle: membersRole,
    },
  ];
}
