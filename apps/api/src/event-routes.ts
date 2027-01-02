import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  eventRsvpsAddBody,
  eventRsvpsDeleteBody,
  eventRsvpsExportBody,
  eventRsvpsListBody,
  eventsCreateBody,
  eventsDeleteBody,
  eventsDuplicateBody,
  eventsExportBody,
  eventsGetBody,
  eventsListBody,
  eventsRecentBody,
  eventsUnpublishBody,
  eventsUpdateBody,
  eventsViewBody,
  type EventDetail as EventDetailJson,
  type EventRow,
  type EventRsvpsDeleteResponse,
  type EventsCreateBody,
  type EventsDeleteResponse,
  type EventsListResponse,
  type EventsRecentResponse,
  type RsvpRow,
  type RsvpsListResponse,
} from "@community-hub/contracts/events";
import { deletedItemBody, deletedItemsListBody } from "@community-hub/contracts/deleted-items";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { stopEventMessages } from "@community-hub/communications";
import {
  EventsError,
  eventsCsv,
  recordEventUsage,
  rsvpsCsv,
  type CreateEventInput,
  type EventDetail,
  type EventFilters,
  type EventListRow,
  type EventRecentRow,
  type EventsRepository,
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
  eventStanding,
  itemAnnouncementState,
  writtenBy,
} from "./item-announcements.js";
import { storedZone, withZone } from "./community-zone.js";
import { empty } from "./people-routes.js";
import {
  auditDenied,
  auditActor,
  auditWrite,
  callerOf,
  holds,
  refusal,
  supportInScope,
  type Caller,
} from "./support-actor.js";

type EventSql = Parameters<typeof readSession>[0];

const DENIED = "engagement.permission.denied";
const MANAGE = "events.manage";
const PEOPLE_VIEW = "people.view";
const ENGAGEMENT_ENTITLEMENT: EntitlementKey = "module.engagement";
const PEOPLE_DIRECTORY_ENTITLEMENT: EntitlementKey = "people.directory";
const BASE = "/v1/engagement/events";
const EVENTS_EXPORT_FILE_NAME = "events.csv";
const RSVPS_EXPORT_FILE_NAME = "rsvps.csv";

const SAVED = "engagement.event.saved";
const UNPUBLISHED = "engagement.event.unpublished";
const DUPLICATED = "engagement.event.duplicated";
const DELETED = "engagement.event.deleted";
const RESTORED = "engagement.event.restored";
const DELETED_NOW = "engagement.event.deleted_now";
const PICTURES_CONFIRMED = "engagement.event.pictures_confirmed";
const RSVP_ADDED = "engagement.event.rsvp_added";
const RSVP_DELETED = "engagement.event.rsvp_deleted";
const RSVPS_LISTED = "engagement.event.rsvps_listed";
const RSVPS_EXPORTED = "engagement.event.rsvps_exported";

type Scope = { orgId: string; communityId: string; linkConfirmedOnly?: boolean };
type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** What the routes need from a request's database connection. Built per request. */
export type EventPorts = {
  events: Pick<
    EventsRepository,
    | "list"
    | "recent"
    | "listForExport"
    | "get"
    | "view"
    | "create"
    | "update"
    | "unpublish"
    | "duplicate"
    | "delete"
    | "listDeleted"
    | "restore"
    | "deleteNow"
    | "listRsvps"
    | "listRsvpsForExport"
    | "addRsvp"
    | "deleteRsvp"
  >;
};

export type EventRouteDeps = {
  checkout: Checkout<EventSql>;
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
  ports: (sql: EventSql) => EventPorts;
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

function noStore(response: Response): Response {
  response.headers.set("cache-control", "private, no-store");
  return response;
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toRow(record: EventListRow | EventDetail, organiser: string): EventRow {
  return {
    id: record.id,
    title: record.title,
    categories: [...record.categories],
    status: record.status,
    lifecycle: record.lifecycle,
    startDate: record.startDate,
    startTime: record.startTime,
    endDate: record.endDate,
    endTime: record.endTime,
    locationType: record.locationType,
    address: record.address,
    city: record.city,
    state: record.state,
    onlinePlatform: record.onlinePlatform,
    capacity: record.capacity,
    seatsTaken: record.seatsTaken,
    rsvpTotal: record.rsvpTotal,
    views: record.views,
    organiser,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toRecentRow(
  record: EventRecentRow,
  organiser: string,
): EventsRecentResponse["events"][number] {
  return {
    id: record.id,
    title: record.title,
    lifecycle: record.lifecycle,
    startDate: record.startDate,
    startTime: record.startTime,
    locationType: record.locationType,
    address: record.address,
    city: record.city,
    capacity: record.capacity,
    organiser,
  };
}

type PictureRecord = NonNullable<EventDetail["banner"]>;

function toPicture(picture: PictureRecord) {
  const { fileId, alt, confirmed, url } = picture;
  return { fileId, alt, confirmed, url };
}

/** The event, then one id for each of its pictures: an audit row says how many, never what. */
function auditTargets(record: EventDetail): string[] {
  const banner = record.banner === null ? [] : [record.banner];
  return [record.id, ...[...banner, ...record.gallery].map((picture) => picture.id)];
}

/**
 * Who confirmed that no child is in the pictures. The picture row that says so is deleted with the
 * picture. Not through `auditWrite`, so a support write still leaves one session row.
 */
function confirmationAudit(caller: Caller) {
  return async (tx: AppTransaction, eventId: string, pictureIds: readonly string[]) => {
    await appendAuditEvent(tx, {
      ...auditActor(caller),
      action: PICTURES_CONFIRMED,
      purpose: PICTURES_CONFIRMED,
      targetIds: [eventId, ...pictureIds],
    });
  };
}

function toDetail(record: EventDetail, organiser: string): EventDetailJson {
  return {
    banner: record.banner === null ? null : toPicture(record.banner),
    gallery: record.gallery.map(toPicture),
    ...toRow(record, organiser),
    description: record.description,
    tags: [...record.tags],
    postcode: record.postcode,
    meetingLink: record.meetingLink,
    requireRsvp: record.requireRsvp,
    externalTicketingUrl: record.externalTicketingUrl,
    videoUrl: record.videoUrl,
    publishAt: iso(record.publishAt),
  };
}

function writeInput(body: EventsCreateBody): CreateEventInput {
  return {
    title: body.title,
    ...(body.description === undefined ? {} : { description: body.description }),
    ...(body.categories === undefined ? {} : { categories: body.categories }),
    ...(body.tags === undefined ? {} : { tags: body.tags }),
    ...(body.startDate === undefined ? {} : { startDate: body.startDate }),
    ...(body.startTime === undefined ? {} : { startTime: body.startTime }),
    ...(body.endDate === undefined ? {} : { endDate: body.endDate }),
    ...(body.endTime === undefined ? {} : { endTime: body.endTime }),
    ...(body.locationType === undefined ? {} : { locationType: body.locationType }),
    ...(body.address === undefined ? {} : { address: body.address }),
    ...(body.city === undefined ? {} : { city: body.city }),
    ...(body.state === undefined ? {} : { state: body.state }),
    ...(body.postcode === undefined ? {} : { postcode: body.postcode }),
    ...(body.onlinePlatform === undefined ? {} : { onlinePlatform: body.onlinePlatform }),
    ...(body.meetingLink === undefined ? {} : { meetingLink: body.meetingLink }),
    ...(body.capacity === undefined ? {} : { capacity: body.capacity }),
    ...(body.requireRsvp === undefined ? {} : { requireRsvp: body.requireRsvp }),
    ...(body.externalTicketingUrl === undefined
      ? {}
      : { externalTicketingUrl: body.externalTicketingUrl }),
    ...(body.videoUrl === undefined ? {} : { videoUrl: body.videoUrl }),
    action: body.action,
    ...(body.publishAt === undefined
      ? {}
      : { publishAt: body.publishAt === null ? null : new Date(body.publishAt) }),
    ...(body.banner === undefined ? {} : { banner: body.banner }),
    ...(body.gallery === undefined ? {} : { gallery: body.gallery }),
    ...(body.noChildrenConfirmed === undefined
      ? {}
      : { noChildrenConfirmed: body.noChildrenConfirmed }),
    timeZone: body.timeZone,
  };
}

function eventFiltersOf(body: {
  timeZone: string;
  search?: string | undefined;
  category?: string | undefined;
  status?: EventFilters["status"] | undefined;
  lifecycle?: EventFilters["lifecycle"] | undefined;
}): EventFilters {
  return {
    timeZone: body.timeZone,
    ...(body.search === undefined ? {} : { search: body.search }),
    ...(body.category === undefined ? {} : { category: body.category }),
    ...(body.status === undefined ? {} : { status: body.status }),
    ...(body.lifecycle === undefined ? {} : { lifecycle: body.lifecycle }),
  };
}

export function eventRoutes(deps: EventRouteDeps): GateRoute[] {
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
    needsPeopleDirectory: boolean,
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

    // Entitlements run before the permission check: an unentitled community learns nothing and no
    // denial audit row is written for it.
    const blockedEngagement = await guardEntitlement(guardDeps, scope, ENGAGEMENT_ENTITLEMENT);
    if (blockedEngagement !== null) {
      return blockedEngagement;
    }
    if (needsPeopleDirectory) {
      const blockedDirectory = await guardEntitlement(
        guardDeps,
        scope,
        PEOPLE_DIRECTORY_ENTITLEMENT,
      );
      if (blockedDirectory !== null) {
        return blockedDirectory;
      }
    }

    // guardWrite acts only on routes marked "write": reads (including `view`) pass regardless of
    // billing read-only or community suspension.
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
        build: (sql: EventSql) => EventPorts;
      }
    | { ok: false; response: Response };

  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    needsPeopleDirectory: boolean,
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
    const scope = await communityScope(
      parsed.data.communitySlug,
      context,
      actor,
      needsPeopleDirectory,
    );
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
    if (error instanceof EventsError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "stale":
        case "full":
        case "duplicate":
        case "not_open":
        case "limit":
        case "capacity_below_seats":
          return finish(request, failure(409, error.code));
        case "too_many_rows":
          return finish(request, failure(422, "too_many_rows"));
        case "confirm_no_children":
        case "picture_invalid":
          return finish(
            request,
            Response.json({ error: error.code, field: error.field }, { status: 422 }),
          );
        case "pictures_failed":
          return finish(request, failure(502, "pictures_failed"));
      }
    }
    return finish(request, empty(500));
  }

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
      await recordEventUsage(tx, deps.now());
    }
  }

  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    rsvpAccess: boolean,
    work: (input: {
      body: T;
      userId: string;
      caller: Caller;
      scope: Scope;
      sql: EventSql;
      ports: EventPorts;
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
    const prep = await prepare(request, context, schema, rsvpAccess);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, userId, caller, build } = prep;
    const scope: Scope =
      caller.kind === "support" ? { ...prep.scope, linkConfirmedOnly: true } : prep.scope;
    try {
      const response = await deps.checkout("app", async (sql) => {
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          const canManage = await holds(tx, caller, MANAGE);
          const canPeople = rsvpAccess ? await holds(tx, caller, PEOPLE_VIEW) : true;
          if (!canManage || !canPeople) {
            await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
            return false;
          }
          return true;
        });
        if (!allowed) {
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

  /**
   * Only the community's own people say no child is in a picture (AGENTS section 1 rule 4). A
   * support session that sends the confirmation is refused before anything is written.
   */
  async function refuseSupportConfirmation(
    sql: EventSql,
    scope: Scope,
    caller: Caller,
    body: { noChildrenConfirmed?: true | undefined },
  ): Promise<Response | null> {
    if (caller.kind !== "support" || body.noChildrenConfirmed === undefined) {
      return null;
    }
    await withAppTransaction(sql, scope, (tx) =>
      auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED }),
    );
    return refusal(caller);
  }

  async function organiserOf(
    sql: EventSql,
    scope: Scope,
    userId: string,
    authorUserId: string,
  ): Promise<string> {
    const names = await withAppTransaction(sql, scope, (tx) =>
      authorNames(tx, deps, userId, [authorUserId]),
    );
    return names.get(authorUserId) ?? UNKNOWN_AUTHOR;
  }

  /** One event with its organiser and its email. */
  async function itemOf(
    sql: EventSql,
    scope: Scope,
    caller: Caller,
    record: EventDetail,
  ): Promise<EventDetailJson> {
    const organiser = await organiserOf(sql, scope, caller.userId, record.authorUserId);
    const announcement = await itemAnnouncementState(deps, sql, caller, scope, "event", () =>
      eventStanding(record, deps.now()),
    );
    return { ...toDetail(record, organiser), announcement };
  }

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsListBody,
      false,
      async ({ body, userId, scope, sql, ports, zone }) => {
        const result = await ports.events.list(scope, {
          ...eventFiltersOf(body),
          ...(body.page === undefined ? {} : { page: body.page }),
        });
        const names = await withAppTransaction(sql, scope, (tx) =>
          authorNames(
            tx,
            deps,
            userId,
            result.events.map((row) => row.authorUserId),
          ),
        );
        const answer: EventsListResponse = {
          events: result.events.map((row) =>
            toRow(row, names.get(row.authorUserId) ?? UNKNOWN_AUTHOR),
          ),
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          timeZone: zone,
          stats: result.stats,
          categories: result.categories,
        };
        return Response.json(answer);
      },
    );

  const recentEvents = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsRecentBody,
      false,
      async ({ userId, scope, sql, ports, zone }) => {
        const result = await ports.events.recent(scope, zone ?? "Australia/Sydney");
        const names = await withAppTransaction(sql, scope, (tx) =>
          authorNames(
            tx,
            deps,
            userId,
            result.events.map((row) => row.authorUserId),
          ),
        );
        const answer: EventsRecentResponse = {
          activeCount: result.activeCount,
          startingThisMonth: result.startingThisMonth,
          events: result.events.map((row) =>
            toRecentRow(row, names.get(row.authorUserId) ?? UNKNOWN_AUTHOR),
          ),
        };
        return Response.json(answer);
      },
    );

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, eventsGetBody, false, async ({ body, caller, scope, sql, ports }) => {
      const found = await ports.events.get(scope, { id: body.id, timeZone: body.timeZone });
      return Response.json(await itemOf(sql, scope, caller, found));
    });

  const viewOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, eventsViewBody, false, async ({ body, caller, scope, sql, ports }) => {
      // An operator's look is not a parishioner's view: it counts nothing.
      const input = { id: body.id, timeZone: body.timeZone };
      const found =
        caller.kind === "support"
          ? await ports.events.get(scope, input)
          : await ports.events.view(scope, input);
      return Response.json(await itemOf(sql, scope, caller, found));
    });

  const exportAll = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsExportBody,
      false,
      async ({ body, userId, scope, sql, ports }) => {
        const rows = await ports.events.listForExport(scope, eventFiltersOf(body));
        const names = await withAppTransaction(sql, scope, (tx) =>
          authorNames(
            tx,
            deps,
            userId,
            rows.map((row) => row.authorUserId),
          ),
        );
        return new Response(eventsCsv(rows, names), {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="${EVENTS_EXPORT_FILE_NAME}"`,
          },
        });
      },
    );

  const create = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsCreateBody,
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const refused = await refuseSupportConfirmation(sql, scope, caller, body);
        if (refused !== null) {
          return refused;
        }
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "event" },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const saved = await ports.events.create(
          scope,
          { ...writeInput(body), announcement },
          { actorUserId: userId },
          {
            onCommitting: (tx, row) => audit(tx, SAVED, auditTargets(row), true),
            onPicturesConfirmed: confirmationAudit(caller),
          },
        );
        return Response.json(await itemOf(sql, scope, caller, saved));
      },
    );

  const update = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsUpdateBody,
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const refused = await refuseSupportConfirmation(sql, scope, caller, body);
        if (refused !== null) {
          return refused;
        }
        const announcement = await announcementRequest(
          deps,
          sql,
          caller,
          scope,
          { type: "event", id: body.id },
          body,
          { action: DENIED, purpose: DENIED },
        );
        if (announcement instanceof Response) {
          return announcement;
        }
        const saved = await ports.events.update(
          scope,
          {
            ...writeInput(body),
            announcement,
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
            actorUserId: userId,
          },
          {
            onCommitting: (tx, row) => audit(tx, SAVED, auditTargets(row), true),
            onPicturesConfirmed: confirmationAudit(caller),
          },
        );
        return Response.json(await itemOf(sql, scope, caller, saved));
      },
    );

  const unpublish = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsUnpublishBody,
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const saved = await ports.events.unpublish(
          scope,
          {
            id: body.id,
            expectedUpdatedAt: new Date(body.expectedUpdatedAt),
            timeZone: body.timeZone,
            actorUserId: userId,
            announcement: writtenBy(caller),
          },
          { onCommitting: (tx, row) => audit(tx, UNPUBLISHED, auditTargets(row), false) },
        );
        return Response.json(await itemOf(sql, scope, caller, saved));
      },
    );

  const duplicate = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsDuplicateBody,
      false,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const copy = await ports.events.duplicate(
          scope,
          { id: body.id, timeZone: body.timeZone, announcement: writtenBy(caller) },
          { actorUserId: userId },
          { onCommitting: (tx, row) => audit(tx, DUPLICATED, auditTargets(row), true) },
        );
        return Response.json(await itemOf(sql, scope, caller, copy));
      },
    );

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventsDeleteBody,
      false,
      async ({ body, userId, caller, scope, ports, audit }) => {
        const deleted = await ports.events.delete(
          scope,
          { id: body.id, actorUserId: userId, announcement: writtenBy(caller) },
          {
            onCommitting: async (tx, deletedId, pictureIds) => {
              await stopEventMessages(tx, scope, { eventId: deletedId, now: deps.now() });
              await audit(tx, DELETED, [deletedId, ...pictureIds], false);
            },
          },
        );
        const answer: EventsDeleteResponse = deleted;
        return Response.json(answer);
      },
    );

  const deletedList = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      deletedItemsListBody,
      false,
      async ({ body, userId, scope, sql, ports }) => {
        const page = await ports.events.listDeleted(scope, {
          cursor: body.cursor,
          limit: body.limit,
        });
        return deletedListAnswer(deps, sql, scope, userId, page);
      },
    );

  const restore = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, deletedItemBody, false, async ({ body, scope, ports, audit }) => {
      await ports.events.restore(scope, body.id, {
        onCommitting: (tx, id) => audit(tx, RESTORED, [id], false),
      });
      return empty(204);
    });

  const deleteNow = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, deletedItemBody, false, async ({ body, scope, ports, audit }) => {
      await ports.events.deleteNow(scope, body.id, {
        onCommitting: (tx, id) => audit(tx, DELETED_NOW, [id], false),
      });
      return empty(204);
    });

  const rsvpsList = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventRsvpsListBody,
      true,
      async ({ body, caller, userId, scope, sql, ports, audit }) => {
        const result = await ports.events.listRsvps(
          scope,
          {
            eventId: body.eventId,
            timeZone: body.timeZone,
            actorUserId: userId,
            ...(body.status === undefined ? {} : { status: body.status }),
            ...(body.search === undefined ? {} : { search: body.search }),
            ...(body.page === undefined ? {} : { page: body.page }),
          },
          {
            onCommitting: async (tx, listed) => {
              if (listed.rsvps.length > 0) {
                await audit(tx, RSVPS_LISTED, [body.eventId], false);
              }
            },
          },
        );
        const answer: RsvpsListResponse = {
          event: await itemOf(sql, scope, caller, result.event),
          stats: result.stats,
          rsvps: [...result.rsvps],
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
        };
        return noStore(Response.json(answer));
      },
    );

  const rsvpsExport = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventRsvpsExportBody,
      true,
      async ({ body, userId, scope, ports, audit }) => {
        const rows = await ports.events.listRsvpsForExport(
          scope,
          {
            eventId: body.eventId,
            timeZone: body.timeZone,
            actorUserId: userId,
            ...(body.status === undefined ? {} : { status: body.status }),
            ...(body.search === undefined ? {} : { search: body.search }),
          },
          { onCommitting: (tx) => audit(tx, RSVPS_EXPORTED, [body.eventId], false) },
        );
        return new Response(rsvpsCsv(rows), {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="${RSVPS_EXPORT_FILE_NAME}"`,
          },
        });
      },
    );

  const rsvpsAdd = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventRsvpsAddBody,
      true,
      async ({ body, userId, scope, ports, audit }) => {
        const saved = await ports.events.addRsvp(
          scope,
          { eventId: body.eventId, personId: body.personId, status: body.status },
          { actorUserId: userId },
          {
            onCommitting: (tx, row) => audit(tx, RSVP_ADDED, [body.eventId, row.id], false),
          },
        );
        const answer: RsvpRow = { ...saved };
        return noStore(Response.json(answer));
      },
    );

  const rsvpsDelete = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      eventRsvpsDeleteBody,
      true,
      async ({ body, userId, scope, ports, audit }) => {
        const deleted = await ports.events.deleteRsvp(
          scope,
          { eventId: body.eventId, rsvpId: body.rsvpId, actorUserId: userId },
          {
            onCommitting: (tx, deletedId) =>
              audit(tx, RSVP_DELETED, [body.eventId, deletedId], false),
          },
        );
        // The repository also returns the person and source it removed, for the Activity Logs line.
        // The answer stays exactly `{ deleted: 1 }`.
        const answer: EventRsvpsDeleteResponse = { deleted: deleted.deleted };
        return noStore(Response.json(answer));
      },
    );

  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: "read", handle: list },
    {
      method: "POST",
      pattern: `${BASE}/recent`,
      surface: "tenant",
      billing: "read",
      handle: recentEvents,
    },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    // `view` is marked read, as Notices and Bulletins mark theirs: it changes only the staff-only
    // counter and no event content, so it still answers, and counts, in a read-only or suspended
    // community.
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
      largeBody: "event",
      handle: create,
    },
    {
      method: "POST",
      pattern: `${BASE}/update`,
      surface: "tenant",
      billing: "write",
      largeBody: "event",
      handle: update,
    },
    {
      method: "POST",
      pattern: `${BASE}/unpublish`,
      surface: "tenant",
      billing: "write",
      handle: unpublish,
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
      pattern: `${BASE}/rsvps/list`,
      surface: "tenant",
      billing: "read",
      handle: rsvpsList,
    },
    {
      method: "POST",
      pattern: `${BASE}/rsvps/export`,
      surface: "tenant",
      billing: "read",
      handle: rsvpsExport,
    },
    {
      method: "POST",
      pattern: `${BASE}/rsvps/add`,
      surface: "tenant",
      billing: "write",
      handle: rsvpsAdd,
    },
    {
      method: "POST",
      pattern: `${BASE}/rsvps/delete`,
      surface: "tenant",
      billing: "write",
      handle: rsvpsDelete,
    },
  ];
}
