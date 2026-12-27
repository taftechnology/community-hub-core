import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import {
  addAdultBody,
  addMinorBody,
  createHouseholdBody,
  deleteMinorBody,
  householdDeleteBody,
  householdRestoreBody,
  householdStatusBody,
  linkGuardianBody,
  listHouseholdsBody,
  moveAdultBody,
  moveMinorBody,
  readEmergencyContactsBody,
  readHouseholdBody,
  renameHouseholdBody,
  restoreMinorBody,
  saveEmergencyContactsBody,
  unlinkGuardianBody,
  updateMinorBody,
} from "@community-hub/contracts/households";
import { appendAuditEvent, type AppTransaction, withAppTransaction } from "@community-hub/db";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  addAdult,
  addMinor,
  createHousehold,
  guardianLinkChildIsMinor,
  hideHousehold,
  hideMinor,
  householdHasMinor,
  linkGuardian,
  listDeletedChildren,
  listDeletedHouseholds,
  listHouseholds,
  moveAdult,
  moveMinor,
  PeopleError,
  personIsMinor,
  readEmergencyContacts,
  readHouseholdDetail,
  renameHousehold,
  restoreHousehold,
  restoreMinor,
  saveEmergencyContacts,
  setHouseholdStatus,
  unlinkGuardian,
  updateMinor,
} from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { type SweepDeps, sweepDeletedContacts } from "./contact-sweep.js";
import { guardEntitlement } from "./entitlement-guard.js";
import { sweepDeletedHouseholds } from "./family-sweep.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type HouseholdSql = Parameters<typeof readSession>[0];

const DENIED = "people.permission.denied";
const VIEW = "people.view";
const MANAGE = "people.manage";
const DELETE = "people.delete";
// Audit purposes are registered three-part names; "people.view" and "people.manage" are only the permission keys.
const VIEW_DENIAL_PURPOSE = "people.person.view";
const MANAGE_DENIAL_PURPOSE = "people.person.manage";
const RESTRICTED = "people.restricted.read";
const HOUSEHOLDS_ENTITLEMENT: EntitlementKey = "people.households";
const DIRECTORY_ENTITLEMENT: EntitlementKey = "people.directory";

type Scope = { orgId: string; communityId: string };

export type HouseholdLog = (message: string, fields?: Record<string, unknown>) => void;

export type HouseholdDeps = {
  checkout: Checkout<HouseholdSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: HouseholdLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** The forms release after a contact purge (spec, Deleting). Absent when no bucket is set up. */
  releaseFiles?: SweepDeps["releaseFiles"];
  /**
   * The files service, for the sweep after a purge. Undefined when no bucket is set up; the key is
   * required so that the wire cannot be left out.
   */
  files: SweepDeps["files"];
};

function empty(status: number): Response {
  return new Response(null, { status });
}

export function statusForHouseholds(error: PeopleError): Response | undefined {
  if (error.code === "duplicate_deleted" || error.code === "household_has_children") {
    return Response.json({ code: error.code }, { status: 409 });
  }
  // A family label that holds a child's given name: rename and add-minor refuse it (spec O3). The
  // body is the code alone, with no name and no label.
  if (error.code === "label_contains_child_name") {
    return Response.json({ code: error.code }, { status: 422 });
  }
  if (
    error.code === "conflict" ||
    error.code === "duplicate_guardian_link" ||
    error.code === "last_guardian" ||
    error.code === "adult_cannot_move_with_links" ||
    error.code === "duplicate_email" ||
    error.code === "duplicate_phone"
  ) {
    return empty(409);
  }
  // A child cannot be moved, and a child's id is not confirmed to a caller who guesses it: the
  // answer is the one for a person that does not exist (spec Scope 6).
  if (error.code === "not_found" || error.code === "minor_not_movable") {
    return empty(404);
  }
  if (
    error.code === "invalid_input" ||
    error.code === "invalid_guardian" ||
    error.code === "invalid_date" ||
    error.code === "invalid_name" ||
    error.code === "invalid_declaration" ||
    error.code === "household_required" ||
    error.code === "invalid_email" ||
    error.code === "invalid_phone"
  ) {
    return empty(400);
  }
  return undefined;
}

// The mapper for the four child routes only (family records: children). It answers the six codes as a
// JSON body {code}, and a missing child as the empty 404; every other answer is statusForHouseholds'.
// Add-minor and link keep statusForHouseholds, whose invalid_date stays an empty 400 (pin 59).
export function statusForMinorWrites(error: PeopleError): Response | undefined {
  if (
    error.code === "same_household" ||
    error.code === "invalid_guardian" ||
    error.code === "invalid_date" ||
    error.code === "label_contains_child_name"
  ) {
    return Response.json({ code: error.code }, { status: 422 });
  }
  if (error.code === "duplicate_contact" || error.code === "version_conflict") {
    return Response.json({ code: error.code }, { status: 409 });
  }
  if (error.code === "not_found") {
    return empty(404);
  }
  return statusForHouseholds(error);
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

export function householdRoutes(deps: HouseholdDeps): GateRoute[] {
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
    extraEntitlements: readonly EntitlementKey[] = [],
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

    for (const key of extraEntitlements) {
      const blocked = await guardEntitlement(
        { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
        scope,
        key,
      );
      if (blocked !== null) {
        return blocked;
      }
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
    extraEntitlements: readonly EntitlementKey[] = [],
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
    const scope = await communityScope(
      body.communitySlug,
      context,
      actor.userId,
      extraEntitlements,
    );
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return { ok: true, body, actor, scope };
  }

  function withNoStore(
    handler: (request: Request, context: RouteContext) => Promise<Response>,
  ): (request: Request, context: RouteContext) => Promise<Response> {
    return async (request, context) => {
      try {
        const response = await handler(request, context);
        response.headers.set("cache-control", "no-store");
        return response;
      } catch {
        const response = finish(request, empty(500));
        response.headers.set("cache-control", "no-store");
        return response;
      }
    };
  }

  // The sweeps after a child's delete or restore and after a household read (spec Purge): the family
  // sweep, then the person purge, which now takes children at 720 hours as well.
  async function sweepAfterChildWrite(
    scope: Scope,
    userId: string,
    context: RouteContext,
  ): Promise<void> {
    await sweepDeletedHouseholds(deps, scope, userId, context);
    await sweepDeletedContacts(deps, scope, userId, context);
  }

  async function list(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, listHouseholdsBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const allowed = await holdsPermission(tx, actor.userId, VIEW);
          if (!allowed) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: VIEW_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          if (body.status === "deleted") {
            const [canDelete, canRestricted] = await Promise.all([
              holdsPermission(tx, actor.userId, DELETE),
              holdsPermission(tx, actor.userId, RESTRICTED),
            ]);
            if (!canDelete || !canRestricted) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: DENIED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, empty(400));
            }
            const deleted = await listDeletedHouseholds(tx, deps.kms, deps.keyArn, {
              cursor: body.cursor ?? null,
              ...(body.limit !== undefined ? { limit: body.limit } : {}),
              actorUserId: actor.userId,
            });
            return finish(
              request,
              Response.json({ items: deleted.items, nextCursor: deleted.nextCursor }),
            );
          }

          const includeRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
          const result = await listHouseholds(tx, deps.kms, deps.keyArn, {
            cursor: body.cursor ?? null,
            ...(body.limit !== undefined ? { limit: body.limit } : {}),
            includeRestricted,
            includeLifeEventCount: includeRestricted,
            actorUserId: actor.userId,
            ...(body.status !== undefined ? { status: body.status } : {}),
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          response = finish(request, mapped);
        } else {
          response = finish(request, empty(500));
        }
      } else {
        response = finish(request, empty(500));
      }
    }

    if (response.status === 200) {
      await sweepDeletedHouseholds(deps, scope, actor.userId, context);
    }
    return response;
  }

  async function read(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, readHouseholdBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const [canView, canRestricted] = await Promise.all([
            holdsPermission(tx, actor.userId, VIEW),
            holdsPermission(tx, actor.userId, RESTRICTED),
          ]);
          if (!canView && !canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: VIEW_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const includeRestricted = canRestricted;
          // A child's id and label are for a Community Admin only (ADR 0017). Everyone else sees
          // how many children the family has; people.restricted.read alone shows no child.
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          const result = await readHouseholdDetail(tx, deps.kms, deps.keyArn, {
            householdId: body.householdId,
            includeRestricted,
            childView: isAdmin ? "admin" : "presence",
            actorUserId: actor.userId,
          });
          if (result === null) {
            return finish(request, empty(404));
          }
          // The hidden children of this family, ids and dates only, for a Community Admin (spec
          // Behaviour, Delete). Everyone else gets no deletedChildren key at all.
          if (isAdmin) {
            const deletedChildren = await listDeletedChildren(tx, body.householdId);
            return finish(request, Response.json({ ...result, deletedChildren }));
          }
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
    if (response.status === 200) {
      await sweepAfterChildWrite(scope, actor.userId, context);
    }
    return response;
  }

  async function create(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, createHouseholdBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const allowed = await holdsPermission(tx, actor.userId, MANAGE);
          if (!allowed) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: MANAGE_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await createHousehold(tx, deps.kms, deps.keyArn, {
            now: deps.now(),
            label: body.label ?? null,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result, { status: 201 }));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function rename(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, renameHouseholdBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const [canManage, canRestricted] = await Promise.all([
            holdsPermission(tx, actor.userId, MANAGE),
            holdsPermission(tx, actor.userId, RESTRICTED),
          ]);
          if (!canManage || !canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          // A family with a child is a Community Admin's to rename (spec O3). Anyone else is
          // refused whatever the label, before the label is compared with a child's name, so the
          // answer cannot be used to guess one.
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          if (!isAdmin && (await householdHasMinor(tx, body.householdId, { lock: "update" }))) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await renameHousehold(tx, deps.kms, deps.keyArn, {
            householdId: body.householdId,
            version: body.version,
            label: body.label,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function moveAdultMember(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, moveAdultBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const [canManage, canRestricted] = await Promise.all([
            holdsPermission(tx, actor.userId, MANAGE),
            holdsPermission(tx, actor.userId, RESTRICTED),
          ]);
          if (!canManage || !canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await moveAdult(tx, {
            personId: body.personId,
            householdId: body.householdId,
            version: body.version,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function addMinorMember(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, addMinorBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          // Adding a child needs the community_admin role in this community, and no permission
          // key stands in for it (ADR 0017, spec D3).
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          if (!isAdmin) {
            const canManage = await holdsPermission(tx, actor.userId, MANAGE);
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await addMinor(tx, deps.kms, deps.keyArn, {
            now: deps.now(),
            householdId: body.householdId,
            givenName: body.givenName,
            familyName: body.familyName,
            dateOfBirth: body.dateOfBirth,
            guardianId: body.guardianId,
            ...(body.rights !== undefined ? { rights: body.rights } : {}),
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result, { status: 201 }));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  // The gate the four child routes share with add-minor (ADR 0017, spec Behaviour, Who): a Community
  // Admin of this community passes; anyone else gets the denial row and the empty 403, before any
  // lookup of the child. The purpose is add-minor's.
  async function childGate(
    tx: AppTransaction,
    request: Request,
    actor: { userId: string },
    scope: Scope,
  ): Promise<Response | null> {
    const isAdmin = await isCommunityAdmin(tx, actor.userId);
    if (isAdmin) {
      return null;
    }
    const canManage = await holdsPermission(tx, actor.userId, MANAGE);
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: actor.userId,
      action: DENIED,
      purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
      targetIds: [scope.orgId, scope.communityId],
    });
    return finish(request, empty(403));
  }

  function childWriteFailure(request: Request, error: unknown): Response {
    if (error instanceof PeopleError) {
      const mapped = statusForMinorWrites(error);
      if (mapped !== undefined) {
        return finish(request, mapped);
      }
    }
    return finish(request, empty(500));
  }

  async function updateMinorHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, updateMinorBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const denied = await childGate(tx, request, actor, scope);
          if (denied !== null) {
            return denied;
          }
          // A field left out keeps its value; only clear removes one (spec O2).
          const fields = {
            ...(body.givenName !== undefined ? { givenName: body.givenName } : {}),
            ...(body.familyName !== undefined ? { familyName: body.familyName } : {}),
            ...(body.dateOfBirth !== undefined ? { dateOfBirth: body.dateOfBirth } : {}),
            ...(body.gender !== undefined ? { gender: body.gender } : {}),
            ...(body.address !== undefined ? { address: body.address } : {}),
            ...(body.email !== undefined ? { email: body.email } : {}),
            ...(body.phone !== undefined ? { phone: body.phone } : {}),
          };
          const result = await updateMinor(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            version: body.version,
            fields,
            clear: body.clear ?? [],
            actorUserId: actor.userId,
            now: deps.now(),
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      return childWriteFailure(request, error);
    }
  }

  async function moveMinorHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, moveMinorBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const denied = await childGate(tx, request, actor, scope);
          if (denied !== null) {
            return denied;
          }
          const result = await moveMinor(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            version: body.version,
            targetHouseholdId: body.targetHouseholdId,
            guardianId: body.guardianId,
            actorUserId: actor.userId,
            now: deps.now(),
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      return childWriteFailure(request, error);
    }
  }

  async function deleteMinorHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, deleteMinorBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const denied = await childGate(tx, request, actor, scope);
          if (denied !== null) {
            return denied;
          }
          const hidden = await hideMinor(tx, {
            personId: body.personId,
            version: body.version,
            actorUserId: actor.userId,
          });
          return finish(
            request,
            Response.json({
              version: hidden.version,
              purgeAfter: hidden.purgeAfter.toISOString(),
            }),
          );
        }),
      );
    } catch (error) {
      return childWriteFailure(request, error);
    }
    if (response.status === 200) {
      await sweepAfterChildWrite(scope, actor.userId, context);
    }
    return response;
  }

  async function restoreMinorHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, restoreMinorBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const denied = await childGate(tx, request, actor, scope);
          if (denied !== null) {
            return denied;
          }
          const restored = await restoreMinor(tx, {
            personId: body.personId,
            version: body.version,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json({ version: restored.version }));
        }),
      );
    } catch (error) {
      return childWriteFailure(request, error);
    }
    if (response.status === 200) {
      await sweepAfterChildWrite(scope, actor.userId, context);
    }
    return response;
  }

  async function addAdultMember(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, addAdultBody, [DIRECTORY_ENTITLEMENT]);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const [canManage, canRestricted] = await Promise.all([
            holdsPermission(tx, actor.userId, MANAGE),
            holdsPermission(tx, actor.userId, RESTRICTED),
          ]);
          if (!canManage || !canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await addAdult(tx, deps.kms, deps.keyArn, {
            now: deps.now(),
            householdId: body.householdId,
            givenName: body.givenName,
            familyName: body.familyName,
            email: body.email ?? null,
            phone: body.phone ?? null,
            dateOfBirth: body.dateOfBirth ?? null,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result, { status: 201 }));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function linkGuardianHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, linkGuardianBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          // A child's guardian links are a Community Admin's, on that role alone. An adult target
          // keeps the permission gate (and is then refused as an invalid guardian link). The gate
          // also comes first for a child, so a caller without the permissions gets one answer
          // whoever the target is.
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          const isChild = (await personIsMinor(tx, body.childId)) === true;
          if (!(isChild && isAdmin)) {
            const [canManage, canRestricted] = await Promise.all([
              holdsPermission(tx, actor.userId, MANAGE),
              holdsPermission(tx, actor.userId, RESTRICTED),
            ]);
            if (!canManage || !canRestricted) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, empty(403));
            }
          }
          if (isChild && !isAdmin) {
            // The answer for a person that does not exist: a child's id is not confirmed.
            return finish(request, empty(404));
          }
          // A child's id is not a guardian's either, and it gets the same answer from every caller
          // who passed the gate above, a Community Admin included (spec Scope 6).
          if ((await personIsMinor(tx, body.guardianId)) === true) {
            return finish(request, empty(404));
          }

          const rights =
            body.rights !== undefined
              ? {
                  consent: body.rights.consent,
                  pickup: body.rights.pickup,
                  view: body.rights.view,
                  manage: body.rights.manage,
                }
              : {
                  consent: true,
                  pickup: false,
                  view: true,
                  manage: false,
                };

          const result = await linkGuardian(tx, {
            now: deps.now(),
            householdId: body.householdId,
            guardianPersonId: body.guardianId,
            childPersonId: body.childId,
            ...rights,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result, { status: 201 }));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function unlinkGuardianHandler(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, unlinkGuardianBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          // A link to a child is a Community Admin's to remove, on that role alone (as for link).
          const isAdmin = await isCommunityAdmin(tx, actor.userId);
          const isChild =
            (await guardianLinkChildIsMinor(tx, {
              householdId: body.householdId,
              linkId: body.linkId,
            })) === true;
          if (!(isChild && isAdmin)) {
            const [canManage, canRestricted] = await Promise.all([
              holdsPermission(tx, actor.userId, MANAGE),
              holdsPermission(tx, actor.userId, RESTRICTED),
            ]);
            if (!canManage || !canRestricted) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: !canManage ? MANAGE_DENIAL_PURPOSE : RESTRICTED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, empty(403));
            }
          }
          if (isChild && !isAdmin) {
            // The answer for a link that does not exist.
            return finish(request, empty(404));
          }

          await unlinkGuardian(tx, {
            now: deps.now(),
            householdId: body.householdId,
            linkId: body.linkId,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json({}));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function statusHousehold(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, householdStatusBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const canView = await holdsPermission(tx, actor.userId, VIEW);
          if (!canView) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: VIEW_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canManage = await holdsPermission(tx, actor.userId, MANAGE);
          if (!canManage) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: MANAGE_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await setHouseholdStatus(tx, {
            householdId: body.householdId,
            version: body.version,
            status: body.status,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function deleteHouseholdHandler(
    request: Request,
    context: RouteContext,
  ): Promise<Response> {
    const prep = await prepare(request, context, householdDeleteBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const canView = await holdsPermission(tx, actor.userId, VIEW);
          if (!canView) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: VIEW_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canDelete = await holdsPermission(tx, actor.userId, DELETE);
          if (!canDelete) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: DENIED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
          if (!canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          let hidden: Awaited<ReturnType<typeof hideHousehold>>;
          try {
            hidden = await hideHousehold(tx, {
              householdId: body.householdId,
              version: body.version,
              actorUserId: actor.userId,
            });
          } catch (error) {
            // A family with a child answers the same code for everyone. Only a Community Admin with a
            // hidden child in this family is told so, by hiddenChild (spec Delete family, D4). Nothing
            // was written before the refusal, so the rollback changes nothing.
            if (error instanceof PeopleError && error.code === "household_has_children") {
              const isAdmin = await isCommunityAdmin(tx, actor.userId);
              if (isAdmin && (await listDeletedChildren(tx, body.householdId)).length > 0) {
                return finish(
                  request,
                  Response.json(
                    { code: "household_has_children", hiddenChild: true },
                    { status: 409 },
                  ),
                );
              }
            }
            throw error;
          }
          return finish(
            request,
            Response.json({
              householdId: hidden.householdId,
              version: hidden.version,
              purgeAfter: hidden.purgeAfter.toISOString(),
            }),
          );
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
    if (response.status === 200) {
      await sweepDeletedHouseholds(deps, scope, actor.userId, context);
    }
    return response;
  }

  async function restoreHouseholdHandler(
    request: Request,
    context: RouteContext,
  ): Promise<Response> {
    const prep = await prepare(request, context, householdRestoreBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    let response: Response;
    try {
      response = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const canView = await holdsPermission(tx, actor.userId, VIEW);
          if (!canView) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: VIEW_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canDelete = await holdsPermission(tx, actor.userId, DELETE);
          if (!canDelete) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: DENIED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
          if (!canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const restored = await restoreHousehold(tx, {
            householdId: body.householdId,
            version: body.version,
            actorUserId: actor.userId,
          });
          return finish(
            request,
            Response.json({
              householdId: restored.householdId,
              version: restored.version,
            }),
          );
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
    if (response.status === 200) {
      await sweepDeletedHouseholds(deps, scope, actor.userId, context);
    }
    return response;
  }

  async function readEmergencyContactsHandler(
    request: Request,
    context: RouteContext,
  ): Promise<Response> {
    const prep = await prepare(request, context, readEmergencyContactsBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const canRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
          if (!canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await readEmergencyContacts(tx, deps.kms, deps.keyArn, {
            householdId: body.householdId,
            actorUserId: actor.userId,
          });
          if (result === null) {
            return finish(request, empty(404));
          }
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  async function saveEmergencyContactsHandler(
    request: Request,
    context: RouteContext,
  ): Promise<Response> {
    const prep = await prepare(request, context, saveEmergencyContactsBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const canManage = await holdsPermission(tx, actor.userId, MANAGE);
          if (!canManage) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: MANAGE_DENIAL_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }
          const canRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
          if (!canRestricted) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, empty(403));
          }

          const result = await saveEmergencyContacts(tx, deps.kms, deps.keyArn, {
            householdId: body.householdId,
            version: body.version,
            contacts: body.contacts,
            actorUserId: actor.userId,
          });
          return finish(request, Response.json(result));
        }),
      );
    } catch (error) {
      if (error instanceof PeopleError) {
        const mapped = statusForHouseholds(error);
        if (mapped !== undefined) {
          return finish(request, mapped);
        }
      }
      return finish(request, empty(500));
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/households/list",
      surface: "tenant",
      billing: "read",
      handle: withNoStore((request, context) => list(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/read",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => read(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/create",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => create(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/rename",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => rename(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/move-adult",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => moveAdultMember(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/add-minor",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => addMinorMember(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/add-adult",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => addAdultMember(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/guardians/link",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => linkGuardianHandler(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/guardians/unlink",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => unlinkGuardianHandler(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/households/status",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => statusHousehold(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/delete",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => deleteHouseholdHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/restore",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => restoreHouseholdHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/emergency-contacts/read",
      surface: "tenant",
      billing: "read",
      handle: withNoStore((request, context) => readEmergencyContactsHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/emergency-contacts/save",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => saveEmergencyContactsHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/minor/update",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => updateMinorHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/minor/move",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => moveMinorHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/minor/delete",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => deleteMinorHandler(request, context)),
    },
    {
      method: "POST",
      pattern: "/v1/households/members/minor/restore",
      surface: "tenant",
      billing: "write",
      handle: withNoStore((request, context) => restoreMinorHandler(request, context)),
    },
  ];
}
