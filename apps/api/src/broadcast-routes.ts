import { holdsPermission } from "@community-hub/access";
import {
  countAudience,
  countBroadcastsStarted,
  createBroadcast,
  deleteBroadcast,
  listBroadcasts,
  readBroadcast,
  BroadcastsError,
  scheduleInZone,
  type BroadcastContext,
  type BroadcastSummary,
} from "@community-hub/communications";
import {
  broadcastsAudienceCountBody,
  broadcastsCreateBody,
  broadcastsDeleteBody,
  broadcastsListBody,
  broadcastsMonthCountBody,
  broadcastsReadBody,
  type BroadcastDetail as BroadcastDetailJson,
  type BroadcastRow,
  type BroadcastsAudienceCountResponse,
  type BroadcastsCreateResponse,
  type BroadcastsDeleteResponse,
  type BroadcastsListResponse,
  type BroadcastsMonthCountResponse,
} from "@community-hub/contracts/broadcasts";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { eventExists, readEventTitlesIn, usableZone } from "@community-hub/engagement";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { audienceMembers } from "./audience-members.js";
import { authorNames, UNKNOWN_AUTHOR } from "./author-names.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";

type BroadcastSql = Parameters<typeof readSession>[0];

const BASE = "/v1/broadcasts";
const PERMISSION = "broadcasts.send";
const EMAIL_ENTITLEMENT: EntitlementKey = "communications.email";
// A message about an event needs the module that holds events, and one to the active members
// needs Membership. Neither needs that module's permission.
const EVENT_ENTITLEMENT: EntitlementKey = "module.engagement";
const MEMBERSHIP_ENTITLEMENT: EntitlementKey = "module.membership";
const DENIED = "communications.permission.denied";
// The zone of a community that has not saved Community Info, as the event routes use.
const DEFAULT_ZONE = "Australia/Sydney";

type Scope = { orgId: string; communityId: string };
type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type BroadcastRouteDeps = {
  checkout: Checkout<BroadcastSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  /** The operator's switch: false queues nothing and sends nothing. */
  enabled: () => boolean;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  return raw === null || raw === "" ? undefined : raw.toLowerCase();
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function bearer(request: Request): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1]?.trim() || undefined;
}

function failure(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/** Names and message text: never kept by a cache. */
function answer<T>(body: T): Response {
  return Response.json(body, { headers: { "cache-control": "private, no-store" } });
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** The titles of the events these messages are for. A deleted event has none. */
function eventTitles(
  tx: AppTransaction,
  scope: Scope,
  records: readonly BroadcastSummary[],
): Promise<Map<string, string>> {
  return readEventTitlesIn(
    tx,
    scope,
    records.flatMap((record) => (record.eventId === null ? [] : [record.eventId])),
  );
}

function toRow(
  record: BroadcastSummary,
  sender: string,
  titles: ReadonlyMap<string, string>,
): BroadcastRow {
  return {
    id: record.id,
    status: record.status,
    // A deleted message is never answered, so its stop reason is not among these.
    stopReason: record.stopReason as BroadcastRow["stopReason"],
    subject: record.subject ?? "",
    sender,
    scheduledAt: record.scheduledAt.toISOString(),
    startedAt: iso(record.startedAt),
    finishedAt: iso(record.finishedAt),
    counts: record.counts,
    audience:
      record.eventId !== null
        ? { audience: "event_rsvps", eventTitle: titles.get(record.eventId) ?? null }
        : { audience: record.audience === "members" ? "members" : "everyone" },
  };
}

export function broadcastRoutes(deps: BroadcastRouteDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function sessionUser(request: Request): Promise<string | null> {
    const token = bearer(request);
    if (token === undefined) {
      return null;
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
    );
    return session === null ? null : session.userId;
  }

  type Work<T> = (input: {
    body: T;
    scope: Scope;
    sql: BroadcastSql;
    ctx: BroadcastContext;
  }) => Promise<Response>;

  /**
   * The gates in order: the caller, the community, the plan's email, the permission, then (on a
   * write) the billing guard. A community without the plan learns nothing and writes no denial.
   */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    work: Work<T>,
  ): Promise<Response> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return finish(request, empty(404));
    }
    if (!jsonMediaType(request)) {
      return finish(request, empty(415));
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return finish(request, empty(400));
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return finish(request, empty(400));
    }
    const userId = await sessionUser(request);
    if (userId === null) {
      return finish(request, empty(401));
    }
    const found = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql, parsed.data.communitySlug),
    );
    if (found === null) {
      return finish(request, empty(403));
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    const blockedEntitlement = await guardEntitlement(guardDeps, scope, EMAIL_ENTITLEMENT);
    if (blockedEntitlement !== null) {
      return finish(request, blockedEntitlement);
    }
    try {
      return await deps.checkout("app", async (sql) => {
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          if (await holdsPermission(tx, userId, PERMISSION)) {
            return true;
          }
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: userId,
            action: DENIED,
            purpose: DENIED,
            targetIds: [scope.orgId, scope.communityId],
          });
          return false;
        });
        if (!allowed) {
          return finish(request, empty(403));
        }
        // guardWrite acts only on routes marked "write": history stays readable.
        const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
        if (blockedBilling !== null) {
          return finish(request, blockedBilling);
        }
        const ctx = { ...scope, userId, kms: deps.kms, keyArn: deps.keyArn, now: deps.now() };
        return finish(request, await work({ body: parsed.data, scope, sql, ctx }));
      });
    } catch (error) {
      if (error instanceof BroadcastsError) {
        switch (error.code) {
          case "invalid_input":
            return finish(request, empty(400));
          case "not_found":
            return finish(request, empty(404));
          case "key_reused":
            return finish(request, failure(409, "key_reused"));
        }
      }
      return finish(request, empty(500));
    }
  }

  function names(tx: AppTransaction, ctx: BroadcastContext, userIds: readonly string[]) {
    return authorNames(tx, deps, ctx.userId, userIds);
  }

  async function zoneOf(sql: BroadcastSql, scope: Scope): Promise<string> {
    return (await storedZone(sql, scope)) ?? DEFAULT_ZONE;
  }

  function post(
    name: string,
    billing: "read" | "write",
    handler: GateRoute["handle"],
    largeBody?: GateRoute["largeBody"],
  ): GateRoute {
    return {
      method: "POST",
      pattern: `${BASE}/${name}`,
      surface: "tenant",
      billing,
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: handler,
    };
  }

  const eventRsvps = (eventId: string) => ({
    audience: "event_rsvps" as const,
    ids: [eventId],
  });

  function blockedWithout(scope: Scope, key: EntitlementKey): Promise<Response | null> {
    return guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      key,
    );
  }

  const members = { audience: "members" as const, ids: [] };

  return [
    post("list", "read", (request, context) =>
      handle(request, context, broadcastsListBody, async ({ body, scope, sql, ctx }) => {
        const timeZone = await zoneOf(sql, scope);
        const page = await withAppTransaction(sql, scope, async (tx) => {
          const found = await listBroadcasts(tx, ctx, {
            status: body.status,
            cursor: body.cursor,
          });
          const senders = await names(
            tx,
            ctx,
            found.broadcasts.map((row) => row.createdBy),
          );
          const titles = await eventTitles(tx, scope, found.broadcasts);
          return {
            broadcasts: found.broadcasts.map((row) =>
              toRow(row, senders.get(row.createdBy) ?? UNKNOWN_AUTHOR, titles),
            ),
            nextCursor: found.nextCursor,
            totals: found.totals,
          };
        });
        return answer<BroadcastsListResponse>({
          ...page,
          sendingEnabled: deps.enabled(),
          timeZone,
        });
      }),
    ),
    post("read", "read", (request, context) =>
      handle(request, context, broadcastsReadBody, async ({ body, scope, sql, ctx }) => {
        const detail = await withAppTransaction(sql, scope, async (tx) => {
          const found = await readBroadcast(tx, ctx, { broadcastId: body.id });
          if (found.deletedAt !== null) {
            return null;
          }
          const senders = await names(tx, ctx, [found.createdBy]);
          return {
            ...toRow(
              found,
              senders.get(found.createdBy) ?? UNKNOWN_AUTHOR,
              await eventTitles(tx, scope, [found]),
            ),
            body: found.body ?? "",
            mayHaveIt: found.mayHaveIt,
          };
        });
        return detail === null ? empty(404) : answer<BroadcastDetailJson>(detail);
      }),
    ),
    post("audience-count", "read", (request, context) =>
      handle(request, context, broadcastsAudienceCountBody, async ({ body, scope, sql }) => {
        const { eventId } = body;
        if (body.audience === "members") {
          const blocked = await blockedWithout(scope, MEMBERSHIP_ENTITLEMENT);
          if (blocked !== null) {
            return blocked;
          }
          const count = await withAppTransaction(sql, scope, (tx) =>
            countAudience(tx, scope, members, audienceMembers(deps.now)),
          );
          return answer<BroadcastsAudienceCountResponse>(count);
        }
        if (eventId === undefined) {
          const count = await withAppTransaction(sql, scope, (tx) => countAudience(tx, scope));
          return answer<BroadcastsAudienceCountResponse>(count);
        }
        const blocked = await blockedWithout(scope, EVENT_ENTITLEMENT);
        if (blocked !== null) {
          return blocked;
        }
        const count = await withAppTransaction(sql, scope, async (tx) =>
          (await eventExists(tx, scope, { eventId }))
            ? countAudience(tx, scope, eventRsvps(eventId), audienceMembers(deps.now))
            : null,
        );
        return count === null
          ? failure(409, "audience_unknown")
          : answer<BroadcastsAudienceCountResponse>(count);
      }),
    ),
    post("month-count", "read", (request, context) =>
      handle(request, context, broadcastsMonthCountBody, async ({ scope, sql, ctx }) => {
        const timeZone = usableZone(await storedZone(sql, scope));
        const count = await withAppTransaction(sql, scope, (tx) =>
          countBroadcastsStarted(tx, ctx, { timeZone }),
        );
        return answer<BroadcastsMonthCountResponse>({ count });
      }),
    ),
    post(
      "create",
      "write",
      (request, context) =>
        handle(request, context, broadcastsCreateBody, async ({ body, scope, sql, ctx }) => {
          if (!deps.enabled()) {
            return failure(503, "sending_off");
          }
          const scheduledAt =
            body.schedule === null
              ? null
              : scheduleInZone(body.schedule.date, body.schedule.time, await zoneOf(sql, scope));
          const { eventId } = body;
          const forMembers = body.audience === "members";
          if (eventId !== undefined || forMembers) {
            const blocked = await blockedWithout(
              scope,
              forMembers ? MEMBERSHIP_ENTITLEMENT : EVENT_ENTITLEMENT,
            );
            if (blocked !== null) {
              return blocked;
            }
          }
          const made = await withAppTransaction(sql, scope, async (tx) => {
            if (eventId !== undefined && !(await eventExists(tx, scope, { eventId }))) {
              return null;
            }
            return createBroadcast(tx, ctx, {
              clientKey: body.clientKey,
              subject: body.subject,
              body: body.body,
              scheduledAt,
              ...(eventId === undefined ? {} : { audience: eventRsvps(eventId) }),
              ...(forMembers ? { audience: members } : {}),
            });
          });
          return made === null
            ? failure(409, "audience_unknown")
            : answer<BroadcastsCreateResponse>(made);
        }),
      "broadcast",
    ),
    post("delete", "write", (request, context) =>
      handle(request, context, broadcastsDeleteBody, async ({ body, scope, sql, ctx }) => {
        await withAppTransaction(sql, scope, (tx) =>
          deleteBroadcast(tx, ctx, { broadcastId: body.id }),
        );
        return answer<BroadcastsDeleteResponse>({ deleted: true });
      }),
    ),
  ];
}
