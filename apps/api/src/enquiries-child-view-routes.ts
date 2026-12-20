import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  enquiriesChildFieldViewBody,
  type EnquiriesChildFieldViewResponse,
} from "@community-hub/contracts/forms";
import { withAppTransaction } from "@community-hub/db";
import {
  openChildField,
  prepareChildView,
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

export type ChildViewRouteDeps = {
  checkout: Checkout<ViewSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: FormSealer;
};

// Only a Community Admin of this community opens a child's field, and only one who also holds
// `enquiries.view`. An organisation owner or admin without that role here does not (ADR 0017).
const access: ChildViewAccess = {
  async allowed(tx, userId) {
    return (
      (await isCommunityAdmin(tx, userId)) && (await holdsPermission(tx, userId, ENQUIRIES_VIEW))
    );
  },
};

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

  return [
    {
      method: "POST",
      pattern: "/v1/enquiries/child-field/view",
      surface: "tenant",
      billing: "read",
      handle: view,
    },
  ];
}
