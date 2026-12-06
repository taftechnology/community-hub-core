import { holdsPermission } from "@community-hub/access";
import {
  bulletinsDeleteBody,
  bulletinsDownloadBody,
  bulletinsDuplicateBody,
  bulletinsGetBody,
  bulletinsListBody,
  bulletinsOpenBody,
  bulletinsSaveBody,
  bulletinsSetStatusBody,
  bulletinsViewBody,
  type BulletinDetail,
  type BulletinRow,
  type BulletinsDeleteResponse,
  type BulletinsListResponse,
  type BulletinsUrlResponse,
} from "@community-hub/contracts/bulletins";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  BulletinsError,
  recordBulletinUsage,
  type BulletinRecord,
  type BulletinsRepository,
} from "@community-hub/engagement";
import type { FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { readLinkedContacts } from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";

type BulletinSql = Parameters<typeof readSession>[0];

const DENIED = "engagement.permission.denied";
const MANAGE = "bulletins.manage";
const ENGAGEMENT_ENTITLEMENT = "module.engagement";
const BASE = "/v1/engagement/bulletins";
const UNKNOWN_AUTHOR = "Unknown";

const SAVED = "engagement.bulletin.saved";
const STATUS_CHANGED = "engagement.bulletin.status_changed";
const DUPLICATED = "engagement.bulletin.duplicated";
const DELETED = "engagement.bulletin.deleted";

type Scope = { orgId: string; communityId: string };
type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** What the routes need from a request's database connection. Built per request. */
export type BulletinPorts = {
  bulletins: Pick<
    BulletinsRepository,
    | "list"
    | "get"
    | "view"
    | "open"
    | "download"
    | "save"
    | "setStatus"
    | "duplicate"
    | "deleteMany"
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

function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  return /^Bearer (\S+)$/i.exec(raw)?.[1];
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

/**
 * The name the Users & Roles list shows for each user: the name of the contact their user link
 * names, for an adult only. A user with no link, a link to a minor or to a person who cannot be
 * shown is "Unknown".
 */
async function authorNames(
  tx: AppTransaction,
  deps: Pick<BulletinRouteDeps, "kms" | "keyArn">,
  actorUserId: string,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  const names = new Map<string, string>();
  if (ids.length === 0) {
    return names;
  }
  const links = await tx<{ user_id: string; person_id: string }[]>`
    select user_id::text as user_id, person_id::text as person_id
    from app.user_links
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and user_id = any(${ids}::uuid[])
  `;
  if (links.length === 0) {
    return names;
  }
  const contacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
    personIds: [...new Set(links.map((link) => link.person_id))],
    includePhone: false,
    actorUserId,
    childView: "presence",
  });
  for (const link of links) {
    const contact = contacts.get(link.person_id);
    if (contact !== undefined && !contact.minor) {
      names.set(link.user_id, `${contact.given} ${contact.family}`.trim());
    }
  }
  return names;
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

  async function sessionUser(request: Request): Promise<{ userId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
    );
    if (session === null) {
      return empty(401);
    }
    return { userId: session.userId };
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    userId: string,
  ): Promise<Scope | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    const blockedEntitlement = await guardEntitlement(guardDeps, scope, ENGAGEMENT_ENTITLEMENT);
    if (blockedEntitlement !== null) {
      return blockedEntitlement;
    }
    // guardWrite acts only on routes marked "write". Reads, and the housekeeping a list runs,
    // are not user writes and are never blocked by a read-only community.
    const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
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
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const scope = await communityScope(parsed.data.communitySlug, context, actor.userId);
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return { ok: true, body: parsed.data, userId: actor.userId, scope, build };
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof BulletinsError) {
      switch (error.code) {
        case "invalid_input":
        case "too_many":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "file_invalid":
          return finish(request, failure(422, "file_invalid"));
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
    userId: string,
    action: string,
    targetIds: readonly string[],
    usage: boolean,
  ): Promise<void> {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: userId,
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
      scope: Scope;
      sql: BulletinSql;
      ports: BulletinPorts;
    }) => Promise<Response>,
  ): Promise<Response> {
    const prep = await prepare(request, context, schema);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, userId, scope, build } = prep;
    try {
      const response = await deps.checkout("app", async (sql) => {
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          const held = await holdsPermission(tx, userId, MANAGE);
          if (!held) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: DENIED,
              purpose: DENIED,
              targetIds: [scope.orgId, scope.communityId],
            });
          }
          return held;
        });
        if (!allowed) {
          return empty(403);
        }
        return work({ body, userId, scope, sql, ports: build(sql) });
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

  /** Each step is best effort, in its own transaction. A failure logs its class and nothing else. */
  async function housekeeping(ports: BulletinPorts, scope: Scope): Promise<void> {
    const steps: [HousekeepingStep, () => Promise<unknown>][] = [
      ["drain", () => ports.files.drainRemovals(scope)],
      ["sweep", () => ports.files.sweepStale(scope)],
      ["promote", () => ports.bulletins.promoteDue(scope)],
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
      const body: BulletinsListResponse = {
        bulletins: result.bulletins.map((row) =>
          toRow(row, names.get(row.authorUserId) ?? UNKNOWN_AUTHOR),
        ),
        stats: result.stats,
        pendingRemovals: result.pendingRemovals,
      };
      return Response.json(body);
    });

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsGetBody, async ({ body, userId, scope, sql, ports }) => {
      const found = await ports.bulletins.get(scope, body.id);
      const author = await authorOf(sql, scope, userId, found.authorUserId);
      return Response.json(toDetail(found, author));
    });

  const viewOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsViewBody, async ({ body, userId, scope, sql, ports }) => {
      const found = await ports.bulletins.view(scope, body.id);
      const author = await authorOf(sql, scope, userId, found.authorUserId);
      return Response.json(toDetail(found, author));
    });

  const openOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsOpenBody, async ({ body, scope, ports }) => {
      const url = await ports.bulletins.open(scope, body.id);
      const response: BulletinsUrlResponse = { url };
      return Response.json(response);
    });

  const downloadOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsDownloadBody, async ({ body, scope, ports }) => {
      const url = await ports.bulletins.download(scope, body.id);
      const response: BulletinsUrlResponse = { url };
      return Response.json(response);
    });

  const save = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsSaveBody, async ({ body, userId, scope, sql, ports }) => {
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
        },
        { onCommitting: (tx, row) => record(tx, userId, SAVED, [row.id], true) },
      );
      const author = await authorOf(sql, scope, userId, saved.authorUserId);
      return Response.json(toDetail(saved, author));
    });

  const setStatus = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsSetStatusBody,
      async ({ body, userId, scope, sql, ports }) => {
        const changed = await ports.bulletins.setStatus(
          scope,
          { id: body.id, status: body.status, timeZone: body.timeZone },
          { onCommitting: (tx, row) => record(tx, userId, STATUS_CHANGED, [row.id], false) },
        );
        const author = await authorOf(sql, scope, userId, changed.authorUserId);
        return Response.json(toDetail(changed, author));
      },
    );

  const duplicate = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      bulletinsDuplicateBody,
      async ({ body, userId, scope, sql, ports }) => {
        const copy = await ports.bulletins.duplicate(
          scope,
          { id: body.id, actorUserId: userId },
          { onCommitting: (tx, row) => record(tx, userId, DUPLICATED, [row.id], true) },
        );
        const author = await authorOf(sql, scope, userId, copy.authorUserId);
        return Response.json(toDetail(copy, author));
      },
    );

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, bulletinsDeleteBody, async ({ body, userId, scope, ports }) => {
      const deleted = await ports.bulletins.deleteMany(scope, body.ids, {
        onCommitting: (tx, ids) => record(tx, userId, DELETED, ids, false),
      });
      const response: BulletinsDeleteResponse = { deleted };
      return Response.json(response);
    });

  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: "read", handle: list },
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
  ];
}
