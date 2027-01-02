import { randomUUID } from "node:crypto";

import { publicFormUploadRequest } from "@community-hub/contracts/forms";
import { withAppTransaction } from "@community-hub/db";
import {
  findActiveFormIn,
  FormsError,
  type ActiveForm,
  type FormDefinition,
  type FormScope,
} from "@community-hub/forms";
import type { FilesService } from "@community-hub/files";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import type { EntitlementGuardDeps } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import { PUBLIC_FORMS_UPLOAD } from "./gate.js";
import { createFormFilesFor } from "./forms-files-port.js";
import { FORMS_ENTITLEMENT, type FormsPublicPorts } from "./forms-public-routes.js";
import {
  bare,
  checkConfig,
  isJsonRequest,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  publicCors,
  rateLimited,
  readJsonBody,
  readOrigin,
  resolvePublicTarget,
  turnstileRefusal,
  unavailable,
  type PublicConfig,
  type TargetTracer,
} from "./public-submit-kit.js";
import type { TurnstileVerifier } from "./turnstile.js";

/**
 * The signed-out upload: the first of the two public steps of a form with a file field. It answers
 * the single-use token and a presigned POST; the browser sends the bytes straight to the bucket, and
 * the submit later claims the token. The request names no file.
 */

/** Ten a minute per address and community (spec: storage abuse and cost). */
export const FORMS_UPLOAD_LIMIT = { name: "forms.upload", windowSeconds: 60, limit: 10 } as const;
/** How many released or expired files one request discards: a bound, the next request takes the rest. */
const RELEASE_LIMIT = 50;
/** The live unclaimed uploads one community may hold (spec C4). */
const LIVE_UNCLAIMED_CAP = 100;

/** The steps a test may observe, in the order they run. Never a value. */
export type UploadStep = "release" | "count" | "create" | "link";

export type FormsUploadDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  /** FORM_UPLOADS_ENABLED. Off answers 503 before anything else is read. */
  readonly uploadsEnabled: boolean;
  /** The files service over one connection. Absent when the files variables are not set: 503. */
  readonly files: ((sql: unknown) => FilesService) | undefined;
  readonly ports: (sql: unknown) => FormsPublicPorts;
  readonly tracer?: TargetTracer;
  /** A named hook for the tests: told each step as it runs. A throw is a failure of that step. */
  readonly observe?: (step: UploadStep) => void;
};

const BODY_KEYS: ReadonlySet<string> = new Set(Object.keys(publicFormUploadRequest.shape));

/** The schema's own key names that failed, never a value the caller typed. */
function invalidFields(issues: readonly { readonly path: readonly PropertyKey[] }[]): string[] {
  const names = new Set<string>();
  for (const issue of issues) {
    const head = issue.path[0];
    if (typeof head === "string" && BODY_KEYS.has(head)) {
      names.add(head);
    }
  }
  return [...names];
}

/** Whether a field of the version is a file field, at the top level or inside a section. */
function isFileField(definition: FormDefinition, key: string): boolean {
  return definition.fields.some((item) =>
    item.type === "section"
      ? (item.fields ?? []).some((inner) => inner.key === key && inner.type === "file")
      : item.key === key && item.type === "file",
  );
}

export function formsUploadRoutes(deps: FormsUploadDeps): GateRoute[] {
  const targetDeps = {
    checkout: deps.checkout,
    now: deps.now,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };

  function finish(response: Response): Response {
    // The pattern, never the path or the query: a community id and a form slug stay out of logs.
    deps.log("request", {
      path: PUBLIC_FORMS_UPLOAD,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const upload: GateRoute["handle"] = async (request) => {
    // 1: the API hostname, the media type, the body and its schema.
    if (!onApiHostname(request, deps.apiHostname)) {
      return finish(bare(404));
    }
    if (!isJsonRequest(request)) {
      return finish(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return finish(jsonAnswer(400, { error: "invalid", fields: [] }));
    }
    const parsed = publicFormUploadRequest.safeParse(raw.value);
    if (!parsed.success) {
      return finish(
        jsonAnswer(400, { error: "invalid", fields: invalidFields(parsed.error.issues) }),
      );
    }
    const body = parsed.data;
    // 2: configuration, before anything is counted or called, then the Origin's syntax.
    if (!deps.uploadsEnabled || deps.files === undefined) {
      return finish(unavailable());
    }
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return finish(config.response);
    }
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return finish(notFound());
    }
    const originValue = origin.kind === "present" ? origin.origin : undefined;
    const cors = publicCors(originValue);
    const files = deps.files;
    try {
      // 3: Turnstile. Nothing is read from the database for a caller who has not solved it.
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return finish(refusal);
      }
      // 4: the target, with the same steps whatever is wrong.
      const target = await resolvePublicTarget<ActiveForm>(targetDeps, {
        communityId: body.community,
        origin: originValue,
        entitlement: FORMS_ENTITLEMENT,
        find: (tx) => findActiveFormIn(tx, body.form),
      });
      // 5: the limiter, only when a community was found, whatever else was wrong.
      const scope: FormScope | null = target.scope;
      if (scope !== null) {
        const within = await deps.checkout("app", (sql) =>
          deps
            .ports(sql)
            .limiter.hit(
              scope,
              FORMS_UPLOAD_LIMIT,
              limiterHash(config.key, body.community, config.address),
            ),
        );
        if (!within) {
          return finish(rateLimited());
        }
      }
      if (!target.ok || scope === null) {
        return finish(notFound());
      }
      const form = target.target;
      // 6: the version the visitor saw, and the field and its declared type.
      if (body.version !== form.version.number) {
        return finish(jsonAnswer(409, { error: "form_changed" }, cors));
      }
      if (!isFileField(form.version.definition, body.field)) {
        return finish(jsonAnswer(400, { error: "invalid", fields: ["field"] }, cors));
      }
      // 7: the bounded release, then the cap. The release is best effort: a failure is logged by class.
      const live = await deps.checkout("app", async (sql) => {
        const formFiles = createFormFilesFor(
          sql as Parameters<typeof createFormFilesFor>[0],
          files(sql),
          { now: deps.now },
        );
        try {
          deps.observe?.("release");
          await formFiles.releaseFiles(scope, { limit: RELEASE_LIMIT });
        } catch (error) {
          deps.log("forms_upload_release_failed", {
            errorClass: error instanceof Error ? error.constructor.name : typeof error,
          });
        }
        deps.observe?.("count");
        return formFiles.countLiveUnclaimed(scope);
      });
      if (live >= LIVE_UNCLAIMED_CAP) {
        return finish(unavailable());
      }
      // 8: two short transactions, neither holding a connection across the other or an S3 call.
      // The file row first (the visitor actor, created_by null), then the token that names it.
      const token = randomUUID();
      let orphan: string | null = null;
      try {
        deps.observe?.("create");
        const created = await deps.checkout("app", (sql) =>
          files(sql).createUpload(
            scope,
            { kind: "visitor" },
            {
              purpose: "form_attachment",
              contentType: body.content_type,
              size: body.size,
              sweep: false,
            },
          ),
        );
        orphan = created.uploadId;
        deps.observe?.("link");
        const row = await deps.checkout("app", (sql) =>
          createFormFilesFor(sql as Parameters<typeof createFormFilesFor>[0], files(sql), {
            now: deps.now,
          }).insertToken(scope, {
            id: token,
            formId: form.formId,
            versionId: form.version.id,
            fieldKey: body.field,
            fileId: created.uploadId,
          }),
        );
        return finish(
          jsonAnswer(
            200,
            {
              upload: row.id,
              expires_at: row.expiresAt.toISOString(),
              post: { url: created.post.url, fields: created.post.fields },
            },
            cors,
          ),
        );
      } catch (error) {
        // The form was deleted after step 4 read it: the answer for a form that is not there, and no
        // file row stays behind for it.
        if (error instanceof FormsError && error.code === "not_found" && orphan !== null) {
          const fileId = orphan;
          await deps.checkout("app", (sql) =>
            withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, (tx) =>
              files(sql).discard(tx, scope, fileId),
            ),
          );
          return finish(notFound());
        }
        // A file row that is never linked is an orphan the 24-hour sweep removes. The visitor retries.
        return finish(unavailable());
      }
    } catch (error) {
      if (error instanceof FormsError && error.code === "unavailable") {
        return finish(unavailable());
      }
      return finish(bare(500));
    }
  };

  return [
    {
      method: "POST",
      pattern: PUBLIC_FORMS_UPLOAD,
      surface: "tenant",
      billing: "exempt",
      handle: upload,
    },
  ];
}
