import {
  FILE_UPLOAD_EXPIRES_SECONDS,
  filesCompleteBody,
  filesUploadBody,
  type FileRejectedReason as WireReason,
  type FilesCompleteResponse,
  type FilesRejectedResponse,
  type FilesUploadResponse,
} from "@community-hub/contracts/files";
import { withAppTransaction } from "@community-hub/db";
import {
  FileRejected,
  FilesError,
  PURPOSES,
  purposeRule,
  requiredPermissions,
  type FileActor,
  type FileRejectedReason,
  type FilesService,
  type PurposeRule,
} from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import { FilesFailed } from "./files/s3-object-store.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";
import {
  auditDenied,
  auditWrite,
  callerOf,
  holds,
  supportInScope,
  type Caller,
} from "./support-actor.js";

type FilesSql = Parameters<typeof readSession>[0];

const UPLOADS = "/v1/files/uploads";
const COMPLETE = "/v1/files/uploads/complete";

type UploadModule = PurposeRule["module"];

// An upload is checked against its purpose's module. A purpose that does not exist, and an upload
// that is not there, are answered under Engagement's.
const DEFAULT_MODULE: UploadModule = "module.engagement";

// Where a refused permission is recorded, by the module of the purpose.
const DENIED: Record<UploadModule, string> = {
  "module.engagement": "engagement.permission.denied",
  "people.households": "people.permission.denied",
  "module.records": "records.permission.denied",
  "module.volunteers": "volunteers.permission.denied",
  "module.commerce": "commerce.permission.denied",
};

type Scope = { orgId: string; communityId: string };

/** The service calls these routes make. The service itself is built per request. */
export type FilesServiceLike = Pick<
  FilesService,
  "createUpload" | "completeUpload" | "uploadPurpose"
>;

export type FilesRouteDeps = {
  checkout: Checkout<FilesSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** Builds the files service on a checked-out `app` connection. Unset when files env is unset. */
  files?: ((sql: FilesSql) => FilesServiceLike) | undefined;
};

const WIRE_REASON: Record<FileRejectedReason, WireReason> = {
  wrong_type: "type",
  too_large: "size",
  missing: "missing",
  changed: "changed",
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

/** Throws the service's own refusal for a purpose only a visitor may upload, so it is audited. */
function refuseVisitorOnly(purpose: string): void {
  if (purposeRule(purpose)?.visitorUpload === true) {
    throw new FilesError("forbidden");
  }
}

export function filesRoutes(deps: FilesRouteDeps): GateRoute[] {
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
    moduleOf: (scope: Scope) => Promise<UploadModule>,
  ): Promise<{ scope: Scope; module: UploadModule } | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return caller.kind === "support" ? empty(404) : null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    if (!supportInScope(caller, scope)) {
      return empty(404);
    }
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    const module = await moduleOf(scope);
    const blockedEntitlement = await guardEntitlement(guardDeps, scope, module);
    if (blockedEntitlement !== null) {
      return blockedEntitlement;
    }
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
    return { scope, module };
  }

  type Prepared<T> =
    | {
        ok: true;
        body: T;
        caller: Caller;
        scope: Scope;
        module: UploadModule;
        build: (sql: FilesSql) => FilesServiceLike;
      }
    | { ok: false; response: Response };

  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    purposeOf: (
      body: T,
      scope: Scope,
      build: (sql: FilesSql) => FilesServiceLike,
    ) => Promise<string | null>,
  ): Promise<Prepared<T>> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return { ok: false, response: finish(request, empty(404)) };
    }
    const build = deps.files;
    if (build === undefined) {
      return { ok: false, response: finish(request, failure(503, "files_unavailable")) };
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
    const found = await communityScope(parsed.data.communitySlug, context, actor, async (scope) => {
      const purpose = await purposeOf(parsed.data, scope, build);
      return (purpose === null ? null : purposeRule(purpose))?.module ?? DEFAULT_MODULE;
    });
    if (found === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (found instanceof Response) {
      return { ok: false, response: finish(request, found) };
    }
    return { ok: true, body: parsed.data, caller: actor, ...found, build };
  }

  /**
   * The permissions the files service checks, read inside the caller's own tenant scope. A purpose
   * with a null permission (a visitor's form attachment) has none to hold, so it is skipped.
   */
  async function actorFor(sql: FilesSql, scope: Scope, caller: Caller): Promise<FileActor> {
    const needed = [
      ...new Set(Object.values(PURPOSES).flatMap((rule) => requiredPermissions(rule) ?? [])),
    ];
    const held = await withAppTransaction(sql, scope, async (tx) => {
      const out: string[] = [];
      for (const permission of needed) {
        if (await holds(tx, caller, permission)) {
          out.push(permission);
        }
      }
      return out;
    });
    return { userId: caller.userId, permissions: held };
  }

  /** Runs the call, and audits a permission denial with IDs only, as the bulletin routes do. */
  async function auditingDenial<R>(
    sql: FilesSql,
    scope: Scope,
    caller: Caller,
    module: UploadModule,
    run: () => Promise<R>,
  ): Promise<R> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof FilesError && error.code === "forbidden") {
        await withAppTransaction(sql, scope, (tx) =>
          auditDenied(tx, caller, scope, { action: DENIED[module], purpose: DENIED[module] }),
        );
      }
      throw error;
    }
  }

  /**
   * A staff upload writes no audit row. An operator's does: one support.session.action row, in the
   * same transaction as the upload step, so a failed audit write undoes the step. The service
   * is built on a handle whose `begin` opens a savepoint in that transaction. A rejected file keeps
   * its writes (the row is removed) and no action row is written, as for staff.
   */
  async function withSupportAction<R>(
    sql: FilesSql,
    scope: Scope,
    caller: Caller,
    pattern: string,
    build: (sql: FilesSql) => FilesServiceLike,
    call: (service: FilesServiceLike) => Promise<R>,
  ): Promise<R> {
    if (caller.kind !== "support") {
      return call(build(sql));
    }
    const rejected: { error: FileRejected | null } = { error: null };
    const result = await withAppTransaction(sql, scope, async (tx) => {
      const inTransaction = {
        begin: (fn: (savepoint: unknown) => Promise<unknown>) => tx.savepoint(fn as never),
      } as unknown as FilesSql;
      let value: R;
      try {
        value = await call(build(inTransaction));
      } catch (error) {
        if (error instanceof FileRejected) {
          rejected.error = error;
          return undefined as R;
        }
        throw error;
      }
      await auditWrite(tx, caller, pattern, scope.communityId, null);
      return value;
    });
    if (rejected.error !== null) {
      throw rejected.error;
    }
    return result;
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof FileRejected) {
      const body: FilesRejectedResponse = {
        error: "file_rejected",
        reason: WIRE_REASON[error.reason],
      };
      return finish(request, Response.json(body, { status: 422 }));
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
        case "store_failed":
          return finish(request, failure(502, "files_failed"));
      }
    }
    if (error instanceof FilesFailed) {
      return finish(request, failure(502, "files_failed"));
    }
    return finish(request, empty(500));
  }

  async function createUpload(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, filesUploadBody, (body) =>
      Promise.resolve(body.purpose),
    );
    if (!prep.ok) {
      return prep.response;
    }
    const { body, caller, scope, module, build } = prep;
    try {
      const result = await deps.checkout("app", async (sql) => {
        const actor = await actorFor(sql, scope, caller);
        return auditingDenial(sql, scope, caller, module, () => {
          // A visitor-only purpose is never created by a staff route, whatever the caller holds.
          refuseVisitorOnly(body.purpose);
          return withSupportAction(sql, scope, caller, context.pattern, build, (service) =>
            service.createUpload(scope, actor, {
              purpose: body.purpose,
              contentType: body.contentType,
              size: body.size,
            }),
          );
        });
      });
      const response: FilesUploadResponse = {
        uploadId: result.uploadId,
        url: result.post.url,
        fields: { ...result.post.fields },
        expiresAt: new Date(
          deps.now().getTime() + FILE_UPLOAD_EXPIRES_SECONDS * 1000,
        ).toISOString(),
      };
      return finish(request, Response.json(response));
    } catch (error) {
      return mapError(request, error);
    }
  }

  async function completeUpload(request: Request, context: RouteContext): Promise<Response> {
    const prep = await prepare(request, context, filesCompleteBody, (body, scope, build) =>
      deps.checkout("app", (sql) => build(sql).uploadPurpose(scope, body.uploadId)),
    );
    if (!prep.ok) {
      return prep.response;
    }
    const { body, caller, scope, module, build } = prep;
    try {
      const fileId = await deps.checkout("app", async (sql) => {
        const actor = await actorFor(sql, scope, caller);
        return auditingDenial(sql, scope, caller, module, () =>
          withSupportAction(sql, scope, caller, context.pattern, build, (service) =>
            service.completeUpload(scope, actor, body.uploadId),
          ),
        );
      });
      const response: FilesCompleteResponse = { fileId };
      return finish(request, Response.json(response));
    } catch (error) {
      return mapError(request, error);
    }
  }

  return [
    {
      method: "POST",
      pattern: UPLOADS,
      surface: "tenant",
      billing: "write",
      handle: (request, context) => createUpload(request, context),
    },
    {
      method: "POST",
      pattern: COMPLETE,
      surface: "tenant",
      billing: "write",
      handle: (request, context) => completeUpload(request, context),
    },
  ];
}
