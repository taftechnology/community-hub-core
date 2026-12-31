import { holdsPermission } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  pastoralNotesCreateBody,
  pastoralNotesDeleteBody,
  pastoralNotesListBody,
  pastoralNotesUpdateBody,
  type PastoralNotesCreateResponse,
  type PastoralNotesDeleteResponse,
  type PastoralNotesListResponse,
  type PastoralNotesUpdateResponse,
  type PastoralNoteView,
} from "@community-hub/contracts/pastoral-notes";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { readSession, readSessionFreshness, readUserProfiles } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  createPastoralNote,
  deletePastoralNote,
  listPastoralNotes,
  PeopleError,
  readLinkedContacts,
  updatePastoralNote,
  type PastoralNote,
  type PastoralNoteOwner,
} from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type NotesSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const VIEW = "people.view";
const NOTES = "people.pastoral_notes";
const DENIED = "people.permission.denied";
const DENIAL_PURPOSE = "people.pastoral_note.access";
const BASE = "/v1/pastoral-notes";
/** The zone of a community that has not saved one. */
const DEFAULT_ZONE = "Australia/Sydney";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type PastoralNotesRouteDeps = {
  checkout: Checkout<NotesSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

type OwnerFields = { householdId?: string | undefined; personId?: string | undefined };

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

// The strict body has exactly one of the two.
function ownerOf(body: OwnerFields): PastoralNoteOwner {
  return body.householdId !== undefined
    ? { householdId: body.householdId }
    : { personId: body.personId! };
}

async function deny(
  tx: AppTransaction,
  userId: string,
  targetIds: readonly string[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: userId,
    action: DENIED,
    purpose: DENIAL_PURPOSE,
    targetIds: [...targetIds],
  });
}

// The writers' names for one page, in a fixed number of queries. A writer who is no longer an
// active member of the community has no name. A member is named by their linked adult contact,
// else by their account name when they have no linked contact, as in Users & Roles. A linked
// contact that cannot be named (a child or a hidden one) gives no name at all. Never an email
// address and never a user id.
async function namedNotes(
  deps: PastoralNotesRouteDeps,
  tx: AppTransaction,
  callerUserId: string,
  notes: readonly PastoralNote[],
): Promise<PastoralNoteView[]> {
  const writerIds = [
    ...new Set(notes.flatMap((note) => (note.authorUserId === null ? [] : [note.authorUserId]))),
  ];
  const members = new Set<string>();
  const names = new Map<string, string>();
  if (writerIds.length > 0) {
    const memberRows = await tx<{ user_id: string }[]>`
      select m.user_id::text as user_id
      from app.organisation_members m
      where m.org_id = current_setting('app.org_id')::uuid
        and m.user_id = any(${writerIds}::uuid[])
        and m.status = 'active'
        and (
          exists (
            select 1 from app.organisation_role_grants g
            where g.org_id = m.org_id and g.user_id = m.user_id
          )
          or exists (
            select 1 from app.community_role_grants g
            where g.org_id = m.org_id
              and g.community_id = current_setting('app.community_id')::uuid
              and g.user_id = m.user_id
          )
        )
    `;
    for (const row of memberRows) {
      members.add(row.user_id);
    }
  }
  if (members.size > 0) {
    const links = await tx<{ user_id: string; person_id: string }[]>`
      select user_id::text as user_id, person_id::text as person_id
      from app.user_links
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and user_id = any(${[...members]}::uuid[])
    `;
    const contacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
      personIds: links.map((link) => link.person_id),
      includePhone: false,
      actorUserId: callerUserId,
      childView: "presence",
    });
    for (const link of links) {
      const contact = contacts.get(link.person_id);
      if (contact !== undefined && !contact.minor) {
        names.set(link.user_id, `${contact.given} ${contact.family}`.trim());
      }
    }
    const linked = new Set(links.map((link) => link.user_id));
    const unlinked = [...members].filter((id) => !linked.has(id));
    if (unlinked.length > 0) {
      const profiles = await deps.checkout("identity", (sql) =>
        readUserProfiles(sql, deps.kms, deps.keyArn, unlinked),
      );
      for (const id of unlinked) {
        const name = profiles.get(id)?.name;
        if (name !== undefined && name !== null && name.trim() !== "") {
          names.set(id, name);
        }
      }
    }
  }

  return notes.map((note) => {
    const author = note.authorUserId;
    const writer: PastoralNoteView["writer"] =
      author === null
        ? { kind: "imported", name: null }
        : members.has(author)
          ? { kind: "member", name: names.get(author) ?? null }
          : { kind: "former", name: null };
    return {
      noteId: note.noteId,
      version: note.version,
      body: note.body,
      writer,
      createdAt: note.createdAt.toISOString(),
      editedAt: note.version > 1 ? note.updatedAt.toISOString() : null,
      mine: author === callerUserId,
    };
  });
}

// The staff routes of pastoral notes (spec 2026-12-30-pastoral-notes, ADR 0053). The order is the
// plan's: hostname, JSON, session, strict body, community, the entitlement of the owner's kind,
// `people.view` with `people.pastoral_notes`, a session that was not made with a backup code, the
// billing guard on writes, then the work. A fresh second factor is not asked for. No support
// session reaches them: none is on SUPPORT_SESSION_ROUTES.
export function pastoralNotesRoutes(deps: PastoralNotesRouteDeps): GateRoute[] {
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
    if (error instanceof PeopleError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "not_note_writer":
          return finish(request, answer({ code: error.code }, 403));
        case "conflict":
        case "too_many":
          return finish(request, answer({ code: error.code }, 409));
        default:
          return finish(request, empty(500));
      }
    }
    return finish(request, empty(500));
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: Scope;
    sql: NotesSql;
  }) => Promise<Response>;

  function route<T extends OwnerFields & { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
    // A note's text is longer than the ordinary 4 KiB body.
    largeBody?: "pastoral-note",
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
      try {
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
        const found = await deps.checkout("platform", (sql) =>
          findCommunityBySlug(sql, body.communitySlug),
        );
        if (found === null) {
          return finish(request, empty(403));
        }
        const scope: Scope = { orgId: found.organisationId, communityId: found.id };
        const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
        const entitlement: EntitlementKey =
          body.householdId !== undefined ? "people.households" : "people.directory";
        const blockedEntitlement = await guardEntitlement(guardDeps, scope, entitlement);
        if (blockedEntitlement !== null) {
          return finish(request, blockedEntitlement);
        }
        const response = await deps.checkout("app", async (sql) => {
          // A refusal is audited in its own transaction, ids only.
          const refuse = () =>
            withAppTransaction(sql, scope, (tx) =>
              deny(tx, userId, [scope.orgId, scope.communityId]),
            );
          const allowed = await withAppTransaction(sql, scope, async (tx) => {
            return (
              (await holdsPermission(tx, userId, VIEW)) &&
              (await holdsPermission(tx, userId, NOTES))
            );
          });
          if (!allowed) {
            await refuse();
            return empty(403);
          }
          const freshness = await deps.checkout("identity", (identity) =>
            readSessionFreshness(identity, deps.kms, deps.keyArn, {
              accessToken: token,
              now: deps.now(),
            }),
          );
          if (freshness.recovery) {
            await refuse();
            return answer({ error: "recovery_session" }, 403);
          }
          const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
          if (blockedBilling !== null) {
            return blockedBilling;
          }
          try {
            return await work({ body, userId, scope, sql });
          } catch (error) {
            // The work's transaction rolled back, so this refusal needs its own.
            if (error instanceof PeopleError && error.code === "not_note_writer") {
              await refuse();
            }
            throw error;
          }
        });
        return finish(request, response);
      } catch (error) {
        return mapError(request, error);
      }
    }
    return {
      method: "POST",
      pattern: `${BASE}${path}`,
      surface: "tenant",
      billing,
      ...(largeBody === undefined ? {} : { largeBody }),
      handle,
    };
  }

  return [
    route("/list", "read", pastoralNotesListBody, async ({ body, userId, scope, sql }) => {
      const timeZone = (await storedZone(sql, scope)) ?? DEFAULT_ZONE;
      const response: PastoralNotesListResponse = await withAppTransaction(
        sql,
        scope,
        async (tx) => {
          const page = await listPastoralNotes(tx, deps.kms, deps.keyArn, {
            ...ownerOf(body),
            cursor: body.cursor,
            actorUserId: userId,
          });
          const notes = await namedNotes(deps, tx, userId, page.items);
          return { notes, nextCursor: page.nextCursor, timeZone };
        },
      );
      return answer(response);
    }),

    route(
      "/create",
      "write",
      pastoralNotesCreateBody,
      async ({ body, userId, scope, sql }) => {
        const response: PastoralNotesCreateResponse = await withAppTransaction(sql, scope, (tx) =>
          createPastoralNote(tx, deps.kms, deps.keyArn, {
            ...ownerOf(body),
            body: body.body,
            actorUserId: userId,
            now: deps.now(),
          }),
        );
        return answer(response);
      },
      "pastoral-note",
    ),

    route(
      "/update",
      "write",
      pastoralNotesUpdateBody,
      async ({ body, userId, scope, sql }) => {
        const now = deps.now();
        const saved = await withAppTransaction(sql, scope, (tx) =>
          updatePastoralNote(tx, deps.kms, deps.keyArn, {
            ...ownerOf(body),
            noteId: body.noteId,
            version: body.version,
            body: body.body,
            actorUserId: userId,
            now,
          }),
        );
        const response: PastoralNotesUpdateResponse = { ...saved, editedAt: now.toISOString() };
        return answer(response);
      },
      "pastoral-note",
    ),

    route("/delete", "write", pastoralNotesDeleteBody, async ({ body, userId, scope, sql }) => {
      await withAppTransaction(sql, scope, (tx) =>
        deletePastoralNote(tx, {
          ...ownerOf(body),
          noteId: body.noteId,
          actorUserId: userId,
        }),
      );
      const response: PastoralNotesDeleteResponse = { deleted: true };
      return answer(response);
    }),
  ];
}
