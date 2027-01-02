import { holdsPermission } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { deletedItemBody, deletedItemsListBody } from "@community-hub/contracts/deleted-items";
import {
  recordsCreateBody,
  recordsDeleteBody,
  recordsDocumentsAddBody,
  recordsDocumentsListBody,
  recordsDocumentsOpenBody,
  recordsDocumentsRemoveBody,
  recordsListBody,
  recordsReadBody,
  recordsUpdateBody,
  type RecordsCreateResponse,
  type RecordsDeleteResponse,
  type RecordsDocumentsAddResponse,
  type RecordsDocumentsListResponse,
  type RecordsDocumentsOpenResponse,
  type RecordsDocumentsRemoveResponse,
  type RecordsListResponse,
  type RecordsReadResponse,
  type RecordsUpdateResponse,
} from "@community-hub/contracts/records";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  addDocumentsIn,
  createRecordIn,
  deleteRecord,
  deleteRecordNow,
  listDeletedRecords,
  restoreRecord,
  listDocumentsIn,
  listRecordDocumentsIn,
  listRecordsIn,
  openDocumentIn,
  parseRecord,
  readRecordIn,
  RECORD_AUDIT,
  RecordsError,
  removeDocumentIn,
  todayIn,
  updateRecordIn,
  type DocumentRow,
  type RecordInput,
  type RecordRow,
  type RecordsSealer,
} from "@community-hub/records";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { deletedItemsRefusal, deletedListAnswer } from "./deleted-items.js";
import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type RecordsSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "records.manage";
const RECORDS_ENTITLEMENT: EntitlementKey = "module.records";
const BASE = "/v1/records";
/** The zone of a community that has not saved one. */
export const DEFAULT_RECORDS_ZONE = "Australia/Sydney";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type RecordsFiles = Pick<
  FilesService,
  "claimForAttach" | "discard" | "prepareAttach" | "openUrl" | "sweepStale"
>;

export type RecordsRouteDeps = {
  checkout: Checkout<RecordsSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: RecordsSealer;
  /** Absent when no bucket is set up: the routes that need files then answer 500. */
  files?: ((sql: RecordsSql) => RecordsFiles) | undefined;
};

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function recordBody(row: RecordRow) {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

function documentBody(row: DocumentRow) {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

function fieldsOf(body: Parameters<typeof parseRecord>[0]): RecordInput {
  const fields = parseRecord(body);
  if (fields === null) {
    throw new RecordsError("invalid_input");
  }
  return fields;
}

// The staff routes of parish records (spec 2026-12-27-records). The order is the certificate
// routes': hostname, JSON, session, strict body, community, the `module.records` entitlement, the
// `records.manage` permission (a refusal writes the module's denial row), the billing guard on
// writes, then the work. Which day it is comes from the community's zone, never from the browser.
export function recordsRoutes(deps: RecordsRouteDeps): GateRoute[] {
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
    if (error instanceof RecordsError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "forbidden":
          return finish(request, empty(403));
        case "conflict":
        case "limit_reached":
        case "file_in_use":
          return finish(request, answer({ code: error.code }, 409));
        default:
          return finish(request, empty(500));
      }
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

  function filesOf(sql: RecordsSql): RecordsFiles {
    if (deps.files === undefined) {
      throw new Error("files_unavailable");
    }
    return deps.files(sql);
  }

  async function zoneOf(sql: RecordsSql, scope: Scope): Promise<string> {
    return (await storedZone(sql, scope)) ?? DEFAULT_RECORDS_ZONE;
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: Scope;
    sql: RecordsSql;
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
        const blockedEntitlement = await guardEntitlement(guardDeps, scope, RECORDS_ENTITLEMENT);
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
              action: RECORD_AUDIT.denied,
              purpose: RECORD_AUDIT.denied,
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
  async function sweep(sql: RecordsSql, scope: Scope): Promise<void> {
    try {
      await deps.files?.(sql).sweepStale(scope);
    } catch (error) {
      deps.log("records_files_sweep_failed", {
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  return [
    route("/list", "read", recordsListBody, async ({ scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const rows = await withAppTransaction(sql, scope, (tx) =>
        listRecordsIn(tx, { today: todayIn(deps.now(), timeZone) }),
      );
      // Uploads that were never added are cleared here; a failure never changes the answer.
      await sweep(sql, scope);
      const response: RecordsListResponse = { records: rows.map(recordBody), timeZone };
      return answer(response);
    }),

    route("/read", "read", recordsReadBody, async ({ body, scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const found = await withAppTransaction(sql, scope, async (tx) => {
        const record = await readRecordIn(tx, {
          id: body.id,
          today: todayIn(deps.now(), timeZone),
        });
        const documents =
          record === null
            ? null
            : await listRecordDocumentsIn(tx, { sealer: deps.sealer }, { recordId: body.id });
        return record === null || documents === null ? null : { record, documents };
      });
      if (found === null) {
        return empty(404);
      }
      const response: RecordsReadResponse = {
        record: recordBody(found.record),
        documents: found.documents.map(documentBody),
      };
      return answer(response);
    }),

    route("/create", "write", recordsCreateBody, async ({ body, userId, scope, sql }) => {
      const fields = fieldsOf(body);
      const response: RecordsCreateResponse = await withAppTransaction(sql, scope, (tx) =>
        createRecordIn(tx, { actorUserId: userId, now: deps.now(), fields }),
      );
      return answer(response);
    }),

    route("/update", "write", recordsUpdateBody, async ({ body, userId, scope, sql }) => {
      const fields = fieldsOf(body);
      await withAppTransaction(sql, scope, (tx) =>
        updateRecordIn(tx, {
          actorUserId: userId,
          id: body.id,
          version: body.version,
          fields,
          now: deps.now(),
        }),
      );
      const response: RecordsUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/delete", "write", recordsDeleteBody, async ({ body, userId, scope, sql }) => {
      const deleted = await deleteRecord(sql, scope, { actorUserId: userId, id: body.id });
      if (!deleted) {
        return empty(404);
      }
      const response: RecordsDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/deleted/list", "read", deletedItemsListBody, async ({ body, userId, scope, sql }) => {
      const page = await listDeletedRecords(sql, scope, body);
      return deletedListAnswer(deps, sql, scope, userId, page);
    }),

    route("/restore", "write", deletedItemBody, async ({ body, userId, scope, sql }) => {
      await restoreRecord(sql, scope, { actorUserId: userId, id: body.id });
      return empty(204);
    }),

    route("/delete-now", "write", deletedItemBody, async ({ body, userId, scope, sql }) => {
      await deleteRecordNow(sql, filesOf(sql), scope, { actorUserId: userId, id: body.id });
      await sweep(sql, scope);
      return empty(204);
    }),

    route("/documents/list", "read", recordsDocumentsListBody, async ({ body, scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listDocumentsIn(
          tx,
          { sealer: deps.sealer },
          {
            timeZone,
            today: todayIn(deps.now(), timeZone),
            search: body.search,
            period: body.period,
            day: body.day,
            cursor: body.cursor,
          },
        ),
      );
      const response: RecordsDocumentsListResponse = {
        documents: listed.documents.map((row) => ({
          ...documentBody(row),
          recordTitle: row.recordTitle,
        })),
        next: listed.next,
        timeZone,
      };
      return answer(response);
    }),

    route("/documents/add", "write", recordsDocumentsAddBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      // The only object-store work of an add runs before the save transaction.
      for (const file of body.files) {
        await files.prepareAttach(scope, file.fileId, "record_document");
      }
      const response: RecordsDocumentsAddResponse = await withAppTransaction(sql, scope, (tx) =>
        addDocumentsIn(tx, { sealer: deps.sealer, files }, scope, {
          actorUserId: userId,
          recordId: body.recordId,
          documents: body.files,
          now: deps.now(),
        }),
      );
      return answer(response);
    }),

    route("/documents/open", "read", recordsDocumentsOpenBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      const found = await withAppTransaction(sql, scope, (tx) =>
        openDocumentIn(tx, { actorUserId: userId, id: body.id }),
      );
      if (found === null) {
        return empty(404);
      }
      const response: RecordsDocumentsOpenResponse = {
        url: await files.openUrl(scope, found.fileId, "inline", { purpose: "record_document" }),
      };
      return answer(response);
    }),

    route("/documents/remove", "write", recordsDocumentsRemoveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const files = filesOf(sql);
      const removed = await withAppTransaction(sql, scope, (tx) =>
        removeDocumentIn(tx, files, scope, { actorUserId: userId, id: body.id }),
      );
      if (removed === null) {
        return empty(404);
      }
      await sweep(sql, scope);
      const response: RecordsDocumentsRemoveResponse = { removed: true };
      return answer(response);
    }),
  ];
}
