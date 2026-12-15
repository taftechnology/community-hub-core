import {
  claimSupportSessionBody,
  endSessionBody,
  passkeyAuthenticateOptionsBody,
  passkeyAuthenticateVerifyBody,
  passkeyRegisterOptionsBody,
  passkeyRegisterVerifyBody,
  refreshSessionBody,
  startEmailOtpBody,
  verifyEmailOtpBody,
} from "@community-hub/contracts";
import {
  beginPasskeyAuthentication,
  claimSupportHandoff,
  endSupportSession,
  peekSupportHandoff,
  readSupportSession,
  recordPlatformOperatorEvent,
  beginTenantPasskeyRegistration,
  endSession,
  finishTenantPasskeyRegistration,
  IdentityError,
  readSecondFactorPrompt,
  refreshSession,
  signInWithPasskey,
  startEmailOtp,
  verifyEmailOtp,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeDeps,
  type SessionKind,
  type SessionTokens,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import type { GateRoute } from "./gate.js";
import type { SupportSessionPorts } from "./support-session-ports.js";
import type { Checkout } from "./checkout.js";

type IdentitySql = Parameters<typeof startEmailOtp>[0];
type IdentityKms = Parameters<typeof startEmailOtp>[1];

export type AuthLog = (message: string, fields: Record<string, unknown>) => void;

export type AuthDeps = {
  checkout: Checkout<IdentitySql>;
  // Admin sessions (ADR 0034). The auth checkout itself opens only the identity role. The community
  // lookup (platform role) and the tenant audit row on end (app role) come in as ports built in
  // support-session-ports.ts, which open those roles through their own checkouts.
  support?: SupportSessionPorts | undefined;
  kms: IdentityKms;
  keyArn: string;
  mail: OtpMail;
  notice: SecondFactorNotice;
  now: () => Date;
  authHostname: string;
  adminOrigin?: string | undefined;
  log: AuthLog;
};

export function empty(status: number): Response {
  return new Response(null, { status });
}

export function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  if (raw === null || raw === "") {
    return undefined;
  }
  return raw.toLowerCase();
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (raw === null) {
    return false;
  }
  return raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

export async function parse<T>(
  request: Request,
  schema: {
    safeParse(data: unknown): { success: true; data: T } | { success: false };
  },
): Promise<T | undefined> {
  if (!jsonMediaType(request)) {
    return undefined;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

export function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  const match = /^Bearer (\S+)$/i.exec(raw);
  return match?.[1];
}

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

export function adminRpIdFrom(adminOrigin: string | undefined): string | null {
  if (adminOrigin === undefined || adminOrigin === "") {
    return null;
  }
  return new URL(adminOrigin).hostname;
}

export function noticeDepsFor(deps: AuthDeps): SecondFactorNoticeDeps {
  return {
    notice: deps.notice,
    log: (fields) => {
      deps.log(fields.event, { kind: fields.kind });
    },
  };
}

function tokens(
  value: SessionTokens,
  options: { kind?: SessionKind; extra?: Record<string, unknown> } = {},
): Response {
  if (options.kind === "second_factor") {
    return Response.json(
      {
        ...options.extra,
        accessToken: value.accessToken,
        expiresIn: value.expiresIn,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    {
      ...options.extra,
      userId: value.userId,
      accessToken: value.accessToken,
      refreshToken: value.refreshToken,
      expiresIn: value.expiresIn,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export function adminTokensResponse(
  value: SessionTokens,
  extra?: Record<string, unknown>,
): Response {
  return tokens(value, extra === undefined ? {} : { extra });
}

function statusFor(error: unknown): Response | undefined {
  if (!(error instanceof IdentityError)) {
    return undefined;
  }
  if (error.code === "email_unavailable") {
    return empty(503);
  }
  if (error.code === "invalid_email" || error.code === "invalid_ceremony") {
    return empty(400);
  }
  return undefined;
}

function mapPasskeyRegisterRefusal(
  deps: AuthDeps,
  route: string,
  outcome: "refused" | "setup_code_required",
): Response {
  if (outcome === "setup_code_required") {
    deps.log("second_factor", { route, status: 403, reason: "setup_code_required" });
    return empty(403);
  }
  deps.log("second_factor", { route, status: 401 });
  return empty(401);
}

export function authRoutes(deps: AuthDeps): GateRoute[] {
  async function onAuth(request: Request): Promise<Response | undefined> {
    if (presentedHostname(request) !== deps.authHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  function identity<T>(run: (sql: IdentitySql) => Promise<T>): Promise<T> {
    return deps.checkout("identity", run);
  }

  return [
    {
      method: "POST",
      pattern: "/v1/auth/email-otp/start",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const body = await parse(request, startEmailOtpBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          await identity((sql) =>
            startEmailOtp(sql, deps.kms, deps.keyArn, deps.mail, {
              email: body.email,
              now: deps.now(),
            }),
          );
        } catch (error) {
          const response = statusFor(error);
          if (response !== undefined) {
            return response;
          }
          throw error;
        }
        return empty(204);
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/email-otp/verify",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const body = await parse(request, verifyEmailOtpBody);
        if (body === undefined) {
          return empty(400);
        }
        const rpId = adminRpIdFrom(deps.adminOrigin);
        const verified = await identity(async (sql) => {
          const session = await verifyEmailOtp(sql, deps.kms, deps.keyArn, {
            email: body.email,
            code: body.code,
            now: deps.now(),
          });
          if (session === null) {
            return null;
          }
          const prompt = await readSecondFactorPrompt(sql, {
            userId: session.userId,
            adminRpId: rpId,
          });
          return { session, prompt };
        });
        if (verified === null) {
          deps.log("auth", { route: "/v1/auth/email-otp/verify", status: 401 });
          return empty(401);
        }
        return tokens(verified.session, {
          kind: "second_factor",
          extra: {
            secondFactor: verified.prompt.secondFactor,
            methods: verified.prompt.methods,
            passkeysAvailable: rpId !== null,
            setupCodeRequired: verified.prompt.setupCodeRequired,
          },
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/passkey/register/options",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const rpId = adminRpIdFrom(deps.adminOrigin);
        if (rpId === null) {
          return empty(404);
        }
        const body = await parse(request, passkeyRegisterOptionsBody);
        if (body === undefined) {
          return empty(400);
        }
        const token = bearer(request);
        if (token === undefined) {
          return empty(401);
        }
        const result = await identity((sql) =>
          beginTenantPasskeyRegistration(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
            adminRpId: rpId,
          }),
        );
        if (result.outcome !== "started") {
          return mapPasskeyRegisterRefusal(
            deps,
            "/v1/auth/passkey/register/options",
            result.outcome,
          );
        }
        const { options } = result;
        return Response.json(
          {
            challenge: base64url(options.challenge),
            rp: { id: options.rp.id, name: "Community Hub" },
            user: {
              id: base64url(options.user.id),
              name: options.user.name,
              displayName: options.user.displayName,
            },
            pubKeyCredParams: options.pubKeyCredParams,
            attestation: options.attestation,
            authenticatorSelection: options.authenticatorSelection,
            excludeCredentials: (options.excludeCredentials ?? []).map((cred) => ({
              type: cred.type,
              id: base64url(cred.id),
            })),
          },
          { headers: { "cache-control": "no-store" } },
        );
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/passkey/register/verify",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const rpId = adminRpIdFrom(deps.adminOrigin);
        if (rpId === null) {
          return empty(404);
        }
        const body = await parse(request, passkeyRegisterVerifyBody);
        if (body === undefined) {
          return empty(400);
        }
        const token = bearer(request);
        if (token === undefined) {
          return empty(401);
        }
        const result = await identity((sql) =>
          finishTenantPasskeyRegistration(
            sql,
            deps.kms,
            deps.keyArn,
            {
              accessToken: token,
              now: deps.now(),
              adminRpId: rpId,
              clientDataJSON: bytesFrom(body.clientDataJSON),
              attestationObject: bytesFrom(body.attestationObject),
            },
            noticeDepsFor(deps),
          ),
        );
        if (result.outcome !== "enrolled") {
          return mapPasskeyRegisterRefusal(
            deps,
            "/v1/auth/passkey/register/verify",
            result.outcome,
          );
        }
        if (result.backupCodes !== undefined && result.tokens !== undefined) {
          return tokens(result.tokens, { extra: { backupCodes: result.backupCodes } });
        }
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/passkey/authenticate/options",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const rpId = adminRpIdFrom(deps.adminOrigin);
        if (rpId === null) {
          return empty(404);
        }
        const body = await parse(request, passkeyAuthenticateOptionsBody);
        if (body === undefined) {
          return empty(400);
        }
        const options = await identity((sql) =>
          beginPasskeyAuthentication(sql, {
            rpId,
            now: deps.now(),
            userVerification: "required",
          }),
        );
        return Response.json(
          {
            challenge: base64url(options.challenge),
            rpId: options.rpId,
            userVerification: options.userVerification ?? "required",
          },
          { headers: { "cache-control": "no-store" } },
        );
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/passkey/authenticate/verify",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const rpId = adminRpIdFrom(deps.adminOrigin);
        if (rpId === null) {
          return empty(404);
        }
        const body = await parse(request, passkeyAuthenticateVerifyBody);
        if (body === undefined) {
          return empty(400);
        }
        const result = await identity((sql) =>
          signInWithPasskey(sql, deps.kms, deps.keyArn, {
            adminRpId: rpId,
            now: deps.now(),
            credentialId: bytesFrom(body.credentialId),
            clientDataJSON: bytesFrom(body.clientDataJSON),
            authenticatorData: bytesFrom(body.authenticatorData),
            signature: bytesFrom(body.signature),
          }),
        );
        if (result.outcome !== "signed_in") {
          deps.log("second_factor", { route: "/v1/auth/passkey/authenticate/verify", status: 401 });
          return empty(401);
        }
        return tokens(result.tokens);
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/session/refresh",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const body = await parse(request, refreshSessionBody);
        if (body === undefined) {
          return empty(400);
        }
        const session = await identity((sql) =>
          refreshSession(sql, deps.kms, deps.keyArn, {
            refreshToken: body.refreshToken,
            now: deps.now(),
          }),
        );
        return session === null ? empty(401) : tokens(session);
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/session/end",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const token = bearer(request);
        if (token === undefined) {
          return empty(401);
        }
        const body = await parse(request, endSessionBody);
        if (body === undefined) {
          return empty(400);
        }
        const now = deps.now();
        // An admin session (kind support) ends here too: the revocation, the tenant audit row and
        // the operator event, whose reason says the admin ended it from the community.
        const support = await identity((sql) =>
          readSupportSession(sql, deps.kms, deps.keyArn, { accessToken: token, now }),
        );
        if (support !== null) {
          const ended = await identity((sql) =>
            endSupportSession(sql, { sessionId: support.sessionId, now }),
          );
          if (ended !== null) {
            const scope = { orgId: ended.orgId, communityId: ended.communityId };
            try {
              await identity((sql) =>
                recordPlatformOperatorEvent(sql, {
                  operatorUserId: support.userId,
                  action: "admin_session_ended",
                  targetOrganisationId: scope.orgId,
                  targetCommunityId: scope.communityId,
                  subjectKey: "ended_by_admin",
                  requestId: getRequestContext().requestId,
                  now,
                }),
              );
            } catch {
              deps.log("admin_session_end_event_failed", {});
            }
            try {
              if (deps.support === undefined) {
                throw new Error("no support ports");
              }
              await deps.support.auditEnded(scope, support.userId);
            } catch {
              deps.log("admin_session_end_audit_failed", {});
            }
          }
        } else {
          await identity((sql) =>
            endSession(sql, deps.kms, deps.keyArn, {
              accessToken: token,
              now,
            }),
          );
        }
        return new Response(null, {
          status: 204,
          headers: { "cache-control": "no-store" },
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/auth/support-session/claim",
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const denied = await onAuth(request);
        if (denied !== undefined) {
          return denied;
        }
        const body = await parse(request, claimSupportSessionBody);
        if (body === undefined) {
          return empty(400);
        }
        const invalid = (): Response =>
          Response.json(
            { error: "invalid_code" },
            { status: 401, headers: { "cache-control": "no-store" } },
          );
        // The community is checked before the code is used up: a missing or closed community
        // leaves the code unused (it still lapses after 60 seconds).
        const target = await identity((sql) =>
          peekSupportHandoff(sql, deps.kms, deps.keyArn, {
            code: body.code,
            now: deps.now(),
          }),
        );
        if (target === null || deps.support === undefined) {
          return invalid();
        }
        const lookup = {
          organisationId: target.orgId,
          communityId: target.communityId,
        };
        const before = await deps.support.findCommunity(lookup);
        if (before === null || before.suspended) {
          return invalid();
        }
        const claimed = await identity((sql) =>
          claimSupportHandoff(sql, deps.kms, deps.keyArn, {
            code: body.code,
            now: deps.now(),
          }),
        );
        if (claimed === null) {
          return invalid();
        }
        const community = await deps.support.findCommunity({
          organisationId: claimed.orgId,
          communityId: claimed.communityId,
        });
        if (community === null || community.suspended) {
          // The community went between the two reads: do not leave a live session behind.
          const now = deps.now();
          await identity((sql) => endSupportSession(sql, { sessionId: claimed.sessionId, now }));
          try {
            await identity((sql) =>
              recordPlatformOperatorEvent(sql, {
                operatorUserId: claimed.userId,
                action: "admin_session_ended",
                targetOrganisationId: claimed.orgId,
                targetCommunityId: claimed.communityId,
                subjectKey: "incomplete",
                requestId: getRequestContext().requestId,
                now,
              }),
            );
          } catch {
            deps.log("admin_session_end_event_failed", {});
          }
          try {
            await deps.support.auditEnded(
              { orgId: claimed.orgId, communityId: claimed.communityId },
              claimed.userId,
            );
          } catch {
            deps.log("admin_session_end_audit_failed", {});
          }
          return invalid();
        }
        return Response.json(
          {
            accessToken: claimed.accessToken,
            community: { slug: community.slug, name: community.name },
          },
          { headers: { "cache-control": "no-store" } },
        );
      },
    },
  ];
}
