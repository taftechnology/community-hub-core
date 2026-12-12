import { holdsAnyGrant } from "@community-hub/access";
import {
  supportCreateBody,
  supportListBody,
  type SupportCreateBody,
  type SupportCreateResponse,
  type SupportListBody,
  type SupportListResponse,
} from "@community-hub/contracts/support";
import { withAppTransaction } from "@community-hub/db";
import { readSession, readUserEmails } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import type { LogFields } from "@community-hub/observability";
import {
  createRequest,
  listRequests,
  SupportError,
  type RequestSummary,
  type SupportContext,
  type SupportReceiptMail,
} from "@community-hub/support";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, parse, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type SupportSql = Parameters<typeof readSession>[0];

// Route and status only. A subject, message, address or name is never a log field.
export type SupportLogFields = Pick<
  LogFields,
  "path" | "status" | "requestId" | "outcome" | "errorClass"
>;
export type SupportLog = (message: string, fields: SupportLogFields) => void;

export type SupportDeps = {
  checkout: Checkout<SupportSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: SupportLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
  // SUPPORT_REQUESTS_ENABLED. Off, every route answers 404 with an empty body before anything else.
  enabled: boolean;
  // The receipt a sender gets after a request is saved. Carries the reference only.
  receiptMail: SupportReceiptMail;
};

type Scope = { orgId: string; communityId: string };

type Prepared<T> =
  | { ok: true; body: T; actor: { userId: string }; scope: Scope }
  | { ok: false; response: Response };

const CACHE_CONTROL = "private, no-store";
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// The class name of a thrown error, and nothing else: its message may hold an address or a text.
function errorClassOf(error: unknown): string {
  try {
    if (error instanceof Error) {
      const name: unknown = error.name;
      return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
    }
  } catch {
    // fall through
  }
  return "Error";
}

function iso(value: Date): string {
  return value.toISOString();
}

function summaryBody(row: RequestSummary): SupportListResponse["requests"][number] {
  return {
    id: row.id,
    reference: row.reference,
    category: row.category,
    subject: row.subject,
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/**
 * Builds the tenant `/v1/support/requests/*` routes (Help & Support). A person sees and acts only
 * on the requests they sent, in the community they sent them from, while they still hold a grant.
 */
export function supportRoutes(deps: SupportDeps): GateRoute[] {
  // Every answer, errors included, is private and never cached (architecture §17).
  function finish(request: Request, response: Response): Response {
    response.headers.set("cache-control", CACHE_CONTROL);
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  // One body per status. A repository refusal is a status and nothing about why; any other throw is
  // a bare 500, so no message, SQL or stack ever leaves the service.
  function answerFor(error: unknown): Response {
    if (error instanceof SupportError) {
      if (error.code === "invalid_input") {
        return empty(400);
      }
      if (error.code === "rate_limited") {
        return empty(429);
      }
    }
    return empty(500);
  }

  function foreignHost(request: Request): Response | undefined {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  async function sessionUser(request: Request): Promise<{ userId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    // The default kind is the full tenant session: a restricted second_factor session reads as none.
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, {
        accessToken: token,
        now: deps.now(),
      }),
    );
    if (session === null) {
      return empty(401);
    }
    return { userId: session.userId };
  }

  // The steps every route shares, in this order: the switch, the host, the body, the session, the
  // community, and for a write the billing and suspension guard. The grant check and the repository
  // call follow inside the route's own transaction.
  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
  ): Promise<Prepared<T>> {
    if (!deps.enabled) {
      return { ok: false, response: finish(request, empty(404)) };
    }
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return { ok: false, response: finish(request, hidden) };
    }
    const body = await parse(request, schema);
    if (body === undefined) {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const found = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql, body.communitySlug),
    );
    if (found === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const blocked = await guardWrite(
      { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
      scope,
      actor.userId,
      context,
    );
    if (blocked !== null) {
      return { ok: false, response: finish(request, blocked) };
    }
    return { ok: true, body, actor, scope };
  }

  function contextFor(scope: Scope, userId: string): SupportContext {
    return {
      orgId: scope.orgId,
      communityId: scope.communityId,
      userId,
      kms: deps.kms,
      keyArn: deps.keyArn,
      now: deps.now(),
    };
  }

  // The receipt goes to the sender's own address and carries the reference only. It runs after the
  // request has committed, and nothing it does can undo or fail the request: the failure is logged
  // by kind and the answer stays 201.
  async function sendReceipt(userId: string, reference: string): Promise<void> {
    try {
      const addresses = await deps.checkout("identity", (sql) =>
        readUserEmails(sql, deps.kms, deps.keyArn, [userId]),
      );
      const to = addresses.get(userId);
      if (to === undefined) {
        deps.log("support_receipt", { outcome: "failed", errorClass: "NoAddress" });
        return;
      }
      await deps.receiptMail.send({ to, reference });
    } catch (error) {
      deps.log("support_receipt", { outcome: "failed", errorClass: errorClassOf(error) });
    }
  }

  async function create(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportCreateBody>(request, context, supportCreateBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const created = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          // Holding any grant here is the one door; a person without one gets 403 and no audit row.
          if (!(await holdsAnyGrant(tx, actor.userId))) {
            return null;
          }
          return createRequest(tx, contextFor(scope, actor.userId), {
            category: body.category,
            subject: body.subject,
            message: body.message,
          });
        }),
      );
      if (created === null) {
        return finish(request, empty(403));
      }

      await sendReceipt(actor.userId, created.reference);
      const answer: SupportCreateResponse = {
        id: created.id,
        reference: created.reference,
        status: created.status,
        createdAt: iso(created.createdAt),
      };
      return finish(request, Response.json(answer, { status: 201 }));
    } catch (error) {
      return finish(request, answerFor(error));
    }
  }

  async function list(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportListBody>(request, context, supportListBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const page = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, async (tx) => {
          if (!(await holdsAnyGrant(tx, actor.userId))) {
            return null;
          }
          return listRequests(
            tx,
            contextFor(scope, actor.userId),
            body.cursor === undefined ? {} : { cursor: body.cursor },
          );
        }),
      );
      if (page === null) {
        return finish(request, empty(403));
      }

      const answer: SupportListResponse = {
        requests: page.requests.map(summaryBody),
        nextCursor: page.nextCursor,
      };
      return finish(request, Response.json(answer));
    } catch (error) {
      return finish(request, answerFor(error));
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/support/requests/create",
      surface: "tenant",
      billing: "write",
      // A message of 5,000 code points is up to 20,000 bytes: a 32 KiB body, not the 4 KiB default.
      largeBody: "support",
      handle: (request, context) => create(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/support/requests/list",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => list(request, context),
    },
  ];
}
