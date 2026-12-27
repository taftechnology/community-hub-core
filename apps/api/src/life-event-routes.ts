import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import {
  createLifeEventBody,
  deleteLifeEventBody,
  listLifeEventPhotosBody,
  listLifeEventsRouteBody,
  restoreLifeEventBody,
  updateLifeEventBody,
  type ListLifeEventPhotosResponse,
} from "@community-hub/contracts/life-events";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  addLifeEventPhotos,
  createLifeEvent,
  hideLifeEvent,
  lifeEventPersonIsMinor,
  linkLifeEventPhotos,
  listDeletedLifeEvents,
  listFamilyLifeEvents,
  listLifeEvents,
  PeopleError,
  personIsMinor,
  prepareLifeEventPhotos,
  purgeRemovedLifeEventPhotos,
  readLifeEventPhotoFiles,
  restoreLifeEvent,
  updateLifeEvent,
  type LifeEventPhotoFiles,
  type LifeEventPhotos,
} from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { createLifeEventFilesPort } from "./life-event-files-port.js";
import { empty, statusForPeople } from "./people-routes.js";

type LifeEventSql = Parameters<typeof readSession>[0];

const DENIED = "people.permission.denied";
const MANAGE = "people.manage";
const DELETE = "people.delete";
const RESTRICTED = "people.restricted.read";
const HOUSEHOLDS_ENTITLEMENT: EntitlementKey = "people.households";
const PHOTOS_VIEWED = "people.life_event.photos_viewed";

type Scope = { orgId: string; communityId: string };
type PrepareSubject = { eventId: string } | { personId: string } | { householdId: string };

// A save named a new photo where no file store is set up.
class PhotoStoreUnset extends Error {}

const UNSET_PHOTO_FILES: LifeEventPhotoFiles = {
  prepare: () => Promise.reject(new PhotoStoreUnset()),
  claim: () => Promise.reject(new PhotoStoreUnset()),
  // The files stay marked, for the sweep of a later day.
  purge: () => Promise.reject(new PhotoStoreUnset()),
  link: () => Promise.reject(new PhotoStoreUnset()),
};

export type LifeEventLog = (message: string, fields?: Record<string, unknown>) => void;

export type LifeEventDeps = {
  checkout: Checkout<LifeEventSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: LifeEventLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** Builds the files service on a checked-out `app` connection. Unset when files env is unset. */
  files: ((sql: LifeEventSql) => FilesService) | undefined;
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

function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  const match = /^Bearer (\S+)$/i.exec(raw);
  return match?.[1];
}

export function lifeEventRoutes(deps: LifeEventDeps): GateRoute[] {
  // Undefined where no file store is set up: a list then has no links.
  function photoFiles(sql: LifeEventSql): LifeEventPhotoFiles | undefined {
    return deps.files === undefined ? undefined : createLifeEventFilesPort(deps.files(sql));
  }

  function failed(request: Request, error: unknown): Response {
    if (error instanceof PeopleError) {
      const mapped = statusForPeople(error);
      if (mapped !== undefined) {
        return finish(request, mapped);
      }
    }
    if (error instanceof PhotoStoreUnset) {
      return finish(request, Response.json({ error: "files_unavailable" }, { status: 503 }));
    }
    return finish(request, empty(500));
  }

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

    const blockedEntitlement = await guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      HOUSEHOLDS_ENTITLEMENT,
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
      userId,
      context,
    );
    if (blockedBilling !== null) {
      return blockedBilling;
    }
    return scope;
  }

  type Prepared<T> =
    | { ok: true; body: T; actor: { userId: string }; scope: Scope }
    | { ok: false; response: Response };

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
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return { ok: true, body, actor, scope };
  }

  // The empty 403 of a missing permission, with its audit row.
  async function deny(
    tx: AppTransaction,
    request: Request,
    userId: string,
    scope: Scope,
  ): Promise<Response> {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: userId,
      action: DENIED,
      purpose: DENIED,
      targetIds: [scope.orgId, scope.communityId],
    });
    return finish(request, empty(403));
  }

  // Who may write a life event. A child's is a Community Admin's, on that role alone; anyone else
  // gets the empty 404 of a record that does not exist, before anything is written (spec Scope 6).
  // An adult's keeps the permission gate. The gate also comes first for a child, so a caller
  // without the permissions gets one answer whoever the record is about.
  async function refuseWrite(
    tx: AppTransaction,
    request: Request,
    userId: string,
    scope: Scope,
    readIsMinor: () => Promise<boolean | null>,
  ): Promise<Response | null> {
    const isAdmin = await isCommunityAdmin(tx, userId);
    const isChild = (await readIsMinor()) === true;
    if (isChild && isAdmin) {
      return null;
    }
    const [canManage, canRestricted] = await Promise.all([
      holdsPermission(tx, userId, MANAGE),
      holdsPermission(tx, userId, RESTRICTED),
    ]);
    if (!canManage || !canRestricted) {
      return deny(tx, request, userId, scope);
    }
    return isChild ? finish(request, empty(404)) : null;
  }

  // Refuses who may not delete, restore or list the deleted events. A child's are a Community Admin's, on that
  // role alone, and so is a subject that cannot be resolved (missing or hidden): the admin has to
  // reach the service to hear subject_hidden about a hidden child's event. Anyone else needs the
  // adult's pair and is never looked up first, so they get one 403 whatever the id names. The
  // service then answers a child's event to them as a missing one, by childView.
  async function refuseRemoval(
    tx: AppTransaction,
    request: Request,
    userId: string,
    scope: Scope,
    readIsMinor: () => Promise<boolean | null>,
  ): Promise<Response | null> {
    const isAdmin = await isCommunityAdmin(tx, userId);
    if (isAdmin && (await readIsMinor()) !== false) {
      return null;
    }
    const [canDelete, canRestricted] = await Promise.all([
      holdsPermission(tx, userId, DELETE),
      holdsPermission(tx, userId, RESTRICTED),
    ]);
    if (!canDelete || !canRestricted) {
      return deny(tx, request, userId, scope);
    }
    return null;
  }

  async function list(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, listLifeEventsRouteBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", async (sql) => {
        const read = await withAppTransaction(sql, scope, async (tx) => {
          if (body.deleted === true) {
            const refused = await refuseRemoval(tx, request, actor.userId, scope, async () =>
              "householdId" in body ? false : personIsMinor(tx, body.personId),
            );
            if (refused !== null) {
              return refused;
            }
            const isAdmin = await isCommunityAdmin(tx, actor.userId);
            const childView = isAdmin ? "admin" : "presence";
            const result = await listDeletedLifeEvents(tx, deps.kms, deps.keyArn, {
              ...("householdId" in body
                ? { householdId: body.householdId }
                : { personId: body.personId }),
              actorUserId: actor.userId,
              childView,
            });
            return result;
          }

          if (!(await holdsPermission(tx, actor.userId, RESTRICTED))) {
            return deny(tx, request, actor.userId, scope);
          }

          // A child's life events are for a Community Admin only (ADR 0017). Anyone else gets the
          // same empty 404 as for a person that does not exist, before anything is read.
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          const childView = isAdmin ? "admin" : "presence";
          if ("householdId" in body) {
            const family = await listFamilyLifeEvents(tx, deps.kms, deps.keyArn, {
              householdId: body.householdId,
              actorUserId: actor.userId,
              childView,
            });
            return family;
          }
          if ((await personIsMinor(tx, body.personId)) === true && !isAdmin) {
            return finish(request, empty(404));
          }

          const result = await listLifeEvents(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            actorUserId: actor.userId,
            childView,
          });
          return result;
        });
        if (read instanceof Response) {
          return read;
        }
        const items = await addLifeEventPhotos(sql, scope, read.items, {
          files: photoFiles(sql),
          log: deps.log,
        });
        return finish(request, Response.json({ ...read, items }));
      });
    } catch (error) {
      return failed(request, error);
    }
  }

  // An answer that holds links is never stored by a browser or a proxy.
  async function noStore(
    request: Request,
    context: RouteContext,
    handle: typeof list,
  ): Promise<Response> {
    const response = await handle(request, context);
    response.headers.set("cache-control", "no-store");
    return response;
  }

  // What the service needs to save the photos a body names. Undefined when it names none, and then
  // the event's photos stay as they are.
  async function namedPhotos(
    tx: AppTransaction,
    sql: LifeEventSql,
    userId: string,
    body: { photos?: string[] | undefined; noChildrenConfirmed?: true | undefined },
  ): Promise<LifeEventPhotos | undefined> {
    if (body.photos === undefined) {
      return undefined;
    }
    const isAdmin = await isCommunityAdmin(tx, userId);
    return {
      fileIds: body.photos,
      noChildrenConfirmed: body.noChildrenConfirmed,
      childView: isAdmin ? "admin" : "presence",
      files: photoFiles(sql) ?? UNSET_PHOTO_FILES,
    };
  }

  // A save that names photos makes its new files ready first, outside its transaction, and only for
  // a caller who may write this record. The save then asks again, in its own transaction.
  async function save(
    sql: LifeEventSql,
    scope: Scope,
    request: Request,
    userId: string,
    body: { photos?: string[] | undefined; noChildrenConfirmed?: true | undefined },
    target: PrepareSubject,
    readIsMinor: (tx: AppTransaction) => Promise<boolean | null>,
    write: (tx: AppTransaction, photos: LifeEventPhotos | undefined) => Promise<Response>,
  ): Promise<Response> {
    const refusal = (tx: AppTransaction) =>
      refuseWrite(tx, request, userId, scope, () => readIsMinor(tx));
    if (body.photos !== undefined) {
      const checked = await withAppTransaction(sql, scope, async (tx) => {
        const refused = await refusal(tx);
        return refused ?? (await namedPhotos(tx, sql, userId, body));
      });
      if (checked instanceof Response) {
        return checked;
      }
      if (checked !== undefined) {
        await prepareLifeEventPhotos(sql, scope, { ...target, photos: checked });
      }
    }
    return withAppTransaction(sql, scope, async (tx) => {
      const refused = await refusal(tx);
      if (refused !== null) {
        return refused;
      }
      return write(tx, await namedPhotos(tx, sql, userId, body));
    });
  }

  async function create(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, createLifeEventBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;
    // A family's own event is nobody's child record: it takes the adult's permissions.
    const subject =
      "householdId" in body ? { householdId: body.householdId } : { personId: body.personId };

    try {
      return await deps.checkout("app", (sql) =>
        save(
          sql,
          scope,
          request,
          actor.userId,
          body,
          subject,
          async (tx) => ("householdId" in body ? false : personIsMinor(tx, body.personId)),
          async (tx, photos) => {
            const result = await createLifeEvent(tx, deps.kms, deps.keyArn, {
              ...subject,
              title: body.title,
              type: body.type,
              date: body.date,
              place: body.place ?? null,
              notes: body.notes ?? null,
              photos,
              actorUserId: actor.userId,
              now: deps.now(),
            });
            return finish(request, Response.json(result, { status: 201 }));
          },
        ),
      );
    } catch (error) {
      return failed(request, error);
    }
  }

  async function update(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, updateLifeEventBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", async (sql) => {
        let removed: readonly string[] = [];
        const response = await save(
          sql,
          scope,
          request,
          actor.userId,
          body,
          { eventId: body.eventId },
          (tx) => lifeEventPersonIsMinor(tx, body.eventId),
          async (tx, photos) => {
            const { version, removedFileIds } = await updateLifeEvent(tx, deps.kms, deps.keyArn, {
              eventId: body.eventId,
              version: body.version,
              title: body.title,
              type: body.type,
              date: body.date,
              place: body.place ?? null,
              notes: body.notes ?? null,
              photos,
              actorUserId: actor.userId,
              now: deps.now(),
            });
            removed = removedFileIds ?? [];
            // The ids of the removed files stay here.
            return finish(request, Response.json({ version }));
          },
        );
        const files = photoFiles(sql);
        if (files !== undefined) {
          await purgeRemovedLifeEventPhotos(files, scope, removed, deps.log);
        }
        return response;
      });
    } catch (error) {
      return failed(request, error);
    }
  }

  // The photos of one event: who may read sensitive records, never a child's (spec 2026-12-26). The
  // links are made after the read's own transaction.
  async function photos(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, listLifeEventPhotosBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", async (sql) => {
        const read = await withAppTransaction(sql, scope, async (tx) => {
          if (!(await holdsPermission(tx, actor.userId, RESTRICTED))) {
            return deny(tx, request, actor.userId, scope);
          }
          const fileIds = await readLifeEventPhotoFiles(tx, { eventId: body.eventId });
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: PHOTOS_VIEWED,
            purpose: PHOTOS_VIEWED,
            targetIds: [body.eventId],
          });
          return fileIds;
        });
        if (read instanceof Response) {
          return read;
        }
        const links = await linkLifeEventPhotos(photoFiles(sql), scope, read, deps.log);
        const answer: ListLifeEventPhotosResponse = {
          photos: read.map((fileId, index) => ({ fileId, url: links[index] ?? null })),
        };
        return finish(request, Response.json(answer));
      });
    } catch (error) {
      return failed(request, error);
    }
  }

  // Delete and restore differ in the service alone. Both answer 204 with nothing in it.
  async function change(
    request: Request,
    context: RouteContext,
    schema: typeof deleteLifeEventBody,
    service: typeof hideLifeEvent,
  ): Promise<Response> {
    const prep = await prepare(request, context, schema);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const refused = await refuseRemoval(tx, request, actor.userId, scope, () =>
            lifeEventPersonIsMinor(tx, body.eventId),
          );
          if (refused !== null) {
            return refused;
          }
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          const childView = isAdmin ? "admin" : "presence";
          await service(tx, {
            eventId: body.eventId,
            version: body.version,
            actorUserId: actor.userId,
            childView,
            now: deps.now(),
          });
          return finish(request, empty(204));
        }),
      );
    } catch (error) {
      return failed(request, error);
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/people/life-events/list",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => noStore(request, context, list),
    },
    {
      method: "POST",
      pattern: "/v1/people/life-events/photos",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => noStore(request, context, photos),
    },
    {
      method: "POST",
      pattern: "/v1/people/life-events/create",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => create(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/people/life-events/update",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => update(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/people/life-events/delete",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => change(request, context, deleteLifeEventBody, hideLifeEvent),
    },
    {
      method: "POST",
      pattern: "/v1/people/life-events/restore",
      surface: "tenant",
      billing: "write",
      handle: (request, context) =>
        change(request, context, restoreLifeEventBody, restoreLifeEvent),
    },
  ];
}
