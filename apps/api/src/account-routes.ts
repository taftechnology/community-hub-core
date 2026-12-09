import {
  cancelEmailChangeBody,
  confirmEmailChangeBody,
  endAllSessionsBody,
  readAccountProfileBody,
  startEmailChangeBody,
  updateAccountNameBody,
  type AccountErrorCode,
} from "@community-hub/contracts/account";
import {
  cancelEmailChange,
  checkEmailFormat,
  confirmEmailChange,
  endAllTenantSessions,
  IdentityError,
  readOwnProfile,
  readSession,
  startEmailChange,
  updateOwnName,
  type OtpMail,
  type SecondFactorNotice,
} from "@community-hub/identity";

import { bearer, empty, parse, presentedHostname } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";

type AccountSql = Parameters<typeof readSession>[0];

export type AccountLog = (message: string, fields: Record<string, unknown>) => void;

export type AccountDeps = {
  checkout: Checkout<AccountSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  mail: OtpMail;
  notice: SecondFactorNotice;
  log: AccountLog;
};

function errorBody(status: number, error: AccountErrorCode): Response {
  return Response.json({ error }, { status });
}

/**
 * Builds the tenant self-service `/v1/account/*` routes (profile, email change, sign out of all devices).
 */
export function accountRoutes(deps: AccountDeps): GateRoute[] {
  function foreignHost(request: Request): Response | undefined {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  async function sessionUser(
    request: Request,
  ): Promise<{ userId: string; sessionId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, {
        accessToken: token,
        kinds: ["tenant"],
        now: deps.now(),
      }),
    );
    if (session === null) {
      return empty(401);
    }
    return session;
  }

  function finish(route: string, response: Response): Response {
    response.headers.set("cache-control", "no-store");
    deps.log("account", { route, status: response.status });
    return response;
  }

  function accountRoute<T>(
    pattern: string,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    run: (actor: { userId: string; sessionId: string }, body: T) => Promise<Response>,
  ): GateRoute {
    // Self-only account routes; no organisation data is read or written, so billing is exempt (ADR 0026).
    return {
      method: "POST",
      pattern,
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        try {
          const hidden = foreignHost(request);
          if (hidden !== undefined) {
            return finish(pattern, hidden);
          }
          const actor = await sessionUser(request);
          if (actor instanceof Response) {
            return finish(pattern, actor);
          }
          const body = await parse(request, schema);
          if (body === undefined) {
            return finish(pattern, errorBody(400, "invalid_request"));
          }
          return finish(pattern, await run(actor, body));
        } catch {
          return finish(pattern, empty(500));
        }
      },
    };
  }

  return [
    accountRoute("/v1/account/profile/read", readAccountProfileBody, async (actor) => {
      const profile = await deps.checkout("identity", (sql) =>
        readOwnProfile(sql, deps.kms, deps.keyArn, { userId: actor.userId }),
      );
      if (profile === null) {
        return empty(401);
      }
      return Response.json({ name: profile.name, email: profile.email }, { status: 200 });
    }),
    accountRoute("/v1/account/profile/update", updateAccountNameBody, async (actor, body) => {
      try {
        const updated = await deps.checkout("identity", (sql) =>
          updateOwnName(sql, deps.kms, deps.keyArn, {
            userId: actor.userId,
            name: body.name,
          }),
        );
        return Response.json({ name: updated.name }, { status: 200 });
      } catch (error) {
        if (error instanceof IdentityError && error.code === "invalid_input") {
          return errorBody(400, "name_invalid");
        }
        throw error;
      }
    }),
    accountRoute("/v1/account/email/start", startEmailChangeBody, async (actor, body) => {
      const formatted = checkEmailFormat(body.newEmail);
      if (!formatted.ok) {
        return errorBody(400, "email_invalid");
      }
      const outcome = await deps.checkout("identity", (sql) =>
        startEmailChange(
          sql,
          deps.kms,
          deps.keyArn,
          {
            mail: deps.mail,
            log: (fields) => {
              deps.log(fields.event, { kind: fields.kind });
            },
          },
          {
            userId: actor.userId,
            sessionId: actor.sessionId,
            newEmail: formatted.email,
            now: deps.now(),
          },
        ),
      );
      if (outcome.outcome === "operator_account") {
        return errorBody(409, "operator_account");
      }
      if (outcome.outcome === "recovery_session") {
        return errorBody(403, "recovery_session");
      }
      if (outcome.outcome === "fresh_required") {
        return errorBody(403, "fresh_required");
      }
      return Response.json({}, { status: 202 });
    }),
    accountRoute("/v1/account/email/confirm", confirmEmailChangeBody, async (actor, body) => {
      const outcome = await deps.checkout("identity", (sql) =>
        confirmEmailChange(
          sql,
          deps.kms,
          deps.keyArn,
          {
            notice: deps.notice,
            log: (fields) => {
              deps.log(fields.event, { kind: fields.kind });
            },
          },
          {
            userId: actor.userId,
            keepSessionId: actor.sessionId,
            code: body.code,
            now: deps.now(),
          },
        ),
      );
      if (outcome.outcome === "code_invalid") {
        return errorBody(400, "code_invalid");
      }
      if (outcome.outcome === "email_unavailable") {
        return errorBody(409, "email_unavailable");
      }
      if (outcome.outcome === "operator_account") {
        return errorBody(409, "operator_account");
      }
      return Response.json({ email: outcome.email }, { status: 200 });
    }),
    accountRoute("/v1/account/email/cancel", cancelEmailChangeBody, async (actor) => {
      await deps.checkout("identity", (sql) =>
        cancelEmailChange(sql, {
          userId: actor.userId,
          now: deps.now(),
        }),
      );
      return empty(204);
    }),
    accountRoute("/v1/account/sessions/end-all", endAllSessionsBody, async (actor) => {
      await deps.checkout("identity", (sql) => endAllTenantSessions(sql, actor.userId, deps.now()));
      return empty(204);
    }),
  ];
}
