import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  enquiriesChildAttachmentOpenRequest,
  enquiriesChildFieldViewBody,
  type EnquiriesChildAttachmentOpenResponse,
  type EnquiriesChildFieldViewResponse,
} from "@community-hub/contracts/forms";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { FilesError, downloadExtensionFor, type FilesService } from "@community-hub/files";
import {
  CHILD_ATTACHMENT_PURPOSE,
  openChildAttachment,
  openChildField,
  prepareChildAttachment,
  prepareChildView,
  recordChildAttachmentDenial,
  recordChildViewFactorRefusal,
  type ChildViewAccess,
  type ChildViewRefusal,
} from "@community-hub/forms/child-view";
import type { FormSealer } from "@community-hub/forms";
import { consumeFreshFactor, readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, parse, presentedHostname } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type ViewSql = Parameters<typeof readSession>[0];

const FORMS_ENTITLEMENT: EntitlementKey = "module.forms";
const ENQUIRIES_VIEW = "enquiries.view";
// A child's link lasts a minute (ADR 0017, spec D3): shorter than an adult's five minutes.
const CHILD_ATTACHMENT_LINK_SECONDS = 60 as const;

export type ChildViewRouteDeps = {
  checkout: Checkout<ViewSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: FormSealer;
  /** The files service for a child's attachment open. Absent (no files variables): that open answers 503. */
  files?: ((sql: ViewSql) => FilesService) | undefined;
  /**
   * Test-only seams, read at request time like `files` (the submit route's `afterReplayCheck` and
   * `afterFilesChecked` work the same way). Unset in production. `afterFactorConsumed` runs after the
   * fresh factor is used up and before transaction B; `afterAuditRow` runs after transaction B
   * commits and before the link is signed.
   */
  afterFactorConsumed?: (() => void | Promise<void>) | undefined;
  afterAuditRow?: (() => void | Promise<void>) | undefined;
};

export type ChildViewChecks = {
  isCommunityAdmin: (tx: AppTransaction, userId: string) => Promise<boolean>;
  holdsPermission: (tx: AppTransaction, userId: string, permission: string) => Promise<boolean>;
};

/**
 * Only a Community Admin of this community opens a child's field, and only one who also holds
 * `enquiries.view`. An organisation owner or admin without that role here does not (ADR 0017). The
 * permission check is defence in depth: the built-in Community Admin role holds the whole catalogue,
 * so no grant the app can make reaches it alone. Both child routes use this one decision.
 */
export function childViewAccess(checks: ChildViewChecks): ChildViewAccess {
  return {
    async allowed(tx, userId) {
      return (
        (await checks.isCommunityAdmin(tx, userId)) &&
        (await checks.holdsPermission(tx, userId, ENQUIRIES_VIEW))
      );
    },
  };
}

const access = childViewAccess({ isCommunityAdmin, holdsPermission });

function refused(reason: ChildViewRefusal): Response {
  return empty(reason === "forbidden" ? 403 : 404);
}

// The Community Admin's View of one field of one child's form submission (spec "Per-field View").
// The steps and their order are those of `minor-view-routes.ts`:
//
//   hostname (404), session (401), body (400), community (403), the module.forms entitlement (403),
//   transaction A (role 403, then the child and the field 404), the fresh-check consume (403 with a
//   code), transaction B (role again, the one field, one audit row, 200).
//
// Transaction A comes first on purpose: a refused View never uses up a check. Every answer, errors
// included, carries Cache-Control: no-store. Nothing here logs a value, a label or a field key: a
// request line holds the path, the status and the request id.
export function enquiriesChildViewRoutes(deps: ChildViewRouteDeps): GateRoute[] {
  function respond(request: Request, response: Response): Response {
    response.headers.set("cache-control", "no-store");
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function view(request: Request): Promise<Response> {
    try {
      if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
        return respond(request, empty(404));
      }
      const token = bearer(request);
      if (token === undefined) {
        return respond(request, empty(401));
      }
      const session = await deps.checkout("identity", (sql) =>
        readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
      );
      if (session === null) {
        return respond(request, empty(401));
      }
      const body = await parse(request, enquiriesChildFieldViewBody);
      if (body === undefined) {
        return respond(request, empty(400));
      }
      const found = await deps.checkout("platform", (sql) =>
        findCommunityBySlug(sql, body.communitySlug),
      );
      if (found === null) {
        return respond(request, empty(403));
      }
      const scope = { orgId: found.organisationId, communityId: found.id };
      const blockedEntitlement = await guardEntitlement(
        { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
        scope,
        FORMS_ENTITLEMENT,
      );
      if (blockedEntitlement !== null) {
        return respond(request, blockedEntitlement);
      }
      const input = {
        actorUserId: session.userId,
        submissionId: body.submissionId,
        fieldKey: body.fieldKey,
      };

      const refusal = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, (tx) => prepareChildView(tx, access, input)),
      );
      if (refusal !== null) {
        return respond(request, refused(refusal));
      }

      const consumed = await deps.checkout("identity", (sql) =>
        consumeFreshFactor({
          sql,
          kms: deps.kms,
          keyArn: deps.keyArn,
          accessToken: token,
          now: deps.now(),
        }),
      );
      if (consumed.outcome !== "consumed") {
        // ADR 0017: a refused View is audited. One ids-only denial row, in its own transaction.
        // The answer is unchanged unless that write itself fails: then the route answers 500
        // (fail-closed; nothing is spent).
        await deps.checkout("app", (sql) =>
          withAppTransaction(sql, scope, (tx) => recordChildViewFactorRefusal(tx, input)),
        );
        const code = consumed.outcome === "recovery" ? "recovery_session" : "fresh_required";
        return respond(request, Response.json({ code }, { status: 403 }));
      }

      // The check is used up from here. A role revoked since transaction A, a submission deleted,
      // a database or KMS failure: the admin checks again.
      const answered = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const opened = await openChildField(tx, { access, sealer: deps.sealer }, input);
          if (!opened.ok) {
            return refused(opened.refusal);
          }
          const response: EnquiriesChildFieldViewResponse = { value: opened.value };
          return Response.json(response);
        }),
      );
      return respond(request, answered);
    } catch {
      return respond(request, empty(500));
    }
  }

  // A child's attachment (Task 19, ADR 0035, spec D3): one file field of a child's submission, opened
  // by a Community Admin with a fresh second factor each time. The order: hostname (404), session
  // (401), the files service (503 when absent), body (400), community (403), the module.forms
  // entitlement (403); transaction A (the role, then the lookup, each refusal with one
  // denial row); the fresh-check consume (403 with a code, with one denial row); transaction B (the
  // role again, the same lookup, one ids-only audit row); then the link, signed after that row
  // commits. The link lasts 60 seconds and is always an attachment, named from the verified type.
  // No bytes pass through the API, and nothing here logs a link or a name.
  async function attachment(request: Request): Promise<Response> {
    try {
      if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
        return respond(request, empty(404));
      }
      const token = bearer(request);
      if (token === undefined) {
        return respond(request, empty(401));
      }
      const session = await deps.checkout("identity", (sql) =>
        readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
      );
      if (session === null) {
        return respond(request, empty(401));
      }
      // The files service is checked after the hostname and the session, so a caller on the wrong
      // host learns nothing about the files variables (the same order as the adult open route).
      const filesFor = deps.files;
      if (filesFor === undefined) {
        return respond(request, empty(503));
      }
      const body = await parse(request, enquiriesChildAttachmentOpenRequest);
      if (body === undefined) {
        return respond(request, empty(400));
      }
      const found = await deps.checkout("platform", (sql) =>
        findCommunityBySlug(sql, body.communitySlug),
      );
      if (found === null) {
        return respond(request, empty(403));
      }
      const scope = { orgId: found.organisationId, communityId: found.id };
      const blockedEntitlement = await guardEntitlement(
        { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
        scope,
        FORMS_ENTITLEMENT,
      );
      if (blockedEntitlement !== null) {
        return respond(request, blockedEntitlement);
      }
      const input = {
        actorUserId: session.userId,
        submissionId: body.submissionId,
        fieldKey: body.fieldKey,
      };

      const refusal = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, (tx) => prepareChildAttachment(tx, access, input)),
      );
      if (refusal !== null) {
        return respond(request, refused(refusal));
      }

      const consumed = await deps.checkout("identity", (sql) =>
        consumeFreshFactor({
          sql,
          kms: deps.kms,
          keyArn: deps.keyArn,
          accessToken: token,
          now: deps.now(),
        }),
      );
      if (consumed.outcome !== "consumed") {
        // ADR 0017: a refused open is audited. The denial row commits in its own transaction; if that
        // write fails the answer is 500 (fail-closed) and no link is made.
        await deps.checkout("app", (sql) =>
          withAppTransaction(sql, scope, (tx) =>
            recordChildViewFactorRefusal(tx, input, CHILD_ATTACHMENT_PURPOSE),
          ),
        );
        const code = consumed.outcome === "recovery" ? "recovery_session" : "fresh_required";
        return respond(request, Response.json({ code }, { status: 403 }));
      }
      await deps.afterFactorConsumed?.();

      // The check is used up from here. Transaction B checks the role and the file again, and writes
      // the audit row; a failed write throws, so no link is signed.
      const opened = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, (tx) => openChildAttachment(tx, access, input)),
      );
      if (!opened.ok) {
        return respond(request, refused(opened.refusal));
      }
      await deps.afterAuditRow?.();
      const extension = downloadExtensionFor(opened.contentType);
      if (extension === null) {
        // Every type a file field accepts has an extension; a type without one is a fault.
        throw new Error("a file type without a download extension");
      }
      // The fixed name: the reference and the field's number, never the visitor's file name.
      const filename = `${opened.reference}-${opened.fieldNumber}.${extension}`;
      let url: string;
      try {
        url = await deps.checkout("app", (sql) =>
          filesFor(sql).openUrl(scope, opened.fileId, "attachment", {
            purpose: "form_attachment",
            expiresSeconds: CHILD_ATTACHMENT_LINK_SECONDS,
            filename,
            cacheControl: "no-store",
          }),
        );
      } catch (error) {
        // The service refuses a file that stopped being ready after the audit row: no link, and the
        // refusal writes its one denial row (A5).
        if (error instanceof FilesError && error.code === "not_ready") {
          await deps.checkout("app", (sql) =>
            withAppTransaction(sql, scope, (tx) => recordChildAttachmentDenial(tx, input)),
          );
          return respond(request, empty(404));
        }
        throw error;
      }
      const response: EnquiriesChildAttachmentOpenResponse = {
        url,
        disposition: "attachment",
        expires_in: CHILD_ATTACHMENT_LINK_SECONDS,
      };
      return respond(request, Response.json(response));
    } catch {
      return respond(request, empty(500));
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/enquiries/child-field/view",
      surface: "tenant",
      billing: "read",
      handle: view,
    },
    {
      method: "POST",
      pattern: "/v1/enquiries/child-attachment/open",
      surface: "tenant",
      billing: "read",
      handle: attachment,
    },
  ];
}
