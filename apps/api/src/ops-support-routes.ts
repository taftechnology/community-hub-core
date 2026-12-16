import {
  opsSupportAnswerBody,
  opsSupportCloseBody,
  opsSupportCountsBody,
  opsSupportFindBody,
  opsSupportListBody,
  opsSupportOpenBody,
  opsSupportOptionsBody,
  opsSupportRemoveTextBody,
  type OpsSupportAnswerResponse,
  type OpsSupportCountsResponse,
  type OpsSupportFindResponse,
  type OpsSupportListResponse,
  type OpsSupportOpenResponse,
  type OpsSupportRequestRow,
} from "@community-hub/contracts/ops-support";
import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, withUnscopedAppTransaction } from "@community-hub/db";
import {
  hasOperatorEvent,
  readUserEmails,
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  parseMessage,
  SupportError,
  type RemovedMarker,
  type SupportReceiptMail,
} from "@community-hub/support";
import {
  inboxCounts,
  inboxFind,
  inboxList,
  locateRequest,
  operatorAddMessage,
  operatorCloseRequest,
  operatorGetRequest,
  operatorRemoveText,
  type InboxRow,
  type OperatorContext,
} from "@community-hub/support/ops";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  handlePasskeyOptions,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsGuardDeps,
  type OpsOperator,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type AppSql = Parameters<typeof withUnscopedAppTransaction>[0];
type UnscopedTx = Parameters<Parameters<typeof withUnscopedAppTransaction>[1]>[0];

export type OpsSupportDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  log: (message: string) => void;
  // SUPPORT_REQUESTS_ENABLED. Off, every route answers 404 with an empty body before anything else.
  readonly enabled: boolean;
  // The notice a sender gets after an answer. Carries the reference only.
  readonly mail: SupportReceiptMail;
};

export const SUPPORT_VIEW = "ops.support.view";
export const SUPPORT_ANSWER = "ops.support.answer";

const viewRule: OpsRule = { permission: SUPPORT_VIEW };
const answerRule: OpsRule = { permission: SUPPORT_ANSWER };

const CACHE_CONTROL = "private, no-store";

type Scope = { orgId: string; communityId: string };

// What the write routes know about a request before any record is made: where it is (from the
// database, never from the client), its reference and who sent it. No ciphertext.
type Located = { scope: Scope; requestId: string; reference: string; senderUserId: string };

function iso(value: Date): string {
  return value.toISOString();
}

function rowBody(row: InboxRow): OpsSupportRequestRow {
  return {
    orgId: row.orgId,
    communityId: row.communityId,
    id: row.id,
    reference: row.reference,
    organisationName: row.organisationName,
    organisationSlug: row.organisationSlug,
    communityName: row.communityName,
    communitySlug: row.communitySlug,
    category: row.category,
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function removedBody(marker: RemovedMarker | null): { by: "staff" | "support"; at: string } | null {
  return marker === null ? null : { by: marker.by, at: iso(marker.at) };
}

// The support request routes of the ops console (spec 2026-12-12-ops-support-requests).
//
// Every route is a POST with ids in the body, and every answer, errors included, is
// `Cache-Control: private, no-store`. The order of the checks, for open, answer, close and remove
// text (ADR 0023 point 8):
//   0 the switch (404, empty, before everything)  1 Origin  2 operator session and permission
//   3 strict body  4 the operator's passkey assertion  5 the role read again
//   6 where the request is (the locate lookup; 404 and no event when there is no such request)
//   6b (remove text only) this operator has opened this request: 403 not_opened, nothing written
//   7 the operator event, in its own identity transaction  8 the tenant work, in ONE transaction
//   scoped to the located community, with the tenant audit row (actor kind "support")
//   9 (answer only) the email, after the commit.
// The operator event is the record of the attempt: it is written before any change, so it stays
// when the tenant step is then refused (a 409 on a closed request) and no tenant row is written.
//
// The community always comes from the located row. Text is read and written only inside the scoped
// transaction; the unscoped reads (the inbox, find, locate) return metadata and no ciphertext.
// No answer and no log line carries a subject, a message, a name or an address: logs say the route
// and the stage, and the reference may appear (it is not personal data).
export function opsSupportRoutes(deps: OpsSupportDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId: string;
    targetCommunityId: string;
    ticketReference: string;
  }): Promise<boolean> {
    try {
      await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
      return true;
    } catch {
      deps.log(`ops_support_event_failed:${input.action}`);
      return false;
    }
  }

  // The one place this file opens an unscoped `app` transaction: the inbox, find and locate reads,
  // which return metadata and no ciphertext. A pin in ops-isolation.test.ts holds it to one call.
  function unscoped<T>(run: (tx: UnscopedTx) => Promise<T>): Promise<T> {
    return deps.appCheckout("app", (app) => withUnscopedAppTransaction(app, run));
  }

  async function locate(orgId: string, requestId: string): Promise<Scope | null> {
    const found = await unscoped((tx) => locateRequest(tx, { orgId, requestId }));
    return found === null ? null : { orgId, communityId: found.communityId };
  }

  // The reference and the sender, read inside the located community's scope. The reference is the
  // operator event's ticket, so it is needed before the event is written; the sender is who the
  // answer email goes to. Both are plain columns: no subject and no message is read here.
  async function readLocated(scope: Scope, requestId: string): Promise<Located | null> {
    const rows = await deps.appCheckout("app", (app) =>
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<{ reference: string; created_by_user_id: string }[]>`
          select reference, created_by_user_id::text as created_by_user_id
          from app.support_requests
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${requestId}::uuid
        `,
      ),
    );
    const row = rows[0];
    return row === undefined
      ? null
      : { scope, requestId, reference: row.reference, senderUserId: row.created_by_user_id };
  }

  function contextFor(scope: Scope, operator: OpsOperator): OperatorContext {
    return {
      orgId: scope.orgId,
      communityId: scope.communityId,
      operatorUserId: operator.userId,
      kms: deps.kms,
      keyArn: deps.keyArn,
      now: deps.now(),
    };
  }

  // A failure is logged by kind only and the answer stands.
  async function sendAnswerNotice(located: Located): Promise<void> {
    try {
      const addresses = await deps.checkout("identity", (sql) =>
        readUserEmails(sql, deps.kms, deps.keyArn, [located.senderUserId]),
      );
      const to = addresses.get(located.senderUserId);
      if (to === undefined) {
        deps.log("ops_support_mail_failed:answered");
        return;
      }
      await deps.mail.send({ to, reference: located.reference, kind: "answered" });
    } catch {
      deps.log("ops_support_mail_failed:answered");
    }
  }

  // The switch comes first, then the route's own checks; whatever they answer is private.
  function route(
    pattern: string,
    handle: (request: Request) => Promise<Response>,
    extra: Pick<GateRoute, "largeBody"> = {},
  ): GateRoute {
    return {
      method: "POST",
      pattern,
      surface: "ops",
      billing: "exempt",
      ...extra,
      handle: async (request) => {
        const answer = deps.enabled ? await handle(request) : empty(404);
        answer.headers.set("cache-control", CACHE_CONTROL);
        return answer;
      },
    };
  }

  // The four routes that need the operator's passkey. `run` is step 8 onwards; steps 0 to 7 are
  // here, once.
  function writeRoute<
    B extends {
      orgId: string;
      requestId: string;
      assertion: Parameters<typeof verifyAssertionAndRecheck>[2];
    },
  >(
    name: string,
    action: PlatformOperatorAction,
    schema: { safeParse(data: unknown): { success: true; data: B } | { success: false } },
    precheck: (body: B) => boolean,
    // Runs after the passkey and the locate, before this route's own operator event; an answer
    // stops the request with nothing written.
    beforeEvent:
      ((input: { operator: OpsOperator; located: Located }) => Promise<Response | null>) | null,
    run: (input: { operator: OpsOperator; body: B; located: Located }) => Promise<Response>,
  ): (request: Request) => Promise<Response> {
    return async (request) => {
      const operator = await requireOperator(guard, request, answerRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, schema);
      if (body === undefined || !precheck(body)) {
        return empty(400);
      }
      let stage = "passkey";
      try {
        const denied = await verifyAssertionAndRecheck(
          guard,
          operator,
          body.assertion,
          answerRule,
          (next) => {
            stage = next;
          },
        );
        if (denied !== null) {
          return denied;
        }

        stage = "locate";
        const scope = await locate(body.orgId, body.requestId);
        if (scope === null) {
          return empty(404);
        }
        const located = await readLocated(scope, body.requestId);
        if (located === null) {
          return empty(404);
        }

        if (beforeEvent !== null) {
          stage = "precondition";
          const refused = await beforeEvent({ operator, located });
          if (refused !== null) {
            return refused;
          }
        }

        stage = "event";
        const recorded = await recordEvent({
          operatorUserId: operator.userId,
          action,
          targetOrganisationId: scope.orgId,
          targetCommunityId: scope.communityId,
          ticketReference: located.reference,
        });
        if (!recorded) {
          return empty(500);
        }

        stage = "tenant";
        return await run({ operator, body, located });
      } catch (error) {
        if (error instanceof SupportError && error.code === "not_found") {
          return empty(404);
        }
        deps.log(`ops_support_${name}_failed:${stage}`);
        return empty(500);
      }
    };
  }

  return [
    route(`/v1/ops/support/requests/list`, async (request) => {
      const operator = await requireOperator(guard, request, viewRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsSupportListBody);
      if (body === undefined) {
        return empty(400);
      }
      try {
        const page = await unscoped((tx) =>
          inboxList(tx, {
            ...(body.status === undefined ? {} : { status: body.status }),
            ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
          }),
        );
        const answer: OpsSupportListResponse = {
          requests: page.requests.map(rowBody),
          nextCursor: page.nextCursor,
        };
        return jsonResponse(200, answer);
      } catch (error) {
        if (error instanceof SupportError && error.code === "invalid_input") {
          return empty(400);
        }
        deps.log("ops_support_list_failed");
        return empty(500);
      }
    }),

    route(`/v1/ops/support/requests/counts`, async (request) => {
      const operator = await requireOperator(guard, request, viewRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsSupportCountsBody);
      if (body === undefined) {
        return empty(400);
      }
      try {
        const counts = await unscoped((tx) => inboxCounts(tx));
        const answer: OpsSupportCountsResponse = { counts };
        return jsonResponse(200, answer);
      } catch {
        deps.log("ops_support_counts_failed");
        return empty(500);
      }
    }),

    route(`/v1/ops/support/requests/find`, async (request) => {
      const operator = await requireOperator(guard, request, viewRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsSupportFindBody);
      if (body === undefined) {
        return empty(400);
      }
      try {
        const rows = await unscoped((tx) => inboxFind(tx, { reference: body.reference }));
        const answer: OpsSupportFindResponse = { requests: rows.map(rowBody) };
        return jsonResponse(200, answer);
      } catch (error) {
        if (error instanceof SupportError && error.code === "invalid_input") {
          return empty(400);
        }
        deps.log("ops_support_by_reference_failed");
        return empty(500);
      }
    }),

    route(`/v1/ops/support/requests/options`, (request) =>
      handlePasskeyOptions(guard, request, answerRule, opsSupportOptionsBody),
    ),

    route(
      `/v1/ops/support/requests/open`,
      writeRoute(
        "open",
        "support_request_open",
        opsSupportOpenBody,
        () => true,
        null,
        async ({ operator, located }) => {
          // The names and slugs come from the inbox read for this reference, narrowed to this
          // organisation and request. Metadata only; the text is read in the transaction below.
          const rows = await unscoped((tx) => inboxFind(tx, { reference: located.reference }));
          const row = rows.find(
            (candidate) =>
              candidate.orgId === located.scope.orgId && candidate.id === located.requestId,
          );
          if (row === undefined) {
            return empty(404);
          }
          // One transaction: the text is read and its audit row is written together, so a read
          // that cannot be audited returns nothing.
          const detail = await deps.appCheckout("app", (app) =>
            withAppTransaction(app, located.scope, (tx) =>
              operatorGetRequest(tx, contextFor(located.scope, operator), {
                requestId: located.requestId,
              }),
            ),
          );
          const answer: OpsSupportOpenResponse = {
            request: {
              ...rowBody(row),
              // The fresh values, read with the text.
              reference: detail.request.reference,
              category: detail.request.category,
              status: detail.request.status,
              createdAt: iso(detail.request.createdAt),
              updatedAt: iso(detail.request.updatedAt),
              subject: detail.request.subject,
              subjectRemoved: removedBody(detail.request.subjectRemoved),
              closedAt: detail.request.closedAt === null ? null : iso(detail.request.closedAt),
            },
            messages: detail.messages.map((message) => ({
              id: message.id,
              author: message.author,
              body: message.body,
              removed: removedBody(message.removed),
              createdAt: iso(message.createdAt),
            })),
          };
          return jsonResponse(200, answer);
        },
      ),
    ),

    route(
      `/v1/ops/support/requests/answer`,
      writeRoute(
        "answer",
        "support_request_answer",
        opsSupportAnswerBody,
        // The module's own validation (trim, code points, line breaks, control characters), before
        // the passkey is spent.
        (body) => {
          try {
            parseMessage(body.message);
            return true;
          } catch {
            return false;
          }
        },
        null,
        async ({ operator, body, located }) => {
          let created: { id: string; createdAt: Date };
          try {
            created = await deps.appCheckout("app", (app) =>
              withAppTransaction(app, located.scope, (tx) =>
                operatorAddMessage(tx, contextFor(located.scope, operator), {
                  requestId: located.requestId,
                  message: body.message,
                }),
              ),
            );
          } catch (error) {
            if (error instanceof SupportError && error.code === "request_closed") {
              return jsonResponse(409, { code: "request_closed" });
            }
            throw error;
          }
          await sendAnswerNotice(located);
          const answer: OpsSupportAnswerResponse = {
            id: created.id,
            createdAt: iso(created.createdAt),
          };
          return jsonResponse(201, answer);
        },
      ),
      { largeBody: "support" },
    ),

    route(
      `/v1/ops/support/requests/close`,
      writeRoute(
        "close",
        "support_request_close",
        opsSupportCloseBody,
        () => true,
        null,
        async ({ operator, located }) => {
          await deps.appCheckout("app", (app) =>
            withAppTransaction(app, located.scope, (tx) =>
              operatorCloseRequest(tx, contextFor(located.scope, operator), {
                requestId: located.requestId,
              }),
            ),
          );
          return empty(204);
        },
      ),
    ),

    route(
      `/v1/ops/support/requests/remove-text`,
      writeRoute(
        "remove_text",
        "support_text_remove",
        opsSupportRemoveTextBody,
        () => true,
        // ADR 0032 point 6: an operator removes text only in a request they have opened. The open is
        // the operator's own event for this ticket in this organisation and community; another
        // operator's open, or this operator's open of another request, does not count.
        async ({ operator, located }) => {
          const opened = await deps.checkout("identity", (sql) =>
            hasOperatorEvent(sql, {
              operatorUserId: operator.userId,
              action: "support_request_open",
              targetOrganisationId: located.scope.orgId,
              targetCommunityId: located.scope.communityId,
              ticketReference: located.reference,
            }),
          );
          return opened ? null : jsonResponse(403, { code: "not_opened" });
        },
        async ({ operator, body, located }) => {
          const context = contextFor(located.scope, operator);
          await deps.appCheckout("app", (app) =>
            withAppTransaction(app, located.scope, (tx) =>
              operatorRemoveText(tx, context, {
                target:
                  body.target.kind === "subject"
                    ? { kind: "subject", requestId: located.requestId }
                    : {
                        kind: "message",
                        requestId: located.requestId,
                        messageId: body.target.messageId,
                      },
              }),
            ),
          );
          return empty(204);
        },
      ),
    ),
  ];
}
