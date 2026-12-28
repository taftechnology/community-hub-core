import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  AccessError,
  deleteBlockers,
  holdsPermission,
  isCommunityAdmin,
  readPersonForActor,
} from "@community-hub/access";
import {
  type AdultPersonListItem,
  createPersonBody,
  listPeopleBody,
  peopleSummaryBody,
  type PeopleSummaryResponse,
  personActivityBody,
  personFamilyBody,
  type PersonActivityEntry,
  type PersonActivityResponse,
  personDeleteBody,
  type PersonDeleteResponse,
  personRestoreBody,
  type PersonRestoreResponse,
  personStatusBody,
  readPersonBody,
  updatePersonBody,
} from "@community-hub/contracts/people";
import {
  personGroupsBody,
  type PersonGroup,
  type PersonGroupsResponse,
} from "@community-hub/contracts/groups";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { readEventTitlesIn } from "@community-hub/engagement";
import { readSubmissionFormTitlesIn } from "@community-hub/forms";
import { activeGroupsForPersons, listGroups, personIdsInGroup } from "@community-hub/groups";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  createPerson,
  guardianHasMinorLink,
  hidePerson,
  listDeletedPersons,
  listPersonActivity,
  readPersonFamily,
  listPersons,
  lockPersonForDelete,
  PeopleError,
  personIsMinor,
  readLinkedContacts,
  restorePerson,
  setPersonStatus,
  summarisePersons,
  updatePerson,
  type UpdatePersonChanges,
} from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { sweepDeletedContacts, type SweepDeps } from "./contact-sweep.js";
import { checkEntitlement, guardEntitlement } from "./entitlement-guard.js";
import { FORMS_ENTITLEMENT } from "./forms-public-routes.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type PeopleSql = Parameters<typeof readSession>[0];

const DENIED = "people.permission.denied";
const VIEW = "people.view";
const MANAGE = "people.manage";
const DELETE = "people.delete";
const RESTRICTED = "people.restricted.read";
const ADULT_VIEW_PURPOSE = "people.person.view";
const ENQUIRIES_VIEW = "enquiries.view";
const VOLUNTEERS_MANAGE = "volunteers.manage";
const DIRECTORY_ENTITLEMENT: EntitlementKey = "people.directory";
const GROUPS_BASIC_ENTITLEMENT: EntitlementKey = "groups.basic";
const HOUSEHOLDS_ENTITLEMENT: EntitlementKey = "people.households";

type Scope = { orgId: string; communityId: string };

export type PeopleLog = (message: string, fields?: Record<string, unknown>) => void;

export type PeopleDeps = {
  checkout: Checkout<PeopleSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: PeopleLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** The files service, for the sweep after a contact purge. Absent when no bucket is set up. */
  files?: SweepDeps["files"];
  /** The forms release after a contact purge (spec, Deleting). Absent when no bucket is set up. */
  releaseFiles?: SweepDeps["releaseFiles"];
};

export function empty(status: number): Response {
  return new Response(null, { status });
}

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

// These refusals answer 409 with a JSON `{ code }` body. Every other answer stays status-only.
function codedConflict(code: PeopleError["code"]): Response {
  return Response.json({ code }, { status: 409 });
}

// Postgres `40P01`: the contact's lock order met a concurrent guardian write.
function isDeadlock(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "40P01";
}

export function statusForPeople(error: PeopleError): Response | undefined {
  if (
    error.code === "linked_user" ||
    error.code === "pending_invitation" ||
    error.code === "sole_guardian" ||
    error.code === "duplicate_deleted" ||
    error.code === "household_has_children" ||
    error.code === "subject_hidden"
  ) {
    return codedConflict(error.code);
  }
  if (
    error.code === "duplicate_email" ||
    error.code === "duplicate_phone" ||
    error.code === "conflict" ||
    error.code === "too_many"
  ) {
    return empty(409);
  }
  if (
    error.code === "no_children_confirmation" ||
    error.code === "photo_unusable" ||
    error.code === "photo_not_allowed"
  ) {
    return Response.json({ error: error.code }, { status: 422 });
  }
  if (error.code === "not_found" || error.code === "life_event_not_found") {
    return empty(404);
  }
  if (
    error.code === "invalid_date" ||
    error.code === "invalid_declaration" ||
    error.code === "invalid_name" ||
    error.code === "invalid_email" ||
    error.code === "invalid_phone" ||
    error.code === "invalid_input" ||
    error.code === "household_required" ||
    error.code === "invalid_life_event"
  ) {
    return empty(400);
  }
  return undefined;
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

export function peopleRoutes(deps: PeopleDeps): GateRoute[] {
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
      DIRECTORY_ENTITLEMENT,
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

  async function list(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, listPeopleBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    const hasGroups = await checkEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      GROUPS_BASIC_ENTITLEMENT,
    );
    if (body.groupId !== undefined && !hasGroups) {
      return finish(request, noStore(empty(403)));
    }

    // Set only on the two 200 answers that sweep: the adult list and the Deleted list.
    let sweepAfter = false;
    const response = await deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        try {
          const isMinorsMode = body.kind === "minors";
          if (isMinorsMode) {
            // The children's list is for a Community Admin only: people.restricted.read covers
            // adults (ADR 0017). Everyone else gets 403 with an empty body.
            const isAdmin = await isCommunityAdmin(tx, actor.userId);
            if (!isAdmin) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: RESTRICTED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, noStore(empty(403)));
            }
            // The Minors tab sits behind people.households, as every other children route does.
            // It comes after the role check, so a caller who is not a Community Admin is refused
            // and audited whatever the community holds.
            const blockedEntitlement = await guardEntitlement(
              { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
              scope,
              HOUSEHOLDS_ENTITLEMENT,
            );
            if (blockedEntitlement !== null) {
              return finish(request, noStore(blockedEntitlement));
            }
            const result = await listPersons(tx, deps.kms, deps.keyArn, {
              kind: "minors",
              cursor: body.cursor ?? null,
              ...(body.limit !== undefined ? { limit: body.limit } : {}),
              childView: "admin",
              actorUserId: actor.userId,
            });
            return finish(request, noStore(Response.json(result)));
          }

          const allowed = await holdsPermission(tx, actor.userId, VIEW);
          if (!allowed) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: ADULT_VIEW_PURPOSE,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, noStore(empty(403)));
          }

          if (body.status === "deleted") {
            const canDelete = await holdsPermission(tx, actor.userId, DELETE);
            if (!canDelete) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: DENIED,
                targetIds: [scope.orgId, scope.communityId],
              });
              return finish(request, noStore(empty(400)));
            }
            const deleted = await listDeletedPersons(tx, {
              search: body.search ?? null,
              cursor: body.cursor ?? null,
              ...(body.limit !== undefined ? { limit: body.limit } : {}),
              actorUserId: actor.userId,
            });
            sweepAfter = true;
            return finish(
              request,
              noStore(Response.json({ items: deleted.items, nextCursor: deleted.nextCursor })),
            );
          }

          let personIds: string[] | undefined;
          if (body.groupId !== undefined) {
            // This list is adults only, so the group filter never carries a child's id.
            personIds = await personIdsInGroup(tx, body.groupId, { childView: "presence" });
          }

          const result = await listPersons(tx, deps.kms, deps.keyArn, {
            kind: "adults",
            search: body.search ?? null,
            cursor: body.cursor ?? null,
            ...(body.limit !== undefined ? { limit: body.limit } : {}),
            includeRestricted: false,
            actorUserId: actor.userId,
            now: deps.now(),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.source !== undefined ? { source: body.source } : {}),
            ...(personIds !== undefined ? { personIds } : {}),
          });

          let items: AdultPersonListItem[] = result.items;
          if (hasGroups) {
            const adultIds = result.items.map((item) => item.personId);
            const groupsMap = await activeGroupsForPersons(tx, adultIds, {
              childView: "presence",
            });
            items = result.items.map((item): AdultPersonListItem => ({
              ...item,
              // The list shows id and name only; role and colour are for the contact's own panel.
              groups: (groupsMap.get(item.personId) ?? []).map(({ id, name }) => ({ id, name })),
            }));
          }

          sweepAfter = true;
          return finish(request, noStore(Response.json({ items, nextCursor: result.nextCursor })));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, noStore(mapped));
            }
          }
          throw error;
        }
      }),
    );
    if (sweepAfter && response.status === 200) {
      await sweepDeletedContacts(deps, scope, actor.userId, context);
    }
    return response;
  }

  async function read(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, readPersonBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const canView = await holdsPermission(tx, actor.userId, VIEW);
        const canRestricted = await holdsPermission(tx, actor.userId, RESTRICTED);
        if (!canView && !canRestricted) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: ADULT_VIEW_PURPOSE,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, noStore(empty(403)));
        }

        try {
          const person = await readPersonForActor(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            actorUserId: actor.userId,
          });
          return finish(request, noStore(Response.json(person)));
        } catch (error) {
          if (error instanceof AccessError && error.code === "forbidden") {
            return finish(request, noStore(empty(404)));
          }
          if (error instanceof AccessError && error.code === "not_found") {
            return finish(request, noStore(empty(404)));
          }
          throw error;
        }
      }),
    );
  }

  // The family an adult contact is in, by name (the old site's "Member in <family>"). A family name
  // is restricted, so it needs what Family Records needs: people.households in the plan and
  // people.restricted.read. A child, and a contact that is not here, answer an empty 404 and are
  // recorded as a refusal.
  async function family(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personFamilyBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    const blockedEntitlement = await guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      HOUSEHOLDS_ENTITLEMENT,
    );
    if (blockedEntitlement !== null) {
      return finish(request, noStore(blockedEntitlement));
    }

    try {
      return await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const allowed = await holdsPermission(tx, actor.userId, RESTRICTED);
          if (!allowed) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return finish(request, noStore(empty(403)));
          }
          const result = await readPersonFamily(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            actorUserId: actor.userId,
          });
          if (result === null) {
            // One row for a child, a deleted, an unknown and another community's contact alike.
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: RESTRICTED,
              targetIds: [body.personId],
            });
            return finish(request, noStore(empty(404)));
          }
          return finish(request, noStore(Response.json(result)));
        }),
      );
    } catch {
      return finish(request, noStore(empty(500)));
    }
  }

  // A contact's activity log, for people.manage. The person must be an adult in this community: a
  // minor, a person in another community or organisation and one that does not exist all answer an
  // empty 404. Entries carry kinds, ids, field names and who, never a value or a family label. A
  // submitted form is named only to a holder of enquiries.view, in a community with module.forms.
  async function activity(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personActivityBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    // Read on its own: the app role can't read the plan inside the community's transaction.
    const hasForms = await checkEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      FORMS_ENTITLEMENT,
    );

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, MANAGE);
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

        try {
          const rows = await listPersonActivity(tx, body.personId);
          if (rows === null) {
            return finish(request, noStore(empty(404)));
          }
          // Volunteer lines are only for staff who manage volunteers; for others they are left out.
          const seesVolunteers =
            rows.some((row) => row.kind.startsWith("volunteer_")) &&
            (await holdsPermission(tx, actor.userId, VOLUNTEERS_MANAGE));
          // Guardian links are written on the child's row and never shown on an adult's.
          const shown = rows.filter(
            (row) =>
              row.kind !== "guardian_linked" &&
              row.kind !== "guardian_unlinked" &&
              (seesVolunteers || !row.kind.startsWith("volunteer_")),
          );

          const actorIds = [
            ...new Set(shown.flatMap((row) => (row.actorUserId === null ? [] : [row.actorUserId]))),
          ];
          const actorNames = new Map<string, string>();
          if (actorIds.length > 0) {
            const links = await tx<{ user_id: string; person_id: string }[]>`
              select user_id::text as user_id, person_id::text as person_id
              from app.user_links
              where org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
                and user_id = any(${actorIds}::uuid[])
            `;
            const contacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
              personIds: links.map((link) => link.person_id),
              includePhone: false,
              actorUserId: actor.userId,
              childView: "presence",
            });
            for (const link of links) {
              const contact = contacts.get(link.person_id);
              if (contact !== undefined && !contact.minor) {
                actorNames.set(link.user_id, `${contact.given} ${contact.family}`.trim());
              }
            }
          }

          const groups = shown.some((row) => row.kind.startsWith("group_"))
            ? await listGroups(tx, { includeArchived: true })
            : [];
          const groupNames = new Map(groups.map((group) => [group.id, group.name]));

          // Event titles are joined live, in this community only, never stored in the detail.
          const eventIds = shown.flatMap((row) =>
            row.kind === "event_rsvp" && row.detail !== null && "eventId" in row.detail
              ? [row.detail.eventId]
              : [],
          );
          const eventTitles =
            eventIds.length > 0
              ? await readEventTitlesIn(tx, scope, eventIds)
              : new Map<string, string>();

          // Form titles the same way, and only for a caller who may read enquiries (a title can say
          // something private about a person). Otherwise there is no query and no title.
          const submissionIds = shown.flatMap((row) =>
            row.kind === "form_submission" && row.detail !== null && "submissionId" in row.detail
              ? [row.detail.submissionId]
              : [],
          );
          const formTitles =
            hasForms &&
            submissionIds.length > 0 &&
            (await holdsPermission(tx, actor.userId, ENQUIRIES_VIEW))
              ? await readSubmissionFormTitlesIn(tx, scope, submissionIds)
              : new Map<string, string>();

          const items: PersonActivityEntry[] = shown.map((row) => {
            let detail: PersonActivityEntry["detail"] = row.detail;
            if (row.detail !== null && "groupId" in row.detail) {
              detail = { ...row.detail, groupName: groupNames.get(row.detail.groupId) ?? null };
            } else if (
              row.kind === "event_rsvp" &&
              row.detail !== null &&
              "eventId" in row.detail
            ) {
              detail = {
                ...row.detail,
                eventTitle: eventTitles.get(row.detail.eventId) ?? "an event",
              };
            } else if (row.detail !== null && "submissionId" in row.detail) {
              const formTitle = formTitles.get(row.detail.submissionId);
              if (formTitle !== undefined) {
                detail = { ...row.detail, formTitle };
              }
            }
            return {
              id: row.id,
              kind: row.kind as PersonActivityEntry["kind"],
              detail,
              actorName:
                row.actorUserId === null ? null : (actorNames.get(row.actorUserId) ?? null),
              actorKind: row.actorUserId === null ? "system" : "staff",
              occurredAt: row.occurredAt.toISOString(),
            };
          });
          const answer: PersonActivityResponse = { items };
          return finish(request, noStore(Response.json(answer)));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, noStore(mapped));
            }
          }
          throw error;
        }
      }),
    );
  }

  // A contact's groups, for people.view and the groups.basic entitlement (the entitlement first).
  // The person must be in this community and visible: another community's or organisation's id, a
  // hidden contact and one that does not exist all answer an empty 404. A child is listed, with its
  // groups and no role, for a Community Admin only; for anyone else it is the same 404. Who may see a
  // child comes from the caller's community_admin role, never from the body or the restricted-read
  // permission (ADR 0017).
  async function personGroupsRoute(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personGroupsBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    const hasGroups = await checkEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      GROUPS_BASIC_ENTITLEMENT,
    );
    if (!hasGroups) {
      return finish(request, noStore(empty(403)));
    }

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, VIEW);
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: ADULT_VIEW_PURPOSE,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, noStore(empty(403)));
        }

        const minor = await personIsMinor(tx, body.personId);
        if (minor === null) {
          return finish(request, noStore(empty(404)));
        }
        const isAdmin = await isCommunityAdmin(tx, actor.userId);
        if (minor && !isAdmin) {
          return finish(request, noStore(empty(404)));
        }

        const found = await activeGroupsForPersons(tx, [body.personId], {
          childView: isAdmin ? "admin" : "presence",
        });
        const groups = (found.get(body.personId) ?? []).map((group): PersonGroup => {
          const base = { id: group.id, name: group.name, colour: group.colour };
          // A child's role is never shown.
          return minor ? base : { ...base, role: group.role };
        });
        const answer: PersonGroupsResponse = { groups };
        return finish(request, noStore(Response.json(answer)));
      }),
    );
  }

  async function summary(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, peopleSummaryBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    const hasGroups = await checkEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      GROUPS_BASIC_ENTITLEMENT,
    );

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, VIEW);
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: ADULT_VIEW_PURPOSE,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, noStore(empty(403)));
        }

        try {
          const counts = await summarisePersons(tx, {
            addedSince: new Date(body.addedSince),
          });

          let groups: { id: string; name: string }[] | undefined;
          if (hasGroups) {
            const records = await listGroups(tx);
            groups = records.map((g) => ({ id: g.id, name: g.name }));
          }

          const responsePayload: PeopleSummaryResponse = {
            ...counts,
            ...(groups !== undefined ? { groups } : {}),
          };
          return finish(request, noStore(Response.json(responsePayload)));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, noStore(mapped));
            }
          }
          throw error;
        }
      }),
    );
  }

  async function create(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, createPersonBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, MANAGE);
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: DENIED,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, empty(403));
        }

        try {
          const result = await createPerson(tx, deps.kms, deps.keyArn, {
            now: deps.now(),
            declaredAdult: true,
            householdId: null,
            dateOfBirth: body.dateOfBirth ?? null,
            givenName: body.givenName,
            familyName: body.familyName,
            email: body.email ?? null,
            phone: body.phone ?? null,
            ...(body.gender !== undefined ? { gender: body.gender } : {}),
            ...(body.address !== undefined ? { address: body.address } : {}),
            actorUserId: actor.userId,
            ...(body.source !== undefined ? { source: body.source } : {}),
          });
          return finish(request, Response.json({ personId: result.personId }, { status: 201 }));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, mapped);
            }
          }
          throw error;
        }
      }),
    );
  }

  async function update(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, updatePersonBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, MANAGE);
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: DENIED,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, empty(403));
        }

        const changes: UpdatePersonChanges = {};
        if (body.givenName !== undefined) {
          changes.givenName = body.givenName;
        }
        if (body.familyName !== undefined) {
          changes.familyName = body.familyName;
        }
        if (body.email !== undefined) {
          changes.email = body.email;
        }
        if (body.phone !== undefined) {
          changes.phone = body.phone;
        }
        if (body.dateOfBirth !== undefined) {
          changes.dateOfBirth = body.dateOfBirth;
        }
        if (body.gender !== undefined) {
          changes.gender = body.gender;
        }
        if (body.address !== undefined) {
          changes.address = body.address;
        }
        if (body.source !== undefined) {
          changes.source = body.source;
        }

        try {
          const result = await updatePerson(tx, deps.kms, deps.keyArn, {
            personId: body.personId,
            version: body.version,
            changes,
            actorUserId: actor.userId,
            now: deps.now(),
          });
          return finish(request, Response.json({ version: result.version }));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, mapped);
            }
          }
          throw error;
        }
      }),
    );
  }

  async function status(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personStatusBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const allowed = await holdsPermission(tx, actor.userId, MANAGE);
        if (!allowed) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: DENIED,
            targetIds: [scope.orgId, scope.communityId],
          });
          return finish(request, empty(403));
        }

        try {
          const result = await setPersonStatus(tx, {
            personId: body.personId,
            version: body.version,
            status: body.status,
            actorUserId: actor.userId,
            now: deps.now(),
          });
          return finish(request, Response.json(result));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, mapped);
            }
          }
          throw error;
        }
      }),
    );
  }

  async function remove(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personDeleteBody);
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
              purpose: ADULT_VIEW_PURPOSE,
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

          try {
            // Lock order: the contact first (lockPersonForDelete, FOR UPDATE), then the blockers
            // under that lock, then hidePerson, which locks the contact's children by id.
            await lockPersonForDelete(tx, { personId: body.personId, version: body.version });
            // Only a Community Admin deletes an adult who guards a child who is a minor now (ADR
            // 0017). A refusal that said "only guardian" would tell anyone else that an adult guards a
            // child, so they get one empty 403 whether or not the adult is the only guardian, ahead of
            // the user-link, invitation and sole-guardian answers. It is read under the contact's
            // lock: a guardian link being added at the same moment locks the guardian (FOR SHARE)
            // first, so it is counted here or waits for this delete. The read takes no row lock, so
            // the order above (the contact, then its children by id) is unchanged. The audit row
            // names the adult and never a child.
            if (
              !(await isCommunityAdmin(tx, actor.userId)) &&
              (await guardianHasMinorLink(tx, body.personId))
            ) {
              await appendAuditEvent(tx, {
                actorKind: "user",
                actorId: actor.userId,
                action: DENIED,
                purpose: RESTRICTED,
                targetIds: [body.personId],
              });
              return finish(request, empty(403));
            }
            const blockers = await deleteBlockers(tx, body.personId);
            if (blockers.userLink) {
              throw new PeopleError("linked_user");
            }
            if (blockers.pendingInvitation) {
              throw new PeopleError("pending_invitation");
            }
            const hidden = await hidePerson(tx, {
              personId: body.personId,
              actorUserId: actor.userId,
            });
            const payload: PersonDeleteResponse = {
              personId: hidden.personId,
              version: hidden.version,
              purgeAfter: hidden.purgeAfter.toISOString(),
            };
            return finish(request, Response.json(payload));
          } catch (error) {
            if (error instanceof PeopleError) {
              const mapped = statusForPeople(error);
              if (mapped !== undefined) {
                return finish(request, mapped);
              }
            }
            throw error;
          }
        }),
      );
    } catch (error) {
      if (isDeadlock(error)) {
        return finish(request, empty(409));
      }
      throw error;
    }
    if (response.status === 200) {
      await sweepDeletedContacts(deps, scope, actor.userId, context);
    }
    return response;
  }

  async function restore(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, personRestoreBody);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, actor, scope } = prep;

    const response = await deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const canView = await holdsPermission(tx, actor.userId, VIEW);
        if (!canView) {
          await appendAuditEvent(tx, {
            actorKind: "user",
            actorId: actor.userId,
            action: DENIED,
            purpose: ADULT_VIEW_PURPOSE,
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

        try {
          const restored = await restorePerson(tx, {
            personId: body.personId,
            version: body.version,
            actorUserId: actor.userId,
          });
          const payload: PersonRestoreResponse = {
            personId: restored.personId,
            version: restored.version,
          };
          return finish(request, Response.json(payload));
        } catch (error) {
          if (error instanceof PeopleError) {
            const mapped = statusForPeople(error);
            if (mapped !== undefined) {
              return finish(request, mapped);
            }
          }
          throw error;
        }
      }),
    );
    if (response.status === 200) {
      await sweepDeletedContacts(deps, scope, actor.userId, context);
    }
    return response;
  }

  return [
    {
      method: "POST",
      pattern: "/v1/people/list",
      surface: "tenant",
      billing: "read",
      handle: list,
    },
    {
      method: "POST",
      pattern: "/v1/people/read",
      surface: "tenant",
      billing: "read",
      handle: read,
    },
    {
      method: "POST",
      pattern: "/v1/people/activity",
      surface: "tenant",
      billing: "read",
      handle: activity,
    },
    {
      method: "POST",
      pattern: "/v1/people/family",
      surface: "tenant",
      billing: "read",
      handle: family,
    },
    {
      method: "POST",
      pattern: "/v1/people/groups",
      surface: "tenant",
      billing: "read",
      handle: personGroupsRoute,
    },
    {
      method: "POST",
      pattern: "/v1/people/summary",
      surface: "tenant",
      billing: "read",
      handle: summary,
    },
    {
      method: "POST",
      pattern: "/v1/people/create",
      surface: "tenant",
      billing: "write",
      handle: create,
    },
    {
      method: "POST",
      pattern: "/v1/people/update",
      surface: "tenant",
      billing: "write",
      handle: update,
    },
    {
      method: "POST",
      pattern: "/v1/people/status",
      surface: "tenant",
      billing: "write",
      handle: status,
    },
    {
      method: "POST",
      pattern: "/v1/people/delete",
      surface: "tenant",
      billing: "write",
      handle: remove,
    },
    {
      method: "POST",
      pattern: "/v1/people/restore",
      surface: "tenant",
      billing: "write",
      handle: restore,
    },
  ];
}
