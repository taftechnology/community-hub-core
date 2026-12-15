import {
  opsAdminSessionEndBody,
  opsAdminSessionListBody,
  opsAdminSessionOptionsBody,
  opsAdminSessionStartBody,
  type OpsAdminSessionErrorCode,
  type OpsAdminSessionListResponse,
  type OpsAdminSessionStartResponse,
} from "@community-hub/contracts/ops";
import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import {
  beginPasskeyAuthentication,
  endSupportSession,
  IdentityError,
  listSupportSessions,
  readOperatorFamily,
  recordPlatformOperatorEvent,
  startSupportSession,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findOrganisationCommunity } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  base64url,
  empty,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type AppSql = Parameters<typeof withAppTransaction>[0];

export type OpsAdminSessionDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  log: (message: string) => void;
};

export const ADMIN_SESSIONS_OPEN = "ops.admin_sessions.open";

const openRule: OpsRule = { permission: ADMIN_SESSIONS_OPEN };

const STARTED = "support.session.started";
const ENDED = "support.session.ended";

function failure(status: number, code: OpsAdminSessionErrorCode): Response {
  return jsonResponse(status, { error: code });
}

// The admin session routes of the ops console (spec 2026-12-14-admin-sessions, ADR 0034).
//
// Every route is a POST with ids in the body. Start checks, in this order: Origin, the operator
// role, the body, the passkey assertion (its challenge was issued for this organisation, community
// and ticket) with the role read again, then that the community exists in the organisation (404)
// and is not closed (409). It writes in this order: the operator event with the ticket (503 when it
// fails, and nothing else is made), the support session, the tenant audit row with actor kind
// `support` and no ticket (when it fails the session is ended, an `incomplete` end is recorded and
// the answer is 500), and last the one-time handoff code. The ticket never reaches the tenant audit.
export function opsAdminSessionRoutes(deps: OpsAdminSessionDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId: string;
    targetCommunityId: string;
    ticketReference?: string;
    subjectKey?: string;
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
      deps.log(`ops_admin_session_event_failed:${input.action}`);
      return false;
    }
  }

  async function writeAudit(
    action: typeof STARTED | typeof ENDED,
    scope: { orgId: string; communityId: string },
    operatorUserId: string,
  ): Promise<boolean> {
    try {
      await deps.appCheckout("app", (app) =>
        withAppTransaction(app, scope, (tx) =>
          appendAuditEvent(tx, {
            actorKind: "support",
            actorId: operatorUserId,
            action,
            purpose: action,
            targetIds: [scope.communityId],
          }),
        ),
      );
      return true;
    } catch {
      deps.log(`ops_admin_session_audit_failed:${action}`);
      return false;
    }
  }

  function route(pattern: string, handle: (request: Request) => Promise<Response>): GateRoute {
    return { method: "POST", pattern, surface: "ops", billing: "exempt", handle };
  }

  return [
    route("/v1/ops/admin-sessions/options", async (request) => {
      const operator = await requireOperator(guard, request, openRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsAdminSessionOptionsBody);
      if (body === undefined) {
        return empty(400);
      }
      // The challenge belongs to this operator and is issued for exactly these three values.
      const options = await deps.checkout("identity", (sql) =>
        beginPasskeyAuthentication(sql, {
          rpId: guard.opsHostname.toLowerCase(),
          now: deps.now(),
          userVerification: "required",
          challengeUserId: operator.userId,
          binding: {
            organisationId: body.organisationId,
            communityId: body.communityId,
            ticket: body.ticketReference,
          },
        }),
      );
      return jsonResponse(200, {
        challenge: base64url(options.challenge),
        rpId: options.rpId,
        userVerification: "required",
      });
    }),

    route("/v1/ops/admin-sessions/start", async (request) => {
      const operator = await requireOperator(guard, request, openRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsAdminSessionStartBody);
      if (body === undefined) {
        return empty(400);
      }
      let stage = "passkey";
      // Set once the started event is written: from then on every way out that hands nothing off
      // must record the matching `incomplete` end.
      const operatorUserId = operator.userId;
      let startedScope: { orgId: string; communityId: string } | null = null;
      let startedSessionId: string | null = null;
      async function abandon(): Promise<void> {
        if (startedScope === null) {
          return;
        }
        const scope = startedScope;
        startedScope = null;
        if (startedSessionId !== null) {
          const sessionId = startedSessionId;
          await deps
            .checkout("identity", (sql) => endSupportSession(sql, { sessionId, now: deps.now() }))
            .catch(() => deps.log("ops_admin_session_abandon_failed:session"));
        }
        await recordEvent({
          operatorUserId,
          action: "admin_session_ended",
          targetOrganisationId: scope.orgId,
          targetCommunityId: scope.communityId,
          subjectKey: "incomplete",
        });
      }
      try {
        const denied = await verifyAssertionAndRecheck(
          guard,
          operator,
          body.assertion,
          openRule,
          (next) => {
            stage = next;
          },
          {
            organisationId: body.organisationId,
            communityId: body.communityId,
            ticket: body.ticketReference,
          },
        );
        if (denied !== null) {
          return denied;
        }

        stage = "community";
        const community = await deps.checkout("platform", (sql) =>
          findOrganisationCommunity(sql as never, {
            organisationId: body.organisationId,
            communityId: body.communityId,
          }),
        );
        if (community === null) {
          return failure(404, "community_not_found");
        }
        if (community.suspended) {
          return failure(409, "community_closed");
        }

        stage = "event";
        const scope = { orgId: body.organisationId, communityId: body.communityId };
        const recorded = await recordEvent({
          operatorUserId: operator.userId,
          action: "admin_session_started",
          targetOrganisationId: scope.orgId,
          targetCommunityId: scope.communityId,
          ticketReference: body.ticketReference,
        });
        if (!recorded) {
          return empty(503);
        }
        startedScope = scope;

        stage = "session";
        const family = await deps.checkout("identity", (sql) =>
          readOperatorFamily(sql, deps.kms, deps.keyArn, {
            accessToken: operator.token,
            now: deps.now(),
          }),
        );
        if (family === null) {
          await abandon();
          return empty(401);
        }
        let started: { sessionId: string; handoffCode: string };
        try {
          started = await deps.checkout("identity", (sql) =>
            startSupportSession(sql, deps.kms, deps.keyArn, {
              operatorFamily: family.family,
              operatorUserId: operator.userId,
              orgId: scope.orgId,
              communityId: scope.communityId,
              now: deps.now(),
            }),
          );
        } catch (error) {
          if (error instanceof IdentityError && error.code === "invalid_grant") {
            await abandon();
            return empty(401);
          }
          throw error;
        }
        startedSessionId = started.sessionId;

        stage = "audit";
        if (!(await writeAudit(STARTED, scope, operator.userId))) {
          await abandon();
          return failure(500, "incomplete");
        }

        const answer: OpsAdminSessionStartResponse = { handoffCode: started.handoffCode };
        return jsonResponse(200, answer);
      } catch {
        deps.log(`ops_admin_session_start_failed:${stage}`);
        await abandon();
        return empty(500);
      }
    }),

    route("/v1/ops/admin-sessions/list", async (request) => {
      const operator = await requireOperator(guard, request, openRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsAdminSessionListBody);
      if (body === undefined) {
        return empty(400);
      }
      try {
        const open = await deps.checkout("identity", (sql) =>
          listSupportSessions(sql, { operatorUserId: operator.userId, now: deps.now() }),
        );
        const sessions: OpsAdminSessionListResponse["sessions"] = [];
        for (const session of open) {
          const found = await deps.checkout("platform", (sql) =>
            findOrganisationCommunity(sql as never, {
              organisationId: session.orgId,
              communityId: session.communityId,
            }),
          );
          sessions.push({
            sessionId: session.sessionId,
            organisationId: session.orgId,
            communityId: session.communityId,
            communityName: found?.name ?? null,
          });
        }
        const answer: OpsAdminSessionListResponse = { sessions };
        return jsonResponse(200, answer);
      } catch {
        deps.log("ops_admin_session_list_failed");
        return empty(500);
      }
    }),

    route("/v1/ops/admin-sessions/end", async (request) => {
      const operator = await requireOperator(guard, request, openRule);
      if (operator instanceof Response) {
        return operator;
      }
      const body = await readJson(request, opsAdminSessionEndBody);
      if (body === undefined) {
        return empty(400);
      }
      try {
        // Only the operator's own session: another operator's id ends nothing and answers 404.
        const ended = await deps.checkout("identity", (sql) =>
          endSupportSession(sql, {
            sessionId: body.sessionId,
            operatorUserId: operator.userId,
            now: deps.now(),
          }),
        );
        if (ended === null) {
          return empty(404);
        }
        const scope = { orgId: ended.orgId, communityId: ended.communityId };
        const audited = await writeAudit(ENDED, scope, operator.userId);
        const recorded = await recordEvent({
          operatorUserId: operator.userId,
          action: "admin_session_ended",
          targetOrganisationId: scope.orgId,
          targetCommunityId: scope.communityId,
          subjectKey: "ops_ended",
        });
        return audited && recorded ? empty(204) : failure(500, "incomplete");
      } catch {
        deps.log("ops_admin_session_end_failed");
        return empty(500);
      }
    }),
  ];
}
