import { holdsAnyGrant } from "@community-hub/access";
import {
  supportCloseBody,
  supportCreateBody,
  supportGetBody,
  supportListBody,
  supportRemoveTextBody,
  supportReplyBody,
  type SupportCloseBody,
  type SupportCreateBody,
  type SupportCreateResponse,
  type SupportGetBody,
  type SupportGetResponse,
  type SupportListBody,
  type SupportListResponse,
  type SupportRemoveTextBody,
  type SupportReplyBody,
  type SupportReplyResponse,
} from "@community-hub/contracts/support";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { readSession, readUserEmails } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import type { LogFields } from "@community-hub/observability";
import {
  addMessage,
  closeRequest,
  createRequest,
  getRequest,
  listRequests,
  removeText,
  SupportError,
  type RemovedMarker,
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

function removedBody(marker: RemovedMarker | null): { by: "you" | "support"; at: string } | null {
  return marker === null
    ? null
    : { by: marker.by === "staff" ? "you" : "support", at: iso(marker.at) };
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
      if (error.code === "request_closed") {
        // A follow-up on a closed request: the one body that carries a code.
        return Response.json({ code: "request_closed" }, { status: 409 });
      }
      if (error.code === "not_found") {
        return empty(404);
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
      await deps.receiptMail.send({ to, reference, kind: "received" });
    } catch (error) {
      deps.log("support_receipt", { outcome: "failed", errorClass: errorClassOf(error) });
    }
  }

  // What a route that names a request finds inside its transaction.
  type Named<T> = { kind: "no_grant" } | { kind: "not_found" } | { kind: "found"; value: T };

  // Runs one repository call on a request named in the body, in the person's own transaction. The
  // repository writes the denial audit row for a colleague's request and then throws not_found; the
  // throw is caught here, inside the transaction callback, and returned as a value, so the
  // transaction commits and the row is kept. Any other throw rolls everything back.
  async function onNamedRequest<T>(
    scope: Scope,
    userId: string,
    run: (tx: AppTransaction) => Promise<T>,
  ): Promise<Named<T>> {
    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx): Promise<Named<T>> => {
        // Holding any grant here is the one door, for the sender's own requests too; a person
        // without one gets 403 and no audit row.
        if (!(await holdsAnyGrant(tx, userId))) {
          return { kind: "no_grant" };
        }
        try {
          return { kind: "found", value: await run(tx) };
        } catch (error) {
          if (error instanceof SupportError && error.code === "not_found") {
            return { kind: "not_found" };
          }
          throw error;
        }
      }),
    );
  }

  // The answer when the repository call did not go through: 403 for a person holding no grant, and
  // one bare 404 for a missing id, another community's or organisation's and a colleague's.
  function refusal(request: Request, named: Exclude<Named<unknown>, { kind: "found" }>): Response {
    return finish(request, empty(named.kind === "no_grant" ? 403 : 404));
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

  async function get(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportGetBody>(request, context, supportGetBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const named = await onNamedRequest(scope, actor.userId, (tx) =>
        getRequest(tx, contextFor(scope, actor.userId), { requestId: body.requestId }),
      );
      if (named.kind !== "found") {
        return refusal(request, named);
      }

      const { request: detail, messages } = named.value;
      const answer: SupportGetResponse = {
        request: {
          ...summaryBody(detail),
          closedAt: detail.closedAt === null ? null : iso(detail.closedAt),
          subjectRemoved: removedBody(detail.subjectRemoved),
        },
        messages: messages.map((message) => ({
          id: message.id,
          author: message.author,
          body: message.body,
          removed: removedBody(message.removed),
          createdAt: iso(message.createdAt),
        })),
      };
      return finish(request, Response.json(answer));
    } catch (error) {
      return finish(request, answerFor(error));
    }
  }

  async function reply(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportReplyBody>(request, context, supportReplyBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const named = await onNamedRequest(scope, actor.userId, (tx) =>
        addMessage(tx, contextFor(scope, actor.userId), {
          requestId: body.requestId,
          message: body.message,
        }),
      );
      if (named.kind !== "found") {
        return refusal(request, named);
      }

      // No receipt for a follow-up: the sender already has the reference.
      const answer: SupportReplyResponse = {
        id: named.value.id,
        createdAt: iso(named.value.createdAt),
      };
      return finish(request, Response.json(answer, { status: 201 }));
    } catch (error) {
      return finish(request, answerFor(error));
    }
  }

  async function close(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportCloseBody>(request, context, supportCloseBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const named = await onNamedRequest(scope, actor.userId, (tx) =>
        closeRequest(tx, contextFor(scope, actor.userId), { requestId: body.requestId }),
      );
      if (named.kind !== "found") {
        return refusal(request, named);
      }
      // Closing a closed request is a 204 too, and sends no mail.
      return finish(request, empty(204));
    } catch (error) {
      return finish(request, answerFor(error));
    }
  }

  // Removes the sender's own subject or one of their own messages. The module writes the one
  // support.text.removed audit row itself (actorKind "user") and none for text already removed.
  // Billing is exempt on purpose: a person can take their own text back while the organisation is
  // read-only or the community is suspended (ADR 0032, O5). The route is still a write, so the
  // switch, host, session, grant and not-found rules are the ones `close` follows.
  async function removeOwnText(request: Request, context: RouteContext): Promise<Response> {
    try {
      const prep = await prepare<SupportRemoveTextBody>(request, context, supportRemoveTextBody);
      if (!prep.ok) {
        return prep.response;
      }
      const { body, actor, scope } = prep;

      const named = await onNamedRequest(scope, actor.userId, (tx) =>
        removeText(tx, contextFor(scope, actor.userId), {
          actor: "staff",
          userId: actor.userId,
          target:
            body.target.kind === "subject"
              ? { kind: "subject", requestId: body.requestId }
              : { kind: "message", requestId: body.requestId, messageId: body.target.messageId },
        }),
      );
      if (named.kind !== "found") {
        return refusal(request, named);
      }
      // Text already removed is a 204 too.
      return finish(request, empty(204));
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
    {
      method: "POST",
      pattern: "/v1/support/requests/get",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => get(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/support/requests/reply",
      surface: "tenant",
      billing: "write",
      // The same 32 KiB body as create: a 5,000-code-point message can be 20,000 bytes.
      largeBody: "support",
      handle: (request, context) => reply(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/support/requests/close",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => close(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/support/requests/remove-text",
      surface: "tenant",
      billing: "exempt",
      handle: (request, context) => removeOwnText(request, context),
    },
  ];
}
