import { holdsPermission } from "@community-hub/access";
import {
  certificationsAttachBody,
  certificationsDeleteBody,
  certificationsListBody,
  certificationsReadBody,
  certificationsStatusBody,
  type CertificationsAttachResponse,
  type CertificationsDeleteResponse,
  type CertificationsListResponse,
  type CertificationsReadResponse,
  type CertificationsStatusResponse,
} from "@community-hub/contracts/certifications";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { FilesError, type FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  attachPdfIn,
  CERTIFICATE_AUDIT,
  deleteRequestIn,
  listRequestsIn,
  prepareAttachPdf,
  readAdultDetailsIn,
  RecordsError,
  setStatusIn,
  type RecordsSealer,
} from "@community-hub/records";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type CertSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "certifications.manage";
const HOUSEHOLDS_ENTITLEMENT: EntitlementKey = "people.households";
const BASE = "/v1/certifications";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type CertificationFiles = Pick<
  FilesService,
  "claimForAttach" | "discard" | "prepareAttach" | "sweepStale"
>;

export type CertificationsRouteDeps = {
  checkout: Checkout<CertSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: RecordsSealer;
  /** Absent when no bucket is set up: the routes that need files then answer 500. */
  files?: ((sql: CertSql) => CertificationFiles) | undefined;
};

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  const response = Response.json(body, { status });
  response.headers.set("cache-control", "private, no-store");
  return response;
}

// The staff routes for certificate requests (spec 2026-12-19-certifications). The order is the
// enquiries routes': hostname, JSON, session, strict body, community, the `people.households`
// entitlement, the permission (a refusal writes the module's denial row), the billing guard on
// writes, then the work. The entitlement runs first, so an unentitled community learns nothing and
// no denial row is written for it. A child's document type, person and purpose are never read here:
// the child's key is opened only by `certifications-child-view-routes.ts`.
export function certificationsRoutes(deps: CertificationsRouteDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof RecordsError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "forbidden":
          return finish(request, empty(403));
        case "needs_pdf":
          return finish(request, answer({ code: "needs_pdf" }, 409));
        case "file_in_use":
          return finish(request, answer({ code: "file_in_use" }, 409));
        default:
          return finish(request, empty(500));
      }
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

  function filesOf(sql: CertSql): CertificationFiles {
    if (deps.files === undefined) {
      throw new Error("files_unavailable");
    }
    return deps.files(sql);
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    scope: Scope;
    sql: CertSql;
  }) => Promise<Response>;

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
      const blockedEntitlement = await guardEntitlement(guardDeps, scope, HOUSEHOLDS_ENTITLEMENT);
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
            action: CERTIFICATE_AUDIT.denied,
            purpose: CERTIFICATE_AUDIT.denied,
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

  const list = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, certificationsListBody, async ({ body, userId, scope, sql }) => {
      const result = await withAppTransaction(sql, scope, (tx) =>
        listRequestsIn(tx, { sealer: deps.sealer }, { actorUserId: userId, status: body.status }),
      );
      // The sweep runs after commit; a failure is logged and never changes the answer.
      await sweep(sql, scope);
      const response: CertificationsListResponse = {
        rows: result.rows.map((row) => ({
          id: row.id,
          referenceNo: row.referenceNo,
          isChild: row.isChild,
          documentType: row.documentType,
          deliveryMethod: row.deliveryMethod,
          status: row.status,
          estimatedDays: row.estimatedDays,
          hasPdf: row.hasPdf,
          createdAt: row.createdAt.toISOString(),
          requester: row.requester,
        })),
        truncated: result.truncated,
        stats: result.stats,
        timeZone: await storedZone(sql, scope),
      };
      return answer(response);
    });

  const read = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, certificationsReadBody, async ({ body, userId, scope, sql }) => {
      const found = await withAppTransaction(sql, scope, (tx) =>
        readAdultDetailsIn(tx, { sealer: deps.sealer }, { actorUserId: userId, id: body.id }),
      );
      // A child's request, a missing id and another community's id answer alike.
      if (found === null) {
        return empty(404);
      }
      const response: CertificationsReadResponse = found;
      return answer(response);
    });

  const status = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, certificationsStatusBody, async ({ body, userId, scope, sql }) => {
      await withAppTransaction(sql, scope, (tx) =>
        setStatusIn(tx, {
          actorUserId: userId,
          id: body.id,
          status: body.status,
          estimatedDays: body.estimatedDays,
          now: deps.now(),
        }),
      );
      const response: CertificationsStatusResponse = { updated: true };
      return answer(response);
    });

  const attach = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, certificationsAttachBody, async ({ body, userId, scope, sql }) => {
      const files = filesOf(sql);
      // The only object-store work of an attach runs before the save transaction.
      await prepareAttachPdf(files, scope, body.fileId);
      await withAppTransaction(sql, scope, (tx) =>
        attachPdfIn(tx, files, scope, {
          actorUserId: userId,
          id: body.id,
          fileId: body.fileId,
          now: deps.now(),
        }),
      );
      // A replaced PDF was discarded in that transaction; the sweep deletes its object.
      await sweep(sql, scope);
      const response: CertificationsAttachResponse = { attached: true };
      return answer(response);
    });

  const remove = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, certificationsDeleteBody, async ({ body, userId, scope, sql }) => {
      const files = filesOf(sql);
      const deleted = await withAppTransaction(sql, scope, (tx) =>
        deleteRequestIn(tx, files, scope, { actorUserId: userId, id: body.id }),
      );
      if (!deleted) {
        return empty(404);
      }
      await sweep(sql, scope);
      const response: CertificationsDeleteResponse = { deleted: true };
      return answer(response);
    });

  /** Deletes the objects of discarded files. Best effort: the next sweep in the community retries. */
  async function sweep(sql: CertSql, scope: Scope): Promise<void> {
    try {
      await deps.files?.(sql).sweepStale(scope);
    } catch (error) {
      deps.log("certifications_files_sweep_failed", {
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  const readBilling = "read" as const;
  const writeBilling = "write" as const;
  return [
    {
      method: "POST",
      pattern: `${BASE}/list`,
      surface: "tenant",
      billing: readBilling,
      handle: list,
    },
    {
      method: "POST",
      pattern: `${BASE}/read`,
      surface: "tenant",
      billing: readBilling,
      handle: read,
    },
    {
      method: "POST",
      pattern: `${BASE}/status`,
      surface: "tenant",
      billing: writeBilling,
      handle: status,
    },
    {
      method: "POST",
      pattern: `${BASE}/attach`,
      surface: "tenant",
      billing: writeBilling,
      handle: attach,
    },
    {
      method: "POST",
      pattern: `${BASE}/delete`,
      surface: "tenant",
      billing: writeBilling,
      handle: remove,
    },
  ];
}
