import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  bulletinsDeleteBody,
  bulletinsDownloadBody,
  bulletinsDuplicateBody,
  bulletinsGetBody,
  bulletinsListBody,
  bulletinsOpenBody,
  bulletinsRecentBody,
  bulletinsSaveBody,
  bulletinsSetStatusBody,
  bulletinsViewBody,
  type BulletinsRecentResponse,
  type BulletinDetail,
  type BulletinRow,
  type BulletinsDeleteResponse,
  type BulletinsListResponse,
  type BulletinsUrlResponse,
} from "@community-hub/contracts/bulletins";
import { deletedItemBody, deletedItemsListBody } from "@community-hub/contracts/deleted-items";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  BulletinsError,
  recordBulletinUsage,
  type BulletinRecord,
  type BulletinsRepository,
} from "@community-hub/engagement";
import type { FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { authorNames, UNKNOWN_AUTHOR } from "./author-names.js";
import { canWrite, guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { deletedItemsRefusal, deletedListAnswer } from "./deleted-items.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { AnnouncementRefusal } from "./item-announcer.js";
import {
  announcementRequest,
  bulletinStanding,
  itemAnnouncementState,
  listSwitches,
  writtenBy,
} from "./item-announcements.js";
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

type BulletinSql = Parameters<typeof readSession>[0];

const DENIED = "engagement.permission.denied";
const MANAGE = "bulletins.manage";
const ENGAGEMENT_ENTITLEMENT: EntitlementKey = "module.engagement";
const BASE = "/v1/engagement/bulletins";

const SAVED = "engagement.bulletin.saved";
const STATUS_CHANGED = "engagement.bulletin.status_changed";
const DUPLICATED = "engagement.bulletin.duplicated";
const DELETED = "engagement.bulletin.deleted";
const RESTORED = "engagement.bulletin.restored";
const DELETED_NOW = "engagement.bulletin.deleted_now";

type Scope = { orgId: string; communityId: string };
type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** What the routes need from a request's database connection. Built per request. */
export type BulletinPorts = {
  bulletins: Pick<
    BulletinsRepository,
    | "list"
    | "recent"
    | "get"
    | "view"
    | "open"
    | "download"
    | "save"
    | "setStatus"
    | "duplicate"
    | "deleteMany"
    | "listDeleted"
    | "restore"
    | "deleteNow"
    | "promoteDue"
  >;
  files: Pick<FilesService, "drainRemovals" | "sweepStale">;
};

export type HousekeepingStep = "drain" | "sweep" | "promote";

export type BulletinRouteDeps = {
  checkout: Checkout<BulletinSql>;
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
  /** A failed housekeeping step: the step and the error class only. */
  housekeepingLog: (fields: { step: HousekeepingStep; errorClass: string }) => void;
  /** Unset when the files variables are unset: the routes then answer 503. */
  ports?: ((sql: BulletinSql) => BulletinPorts) | undefined;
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

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toRow(record: BulletinRecord, author: string): BulletinRow {
  return {
    id: record.id,
    title: record.title,
    kind: record.kind,
    status: record.status,
    publishDate: record.publishDate,
    publishAt: iso(record.publishAt),
    publishedAt: iso(record.publishedAt),
    views: record.views,
    downloads: record.downloads,
    author,
    createdAt: record.createdAt.toISOString(),
  };
}

function toDetail(record: BulletinRecord, author: string): BulletinDetail {
  return { ...toRow(record, author), html: record.bodyHtml, fileId: record.fileId };
}

export function bulletinRoutes(deps: BulletinRouteDeps): GateRoute[] {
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
    const blockedEntitlement = await guardEntitlement(guardDeps, scope, ENGAGEMENT_ENTITLEMENT);
    if (blockedEntitlement !== null) {
      return blockedEntitlement;
    }
    // guardWrite acts only on routes marked "write". Reads, and the housekeeping a list runs,
    // are not user writes and are never blocked by a read-only community.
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
        build: (sql: BulletinSql) => BulletinPorts;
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
    const build = deps.ports;
    if (build === undefined) {
      return { ok: false, response: finish(request, failure(503, "files_unavailable")) };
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
    return { ok: true, body: parsed.data, userId: actor.userId, caller: actor, scope, build };
  }

  function mapError(request: Request, error: unknown): Response {
    const refused = deletedItemsRefusal(error);
    if (refused !== null) {
      return finish(request, refused);
    }
    if (error instanceof AnnouncementRefusal) {
      return finish(request, failure(409, error.code));
    }
    if (error instanceof BulletinsError) {
      switch (error.code) {
        case "invalid_input":
        case "too_many":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "file_invalid":
          return finish(request, failure(422, "file_invalid"));
        case "conflict":
          return finish(request, failure(409, "conflict"));
        case "file_in_use":
          return finish(request, failure(409, "file_in_use"));
        case "public_copy_failed":
          return finish(request, failure(502, "public_copy_failed"));
        case "store_failed":
          return finish(request, failure(502, "files_failed"));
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
      await recordBulletinUsage(tx, deps.now());
    }
  }

  /**
   * The shared shape of every route: guards, the permission check (denials are audited), then the
   * work. The work gets the ports built on one checked-out connection.
   */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    work: (input: {
      body: T;
      userId: string;
      caller: Caller;
      scope: Scope;
      sql: BulletinSql;
      ports: BulletinPorts;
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
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          const held = await holds(tx, caller, MANAGE);
          if (!held) {
            await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
          }
          return held;
        });
        if (!allowed) {
          return refusal(caller);
        }
        return work({
          body,
          userId,
          caller,
          scope,
          sql,
          ports: build(sql),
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
    sql: BulletinSql,
    scope: Scope,
    userId: string,
    authorUserId: string,
  ): Promise<string> {
    const names = await withAppTransaction(sql, scope, (tx) =>
      authorNames(tx, deps, userId, [authorUserId]),
    );
    return names.get(authorUserId) ?? UNKNOWN_AUTHOR;
  }

  /** One bulletin as a route answers it: with its author and its email. */
  async function detailOf(
    sql: BulletinSql,
    scope: Scope,
    caller: Caller,
    record: BulletinRecord,
  ): Promise<Response> {
    const author = await authorOf(sql, scope, caller.userId, record.authorUserId);
    const announcement = await itemAnnouncementState(deps, sql, caller, scope, "bulletin", () =>
      bulletinStanding(record),
    );
    return Response.json({ ...toDetail(record, author), announcement });
  }

  /** Each step is best effort, in its own transaction. A failure logs its class and nothing else. */
  async function housekeeping(ports: BulletinPorts, scope: Scope): Promise<void> {
    const steps: [HousekeepingStep, () => Promise<unknown>][] = [
      ["drain", () => ports.files.drainRemovals(scope)],
      ["sweep", () => ports.files.sweepStale(scope)],
      [
        "promote",
        // Due bulletins of a suspended or read-only community wait, so their email isn't lost.
        // Nesting this checkout can't deadlock: a checkout hands over the pool and holds no
        // connection, and no transaction is open here.
        async () => {
          if (await canWrite({ checkout: deps.checkout, now: deps.now }, scope)) {
            await ports.bulletins.promoteDue(scope);
          }
        },
      ],
    ];
    for (const [step, run] of steps) {
      try {
        await run();
      } catch (error) {
        try {
          deps.housekeepingLog({ step, errorClass: errorClass(error) });
        } catch {
          // Logging never breaks a read.
        }
      }
    }
  }

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsListBody, async ({ userId, scope, sql, ports }) => {
      await housekeeping(ports, scope);
      const result = await ports.bulletins.list(scope);
      const names = await withAppTransaction(sql, scope, (tx) =>
        authorNames(
          tx,
          deps,
          userId,
          result.bulletins.map((row) => row.authorUserId),
        ),
      );
      const switchOf = await listSwitches(
        sql,
        scope,
        "bulletin",
        result.bulletins,
        bulletinStanding,
      );
      const body: BulletinsListResponse = {
        bulletins: result.bulletins.map((row) => ({
          ...toRow(row, names.get(row.authorUserId) ?? UNKNOWN_AUTHOR),
          ...switchOf(row),
        })),
        stats: result.stats,
        pendingRemovals: result.pendingRemovals,
      };
      return Response.json(body);
    });

  /**
   * The Dashboard's read. It runs no housekeeping: a read that publishes or removes anything would
   * change what the Bulletins screen shows on its next load.
   */
  const recent = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsRecentBody, async ({ userId, scope, sql, ports }) => {
      const rows = await ports.bulletins.recent(scope);
      const names = await withAppTransaction(sql, scope, (tx) =>
        authorNames(
          tx,
          deps,
          userId,
          rows.map((row) => row.authorUserId),
        ),
      );
      const body: BulletinsRecentResponse = {
        bulletins: rows.map((row) => ({
          id: row.id,
          title: row.title,
          publishDate: row.publishDate,
          views: row.views,
          author: names.get(row.authorUserId) ?? UNKNOWN_AUTHOR,
        })),
      };
      return Response.json(body);
    });

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsGetBody, async ({ body, caller, scope, sql, ports }) =>
      detailOf(sql, scope, caller, await ports.bulletins.get(scope, body.id)),
    );

  const viewOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsViewBody, async ({ body, caller, scope, sql, ports }) => {
      // An operator's look is not a parishioner's view: it counts nothing.
      const found =
        caller.kind === "support"
          ? await ports.bulletins.get(scope, body.id)
          : await ports.bulletins.view(scope, body.id);
      return detailOf(sql, scope, caller, found);
    });

  const openOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsOpenBody, async ({ body, scope, ports }) => {
      const url = await ports.bulletins.open(scope, body.id);
      const response: BulletinsUrlResponse = { url };
      return Response.json(response);
    });

  const downloadOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsDownloadBody, async ({ body, caller, scope, ports }) => {
      const url = await ports.bulletins.download(scope, body.id, {
        count: caller.kind !== "support",
      });
      const response: BulletinsUrlResponse = { url };
      return Response.json(response);
    });

  const save = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsSaveBody,
      async ({ body, userId, caller, scope, sql, ports, audit }) => {
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "bulletin", id: body.id },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const saved = await ports.bulletins.save(
          scope,
          {
            ...(body.id === undefined ? {} : { id: body.id }),
            title: body.title,
            kind: body.kind,
            ...(body.html === undefined ? {} : { html: body.html }),
            ...(body.fileId === undefined ? {} : { fileId: body.fileId }),
            status: body.status,
            publishAt: body.publishAt === undefined ? null : new Date(body.publishAt),
            publishDate: body.publishDate ?? null,
            timeZone: body.timeZone,
            actorUserId: userId,
            announcement,
          },
          { onCommitting: (tx, row) => audit(tx, SAVED, [row.id], true) },
        );
        return detailOf(sql, scope, caller, saved);
      },
    );

  const setStatus = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsSetStatusBody,
      async ({ body, userId, caller, scope, sql, ports, audit }) => {
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "bulletin", id: body.id },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const changed = await ports.bulletins.setStatus(
          scope,
          {
            id: body.id,
            status: body.status,
            timeZone: body.timeZone,
            actorUserId: userId,
            announcement,
          },
          { onCommitting: (tx, row) => audit(tx, STATUS_CHANGED, [row.id], false) },
        );
        return detailOf(sql, scope, caller, changed);
      },
    );

  const duplicate = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsDuplicateBody,
      async ({ body, userId, caller, scope, sql, ports, audit }) => {
        const copy = await ports.bulletins.duplicate(
          scope,
          { id: body.id, actorUserId: userId, announcement: writtenBy(caller) },
          { onCommitting: (tx, row) => audit(tx, DUPLICATED, [row.id], true) },
        );
        return detailOf(sql, scope, caller, copy);
      },
    );

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsDeleteBody,
      async ({ body, userId, caller, scope, ports, audit }) => {
        const deleted = await ports.bulletins.deleteMany(
          scope,
          body.ids,
          { onCommitting: (tx, ids) => audit(tx, DELETED, ids, false) },
          { actorUserId: userId, announcement: writtenBy(caller) },
        );
        const response: BulletinsDeleteResponse = { deleted };
        return Response.json(response);
      },
    );

  const deletedList = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, deletedItemsListBody, async ({ body, userId, scope, sql, ports }) => {
      const page = await ports.bulletins.listDeleted(scope, {
        cursor: body.cursor,
        limit: body.limit,
      });
      return deletedListAnswer(deps, sql, scope, userId, page);
    });

  const restore = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, deletedItemBody, async ({ body, scope, ports, audit }) => {
      await ports.bulletins.restore(scope, body.id, {
        onCommitting: (tx, id) => audit(tx, RESTORED, [id], false),
      });
      return empty(204);
    });

  const deleteNow = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, deletedItemBody, async ({ body, scope, ports, audit }) => {
      await ports.bulletins.deleteNow(scope, body.id, {
        onCommitting: (tx, id) => audit(tx, DELETED_NOW, [id], false),
      });
      return empty(204);
    });

  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: "read", handle: list },
    {
      method: "POST",
      pattern: `${BASE}/recent`,
      surface: "tenant",
      billing: "read",
      handle: recent,
    },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    {
      method: "POST",
      pattern: `${BASE}/view`,
      surface: "tenant",
      billing: "read",
      handle: viewOne,
    },
    {
      method: "POST",
      pattern: `${BASE}/open`,
      surface: "tenant",
      billing: "read",
      handle: openOne,
    },
    {
      method: "POST",
      pattern: `${BASE}/download`,
      surface: "tenant",
      billing: "read",
      handle: downloadOne,
    },
    {
      method: "POST",
      pattern: `${BASE}/save`,
      surface: "tenant",
      billing: "write",
      largeBody: "bulletin",
      handle: save,
    },
    {
      method: "POST",
      pattern: `${BASE}/set-status`,
      surface: "tenant",
      billing: "write",
      handle: setStatus,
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
  ];
}
