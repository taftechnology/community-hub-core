import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  noticesApproveBody,
  noticesCreateBody,
  noticesDeleteBody,
  noticesDuplicateBody,
  noticesExportBody,
  noticesGetBody,
  noticesRecentBody,
  noticesListBody,
  noticesPinBody,
  noticesRejectBody,
  noticesUnpinBody,
  noticesUpdateBody,
  noticesViewBody,
  type NoticeDetail as NoticeDetailJson,
  type NoticeRow,
  type NoticesCreateBody,
  type NoticesDeleteResponse,
  type NoticesListResponse,
  type NoticesRecentResponse,
} from "@community-hub/contracts/notices";
import { deletedItemBody, deletedItemsListBody } from "@community-hub/contracts/deleted-items";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  NoticesError,
  noticesCsv,
  recordNoticeUsage,
  type CreateNoticeInput,
  type NoticeDetail,
  type NoticeListRow,
  type NoticeFilters,
  type NoticesRepository,
} from "@community-hub/engagement";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { authorNames, UNKNOWN_AUTHOR } from "./author-names.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { deletedItemsRefusal, deletedListAnswer } from "./deleted-items.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { AnnouncementRefusal } from "./item-announcer.js";
import {
  announcementRequest,
  itemAnnouncementState,
  listSwitches,
  noticeStanding,
  writtenBy,
} from "./item-announcements.js";
import { storedZone, withZone } from "./community-zone.js";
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

type NoticeSql = Parameters<typeof readSession>[0];

const DENIED = "engagement.permission.denied";
const MANAGE = "notices.manage";
const APPROVE = "notices.approve";
const ENGAGEMENT_ENTITLEMENT: EntitlementKey = "module.engagement";
const BASE = "/v1/engagement/notices";
const EXPORT_FILE_NAME = "notices.csv";

const SAVED = "engagement.notice.saved";
const APPROVED = "engagement.notice.approved";
const REJECTED = "engagement.notice.rejected";
const PINNED = "engagement.notice.pinned";
const UNPINNED = "engagement.notice.unpinned";
const DUPLICATED = "engagement.notice.duplicated";
const DELETED = "engagement.notice.deleted";
const RESTORED = "engagement.notice.restored";
const DELETED_NOW = "engagement.notice.deleted_now";

type Scope = { orgId: string; communityId: string };
type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** Which permission a route needs: one of the two, or either of them (the reads). */
type Need = "manage" | "approve" | "either";

/** What the routes need from a request's database connection. Built per request. */
export type NoticePorts = {
  notices: Pick<
    NoticesRepository,
    | "list"
    | "recent"
    | "listForExport"
    | "get"
    | "view"
    | "create"
    | "update"
    | "approve"
    | "reject"
    | "pin"
    | "unpin"
    | "duplicate"
    | "deleteMany"
    | "listDeleted"
    | "restore"
    | "deleteNow"
  >;
};

export type NoticeRouteDeps = {
  checkout: Checkout<NoticeSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  /** The operator's bulk mail switch, as a read reports it. */
  sendingEnabled: () => boolean;
  /** Whether notifications can be sent now for this community. */
  pushSendingEnabled: (scope: { communityId: string }) => Promise<boolean>;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  ports: (sql: NoticeSql) => NoticePorts;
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

function failure(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toRow(record: NoticeListRow | NoticeDetail, author: string): NoticeRow {
  return {
    id: record.id,
    title: record.title,
    excerpt: record.excerpt,
    category: record.category,
    priority: record.priority,
    status: record.status,
    approvalStatus: record.approval,
    isActive: record.isActive,
    pinned: record.pinnedAt !== null,
    publishDate: record.publishDate,
    expiryDate: record.expiryDate,
    views: record.views,
    author,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toDetail(record: NoticeDetail, author: string): NoticeDetailJson {
  return {
    ...toRow(record, author),
    html: record.html,
    link: record.link,
    approvedAt: iso(record.approvedAt),
    rejectReason: record.rejectReason,
  };
}

/** The fields the form sends, as the repository takes them. Nothing about approval. */
function writeInput(body: NoticesCreateBody): CreateNoticeInput {
  return {
    title: body.title,
    html: body.html,
    ...(body.link === undefined ? {} : { link: body.link }),
    category: body.category,
    priority: body.priority,
    publishDate: body.publishDate,
    ...(body.expiryDate === undefined ? {} : { expiryDate: body.expiryDate }),
    isActive: body.isActive,
    timeZone: body.timeZone,
  };
}

function filtersOf(body: {
  timeZone: string;
  search?: string | undefined;
  category?: NoticeFilters["category"] | undefined;
  status?: NoticeFilters["status"] | undefined;
}): NoticeFilters {
  return {
    timeZone: body.timeZone,
    ...(body.search === undefined ? {} : { search: body.search }),
    ...(body.category === undefined ? {} : { category: body.category }),
    ...(body.status === undefined ? {} : { status: body.status }),
  };
}

export function noticeRoutes(deps: NoticeRouteDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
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
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    // The entitlement comes before the permission: a community without it learns nothing, and no
    // denial row is written for it.
    const blockedEntitlement = await guardEntitlement(guardDeps, scope, ENGAGEMENT_ENTITLEMENT);
    if (blockedEntitlement !== null) {
      return blockedEntitlement;
    }
    // guardWrite acts only on routes marked "write": a read is never blocked by a read-only or
    // suspended community.
    const blockedBilling = await guardWrite(
      guardDeps,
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
    | {
        ok: true;
        body: T;
        userId: string;
        caller: Caller;
        scope: Scope;
        build: (sql: NoticeSql) => NoticePorts;
      }
    | { ok: false; response: Response };

  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
  ): Promise<Prepared<T>> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return { ok: false, response: finish(request, empty(404)) };
    }
    if (!jsonMediaType(request)) {
      return { ok: false, response: finish(request, empty(415)) };
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const actor = await sessionCaller(request, context);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const scope = await communityScope(parsed.data.communitySlug, context, actor);
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return {
      ok: true,
      body: parsed.data,
      userId: actor.userId,
      caller: actor,
      scope,
      build: deps.ports,
    };
  }

  function mapError(request: Request, error: unknown): Response {
    const refused = deletedItemsRefusal(error);
    if (refused !== null) {
      return finish(request, refused);
    }
    if (error instanceof AnnouncementRefusal) {
      return finish(request, failure(409, error.code));
    }
    if (error instanceof NoticesError) {
      switch (error.code) {
        case "invalid_input":
        case "too_many":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "stale":
          return finish(request, failure(409, "stale"));
        case "too_many_rows":
          return finish(request, failure(422, "too_many_rows"));
      }
    }
    return finish(request, empty(500));
  }

  /**
   * Writes one audit event and, when asked, one usage fact. Runs inside the repository's own
   * transaction (its onCommitting hook), so a failure here rolls the change back.
   */
  async function record(
    tx: AppTransaction,
    caller: Caller,
    pattern: string,
    communityId: string,
    action: string,
    targetIds: readonly string[],
    usage: boolean,
  ): Promise<void> {
    await auditWrite(tx, caller, pattern, communityId, {
      action,
      purpose: action,
      targetIds,
    });
    if (usage) {
      await recordNoticeUsage(tx, deps.now());
    }
  }

  async function permitted(tx: AppTransaction, caller: Caller, need: Need): Promise<boolean> {
    switch (need) {
      case "manage":
        return holds(tx, caller, MANAGE);
      case "approve":
        return holds(tx, caller, APPROVE);
      case "either":
        return (await holds(tx, caller, MANAGE)) || (await holds(tx, caller, APPROVE));
    }
  }

  /**
   * The shared shape of every route: guards, the permission check (denials are audited), then the
   * work. `canApprove` is asked of the database for the routes that need it, and never read from
   * a request.
   */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    need: Need,
    wantsCanApprove: boolean,
    work: (input: {
      body: T;
      userId: string;
      caller: Caller;
      scope: Scope;
      sql: NoticeSql;
      ports: NoticePorts;
      canApprove: boolean;
      /** The community's saved time zone, or null before its first save. */
      zone: string | null;
      audit: (
        tx: AppTransaction,
        action: string,
        targetIds: readonly string[],
        usage: boolean,
      ) => Promise<void>;
    }) => Promise<Response>,
  ): Promise<Response> {
    const prep = await prepare(request, context, schema);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, userId, caller, scope, build } = prep;
    try {
      const response = await deps.checkout("app", async (sql) => {
        const decision = await withAppTransaction(sql, scope, async (tx) => {
          const held = await permitted(tx, caller, need);
          if (!held) {
            await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
            return { held: false, canApprove: false };
          }
          const canApprove = wantsCanApprove ? await holds(tx, caller, APPROVE) : false;
          return { held: true, canApprove };
        });
        if (!decision.held) {
          return refusal(caller);
        }
        const zone = await storedZone(sql, scope);
        return work({
          body: withZone(body, zone),
          userId,
          caller,
          scope,
          sql,
          ports: build(sql),
          canApprove: decision.canApprove,
          zone,
          audit: (tx, action, targetIds, usage) =>
            record(tx, caller, context.pattern, scope.communityId, action, targetIds, usage),
        });
      });
      return finish(request, response);
    } catch (error) {
      return mapError(request, error);
    }
  }

  async function authorOf(
    sql: NoticeSql,
    scope: Scope,
    userId: string,
    authorUserId: string,
  ): Promise<string> {
    const names = await withAppTransaction(sql, scope, (tx) =>
      authorNames(tx, deps, userId, [authorUserId]),
    );
    return names.get(authorUserId) ?? UNKNOWN_AUTHOR;
  }

  /** One notice as a route answers it: with its author and its email. */
  async function detailOf(
    sql: NoticeSql,
    scope: Scope,
    caller: Caller,
    record: NoticeDetail,
  ): Promise<Response> {
    const author = await authorOf(sql, scope, caller.userId, record.authorUserId);
    const announcement = await itemAnnouncementState(deps, sql, caller, scope, "notice", (zone) =>
      noticeStanding(record, zone, deps.now()),
    );
    return Response.json({ ...toDetail(record, author), announcement });
  }

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesListBody,
      "either",
      false,
      async ({ body, userId, scope, sql, ports, zone }) => {
        const result = await ports.notices.list(scope, {
          ...filtersOf(body),
          ...(body.page === undefined ? {} : { page: body.page }),
        });
        const names = await withAppTransaction(sql, scope, (tx) =>
          authorNames(
            tx,
            deps,
            userId,
            result.notices.map((row) => row.authorUserId),
          ),
        );
        const switchOf = await listSwitches(sql, scope, "notice", result.notices, (row, saved) =>
          noticeStanding(row, saved, deps.now()),
        );
        const answer: NoticesListResponse = {
          notices: result.notices.map((row) => ({
            ...toRow(row, names.get(row.authorUserId) ?? UNKNOWN_AUTHOR),
            ...switchOf(row),
          })),
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          timeZone: zone,
          stats: result.stats,
        };
        return Response.json(answer);
      },
    );

  /**
   * The Dashboard's read: the three newest live notices, with their excerpts and no body. Either
   * notice permission, as the list takes. It writes nothing.
   */
  const recentNotices = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, noticesRecentBody, "either", false, async ({ scope, ports, zone }) => {
      const rows = await ports.notices.recent(scope, zone ?? "Australia/Sydney");
      const answer: NoticesRecentResponse = {
        notices: rows.map((row) => ({
          id: row.id,
          title: row.title,
          excerpt: row.excerpt,
          createdAt: row.createdAt.toISOString(),
        })),
      };
      return Response.json(answer);
    });

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesGetBody,
      "either",
      false,
      async ({ body, caller, scope, sql, ports }) => {
        const found = await ports.notices.get(scope, { id: body.id, timeZone: body.timeZone });
        return detailOf(sql, scope, caller, found);
      },
    );

  const viewOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesViewBody,
      "either",
      false,
      async ({ body, caller, scope, sql, ports }) => {
        // An operator's look is not a parishioner's view: it counts nothing.
        const input = { id: body.id, timeZone: body.timeZone };
        const found =
          caller.kind === "support"
            ? await ports.notices.get(scope, input)
            : await ports.notices.view(scope, input);
        return detailOf(sql, scope, caller, found);
      },
    );

  const exportAll = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesExportBody,
      "either",
      false,
      async ({ body, userId, scope, sql, ports }) => {
        const rows = await ports.notices.listForExport(scope, filtersOf(body));
        const names = await withAppTransaction(sql, scope, (tx) =>
          authorNames(
            tx,
            deps,
            userId,
            rows.map((row) => row.authorUserId),
          ),
        );
        return new Response(noticesCsv(rows, names), {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="${EXPORT_FILE_NAME}"`,
          },
        });
      },
    );

  const create = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesCreateBody,
      "manage",
      true,
      async ({ body, caller, userId, scope, sql, ports, canApprove, audit }) => {
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "notice" },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const saved = await ports.notices.create(
          scope,
          { ...writeInput(body), announcement },
          { userId, canApprove },
          { onCommitting: (tx, row) => audit(tx, SAVED, [row.id], true) },
        );
        return detailOf(sql, scope, caller, saved);
      },
    );

  const update = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesUpdateBody,
      "manage",
      true,
      async ({ body, caller, userId, scope, sql, ports, canApprove, audit }) => {
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "notice", id: body.id },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const saved = await ports.notices.update(
          scope,
          {
            ...writeInput(body),
            announcement,
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
          },
          { userId, canApprove },
          { onCommitting: (tx, row) => audit(tx, SAVED, [row.id], true) },
        );
        return detailOf(sql, scope, caller, saved);
      },
    );

  const duplicate = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesDuplicateBody,
      "manage",
      true,
      async ({ body, caller, userId, scope, sql, ports, canApprove, audit }) => {
        const copy = await ports.notices.duplicate(
          scope,
          { id: body.id, timeZone: body.timeZone, announcement: writtenBy(caller) },
          { userId, canApprove },
          { onCommitting: (tx, row) => audit(tx, DUPLICATED, [row.id], true) },
        );
        return detailOf(sql, scope, caller, copy);
      },
    );

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesDeleteBody,
      "manage",
      false,
      async ({ body, userId, caller, scope, ports, audit }) => {
        const deleted = await ports.notices.deleteMany(
          scope,
          body.ids,
          { onCommitting: (tx, ids) => audit(tx, DELETED, ids, false) },
          { actorUserId: userId, announcement: writtenBy(caller) },
        );
        const answer: NoticesDeleteResponse = { deleted };
        return Response.json(answer);
      },
    );

  const deletedList = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      deletedItemsListBody,
      "manage",
      false,
      async ({ body, userId, scope, sql, ports }) => {
        const page = await ports.notices.listDeleted(scope, {
          cursor: body.cursor,
          limit: body.limit,
        });
        return deletedListAnswer(deps, sql, scope, userId, page);
      },
    );

  const restore = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      deletedItemBody,
      "manage",
      false,
      async ({ body, scope, ports, audit }) => {
        await ports.notices.restore(scope, body.id, {
          onCommitting: (tx, id) => audit(tx, RESTORED, [id], false),
        });
        return empty(204);
      },
    );

  const deleteNow = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      deletedItemBody,
      "manage",
      false,
      async ({ body, scope, ports, audit }) => {
        await ports.notices.deleteNow(scope, body.id, {
          onCommitting: (tx, id) => audit(tx, DELETED_NOW, [id], false),
        });
        return empty(204);
      },
    );

  const approve = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesApproveBody,
      "approve",
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "notice", id: body.id },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const approved = await ports.notices.approve(
          scope,
          {
            announcement,
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
            timeZone: body.timeZone,
          },
          { userId },
          { onCommitting: (tx, row) => audit(tx, APPROVED, [row.id], false) },
        );
        return detailOf(sql, scope, caller, approved);
      },
    );

  const reject = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesRejectBody,
      "approve",
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const rejected = await ports.notices.reject(
          scope,
          {
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
            timeZone: body.timeZone,
            ...(body.reason === undefined ? {} : { reason: body.reason }),
            announcement: writtenBy(caller),
          },
          { userId },
          { onCommitting: (tx, row) => audit(tx, REJECTED, [row.id], false) },
        );
        return detailOf(sql, scope, caller, rejected);
      },
    );

  const pin = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesPinBody,
      "approve",
      false,
      async ({ body, caller, scope, sql, ports, audit }) => {
        const pinned = await ports.notices.pin(
          scope,
          { id: body.id, timeZone: body.timeZone },
          { onCommitting: (tx, row) => audit(tx, PINNED, [row.id], false) },
        );
        return detailOf(sql, scope, caller, pinned);
      },
    );

  const unpin = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      noticesUnpinBody,
      "approve",
      false,
      async ({ body, caller, scope, sql, ports, audit }) => {
        const unpinned = await ports.notices.unpin(
          scope,
          { id: body.id, timeZone: body.timeZone },
          { onCommitting: (tx, row) => audit(tx, UNPINNED, [row.id], false) },
        );
        return detailOf(sql, scope, caller, unpinned);
      },
    );

  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: "read", handle: list },
    {
      method: "POST",
      pattern: `${BASE}/recent`,
      surface: "tenant",
      billing: "read",
      handle: recentNotices,
    },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    // `view` is marked read, as Bulletins marks its own: it changes only the staff-only counter
    // and no notice content, so it still answers, and counts, in a read-only or suspended
    // community (spec, Billing).
    {
      method: "POST",
      pattern: `${BASE}/view`,
      surface: "tenant",
      billing: "read",
      handle: viewOne,
    },
    {
      method: "POST",
      pattern: `${BASE}/export`,
      surface: "tenant",
      billing: "read",
      handle: exportAll,
    },
    {
      method: "POST",
      pattern: `${BASE}/create`,
      surface: "tenant",
      billing: "write",
      largeBody: "notice",
      handle: create,
    },
    {
      method: "POST",
      pattern: `${BASE}/update`,
      surface: "tenant",
      billing: "write",
      largeBody: "notice",
      handle: update,
    },
    {
      method: "POST",
      pattern: `${BASE}/duplicate`,
      surface: "tenant",
      billing: "write",
      handle: duplicate,
    },
    {
      method: "POST",
      pattern: `${BASE}/delete`,
      surface: "tenant",
      billing: "write",
      handle: remove,
    },
    {
      method: "POST",
      pattern: `${BASE}/deleted/list`,
      surface: "tenant",
      billing: "read",
      handle: deletedList,
    },
    {
      method: "POST",
      pattern: `${BASE}/restore`,
      surface: "tenant",
      billing: "write",
      handle: restore,
    },
    {
      method: "POST",
      pattern: `${BASE}/delete-now`,
      surface: "tenant",
      billing: "write",
      handle: deleteNow,
    },
    {
      method: "POST",
      pattern: `${BASE}/approve`,
      surface: "tenant",
      billing: "write",
      handle: approve,
    },
    {
      method: "POST",
      pattern: `${BASE}/reject`,
      surface: "tenant",
      billing: "write",
      handle: reject,
    },
    { method: "POST", pattern: `${BASE}/pin`, surface: "tenant", billing: "write", handle: pin },
    {
      method: "POST",
      pattern: `${BASE}/unpin`,
      surface: "tenant",
      billing: "write",
      handle: unpin,
    },
  ];
}
