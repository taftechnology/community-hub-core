import { holdsPermission, isCommunityAdmin } from "@community-hub/access";
import {
  certificationsChildFieldViewBody,
  certificationsOpenBody,
  type CertificationsChildFieldViewResponse,
  type CertificationsOpenResponse,
} from "@community-hub/contracts/certifications";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { consumeFreshFactor, readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { CERTIFICATE_AUDIT, type RecordsSealer } from "@community-hub/records";
import {
  openChildField,
  openPdfIn,
  prepareChildView,
  type ChildViewAccess,
  type ChildViewRefusal,
} from "@community-hub/records/child-view";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, parse, presentedHostname } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type ViewSql = Parameters<typeof readSession>[0];

const HOUSEHOLDS_ENTITLEMENT: EntitlementKey = "people.households";
const MANAGE = "certifications.manage";

export type CertificationsChildViewRouteDeps = {
  checkout: Checkout<ViewSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: RecordsSealer;
  files?: ((sql: ViewSql) => Pick<FilesService, "openUrl">) | undefined;
};

// Only a Community Admin of this community, who also holds `certifications.manage`, opens a child's
// field or a child's PDF (ADR 0017, ADR 0042). A custom role holding the permission does not.
const access: ChildViewAccess = {
  async allowed(tx, userId) {
    return (await isCommunityAdmin(tx, userId)) && (await holdsPermission(tx, userId, MANAGE));
  },
};

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

function refused(reason: ChildViewRefusal, recovery: boolean): Response {
  if (reason === "forbidden") {
    return empty(403);
  }
  if (reason === "not_found") {
    return empty(404);
  }
  return Response.json({ code: recovery ? "recovery_session" : "fresh_required" }, { status: 403 });
}

// The Community Admin's View of one field of one child's request, and the open of a PDF. The steps
// of the View are those of `enquiries-child-view-routes.ts`:
//
//   hostname (404), session (401), body (400), community (403), the people.households entitlement
//   (403), transaction A (role 403, then the child and the field 404), the fresh-check consume (403
//   with a code), transaction B (role again, the one field, one audit row, 200).
//
// Transaction A comes first on purpose: a refused View never uses up a check. The PDF open is one
// route here because opening a child's PDF is the same View (role, then a fresh factor) and the
// module enforces both itself. Every answer carries no-store. Nothing here logs a value or a field.
export function certificationsChildViewRoutes(deps: CertificationsChildViewRouteDeps): GateRoute[] {
  function respond(request: Request, response: Response): Response {
    noStore(response);
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  /** The common front: hostname, session, body, community, entitlement. */
  async function front<T extends { communitySlug: string }>(
    request: Request,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
  ): Promise<
    | { response: Response }
    | { token: string; userId: string; body: T; scope: { orgId: string; communityId: string } }
  > {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return { response: respond(request, empty(404)) };
    }
    const token = bearer(request);
    if (token === undefined) {
      return { response: respond(request, empty(401)) };
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
    );
    if (session === null) {
      return { response: respond(request, empty(401)) };
    }
    const body = await parse(request, schema);
    if (body === undefined) {
      return { response: respond(request, empty(400)) };
    }
    const found = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql, body.communitySlug),
    );
    if (found === null) {
      return { response: respond(request, empty(403)) };
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const blocked = await guardEntitlement(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      HOUSEHOLDS_ENTITLEMENT,
    );
    if (blocked !== null) {
      return { response: respond(request, blocked) };
    }
    return { token, userId: session.userId, body, scope };
  }

  async function view(request: Request): Promise<Response> {
    try {
      const opened = await front(request, certificationsChildFieldViewBody);
      if ("response" in opened) {
        return opened.response;
      }
      const { token, userId, body, scope } = opened;
      const input = { actorUserId: userId, requestId: body.id, field: body.field };

      const refusal = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, (tx) => prepareChildView(tx, access, input)),
      );
      if (refusal !== null) {
        return respond(request, refused(refusal, false));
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
        return respond(request, refused("fresh_required", consumed.outcome === "recovery"));
      }

      // The check is used up from here. A role revoked since transaction A, a request deleted,
      // a database or KMS failure: the admin checks again.
      const answered = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          const result = await openChildField(tx, { access, sealer: deps.sealer }, input);
          if (!result.ok) {
            return refused(result.refusal, false);
          }
          const response: CertificationsChildFieldViewResponse = { value: result.value };
          return Response.json(response);
        }),
      );
      return respond(request, answered);
    } catch {
      return respond(request, empty(500));
    }
  }

  function filesOf(sql: ViewSql): Pick<FilesService, "openUrl"> {
    if (deps.files === undefined) {
      throw new Error("files_unavailable");
    }
    return deps.files(sql);
  }

  async function open(request: Request): Promise<Response> {
    try {
      const front1 = await front(request, certificationsOpenBody);
      if ("response" in front1) {
        return front1.response;
      }
      const { token, userId, body, scope } = front1;
      let recovery = false;
      const answered = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          if (!(await holdsPermission(tx, userId, MANAGE))) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: CERTIFICATE_AUDIT.denied,
              purpose: CERTIFICATE_AUDIT.denied,
              targetIds: [scope.orgId, scope.communityId],
            });
            return empty(403);
          }
          const result = await openPdfIn(
            tx,
            {
              files: filesOf(sql),
              access,
              consumeFreshFactor: async () => {
                const consumed = await deps.checkout("identity", (identity) =>
                  consumeFreshFactor({
                    sql: identity,
                    kms: deps.kms,
                    keyArn: deps.keyArn,
                    accessToken: token,
                    now: deps.now(),
                  }),
                );
                recovery = consumed.outcome === "recovery";
                return consumed.outcome === "consumed";
              },
            },
            scope,
            { actorUserId: userId, requestId: body.id },
          );
          if (!result.ok) {
            return refused(result.refusal, recovery);
          }
          const response: CertificationsOpenResponse = { url: result.url };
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
      pattern: "/v1/certifications/child-field/view",
      surface: "tenant",
      billing: "read",
      handle: view,
    },
    {
      method: "POST",
      pattern: "/v1/certifications/open",
      surface: "tenant",
      billing: "read",
      handle: open,
    },
  ];
}
