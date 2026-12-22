import { holdsPermission, listMembersHoldingPermission } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  formsCreateBody,
  formsDeleteBody,
  formsDuplicateBody,
  formsGetBody,
  formsInstallReadyMadeBody,
  formsListBody,
  formsOriginsGetBody,
  formsOriginsSaveBody,
  formsPublishBody,
  formsRecipientCandidatesBody,
  formsSaveDraftBody,
  formsSetStatusBody,
  type FormDetailJson,
  type FormsDeleteResponse,
  type FormsInstallReadyMadeResponse,
  type FormsListResponse,
  type FormsOriginsResponse,
  type FormsRecipientCandidatesResponse,
} from "@community-hub/contracts/forms";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  FormsError,
  type FormDetail,
  type FormScope,
  type FormVersionRecord,
  type FormsRepository,
  readRecipientIdsIn,
  saveRecipientsIn,
  type OriginsRepository,
  type RecipientsRepository,
} from "@community-hub/forms";
import type { FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { authorNames, UNKNOWN_AUTHOR } from "./author-names.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { discardAttachments, purgeAttachments } from "./forms-files-port.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";

type FormsSql = Parameters<typeof readSession>[0];

const DENIED = "forms.permission.denied";
const MANAGE = "forms.manage";
const ENQUIRIES_VIEW = "enquiries.view";
const FORMS_ENTITLEMENT: EntitlementKey = "module.forms";
const BASE = "/v1/forms";

const CREATED = "forms.form.created";
const UPDATED = "forms.form.updated";
const PUBLISHED = "forms.form.published";
const STATUS_CHANGED = "forms.form.status_changed";
const DUPLICATED = "forms.form.duplicated";
const DELETED = "forms.form.deleted";
const ORIGINS_CHANGED = "forms.form.origins_changed";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** What the routes need from a request's database connection. Built per request. */
export type FormsPorts = {
  forms: Pick<
    FormsRepository,
    | "listForms"
    | "getForm"
    | "createForm"
    | "saveDraft"
    | "publish"
    | "setStatus"
    | "duplicateForm"
    | "deleteForm"
    | "installReadyMade"
  >;
  recipients: Pick<RecipientsRepository, "read" | "save">;
  origins: Pick<OriginsRepository, "read" | "save">;
};

export type FormsRouteDeps = {
  checkout: Checkout<FormsSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  ports: (sql: FormsSql) => FormsPorts;
  /**
   * Form file fields (FORM_UPLOADS_ENABLED). Read at each request: only the exact value true is on.
   * Off, the builder reads `uploads_available` as false and publishing a file field is refused.
   */
  uploadsEnabled?: boolean;
  /**
   * The files service for the delete's attachment release (spec, Deleting). Absent when no bucket is
   * set up: a form that holds no attachment then deletes as before, and one that does fails with 500
   * and deletes nothing.
   */
  files?: ((sql: FormsSql) => FilesService) | undefined;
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

function noStore(response: Response): Response {
  response.headers.set("cache-control", "private, no-store");
  return response;
}

function answer(body: unknown): Response {
  return noStore(Response.json(body));
}

/** A refusal that carries a code and, for a form save, the keys of the fields that failed. Never a value. */
function refusal(status: number, error: string, fields?: readonly string[]): Response {
  return noStore(
    Response.json(fields === undefined || fields.length === 0 ? { error } : { error, fields }, {
      status,
    }),
  );
}

function versionJson(version: FormVersionRecord | null): FormDetailJson["draft"] {
  if (version === null) {
    return null;
  }
  return {
    number: version.number,
    state: version.state,
    definition: version.definition as unknown as Record<string, unknown>,
    settings: version.settings as unknown as Record<string, unknown>,
    publishedAt: version.publishedAt === null ? null : version.publishedAt.toISOString(),
  };
}

/**
 * True when a field of type `file` sits anywhere in a definition's fields: at the top, inside a
 * section, or as a repeater column. Reads the saved shape only; no key, label or value is returned.
 */
function holdsFileField(fields: unknown): boolean {
  if (!Array.isArray(fields)) {
    return false;
  }
  return fields.some((field: unknown) => {
    if (typeof field !== "object" || field === null) {
      return false;
    }
    const node = field as Record<string, unknown>;
    return (
      node["type"] === "file" || holdsFileField(node["fields"]) || holdsFileField(node["columns"])
    );
  });
}

function detailJson(
  detail: FormDetail,
  recipientUserIds: readonly string[],
  uploadsAvailable: boolean,
): FormDetailJson {
  return {
    id: detail.id,
    slug: detail.slug,
    title: detail.title,
    description: detail.description,
    status: detail.status,
    rowVersion: detail.rowVersion,
    createdAt: detail.createdAt.toISOString(),
    updatedAt: detail.updatedAt.toISOString(),
    submissionCount: detail.submissionCount,
    draft: versionJson(detail.draft),
    published: versionJson(detail.published),
    recipientUserIds: [...recipientUserIds],
    uploads_available: uploadsAvailable,
  };
}

export function formsRoutes(deps: FormsRouteDeps): GateRoute[] {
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

  /** The form's detail for a response, with the builder's upload capability read at this request. */
  function detailBody(detail: FormDetail, recipientUserIds: readonly string[]): FormDetailJson {
    return detailJson(detail, recipientUserIds, deps.uploadsEnabled === true);
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof FormsError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "stale":
        case "duplicate":
          return finish(request, refusal(409, error.code));
        case "invalid_definition":
        case "date_kind_required":
        case "mapping_restricted":
        case "form_limit":
        case "rule_invalid":
        case "rule_unknown_field":
        case "rule_self_reference":
        case "rule_forward_reference":
        case "rule_source_type":
        case "rule_source_restricted":
        case "rule_source_in_repeater":
        case "rule_on_repeater_column":
        case "rule_unknown_option":
        case "rule_operator_mismatch":
        case "file_field_invalid":
        case "uploads_unavailable":
          return finish(request, refusal(422, error.code, error.fields));
        default:
          return finish(request, empty(500));
      }
    }
    return finish(request, empty(500));
  }

  /**
   * Appends one audit row in the transaction the repository write is already in (its
   * onCommitting hook), so the row and the change commit together or not at all.
   */
  async function record(
    tx: AppTransaction,
    userId: string,
    action: string,
    targetIds: readonly string[],
  ): Promise<void> {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: userId,
      action,
      purpose: action,
      targetIds,
    });
  }

  /** A denial writes nothing else, so it has a transaction of its own. */
  async function deny(sql: FormsSql, scope: FormScope, userId: string): Promise<void> {
    await withAppTransaction(sql, scope, (tx) =>
      record(tx, userId, DENIED, [scope.orgId, scope.communityId]),
    );
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: FormScope;
    sql: FormsSql;
    ports: FormsPorts;
  }) => Promise<Response>;

  /**
   * The order is: hostname, JSON, session, strict body, entitlement, permission, billing guard,
   * then the work. Entitlement runs before permission, so an unentitled community learns nothing
   * and no denial row is written for it. The billing guard acts on routes marked "write" only.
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
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return finish(request, empty(400));
    }
    const body = parsed.data;
    const userId = actor.userId;
    try {
      const found = await deps.checkout("platform", (sql) =>
        findCommunityBySlug(sql, body.communitySlug),
      );
      if (found === null) {
        return finish(request, empty(403));
      }
      const scope: FormScope = { orgId: found.organisationId, communityId: found.id };
      const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
      const blockedEntitlement = await guardEntitlement(guardDeps, scope, FORMS_ENTITLEMENT);
      if (blockedEntitlement !== null) {
        return finish(request, blockedEntitlement);
      }
      const response = await deps.checkout("app", async (sql) => {
        const allowed = await withAppTransaction(sql, scope, (tx) =>
          holdsPermission(tx, userId, MANAGE),
        );
        if (!allowed) {
          await deny(sql, scope, userId);
          return empty(403);
        }
        const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
        if (blockedBilling !== null) {
          return blockedBilling;
        }
        return work({ body, userId, scope, sql, ports: deps.ports(sql) });
      });
      return finish(request, response);
    } catch (error) {
      return mapError(request, error);
    }
  }

  /** True when every id still holds `enquiries.view` here (which also needs an active membership). */
  async function allHoldView(
    sql: FormsSql,
    scope: FormScope,
    userIds: readonly string[],
  ): Promise<boolean> {
    return withAppTransaction(sql, scope, async (tx) => {
      for (const id of new Set(userIds)) {
        if (!(await holdsPermission(tx, id, ENQUIRIES_VIEW))) {
          return false;
        }
      }
      return true;
    });
  }

  async function candidates(
    sql: FormsSql,
    scope: FormScope,
    userId: string,
  ): Promise<FormsRecipientCandidatesResponse["candidates"]> {
    return withAppTransaction(sql, scope, async (tx: AppTransaction) => {
      const holders = await listMembersHoldingPermission(tx, ENQUIRIES_VIEW);
      const names = await authorNames(tx, deps, userId, holders);
      return holders.map((id) => ({ userId: id, name: names.get(id) ?? UNKNOWN_AUTHOR }));
    });
  }

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsListBody, async ({ body, scope, ports }) => {
      const result = await ports.forms.listForms(scope, {
        ...(body.search === undefined ? {} : { search: body.search }),
        ...(body.status === undefined ? {} : { status: body.status }),
        ...(body.includeSystem === true ? { includeSystem: true } : {}),
      });
      const response: FormsListResponse = {
        forms: result.forms.map((row) => ({
          id: row.id,
          slug: row.slug,
          title: row.title,
          status: row.status,
          rowVersion: row.rowVersion,
          updatedAt: row.updatedAt.toISOString(),
          submissionCount: row.submissionCount,
        })),
        stats: { ...result.stats },
      };
      return answer(response);
    });

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsGetBody, async ({ body, scope, ports }) => {
      const detail = await ports.forms.getForm(scope, body.formId);
      const recipients = await ports.recipients.read(scope, body.formId);
      return answer(detailBody(detail, recipients));
    });

  const create = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsCreateBody, async ({ body, userId, scope, sql, ports }) => {
      const wanted = body.recipientUserIds;
      if (wanted !== undefined && !(await allHoldView(sql, scope, wanted))) {
        return refusal(422, "recipient_not_eligible");
      }
      let saved: string[] = [];
      const detail = await ports.forms.createForm(
        scope,
        {
          actorUserId: userId,
          title: body.title,
          description: body.description,
          definition: body.definition,
          settings: body.settings,
        },
        {
          onCommitting: async (tx, made) => {
            if (wanted !== undefined) {
              saved = await saveRecipientsIn(tx, made.id, wanted, deps.now());
            }
            await record(tx, userId, CREATED, [made.id]);
          },
        },
      );
      return answer(detailBody(detail, saved));
    });

  const saveDraft = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsSaveDraftBody, async ({ body, userId, scope, sql, ports }) => {
      const wanted = body.recipientUserIds;
      if (wanted !== undefined && !(await allHoldView(sql, scope, wanted))) {
        return refusal(422, "recipient_not_eligible");
      }
      let saved: readonly string[] = [];
      const detail = await ports.forms.saveDraft(
        scope,
        {
          formId: body.formId,
          expectedRowVersion: body.expectedRowVersion,
          title: body.title,
          description: body.description,
          definition: body.definition,
          settings: body.settings,
        },
        {
          onCommitting: async (tx, made) => {
            saved =
              wanted === undefined
                ? await readRecipientIdsIn(tx, made.id)
                : await saveRecipientsIn(tx, made.id, wanted, deps.now());
            await record(tx, userId, UPDATED, [made.id]);
          },
        },
      );
      return answer(detailBody(detail, saved));
    });

  const publish = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsPublishBody, async ({ body, userId, scope, ports }) => {
      const detail = await ports.forms.publish(
        scope,
        { formId: body.formId, expectedRowVersion: body.expectedRowVersion },
        {
          onCommitting: async (tx, made) => {
            // Runs after the definition checks (so a definition code wins, by PRIORITY) and inside the
            // publish transaction: a throw here rolls the publish back and the draft is unchanged.
            if (deps.uploadsEnabled !== true && holdsFileField(made.published?.definition.fields)) {
              throw new FormsError("uploads_unavailable");
            }
            await record(tx, userId, PUBLISHED, [made.id]);
          },
        },
      );
      return answer(detailBody(detail, await ports.recipients.read(scope, detail.id)));
    });

  const setStatus = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsSetStatusBody, async ({ body, userId, scope, ports }) => {
      const detail = await ports.forms.setStatus(
        scope,
        {
          formId: body.formId,
          action: body.action,
          ...(body.expectedRowVersion === undefined
            ? {}
            : { expectedRowVersion: body.expectedRowVersion }),
        },
        {
          onCommitting: async (tx, made) => {
            // A form cannot be switched on with a file field that cannot be uploaded to (A14). Inside the
            // status transaction: a throw here rolls the status change back, so the form stays as it was.
            if (
              made.status === "active" &&
              deps.uploadsEnabled !== true &&
              holdsFileField(made.published?.definition.fields)
            ) {
              throw new FormsError("uploads_unavailable");
            }
            await record(tx, userId, STATUS_CHANGED, [made.id]);
          },
        },
      );
      return answer(detailBody(detail, await ports.recipients.read(scope, detail.id)));
    });

  const duplicate = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsDuplicateBody, async ({ body, userId, scope, ports }) => {
      const detail = await ports.forms.duplicateForm(
        scope,
        { formId: body.formId, actorUserId: userId },
        { onCommitting: (tx, made) => record(tx, userId, DUPLICATED, [body.formId, made.id]) },
      );
      // A copy never carries the recipients.
      return answer(detailBody(detail, []));
    });

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsDeleteBody, async ({ body, userId, scope, sql, ports }) => {
      const files = deps.files?.(sql);
      // The form row is locked, its submissions counted, the permission checked and the delete
      // made in one transaction, so a submission cannot arrive between the check and the delete.
      const removed = await ports.forms.deleteForm(scope, body.formId, {
        // A content editor may archive a form with submissions but not destroy what they cannot read.
        onLocked: async (tx, { submissionCount }) =>
          submissionCount === 0 || (await holdsPermission(tx, userId, ENQUIRIES_VIEW)),
        onRefused: (tx) => record(tx, userId, DENIED, [scope.orgId, scope.communityId]),
        // Every attachment of the form's submissions is marked discarded in this transaction.
        onDeleting: (tx, fileIds) => discardAttachments(files, tx, scope, fileIds),
        onCommitting: (tx, gone) => record(tx, userId, DELETED, [gone.formId]),
      });
      if (removed.refused) {
        return empty(403);
      }
      // After the commit, in this request and before the answer: the objects and rows go now.
      await purgeAttachments(files, scope, removed.fileIds, deps.log);
      const response: FormsDeleteResponse = { submissionsDeleted: removed.submissionsDeleted };
      return answer(response);
    });

  const recipientCandidates = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsRecipientCandidatesBody, async ({ userId, scope, sql }) => {
      const response: FormsRecipientCandidatesResponse = {
        candidates: await candidates(sql, scope, userId),
      };
      return answer(response);
    });

  const originsGet = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsOriginsGetBody, async ({ scope, ports }) => {
      const response: FormsOriginsResponse = { origins: await ports.origins.read(scope) };
      return answer(response);
    });

  const originsSave = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsOriginsSaveBody, async ({ body, userId, scope, ports }) => {
      const saved = await ports.origins.save(scope, body.origins, deps.now(), {
        onCommitting: (tx) => record(tx, userId, ORIGINS_CHANGED, [scope.communityId]),
      });
      const response: FormsOriginsResponse = { origins: saved };
      return answer(response);
    });

  const installReadyMade = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, formsInstallReadyMadeBody, async ({ userId, scope, ports }) => {
      const result = await ports.forms.installReadyMade(
        scope,
        { actorUserId: userId },
        { onCommitting: (tx, made) => record(tx, userId, CREATED, made.ids) },
      );
      const response: FormsInstallReadyMadeResponse = { created: result.created };
      return answer(response);
    });

  const read = "read" as const;
  const write = "write" as const;
  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: read, handle: list },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: read, handle: getOne },
    {
      method: "POST",
      pattern: `${BASE}/create`,
      surface: "tenant",
      billing: write,
      largeBody: "forms",
      handle: create,
    },
    {
      method: "POST",
      pattern: `${BASE}/save-draft`,
      surface: "tenant",
      billing: write,
      largeBody: "forms",
      handle: saveDraft,
    },
    {
      method: "POST",
      pattern: `${BASE}/publish`,
      surface: "tenant",
      billing: write,
      handle: publish,
    },
    {
      method: "POST",
      pattern: `${BASE}/set-status`,
      surface: "tenant",
      billing: write,
      handle: setStatus,
    },
    {
      method: "POST",
      pattern: `${BASE}/duplicate`,
      surface: "tenant",
      billing: write,
      handle: duplicate,
    },
    {
      method: "POST",
      pattern: `${BASE}/delete`,
      surface: "tenant",
      billing: write,
      handle: remove,
    },
    {
      method: "POST",
      pattern: `${BASE}/recipient-candidates`,
      surface: "tenant",
      billing: read,
      handle: recipientCandidates,
    },
    {
      method: "POST",
      pattern: `${BASE}/origins/get`,
      surface: "tenant",
      billing: read,
      handle: originsGet,
    },
    {
      method: "POST",
      pattern: `${BASE}/origins/save`,
      surface: "tenant",
      billing: write,
      handle: originsSave,
    },
    {
      method: "POST",
      pattern: `${BASE}/install-ready-made`,
      surface: "tenant",
      billing: write,
      handle: installReadyMade,
    },
  ];
}
