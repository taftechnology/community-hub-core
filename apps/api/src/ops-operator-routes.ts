import {
  opsAuditEventsBody,
  opsOperatorEnrolmentLinkBody,
  opsOperatorFindBody,
  opsOperatorGrantBody,
  opsOperatorRecoverBody,
  opsOperatorRevokeBody,
  opsOperatorRolesBody,
  opsOperatorsListBody,
  opsOperatorsOptionsBody,
  type OpsAuditEventsResponse,
  type OpsOperatorGrantResponse,
  type OpsOperatorsListResponse,
  type OpsOperatorRecoverResponse,
} from "@community-hub/contracts/ops";
import {
  changeOperatorRolesAs,
  checkEmailFormat,
  grantOperatorAs,
  findOperatorByEmail,
  IdentityError,
  listOperatorEvents,
  listOperators,
  recoverOperatorAs,
  revokeOperatorAs,
  sendEnrolmentLinkAs,
  type OperatorEnrolmentMail,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import type { KmsPort } from "@community-hub/crypto";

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
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];

export type OpsOperatorDeps = {
  checkout: Checkout<OpsSql>;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  opsHostname: string;
  /** Sends the enrolment link; the link's origin is its own configuration, not the request's. */
  enrolmentLinkMail: OperatorEnrolmentMail;
  log: (message: string) => void;
};

export const OPERATORS_VIEW = "ops.operators.view";
export const OPERATORS_MANAGE = "ops.operators.manage";
export const OPERATORS_RECOVER = "ops.operators.recover";
export const AUDIT_VIEW = "ops.audit.view";

const viewRule: OpsRule = { permission: OPERATORS_VIEW };
const auditRule: OpsRule = { permission: AUDIT_VIEW };
// When the body does not say, the audit list hides routine sign-ins and sign-outs and returns 50.
const DEFAULT_AUDIT_LIMIT = 50;

const manageRule: OpsRule = { permission: OPERATORS_MANAGE };
// Recovery needs the platform_security role as well as the permission (spec setting 3).
const recoverRule: OpsRule = { permission: OPERATORS_RECOVER, requiredRole: "platform_security" };

// The answers that carry a one-time enrolment code say `no-store` themselves, so a change to the
// guard's default cannot let a proxy or the browser keep one (spec setting 6).
function codeResponse(body: OpsOperatorGrantResponse | OpsOperatorRecoverResponse): Response {
  return jsonResponse(200, body, new Headers({ "cache-control": "no-store" }));
}

// The refusals the identity functions decide under the roster lock (D1, D5, self, same role).
// A word the contract lists is answered as `{"error": word}`; the rest are empty, as the other
// ops routes answer. Anything else is not a refusal and is left to the caller's catch.
function refusal(error: unknown): Response | null {
  if (!(error instanceof IdentityError)) {
    return null;
  }
  switch (error.code) {
    case "self":
      return jsonResponse(403, { error: "self" });
    case "already_operator":
      return jsonResponse(409, { error: "already_operator" });
    case "enrolment_open":
      return jsonResponse(409, { error: "enrolment_open" });
    case "last_holder":
      return jsonResponse(409, { error: "last_holder" });
    case "forbidden_role":
      return jsonResponse(403, { error: "forbidden_role" });
    case "empty":
      return jsonResponse(409, { error: "empty" });
    case "unchanged":
      return jsonResponse(409, { error: "unchanged" });
    case "not_active":
      return jsonResponse(409, { error: "not_active" });
    case "already_enrolled":
      return jsonResponse(409, { error: "already_enrolled" });
    case "email_unavailable":
      return jsonResponse(502, { error: "email_failed" });
    case "forbidden":
      return empty(403);
    case "not_operator":
      return empty(404);
    case "invalid_input":
    case "invalid_grant":
    case "invalid_email":
      return empty(400);
    default:
      return null;
  }
}

// Console routes for operators (spec "ops-operators"). Every write follows the ops write order:
// Origin, session and permission, body, the operator's own fresh passkey, the roles read again, and
// only then anything that looks up or creates by address. D1 and D5 are decided in identity, under
// the roster lock, not here.
//
// No answer but the grant's and the recover's carries the enrolment code, and no log line carries an
// address, a code or a ticket. Failures are logged by a fixed stage word only.
export function opsOperatorRoutes(deps: OpsOperatorDeps, guard: OpsGuardDeps): GateRoute[] {
  const opsRpId = (): string => deps.opsHostname.toLowerCase();

  return [
    {
      method: "POST",
      pattern: "/v1/ops/operators/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, manageRule, opsOperatorsOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/grant",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, manageRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorGrantBody);
        if (body === undefined) {
          return empty(400);
        }
        const address = checkEmailFormat(body.email);
        if (!address.ok) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            manageRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }
          // Only now is the address looked at.
          stage = "grant";
          const issued = await deps.checkout("identity", (sql) =>
            grantOperatorAs(sql, deps.kms, deps.keyArn, {
              actorUserId: operator.userId,
              email: address.email,
              roleKeys: body.roleKeys,
              ticketReference: body.ticketReference,
              opsRpId: opsRpId(),
              now: deps.now(),
              requestId: getRequestContext().requestId,
            }),
          );
          return codeResponse({
            userId: issued.userId,
            enrolmentCode: issued.enrolmentCode,
            enrolmentExpiresAt: issued.enrolmentExpiresAt.toISOString(),
          });
        } catch (error) {
          const refused = refusal(error);
          if (refused !== null) {
            return refused;
          }
          deps.log(`ops_operator_grant_failed:${stage}`);
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/revoke",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, manageRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorRevokeBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            manageRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }
          stage = "revoke";
          await deps.checkout("identity", (sql) =>
            revokeOperatorAs(sql, {
              actorUserId: operator.userId,
              targetUserId: body.userId,
              ticketReference: body.ticketReference,
              opsRpId: opsRpId(),
              now: deps.now(),
              requestId: getRequestContext().requestId,
            }),
          );
          return empty(204);
        } catch (error) {
          const refused = refusal(error);
          if (refused !== null) {
            return refused;
          }
          deps.log(`ops_operator_revoke_failed:${stage}`);
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/roles",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, manageRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorRolesBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            manageRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }
          stage = "roles";
          await deps.checkout("identity", (sql) =>
            changeOperatorRolesAs(sql, deps.kms, deps.keyArn, {
              actorUserId: operator.userId,
              targetUserId: body.userId,
              roleKeys: body.roleKeys,
              ticketReference: body.ticketReference,
              now: deps.now(),
              requestId: getRequestContext().requestId,
            }),
          );
          return empty(204);
        } catch (error) {
          const refused = refusal(error);
          if (refused !== null) {
            return refused;
          }
          deps.log(`ops_operator_roles_failed:${stage}`);
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/enrolment-link",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, manageRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorEnrolmentLinkBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            manageRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }
          stage = "send";
          await deps.checkout("identity", (sql) =>
            sendEnrolmentLinkAs(sql, deps.kms, deps.keyArn, deps.enrolmentLinkMail, {
              actorUserId: operator.userId,
              targetUserId: body.userId,
              ticketReference: body.ticketReference,
              now: deps.now(),
              requestId: getRequestContext().requestId,
            }),
          );
          // The link went to the operator's own address. Nothing here carries the code or the address.
          return empty(204);
        } catch (error) {
          const refused = refusal(error);
          if (refused !== null) {
            return refused;
          }
          deps.log(`ops_operator_enrolment_link_failed:${stage}`);
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/recover",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, recoverRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorRecoverBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            recoverRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }
          stage = "recover";
          const issued = await deps.checkout("identity", (sql) =>
            recoverOperatorAs(sql, deps.kms, deps.keyArn, {
              actorUserId: operator.userId,
              targetUserId: body.userId,
              roleKeys: body.roleKeys,
              ticketReference: body.ticketReference,
              opsRpId: opsRpId(),
              now: deps.now(),
              requestId: getRequestContext().requestId,
            }),
          );
          // The answer has no user id: the operator already named the user.
          return codeResponse({
            enrolmentCode: issued.enrolmentCode,
            enrolmentExpiresAt: issued.enrolmentExpiresAt.toISOString(),
          });
        } catch (error) {
          const refused = refusal(error);
          if (refused !== null) {
            return refused;
          }
          deps.log(`ops_operator_recover_failed:${stage}`);
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/list",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const listBody = await readJson(request, opsOperatorsListBody);
        if (listBody === undefined) {
          return empty(400);
        }
        try {
          const rows = await deps.checkout("identity", (sql) =>
            listOperators(sql, {
              viewerUserId: operator.userId,
              opsRpId: opsRpId(),
              now: deps.now(),
              includeRevoked: listBody.includeRevoked === true,
            }),
          );
          const body: OpsOperatorsListResponse = {
            operators: rows.map((row) => ({
              userId: row.userId,
              roles: row.roles.map((role) => ({
                roleKey: role.roleKey,
                status: role.status,
                enrolmentExpiresAt: role.enrolmentExpiresAt?.toISOString() ?? null,
              })),
              passkeyCount: row.passkeyCount,
              lastSignedInAt: row.lastSignedInAt?.toISOString() ?? null,
              grantedAt: row.grantedAt.toISOString(),
              revokedAt: row.revokedAt?.toISOString() ?? null,
              isYou: row.isYou,
            })),
          };
          return jsonResponse(200, body);
        } catch {
          deps.log("ops_operator_list_failed");
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/operators/find",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOperatorFindBody);
        if (body === undefined) {
          return empty(400);
        }
        const address = checkEmailFormat(body.email);
        if (!address.ok) {
          return empty(400);
        }
        try {
          const found = await deps.checkout("identity", (sql) =>
            findOperatorByEmail(sql, deps.kms, deps.keyArn, { email: address.email }),
          );
          // An unknown address and a user with no live grant look the same, and nothing echoes the address.
          if (found === null) {
            return empty(404);
          }
          return jsonResponse(200, { userId: found.userId });
        } catch {
          deps.log("ops_operator_find_failed");
          return empty(503);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/audit/events",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, auditRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsAuditEventsBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const page = await deps.checkout("identity", (sql) =>
            listOperatorEvents(sql, {
              subjectId: body.subjectId,
              organisationId: body.organisationId,
              action: body.action,
              includeRoutine: body.includeRoutine ?? false,
              cursor: body.cursor,
              limit: body.limit ?? DEFAULT_AUDIT_LIMIT,
              now: deps.now(),
            }),
          );
          const answer: OpsAuditEventsResponse = {
            events: page.items.map((event) => ({
              id: event.id,
              userId: event.userId,
              actorUserId: event.actorUserId,
              targetUserId: event.targetUserId,
              targetOrganisationId: event.targetOrganisationId,
              targetCommunityId: event.targetCommunityId,
              action: event.action,
              roleKey: event.roleKey,
              ticketReference: event.ticketReference,
              requestId: event.requestId,
              occurredAt: event.occurredAt.toISOString(),
            })),
            nextCursor: page.nextCursor,
          };
          return jsonResponse(200, answer);
        } catch (error) {
          // A cursor that does not decode is a bad request, not a failure.
          if (error instanceof IdentityError && error.code === "invalid_input") {
            return empty(400);
          }
          deps.log("ops_audit_events_failed");
          return empty(503);
        }
      },
    },
  ];
}
