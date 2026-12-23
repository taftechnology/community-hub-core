import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  ENQUIRIES_EXPORT_LEFT_OUT_HEADER,
  ENQUIRIES_EXPORT_TRUNCATED_HEADER,
  enquiriesAttachmentOpenRequest,
  enquiriesDeleteBody,
  enquiriesExportBody,
  enquiriesGetBody,
  enquiriesListBody,
  enquiriesRecentBody,
  enquiriesSummaryBody,
  type EnquiriesAttachmentOpenResponse,
  type EnquiriesDeleteResponse,
  type EnquiriesGetResponse,
  type EnquiriesListResponse,
  type EnquiriesRecentResponse,
  type EnquiriesSummaryResponse,
} from "@community-hub/contracts/forms";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  ENQUIRY_PAGE_SIZE,
  FormsError,
  DEFAULT_TIME_ZONE,
  allFormsCsv,
  civilDayBounds,
  formCsv,
  listCells,
  shapeEnquiry,
  type EnquiriesRepository,
  type EnquiryCursor,
  type EnquiryFilters,
  type FormScope,
  type SubmissionsRepository,
} from "@community-hub/forms";
import {
  FilesError,
  dispositionFor,
  downloadExtensionFor,
  type FilesService,
} from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { discardAttachments, purgeAttachments } from "./forms-files-port.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { storedZone } from "./community-zone.js";
import { empty } from "./people-routes.js";

type EnquiriesSql = Parameters<typeof readSession>[0];

const DENIED = "forms.permission.denied";
const OPENED = "forms.attachment.opened";
// The adult link lasts five minutes (spec D3, the files service's OPEN_EXPIRES_SECONDS).
const ATTACHMENT_LINK_SECONDS = 300;
const VIEW = "enquiries.view";
const EXPORT = "enquiries.export";
const RESTRICTED_READ = "people.restricted.read";
const PEOPLE_VIEW = "people.view";
const FORMS_ENTITLEMENT: EntitlementKey = "module.forms";
const BASE = "/v1/enquiries";
const RECENT_COUNT = 3;

const READ = "forms.submission.read";
const READ_RESTRICTED = "forms.submission.read_restricted";
const DELETED = "forms.submission.deleted";
const EXPORTED = "forms.submissions.exported";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

/** What the routes need from a request's database connection. Built per request. */
export type EnquiriesPorts = {
  enquiries: EnquiriesRepository;
  submissions: Pick<SubmissionsRepository, "deleteSubmission">;
};

export type EnquiriesRouteDeps = {
  checkout: Checkout<EnquiriesSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  ports: (sql: EnquiriesSql) => EnquiriesPorts;
  /** The files service for the attachment open. Absent (no files variables): the open answers 503. */
  files?: ((sql: EnquiriesSql) => FilesService) | undefined;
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

/** The cursor is opaque to the client: the last row's time and id, nothing about its content. */
function encodeCursor(cursor: EnquiryCursor): string {
  return Buffer.from(
    JSON.stringify({ t: cursor.submittedAt.toISOString(), i: cursor.id }),
  ).toString("base64url");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(text: string): EnquiryCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as {
      t?: unknown;
      i?: unknown;
    };
    if (typeof parsed.t !== "string" || typeof parsed.i !== "string" || !UUID.test(parsed.i)) {
      return null;
    }
    const at = new Date(parsed.t);
    return Number.isNaN(at.getTime()) ? null : { submittedAt: at, id: parsed.i };
  } catch {
    return null;
  }
}

type FilterBody = {
  formId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  search?: string | undefined;
};

/** The body's calendar days are the community's days: `to` is inclusive, so it ends the next midnight. */
function filtersOf(body: FilterBody, zone: string): EnquiryFilters {
  return {
    ...(body.formId === undefined ? {} : { formId: body.formId }),
    ...(body.from === undefined ? {} : { from: civilDayBounds(body.from, zone).start }),
    ...(body.to === undefined ? {} : { before: civilDayBounds(body.to, zone).end }),
    ...(body.search === undefined ? {} : { search: body.search }),
  };
}

export function enquiriesRoutes(deps: EnquiriesRouteDeps): GateRoute[] {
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

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof FormsError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        default:
          return finish(request, empty(500));
      }
    }
    return finish(request, empty(500));
  }

  /** Ids only, in the transaction the read or write is already in, so the row commits with it. */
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
  async function deny(sql: EnquiriesSql, scope: FormScope, userId: string): Promise<void> {
    await withAppTransaction(sql, scope, (tx) =>
      record(tx, userId, DENIED, [scope.orgId, scope.communityId]),
    );
  }

  /** A refusal about one submission: its own transaction, the submission id as the only id. */
  async function denySubmission(
    sql: EnquiriesSql,
    scope: FormScope,
    userId: string,
    submissionId: string,
  ): Promise<void> {
    await withAppTransaction(sql, scope, (tx) => record(tx, userId, DENIED, [submissionId]));
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: FormScope;
    sql: EnquiriesSql;
    ports: EnquiriesPorts;
    /** The community's own time zone, else the default. */
    zone: string;
    /** The community's saved time zone, or null before its first save. */
    stored: string | null;
  }) => Promise<Response>;

  /**
   * The order is: hostname, JSON, session, strict body, entitlement, permissions, billing guard,
   * then the work. Entitlement runs before permission, so an unentitled community learns nothing
   * and no denial row is written for it. The billing guard acts on routes marked "write" only.
   */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    needs: readonly string[],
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
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          for (const permission of needs) {
            if (!(await holdsPermission(tx, userId, permission))) {
              return false;
            }
          }
          return true;
        });
        if (!allowed) {
          await deny(sql, scope, userId);
          return empty(403);
        }
        const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
        if (blockedBilling !== null) {
          return blockedBilling;
        }
        const stored = await storedZone(sql, scope);
        const zone = stored ?? DEFAULT_TIME_ZONE;
        return work({ body, userId, scope, sql, ports: deps.ports(sql), zone, stored });
      });
      return finish(request, response);
    } catch (error) {
      return mapError(request, error);
    }
  }

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      enquiriesListBody,
      [VIEW],
      async ({ body, scope, ports, zone, stored }) => {
        let cursor: EnquiryCursor | null = null;
        if (body.cursor !== undefined) {
          cursor = decodeCursor(body.cursor);
          if (cursor === null) {
            return empty(400);
          }
        }
        const result = await ports.enquiries.list(scope, {
          filters: filtersOf(body, zone),
          cursor,
          pageSize: ENQUIRY_PAGE_SIZE,
        });
        const response: EnquiriesListResponse = {
          // A child's row carries no name, email or phone: the repository never opened it.
          rows: result.rows.map((row) => ({
            id: row.id,
            reference: row.reference,
            formId: row.formId,
            formTitle: row.formTitle,
            submittedAt: row.submittedAt.toISOString(),
            isMinor: row.isMinor,
            name: row.name,
            email: row.email,
            phone: row.phone,
          })),
          total: result.total,
          nextCursor: result.nextCursor === null ? null : encodeCursor(result.nextCursor),
          timeZone: stored,
        };
        return answer(response);
      },
    );

  const summary = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, enquiriesSummaryBody, [VIEW], async ({ scope, ports, zone }) => {
      const result = await ports.enquiries.summary(scope, zone);
      const response: EnquiriesSummaryResponse = {
        total: result.total,
        thisWeek: result.thisWeek,
        today: result.today,
      };
      return answer(response);
    });

  const recent = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, enquiriesRecentBody, [VIEW], async ({ scope, ports }) => {
      const rows = await ports.enquiries.recent(scope, RECENT_COUNT);
      const response: EnquiriesRecentResponse = {
        rows: rows.map((row) => ({
          id: row.id,
          reference: row.reference,
          formTitle: row.formTitle,
          submittedAt: row.submittedAt.toISOString(),
          isMinor: row.isMinor,
          preview: row.preview.map((item) => ({ label: item.label, text: item.text })),
        })),
      };
      return answer(response);
    });

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      enquiriesGetBody,
      [VIEW],
      async ({ body, userId, scope, sql, ports }) => {
        const viewer = await withAppTransaction(sql, scope, async (tx) => ({
          canReadRestricted: await holdsPermission(tx, userId, RESTRICTED_READ),
          canViewContact: await holdsPermission(tx, userId, PEOPLE_VIEW),
          isCommunityAdmin: await isCommunityAdmin(tx, userId),
        }));
        const found = await ports.enquiries.get(scope, body.submissionId, {
          includeRestricted: viewer.canReadRestricted,
          onCommitting: async (tx, made) => {
            await record(tx, userId, READ, [made.id]);
            if (Object.keys(made.restricted).length > 0) {
              await record(tx, userId, READ_RESTRICTED, [made.id]);
            }
          },
        });
        const response: EnquiriesGetResponse = {
          id: found.id,
          reference: found.reference,
          formId: found.formId,
          formTitle: found.formTitle,
          versionNumber: found.versionNumber,
          submittedAt: found.submittedAt.toISOString(),
          isMinor: found.isMinor,
          personId: viewer.canViewContact ? found.personId : null,
          view: shapeEnquiry({
            definition: found.definition,
            isMinor: found.isMinor,
            confidential: found.confidential,
            restricted: found.restricted,
            viewer: {
              canReadRestricted: viewer.canReadRestricted,
              isCommunityAdmin: viewer.isCommunityAdmin,
            },
          }),
        };
        return answer(response);
      },
    );

  const exportCsv = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      enquiriesExportBody,
      [VIEW, EXPORT],
      async ({ body, userId, scope, ports, zone }) => {
        const result = await ports.enquiries.export(scope, filtersOf(body, zone), {
          onCommitting: (tx) => record(tx, userId, EXPORTED, [body.formId ?? scope.communityId]),
        });
        // A restricted answer is never read here, and a child's row is not in `result.rows`.
        const built =
          body.formId === undefined
            ? allFormsCsv(
                result.rows.map((row) => ({
                  reference: row.reference,
                  formTitle: row.formTitle,
                  submittedAt: row.submittedAt,
                  isMinor: false,
                  ...listCells(row.definition, row.confidential),
                })),
              )
            : formCsv(
                result.versions,
                result.rows.map((row) => ({
                  reference: row.reference,
                  submittedAt: row.submittedAt,
                  isMinor: false,
                  confidential: row.confidential,
                })),
              );
        const response = new Response(built.csv, {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="enquiries.csv"',
            [ENQUIRIES_EXPORT_LEFT_OUT_HEADER]: String(result.leftOut),
            [ENQUIRIES_EXPORT_TRUNCATED_HEADER]: String(result.truncated),
          },
        });
        return noStore(response);
      },
    );

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      enquiriesDeleteBody,
      [VIEW],
      async ({ body, userId, scope, sql, ports }) => {
        const files = deps.files?.(sql);
        const removed = await ports.submissions.deleteSubmission(scope, body.submissionId, {
          // The submission's attachments are marked discarded in the delete's transaction (spec, Deleting).
          onDeleting: (tx, fileIds) => discardAttachments(files, tx, scope, fileIds),
          onCommitting: (tx) => record(tx, userId, DELETED, [body.submissionId]),
        });
        if (!removed.deleted) {
          return empty(404);
        }
        // After the commit, before the answer: the objects and rows of those files go now.
        await purgeAttachments(files, scope, removed.fileIds, deps.log);
        const response: EnquiriesDeleteResponse = { deleted: true };
        return answer(response);
      },
    );

  /**
   * An adult's attachment: one short link, in the same order as the other reads (hostname, JSON,
   * session, body, entitlement, `enquiries.view`), then the lookup. A child's submission answers
   * the same 404 as an unknown id, but is the one 404 that writes a denial row (A22). A restricted
   * field also needs `people.restricted.read`, decided from the field before the file is looked at,
   * so a file and no file answer the same 403. The audit row commits before the link is signed; a
   * file that is not ready is refused here, before the audit row, so no open is recorded for it.
   */
  const attachment = (request: Request, context: RouteContext): Promise<Response> =>
    handle(
      request,
      context,
      enquiriesAttachmentOpenRequest,
      [VIEW],
      async ({ body, userId, scope, sql, ports }) => {
        // The files service is checked after the hostname, the session, the body and the permission
        // (the child route checks it right after the session), so a caller on the wrong host never
        // learns whether the files variables are set.
        const filesFor = deps.files;
        if (filesFor === undefined) {
          return empty(503);
        }
        const found = await ports.enquiries.attachment(scope, body.submissionId, body.fieldKey);
        if (found.kind === "none") {
          return empty(404);
        }
        if (found.kind === "child") {
          await denySubmission(sql, scope, userId, body.submissionId);
          return empty(404);
        }
        if (found.restricted) {
          const canRead = await withAppTransaction(sql, scope, (tx) =>
            holdsPermission(tx, userId, RESTRICTED_READ),
          );
          if (!canRead) {
            await deny(sql, scope, userId);
            return empty(403);
          }
        }
        if (found.kind === "unlinked") {
          return empty(404);
        }
        if (found.status !== "ready") {
          await denySubmission(sql, scope, userId, body.submissionId);
          return empty(404);
        }
        const extension = downloadExtensionFor(found.contentType);
        if (extension === null) {
          // Every type a file field accepts has an extension; a type without one is a fault.
          throw new FormsError("unavailable");
        }
        // The fixed name: the reference and the field's number, never the visitor's file name.
        const filename = `${found.reference}-${found.fieldNumber}.${extension}`;
        // The audit row commits before any link is signed: ids only. A failed write throws here,
        // so no URL is made and the store is not asked for one.
        await withAppTransaction(sql, scope, (tx) =>
          record(tx, userId, OPENED, [body.submissionId, found.fileId]),
        );
        let url: string;
        try {
          url = await filesFor(sql).openUrl(scope, found.fileId, "inline", {
            purpose: "form_attachment",
            expiresSeconds: ATTACHMENT_LINK_SECONDS,
            filename,
            cacheControl: "no-store",
          });
        } catch (error) {
          // The service still refuses a file that stopped being ready since the check above.
          if (error instanceof FilesError && error.code === "not_ready") {
            await denySubmission(sql, scope, userId, body.submissionId);
            return empty(404);
          }
          throw error;
        }
        const response: EnquiriesAttachmentOpenResponse = {
          url,
          disposition: dispositionFor(found.contentType, "inline"),
          expires_in: ATTACHMENT_LINK_SECONDS,
        };
        return answer(response);
      },
    );

  const read = "read" as const;
  const write = "write" as const;
  return [
    { method: "POST", pattern: `${BASE}/list`, surface: "tenant", billing: read, handle: list },
    {
      method: "POST",
      pattern: `${BASE}/summary`,
      surface: "tenant",
      billing: read,
      handle: summary,
    },
    { method: "POST", pattern: `${BASE}/recent`, surface: "tenant", billing: read, handle: recent },
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: read, handle: getOne },
    {
      method: "POST",
      pattern: `${BASE}/export`,
      surface: "tenant",
      billing: read,
      handle: exportCsv,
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
      pattern: `${BASE}/attachment/open`,
      surface: "tenant",
      billing: read,
      handle: attachment,
    },
  ];
}
