import { holdsPermission } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { deletedItemBody, deletedItemsListBody } from "@community-hub/contracts/deleted-items";
import {
  volunteersChecksAddBody,
  volunteersChecksNumberBody,
  volunteersChecksRemoveBody,
  volunteersCreateBody,
  volunteersDeleteBody,
  volunteersDocumentsAddBody,
  volunteersDocumentsListBody,
  volunteersDocumentsOpenBody,
  volunteersDocumentsRemoveBody,
  volunteersIdentityCheckedBody,
  volunteersListBody,
  volunteersReadBody,
  volunteersStatusBody,
  volunteersUpdateBody,
  type VolunteersChecksAddResponse,
  type VolunteersChecksNumberResponse,
  type VolunteersChecksRemoveResponse,
  type VolunteersCreateResponse,
  type VolunteersDeleteResponse,
  type VolunteersDocumentsAddResponse,
  type VolunteersDocumentsListResponse,
  type VolunteersDocumentsOpenResponse,
  type VolunteersDocumentsRemoveResponse,
  type VolunteersListResponse,
  type VolunteersReadResponse,
  type VolunteersUpdateResponse,
} from "@community-hub/contracts/volunteers";
import {
  appendAuditEvent,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";
import { splitFullName } from "@community-hub/forms";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { openCommunityKeySession, PeopleError } from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";
import {
  DEFAULT_VOLUNTEERS_ZONE,
  VOLUNTEER_AUDIT,
  VolunteersError,
  addCheckIn,
  addDocumentsIn,
  createVolunteerIn,
  deleteVolunteer,
  deleteVolunteerNow,
  listDeletedVolunteers,
  restoreVolunteer,
  listDocumentsIn,
  listVolunteerDocumentsIn,
  listVolunteersIn,
  openCheckNumberIn,
  openDocumentIn,
  parseCheck,
  parseVolunteer,
  readVolunteerIn,
  removeCheckIn,
  removeDocumentIn,
  setIdentityCheckedIn,
  setVolunteerStatusIn,
  todayIn,
  updateVolunteerIn,
  type DocumentRow,
  type VolunteerDetail,
  type VolunteerInput,
  type VolunteerRow,
  type VolunteersSealer,
} from "@community-hub/volunteers";

import { deletedItemsRefusal, deletedListAnswer } from "./deleted-items.js";
import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import { resolveContactIn } from "./forms-contact-port.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type VolunteersSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "volunteers.manage";
const VOLUNTEERS_ENTITLEMENT: EntitlementKey = "module.volunteers";
const BASE = "/v1/volunteers";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type VolunteersFiles = Pick<
  FilesService,
  "claimForAttach" | "discard" | "prepareAttach" | "openUrl" | "sweepStale"
>;

export type VolunteersRouteDeps = {
  checkout: Checkout<VolunteersSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: VolunteersSealer;
  /** Absent when no bucket is set up: the routes that need files then answer 500. */
  files?: ((sql: VolunteersSql) => VolunteersFiles) | undefined;
};

/** The one answer for every person who can't be added. It never says why. */
class CannotAdd extends Error {
  constructor(readonly code: "cannot_add" | "already_volunteer" = "cannot_add") {
    super(code);
  }
}

/** Two names are the same when only capitals and spaces differ. */
function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/\s+/gu, "");
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const iso = (date: Date | null) => (date === null ? null : date.toISOString());

function rowBody(row: VolunteerRow) {
  return { ...row, ministryAreas: [...row.ministryAreas], createdAt: row.createdAt.toISOString() };
}

function detailBody(detail: VolunteerDetail) {
  return {
    ...detail,
    ministryAreas: [...detail.ministryAreas],
    createdAt: detail.createdAt.toISOString(),
    statusChangedAt: iso(detail.statusChangedAt),
    identityCheckedAt: iso(detail.identityCheckedAt),
    checks: detail.checks.map((check) => ({ ...check, createdAt: check.createdAt.toISOString() })),
  };
}

function documentBody(row: DocumentRow) {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

// The staff routes of volunteers (spec 2026-12-27-volunteers). The order is the records routes':
// hostname, JSON, session, strict body, community, the `module.volunteers` entitlement, the
// `volunteers.manage` permission (a refusal writes the module's denial row), the billing guard on
// writes, then the work. Which day it is comes from the community's zone, never from the browser.
export function volunteersRoutes(deps: VolunteersRouteDeps): GateRoute[] {
  // Every answer leaves through here, the empty refusals and the guards' too.
  function finish(request: Request, response: Response): Response {
    response.headers.set("cache-control", "private, no-store");
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  function mapError(request: Request, error: unknown): Response {
    const refused = deletedItemsRefusal(error);
    if (refused !== null) {
      return finish(request, refused);
    }
    if (error instanceof CannotAdd) {
      return finish(request, answer({ code: error.code }, 409));
    }
    if (error instanceof VolunteersError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "unavailable":
          return finish(request, empty(500));
        default:
          return finish(request, answer({ code: error.code }, 409));
      }
    }
    // A name, email, phone or address the people rules refuse.
    if (error instanceof PeopleError && error.code.startsWith("invalid_")) {
      return finish(request, empty(400));
    }
    // The upload went or changed before it could be saved: the same answer as one that is not ready.
    if (error instanceof FileRejected) {
      return finish(request, empty(409));
    }
    if (error instanceof FilesError) {
      switch (error.code) {
        case "forbidden":
          return finish(request, empty(403));
        case "not_found":
          return finish(request, empty(404));
        case "invalid_input":
          return finish(request, empty(400));
        case "not_ready":
          return finish(request, empty(409));
        default:
          return finish(request, empty(502));
      }
    }
    return finish(request, empty(500));
  }

  function filesOf(sql: VolunteersSql): VolunteersFiles {
    if (deps.files === undefined) {
      throw new Error("files_unavailable");
    }
    return deps.files(sql);
  }

  async function zoneOf(sql: VolunteersSql, scope: Scope): Promise<string> {
    return (await storedZone(sql, scope)) ?? DEFAULT_VOLUNTEERS_ZONE;
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: Scope;
    sql: VolunteersSql;
  }) => Promise<Response>;

  function route<T extends { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
  ): GateRoute {
    async function handle(request: Request, context: RouteContext): Promise<Response> {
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
      const token = bearer(request);
      if (token === undefined) {
        return finish(request, empty(401));
      }
      const session = await deps.checkout("identity", (sql) =>
        readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
      );
      if (session === null) {
        return finish(request, empty(401));
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return finish(request, empty(400));
      }
      const body = parsed.data;
      const userId = session.userId;
      try {
        const found = await deps.checkout("platform", (sql) =>
          findCommunityBySlug(sql, body.communitySlug),
        );
        if (found === null) {
          return finish(request, empty(403));
        }
        const scope: Scope = { orgId: found.organisationId, communityId: found.id };
        const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
        const blockedEntitlement = await guardEntitlement(guardDeps, scope, VOLUNTEERS_ENTITLEMENT);
        if (blockedEntitlement !== null) {
          return finish(request, blockedEntitlement);
        }
        const response = await deps.checkout("app", async (sql) => {
          const allowed = await withAppTransaction(sql, scope, async (tx) => {
            if (await holdsPermission(tx, userId, MANAGE)) {
              return true;
            }
            // A refusal is audited in its own transaction, ids only.
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: VOLUNTEER_AUDIT.denied,
              purpose: VOLUNTEER_AUDIT.denied,
              targetIds: [scope.orgId, scope.communityId],
            });
            return false;
          });
          if (!allowed) {
            return empty(403);
          }
          const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
          if (blockedBilling !== null) {
            return blockedBilling;
          }
          return work({ body, userId, scope, sql });
        });
        return finish(request, response);
      } catch (error) {
        return mapError(request, error);
      }
    }
    return { method: "POST", pattern: `${BASE}${path}`, surface: "tenant", billing, handle };
  }

  /** Deletes the objects of discarded files. Best effort: the next sweep in the community retries. */
  async function sweep(sql: VolunteersSql, scope: Scope): Promise<void> {
    try {
      await deps.files?.(sql).sweepStale(scope);
    } catch (error) {
      deps.log("volunteers_files_sweep_failed", {
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  async function todayOf(sql: VolunteersSql, scope: Scope): Promise<string> {
    return todayIn(deps.now(), await zoneOf(sql, scope));
  }

  async function fieldsOf(
    sql: VolunteersSql,
    scope: Scope,
    body: Parameters<typeof parseVolunteer>[0],
  ): Promise<{ fields: VolunteerInput; today: string }> {
    const today = await todayOf(sql, scope);
    return { fields: parseVolunteer(body, today), today };
  }

  /**
   * Finds the contact with the email, or makes one, and checks that the name is that contact's. A
   * match is never changed. Every refusal rolls the whole add back.
   */
  async function contactFor(
    tx: AppTransaction,
    body: {
      fullName: string;
      email: string;
      phone?: string | null | undefined;
      address?: string | null | undefined;
    },
  ): Promise<string> {
    const fullName = body.fullName.normalize("NFC").replace(/\s+/gu, " ").trim();
    const email = body.email.trim();
    const phone = body.phone?.trim() || null;
    const address = body.address?.trim() || null;
    const session = await openCommunityKeySession(tx, deps.kms, deps.keyArn, { create: true });
    const { emailBidx, phoneBidx } = await session.contactIndexes({ email, phone });
    if (fullName === "" || emailBidx === null || (phone !== null && phoneBidx === null)) {
      throw new VolunteersError("invalid_input");
    }
    const split = splitFullName(fullName);
    let personId: string;
    try {
      const resolved = await resolveContactIn(
        { kms: () => deps.kms, keyArn: deps.keyArn, now: deps.now },
        tx,
        {
          names: split === null ? null : { given: split.first, family: split.last },
          email,
          phone,
          address,
          emailBidx,
          phoneBidx,
          source: "volunteer_application",
          submissionId: newId(),
        },
      );
      if (resolved.kind === "none") {
        throw new CannotAdd();
      }
      personId = resolved.personId;
    } catch (error) {
      if (error instanceof PeopleError && error.code === "duplicate_deleted") {
        throw new CannotAdd();
      }
      throw error;
    }
    const [person] = await tx<{ given_name: string | null; family_name: string | null }[]>`
      select given_name, family_name
      from app.persons
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${personId}::uuid and is_minor = false and deleted_at is null
      for share
    `;
    if (
      person === undefined ||
      nameKey(`${person.given_name ?? ""}${person.family_name ?? ""}`) !== nameKey(fullName)
    ) {
      throw new CannotAdd();
    }
    return personId;
  }

  return [
    route("/list", "read", volunteersListBody, async ({ scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const rows = await withAppTransaction(sql, scope, (tx) =>
        listVolunteersIn(tx, { sealer: deps.sealer }, { today: todayIn(deps.now(), timeZone) }),
      );
      // Uploads that were never added are cleared here; a failure never changes the answer.
      await sweep(sql, scope);
      const response: VolunteersListResponse = { volunteers: rows.map(rowBody), timeZone };
      return answer(response);
    }),

    route("/read", "read", volunteersReadBody, async ({ body, scope, sql }) => {
      const today = await todayOf(sql, scope);
      const found = await withAppTransaction(sql, scope, async (tx) => {
        const volunteer = await readVolunteerIn(
          tx,
          { sealer: deps.sealer },
          { id: body.id, today },
        );
        const documents =
          volunteer === null
            ? null
            : await listVolunteerDocumentsIn(tx, { sealer: deps.sealer }, { volunteerId: body.id });
        return volunteer === null || documents === null ? null : { volunteer, documents };
      });
      if (found === null) {
        return empty(404);
      }
      const response: VolunteersReadResponse = {
        volunteer: detailBody(found.volunteer),
        documents: found.documents.map(documentBody),
      };
      return answer(response);
    }),

    route("/create", "write", volunteersCreateBody, async ({ body, userId, scope, sql }) => {
      // The volunteer's own rules, under 18 among them, are checked before anybody is looked up.
      const { fields } = await fieldsOf(sql, scope, body);
      try {
        const response: VolunteersCreateResponse = await withAppTransaction(
          sql,
          scope,
          async (tx) => {
            const personId = await contactFor(tx, body);
            try {
              return await createVolunteerIn(
                tx,
                { sealer: deps.sealer },
                { actorUserId: userId, now: deps.now(), personId, fields },
              );
            } catch (error) {
              if (error instanceof VolunteersError && error.code === "contact_gone") {
                throw new CannotAdd();
              }
              if (error instanceof VolunteersError && error.code === "already_volunteer") {
                throw new CannotAdd("already_volunteer");
              }
              throw error;
            }
          },
        );
        return answer(response);
      } catch (error) {
        if (error instanceof CannotAdd) {
          // Audited after the roll back, in its own transaction, ids only.
          await withAppTransaction(sql, scope, (tx) =>
            appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: VOLUNTEER_AUDIT.addRefused,
              purpose: VOLUNTEER_AUDIT.addRefused,
              targetIds: [scope.orgId, scope.communityId],
            }),
          );
        }
        throw error;
      }
    }),

    route("/update", "write", volunteersUpdateBody, async ({ body, userId, scope, sql }) => {
      const { fields, today } = await fieldsOf(sql, scope, body);
      await withAppTransaction(sql, scope, (tx) =>
        updateVolunteerIn(
          tx,
          { sealer: deps.sealer },
          {
            actorUserId: userId,
            id: body.id,
            version: body.version,
            fields,
            today,
            now: deps.now(),
          },
        ),
      );
      const response: VolunteersUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/status", "write", volunteersStatusBody, async ({ body, userId, scope, sql }) => {
      const today = await todayOf(sql, scope);
      await withAppTransaction(sql, scope, (tx) =>
        setVolunteerStatusIn(tx, {
          actorUserId: userId,
          id: body.id,
          status: body.status,
          today,
          now: deps.now(),
        }),
      );
      const response: VolunteersUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/delete", "write", volunteersDeleteBody, async ({ body, userId, scope, sql }) => {
      const deleted = await deleteVolunteer(sql, scope, { actorUserId: userId, id: body.id });
      if (!deleted) {
        return empty(404);
      }
      const response: VolunteersDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/deleted/list", "read", deletedItemsListBody, async ({ body, userId, scope, sql }) => {
      // A deleted contact's name follows the rule of the contacts' Deleted list.
      const mayNameDeletedContacts = await withAppTransaction(
        sql,
        scope,
        async (tx) =>
          (await holdsPermission(tx, userId, "people.view")) &&
          (await holdsPermission(tx, userId, "people.delete")),
      );
      const page = await listDeletedVolunteers(sql, { sealer: deps.sealer }, scope, {
        actorUserId: userId,
        mayNameDeletedContacts,
        cursor: body.cursor,
        limit: body.limit,
      });
      return deletedListAnswer(deps, sql, scope, userId, page);
    }),

    route("/restore", "write", deletedItemBody, async ({ body, userId, scope, sql }) => {
      await restoreVolunteer(sql, scope, { actorUserId: userId, id: body.id });
      return empty(204);
    }),

    route("/delete-now", "write", deletedItemBody, async ({ body, userId, scope, sql }) => {
      await deleteVolunteerNow(sql, filesOf(sql), scope, { actorUserId: userId, id: body.id });
      await sweep(sql, scope);
      return empty(204);
    }),

    route("/identity-checked", "write", volunteersIdentityCheckedBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        setIdentityCheckedIn(tx, {
          actorUserId: userId,
          id: body.id,
          checked: body.checked,
          now: deps.now(),
        }),
      );
      const response: VolunteersUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/checks/add", "write", volunteersChecksAddBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const check = parseCheck(body, await todayOf(sql, scope));
      const response: VolunteersChecksAddResponse = await withAppTransaction(sql, scope, (tx) =>
        addCheckIn(
          tx,
          { sealer: deps.sealer },
          { actorUserId: userId, volunteerId: body.volunteerId, check, now: deps.now() },
        ),
      );
      return answer(response);
    }),

    route("/checks/remove", "write", volunteersChecksRemoveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        removeCheckIn(tx, { actorUserId: userId, id: body.id }),
      );
      const response: VolunteersChecksRemoveResponse = { removed: true };
      return answer(response);
    }),

    route("/checks/number", "read", volunteersChecksNumberBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const found = await withAppTransaction(sql, scope, (tx) =>
        openCheckNumberIn(tx, { sealer: deps.sealer }, { actorUserId: userId, id: body.id }),
      );
      if (found === null) {
        return empty(404);
      }
      const response: VolunteersChecksNumberResponse = found;
      return answer(response);
    }),

    route("/documents/list", "read", volunteersDocumentsListBody, async ({ body, scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listDocumentsIn(tx, { sealer: deps.sealer }, { search: body.search, cursor: body.cursor }),
      );
      const response: VolunteersDocumentsListResponse = {
        documents: listed.documents.map((row) => ({
          ...documentBody(row),
          volunteerName: row.volunteerName,
        })),
        next: listed.next,
        timeZone,
      };
      return answer(response);
    }),

    route("/documents/add", "write", volunteersDocumentsAddBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      // The only object-store work of an add runs before the save transaction.
      for (const file of body.files) {
        await files.prepareAttach(scope, file.fileId, "volunteer_document");
      }
      const response: VolunteersDocumentsAddResponse = await withAppTransaction(sql, scope, (tx) =>
        addDocumentsIn(tx, { sealer: deps.sealer, files }, scope, {
          actorUserId: userId,
          volunteerId: body.volunteerId,
          documents: body.files,
          noChildDetails: body.noChildDetails,
          now: deps.now(),
        }),
      );
      return answer(response);
    }),

    route("/documents/open", "read", volunteersDocumentsOpenBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      const found = await withAppTransaction(sql, scope, (tx) =>
        openDocumentIn(tx, { sealer: deps.sealer }, { actorUserId: userId, id: body.id }),
      );
      if (found === null) {
        return empty(404);
      }
      const response: VolunteersDocumentsOpenResponse = {
        url: await files.openUrl(scope, found.fileId, "inline", { purpose: "volunteer_document" }),
      };
      return answer(response);
    }),

    route("/documents/remove", "write", volunteersDocumentsRemoveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      const removed = await withAppTransaction(sql, scope, (tx) =>
        removeDocumentIn(tx, files, scope, { actorUserId: userId, id: body.id }),
      );
      if (removed === null) {
        return empty(404);
      }
      await sweep(sql, scope);
      const response: VolunteersDocumentsRemoveResponse = { removed: true };
      return answer(response);
    }),
  ];
}
