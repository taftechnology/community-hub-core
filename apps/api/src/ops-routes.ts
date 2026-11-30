import {
  opsEnrolmentStartBody,
  opsEnrolmentVerifyBody,
  opsPasskeyAuthenticateOptionsBody,
  opsPasskeyAuthenticateVerifyBody,
  opsPasskeyRegisterOptionsBody,
  opsPasskeyRegisterVerifyBody,
  opsSessionEndBody,
  opsSecondFactorResetBody,
  opsSecondFactorResetOptionsBody,
  opsSessionRefreshBody,
} from "@community-hub/contracts/ops";
import type { KmsPort } from "@community-hub/crypto";
import { withUnscopedAppTransaction } from "@community-hub/db";
import {
  beginOperatorAuthentication,
  beginOperatorPasskeyRegistration,
  beginPasskeyAuthentication,
  checkEmailFormat,
  endOperatorSession,
  findUserByEmail,
  finishOperatorAuthentication,
  finishOperatorPasskeyRegistration,
  readOperatorSession,
  readSessionWithKind,
  refreshOperatorSession,
  runSupportResetS1,
  runSupportResetS3,
  sendResetNotice,
  startOperatorEnrolment,
  verifyOperatorEnrolment,
  verifyPasskeyAssertion,
  type OtpMail,
  type PasskeyRegistrationOptions,
  type SecondFactorNotice,
  type SessionTokens,
  type VerifyOperatorEnrolmentResult,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { listDirectory } from "@community-hub/tenancy";

import { adminRpIdFrom } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import {
  clearCookie,
  clearSessionCookies,
  OPS_ACCESS_COOKIE,
  OPS_REFRESH_COOKIE,
  originAllowed,
  readJson,
  readOpsCookie,
  setSessionCookies,
} from "./ops-cookies.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
// The support reset's second checkout is typed for the `app` role (the first is typed for
// `identity`). Only the support reset route uses it (pin 40).
type AppSql = Parameters<typeof withUnscopedAppTransaction>[0];

export const DEFAULT_OPS_PERMISSIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["platform_admin", ["ops.directory.view"]],
  ["platform_support", ["ops.directory.view"]],
  ["platform_security", ["ops.directory.view", "ops.second_factor.reset"]],
]);

const SECOND_FACTOR_RESET_PERMISSION = "ops.second_factor.reset";

export const OPS_RP_NAME = "Community Hub operations";
export const OPS_USER_LABEL = "Community Hub operator";

export type OpsDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  kms: KmsPort;
  keyArn: string;
  mail: OtpMail;
  now: () => Date;
  opsHostname: string;
  permissions?: ReadonlyMap<string, readonly string[]> | undefined;
  log: (message: string) => void;
  // The support reset needs both. They are optional so a test that builds opsRoutes without them
  // still works; a reset with either missing answers 500 before it changes anything (fail closed).
  notice?: SecondFactorNotice | undefined;
  adminOrigin?: string | undefined;
};

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

function empty(status: number, headersInit?: Headers): Response {
  const headers = new Headers(headersInit);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-store");
  }
  return new Response(null, { status, headers });
}

function jsonResponse(status: number, body: unknown, headersInit?: Headers): Response {
  const headers = new Headers(headersInit);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-store");
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function opsRoutes(deps: OpsDeps): GateRoute[] {
  const opsRpId = deps.opsHostname.toLowerCase();

  // The support reset is for `platform_security` only, and needs the reset permission as well.
  function mayResetSecondFactor(roles: readonly string[]): boolean {
    const permissions = deps.permissions ?? DEFAULT_OPS_PERMISSIONS;
    return (
      roles.includes("platform_security") &&
      roles.some((role) => permissions.get(role)?.includes(SECOND_FACTOR_RESET_PERMISSION))
    );
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/enrolment/start",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsEnrolmentStartBody);
        if (body === undefined) {
          return empty(400);
        }
        void Promise.resolve()
          .then(() =>
            deps.checkout("identity", (sql) =>
              startOperatorEnrolment(sql, deps.kms, deps.keyArn, deps.mail, {
                email: body.email,
                now: deps.now(),
              }),
            ),
          )
          .catch(() => deps.log("ops_enrolment_start_failed"));
        return empty(204);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/enrolment/verify",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsEnrolmentVerifyBody);
        if (body === undefined) {
          return empty(400);
        }
        const result = (await deps.checkout("identity", (sql) =>
          verifyOperatorEnrolment(sql, deps.kms, deps.keyArn, {
            email: body.email,
            emailCode: body.emailCode,
            enrolmentCode: body.enrolmentCode,
            opsRpId,
            now: deps.now(),
          }),
        )) as VerifyOperatorEnrolmentResult;

        if (result === null) {
          const headers = new Headers();
          clearSessionCookies(headers);
          return empty(401, headers);
        }

        if (result.kind === "activated") {
          const headers = new Headers();
          clearSessionCookies(headers);
          return jsonResponse(200, { status: "activated" }, headers);
        }

        const headers = new Headers();
        setSessionCookies(headers, { access: result.session.accessToken });
        clearCookie(headers, OPS_REFRESH_COOKIE);
        return jsonResponse(200, { status: "enrolment" }, headers);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/passkey/register/options",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsPasskeyRegisterOptionsBody);
        if (body === undefined) {
          return empty(400);
        }
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readSessionWithKind(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
            kinds: ["enrolment", "operator"],
          }),
        );
        if (session === null) {
          return empty(401);
        }
        const options = (await deps.checkout("identity", (sql) =>
          beginOperatorPasskeyRegistration(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            opsRpId,
            now: deps.now(),
          }),
        )) as PasskeyRegistrationOptions | null;

        if (options === null) {
          return empty(401);
        }

        return jsonResponse(200, {
          challenge: base64url(options.challenge),
          rp: {
            id: options.rp.id,
            name: OPS_RP_NAME,
          },
          user: {
            id: base64url(options.user.id),
            name: OPS_USER_LABEL,
            displayName: OPS_USER_LABEL,
          },
          pubKeyCredParams: options.pubKeyCredParams,
          attestation: options.attestation,
          authenticatorSelection: options.authenticatorSelection,
          excludeCredentials: (options.excludeCredentials ?? []).map((c) => ({
            type: "public-key",
            id: base64url(c.id),
          })),
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/passkey/register/verify",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsPasskeyRegisterVerifyBody);
        if (body === undefined) {
          return empty(400);
        }
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readSessionWithKind(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
            kinds: ["enrolment", "operator"],
          }),
        );
        if (session === null) {
          return empty(401);
        }
        const ok = (await deps.checkout("identity", (sql) =>
          finishOperatorPasskeyRegistration(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            opsRpId,
            now: deps.now(),
            clientDataJSON: bytesFrom(body.clientDataJSON),
            attestationObject: bytesFrom(body.attestationObject),
          }),
        )) as boolean;

        if (!ok) {
          return empty(400);
        }

        const activated =
          session.kind === "enrolment" &&
          (await deps.checkout("identity", (sql) =>
            readSessionWithKind(sql, deps.kms, deps.keyArn, {
              accessToken: token,
              now: deps.now(),
              kinds: ["enrolment"],
            }),
          )) === null;
        const headers = new Headers();
        if (activated) {
          clearCookie(headers, OPS_ACCESS_COOKIE);
        }
        return jsonResponse(200, { activated }, headers);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/passkey/authenticate/options",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsPasskeyAuthenticateOptionsBody);
        if (body === undefined) {
          return empty(400);
        }
        const options = await deps.checkout("identity", (sql) =>
          beginOperatorAuthentication(sql, {
            opsRpId,
            now: deps.now(),
          }),
        );
        return jsonResponse(200, {
          challenge: base64url(options.challenge),
          rpId: options.rpId,
          ...(options.userVerification !== undefined
            ? { userVerification: options.userVerification }
            : {}),
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/passkey/authenticate/verify",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsPasskeyAuthenticateVerifyBody);
        if (body === undefined) {
          return empty(400);
        }
        const tokens = (await deps.checkout("identity", (sql) =>
          finishOperatorAuthentication(sql, deps.kms, deps.keyArn, {
            opsRpId,
            now: deps.now(),
            credentialId: bytesFrom(body.credentialId),
            clientDataJSON: bytesFrom(body.clientDataJSON),
            authenticatorData: bytesFrom(body.authenticatorData),
            signature: bytesFrom(body.signature),
          }),
        )) as SessionTokens | null;

        if (tokens === null) {
          const headers = new Headers();
          clearSessionCookies(headers);
          return empty(401, headers);
        }

        const headers = new Headers();
        setSessionCookies(headers, {
          access: tokens.accessToken,
          refresh: tokens.refreshToken,
        });
        return jsonResponse(200, { expiresIn: tokens.expiresIn }, headers);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/session/refresh",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsSessionRefreshBody);
        if (body === undefined) {
          return empty(400);
        }
        const refreshToken = readOpsCookie(request, OPS_REFRESH_COOKIE);
        if (refreshToken === undefined) {
          const headers = new Headers();
          clearSessionCookies(headers);
          return empty(401, headers);
        }
        const tokens = (await deps.checkout("identity", (sql) =>
          refreshOperatorSession(sql, deps.kms, deps.keyArn, {
            refreshToken,
            now: deps.now(),
          }),
        )) as SessionTokens | null;

        if (tokens === null) {
          const headers = new Headers();
          clearSessionCookies(headers);
          return empty(401, headers);
        }

        const headers = new Headers();
        setSessionCookies(headers, {
          access: tokens.accessToken,
          refresh: tokens.refreshToken,
        });
        return jsonResponse(200, { expiresIn: tokens.expiresIn }, headers);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/session/end",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const body = await readJson(request, opsSessionEndBody);
        if (body === undefined) {
          return empty(400);
        }
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token !== undefined) {
          await deps.checkout("identity", (sql) =>
            endOperatorSession(sql, deps.kms, deps.keyArn, {
              accessToken: token,
              now: deps.now(),
            }),
          );
        }
        const headers = new Headers();
        clearSessionCookies(headers);
        return empty(204, headers);
      },
    },
    {
      method: "GET",
      pattern: "/v1/ops/me",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readOperatorSession(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
          }),
        );
        if (session === null) {
          return empty(401);
        }
        return jsonResponse(200, { roles: session.roles });
      },
    },
    {
      method: "GET",
      pattern: "/v1/ops/directory",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readOperatorSession(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
          }),
        );
        if (session === null) {
          return empty(401);
        }
        const permissions = deps.permissions ?? DEFAULT_OPS_PERMISSIONS;
        const hasPermission = session.roles.some((role) =>
          permissions.get(role)?.includes("ops.directory.view"),
        );
        if (!hasPermission) {
          return empty(403);
        }
        const directory = await deps.checkout("platform", (sql) => listDirectory(sql));
        return jsonResponse(200, directory);
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/second-factor/reset/options",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readOperatorSession(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
          }),
        );
        if (session === null) {
          return empty(401);
        }
        if (!mayResetSecondFactor(session.roles)) {
          return empty(403);
        }
        const body = await readJson(request, opsSecondFactorResetOptionsBody);
        if (body === undefined) {
          return empty(400);
        }
        // The challenge belongs to this operator, so another operator's passkey cannot answer it.
        const options = await deps.checkout("identity", (sql) =>
          beginPasskeyAuthentication(sql, {
            rpId: opsRpId,
            now: deps.now(),
            userVerification: "required",
            challengeUserId: session.userId,
          }),
        );
        return jsonResponse(200, {
          challenge: base64url(options.challenge),
          rpId: options.rpId,
          userVerification: "required",
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/second-factor/reset",
      surface: "ops",
      billing: "exempt",
      // The order of the checks is the spec's (O2): nobody learns whether an address has an
      // account without passing the passkey check as platform_security.
      //   1 Origin  2 session, role, permission  3 body, address format  4 passkey
      //   5 role read again  6 address lookup, self  7 S1  8 S2  9 S3  10 notice
      // No answer or log carries the address, the ticket reference, SQL text, a host or a stack.
      handle: async (request) => {
        if (!originAllowed(request, deps.opsHostname)) {
          return empty(403);
        }
        const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
        if (token === undefined) {
          return empty(401);
        }
        const session = await deps.checkout("identity", (sql) =>
          readOperatorSession(sql, deps.kms, deps.keyArn, {
            accessToken: token,
            now: deps.now(),
          }),
        );
        if (session === null) {
          return empty(401);
        }
        if (!mayResetSecondFactor(session.roles)) {
          return empty(403);
        }
        const body = await readJson(request, opsSecondFactorResetBody);
        if (body === undefined) {
          return empty(400);
        }
        const address = checkEmailFormat(body.email);
        if (!address.ok) {
          return empty(400);
        }

        let stage = "passkey";
        try {
          const verified = await deps.checkout("identity", (sql) =>
            verifyPasskeyAssertion(sql, {
              rpId: opsRpId,
              now: deps.now(),
              credentialId: bytesFrom(body.assertion.credentialId),
              clientDataJSON: bytesFrom(body.assertion.clientDataJSON),
              authenticatorData: bytesFrom(body.assertion.authenticatorData),
              signature: bytesFrom(body.assertion.signature),
              acceptLegacy: false,
              requireUvFlag: true,
              requireUserVerified: true,
              challengeUserId: session.userId,
              expectedUserId: session.userId,
            }),
          );
          if (verified === null) {
            return jsonResponse(403, { error: "fresh_required" });
          }

          stage = "role";
          const current = await deps.checkout("identity", (sql) =>
            readOperatorSession(sql, deps.kms, deps.keyArn, {
              accessToken: token,
              now: deps.now(),
            }),
          );
          if (current === null) {
            return empty(401);
          }
          if (!mayResetSecondFactor(current.roles)) {
            return empty(403);
          }

          stage = "lookup";
          const person = await deps.checkout("identity", (sql) =>
            findUserByEmail(sql, deps.kms, deps.keyArn, { email: address.email }),
          );
          if (person === null) {
            return empty(404);
          }
          if (person.userId === session.userId) {
            return jsonResponse(422, { error: "self_reset" });
          }

          // Fail closed before anything is written: without the admin relying-party id the reset
          // could not remove the admin passkeys, and without a sender the person gets no notice.
          const adminRpId = adminRpIdFrom(deps.adminOrigin);
          const notice = deps.notice;
          if (adminRpId === null || notice === undefined) {
            deps.log("ops_second_factor_reset_not_configured");
            return empty(500);
          }

          stage = "s1";
          const requestId = getRequestContext().requestId;
          const recorded = await deps.checkout("identity", (sql) =>
            runSupportResetS1(sql, {
              operatorUserId: session.userId,
              targetUserId: person.userId,
              ticketReference: body.ticketReference,
              now: deps.now(),
              requestId,
            }),
          );
          if (recorded.outcome === "operator_target") {
            return jsonResponse(422, { error: "operator_target" });
          }

          // S2: the one use of the unscoped app transaction and of the record function (pin 40).
          stage = "s2";
          await deps.appCheckout("app", (sql) =>
            withUnscopedAppTransaction(
              sql,
              (tx) =>
                tx`select app.record_support_factor_reset(${person.userId}::uuid, ${recorded.eventId}::uuid, ${requestId}::uuid)`,
            ),
          );

          stage = "s3";
          const finished = await deps.checkout("identity", (sql) =>
            runSupportResetS3(sql, {
              operatorUserId: session.userId,
              targetUserId: person.userId,
              eventId: recorded.eventId,
              adminRpId,
              now: deps.now(),
            }),
          );
          if (finished.outcome === "operator_target") {
            return jsonResponse(422, { error: "operator_target" });
          }

          // After the commit. A send failure never changes the answer and is logged by kind only.
          try {
            await deps.checkout("identity", (sql) =>
              sendResetNotice(
                sql,
                deps.kms,
                deps.keyArn,
                {
                  notice,
                  log: (fields) => {
                    deps.log(`${fields.event}:${fields.kind}`);
                  },
                },
                { userId: person.userId, kind: "reset_by_support" },
              ),
            );
          } catch {
            deps.log("second_factor_notice_failed:reset_by_support");
          }
          return empty(204);
        } catch {
          deps.log(`ops_second_factor_reset_failed:${stage}`);
          return empty(500);
        }
      },
    },
  ];
}
