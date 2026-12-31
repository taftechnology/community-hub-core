import {
  readBillingSummaries,
  type BillingNotices,
  type StripeBilling,
} from "@community-hub/billing";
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
  opsSecondFactorSetupCodeBody,
  opsSecondFactorSetupCodeOptionsBody,
  opsSessionRefreshBody,
  shortId,
} from "@community-hub/contracts/ops";
import type { KmsPort } from "@community-hub/crypto";
import { withUnscopedAppTransaction } from "@community-hub/db";
import {
  beginOperatorAuthentication,
  beginOperatorPasskeyRegistration,
  checkEmailFormat,
  endOperatorSession,
  findUserByEmail,
  finishOperatorAuthentication,
  finishOperatorPasskeyRegistration,
  formatSetupCode,
  issueSetupCodeBySupport,
  readOperatorSession,
  readSessionWithKind,
  refreshOperatorSession,
  runSupportResetS1,
  runSupportResetS3,
  sendResetNotice,
  sendSetupCodeNotice,
  startOperatorEnrolment,
  verifyOperatorEnrolment,
  rejectingOperatorEnrolmentMail,
  type OperatorEnrolmentMail,
  type OtpMail,
  type PasskeyRegistrationOptions,
  type SecondFactorNotice,
  type SessionTokens,
  type VerifyOperatorEnrolmentResult,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { rejectingSupportReceiptMail, type SupportReceiptMail } from "@community-hub/support";
import { listDirectory } from "@community-hub/tenancy";

import { adminRpIdFrom } from "./auth-routes.js";
import { rejectingStripeBilling } from "./billing/stripe-adapter.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { opsBillingRoutes } from "./ops-billing-routes.js";
import { opsPriceMoveRoutes } from "./ops-price-move-routes.js";
import { opsSpecialPricingRoutes } from "./ops-special-pricing-routes.js";
import { opsAdminSessionRoutes } from "./ops-admin-session-routes.js";
import { opsEntitlementRoutes } from "./ops-entitlement-routes.js";
import { opsGivingRoutes } from "./ops-giving-routes.js";
import { opsAppRoutes } from "./ops-app-routes.js";
import {
  opsWebsiteTemplateRoutes,
  type OpsWebsiteTemplateDeps,
} from "./ops-website-template-routes.js";
import { opsCommunityRoutes } from "./ops-community-routes.js";
import { opsOperatorRoutes } from "./ops-operator-routes.js";
import { opsSupportRoutes } from "./ops-support-routes.js";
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
import {
  base64url,
  bytesFrom,
  empty,
  handlePasskeyOptions,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
// The support reset's second checkout is typed for the `app` role (the first is typed for
// `identity`). Only the support reset route uses it (pin 40).
type AppSql = Parameters<typeof withUnscopedAppTransaction>[0];

// `ops.directory.view` and `ops.communities.view` are the same check for the same three roles. The
// directory route keeps asking for the first; only the new read routes ask for the second. The
// community writes (create, edit, type add, suspend and unsuspend) belong to `platform_admin` alone, and `platform_admin` still holds neither the
// reset nor the set-up code, so the operator who marks a first owner is never the one who issues
// the code (spec "Rules touched", separation of duties). Billing: `platform_admin` and `platform_support`
// view prices, GST settings and an organisation's billing; only `platform_admin` writes them (ops-plan-prices
// setting 1). Support requests (inbox, open, answer, close, remove text) belong to `platform_support`
// and `platform_admin`; `platform_security` holds neither of those support-request permissions (spec
// 2026-12-12-ops-support-requests, O2). It does hold `ops.admin_sessions.open`, on purpose (spec
// 2026-12-14-admin-sessions). The default receipt wording is viewed by `platform_admin` and
// `platform_support` and edited by `platform_admin` alone (Giving spec, "Ops console"). Recording that Stripe's own donor emails are off for a community (`ops.giving.stripe_emails_off`) is `platform_admin` alone. Modules per community: `ops.entitlements.view` is held by `platform_admin` and `platform_support`; `ops.entitlements.manage` by `platform_admin` alone. Opening an admin session in a community (`ops.admin_sessions.open`, ADR 0034) is held by all three roles.
export const DEFAULT_OPS_PERMISSIONS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    "platform_admin",
    [
      "ops.directory.view",
      "ops.communities.view",
      "ops.communities.create",
      "ops.communities.edit",
      "ops.community_types.manage",
      "ops.communities.lifecycle",
      "ops.apps.view",
      "ops.apps.manage",
      "ops.operators.view",
      "ops.operators.manage",
      "ops.audit.view",
      "ops.billing.view",
      "ops.billing.edit",
      "ops.support.view",
      "ops.support.answer",
      "ops.giving.receipt_default.view",
      "ops.giving.receipt_default.edit",
      "ops.giving.stripe_emails_off",
      "ops.entitlements.view",
      "ops.entitlements.manage",
      "ops.admin_sessions.open",
    ],
  ],
  [
    "platform_support",
    [
      "ops.directory.view",
      "ops.communities.view",
      "ops.apps.view",
      "ops.audit.view",
      "ops.billing.view",
      "ops.support.view",
      "ops.support.answer",
      "ops.giving.receipt_default.view",
      "ops.entitlements.view",
      "ops.admin_sessions.open",
    ],
  ],
  [
    "platform_security",
    [
      "ops.directory.view",
      "ops.communities.view",
      "ops.second_factor.reset",
      "ops.second_factor.setup_code",
      "ops.operators.view",
      "ops.operators.manage",
      "ops.operators.recover",
      "ops.audit.view",
      "ops.admin_sessions.open",
    ],
  ],
]);

const SECOND_FACTOR_RESET_PERMISSION = "ops.second_factor.reset";
const SECOND_FACTOR_SETUP_CODE_PERMISSION = "ops.second_factor.setup_code";

export const OPS_RP_NAME = "Community Hub operations";
export const OPS_USER_LABEL = "Community Hub operator";

export type OpsDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  // The Stripe port for the community billing reconcile. Without it the ops routes use the
  // rejecting port, so a reconcile answers `failed` and never reaches Stripe (fail closed).
  stripe?: StripeBilling | undefined;
  kms: KmsPort;
  keyArn: string;
  mail: OtpMail;
  /** The operator enrolment link. Left out, no link can be sent. */
  enrolmentLinkMail?: OperatorEnrolmentMail;
  now: () => Date;
  opsHostname: string;
  permissions?: ReadonlyMap<string, readonly string[]> | undefined;
  log: (message: string) => void;
  // The support reset needs both. They are optional so a test that builds opsRoutes without them
  // still works; a reset with either missing answers 500 before it changes anything (fail closed).
  notice?: SecondFactorNotice | undefined;
  adminOrigin?: string | undefined;
  // SUPPORT_REQUESTS_ENABLED. Off (or left out), the support request routes answer 404 and /me says
  // so. The mail port carries the answer notice; without it a send is refused and only logged.
  supportRequestsEnabled?: boolean | undefined;
  supportMail?: SupportReceiptMail | undefined;
  // Billing notices for special pricing and price moves. Without it those routes answer
  // `mail_unavailable` before anything is written (fail closed).
  billingNotices?: BillingNotices | undefined;
  // Sending website templates to Jellycube. Without it the library can be read, and an upload answers
  // `not_set_up` before anything is written (fail closed).
  websiteTemplates?: Pick<OpsWebsiteTemplateDeps, "provider" | "background"> | undefined;
};

export function opsRoutes(deps: OpsDeps): GateRoute[] {
  const opsRpId = deps.opsHostname.toLowerCase();

  // Support reset and set-up code issuance are for `platform_security` only, and need their
  // respective permission as well. The guard reads the permission map on every check.
  // Every field is read on use, not here: the deps may resolve them lazily (the KMS port, the
  // checkout), and a test may change the permission map between calls.
  const guard: OpsGuardDeps = {
    get checkout() {
      return deps.checkout;
    },
    get kms() {
      return deps.kms;
    },
    get keyArn() {
      return deps.keyArn;
    },
    get now() {
      return deps.now;
    },
    get opsHostname() {
      return deps.opsHostname;
    },
    get permissions() {
      return deps.permissions ?? DEFAULT_OPS_PERMISSIONS;
    },
  };
  const resetRule: OpsRule = {
    permission: SECOND_FACTOR_RESET_PERMISSION,
    requiredRole: "platform_security",
  };
  const setupCodeRule: OpsRule = {
    permission: SECOND_FACTOR_SETUP_CODE_PERMISSION,
    requiredRole: "platform_security",
  };

  async function sendNoticeAfterCommit(
    kind: "reset_by_support" | "setup_code_issued",
    send: (
      sql: OpsSql,
      notice: SecondFactorNotice,
      log: (fields: { event: string; kind: string }) => void,
    ) => Promise<void>,
  ): Promise<void> {
    const notice = deps.notice;
    if (notice === undefined) {
      return;
    }
    try {
      await deps.checkout("identity", (sql) =>
        send(sql, notice, (fields) => {
          deps.log(`${fields.event}:${fields.kind}`);
        }),
      );
    } catch {
      deps.log(`second_factor_notice_failed:${kind}`);
    }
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

        // The fixed label and the short id the console shows, never the address: two operators'
        // passkeys on one device can be told apart. Identity names the user by their id.
        const label = `${OPS_USER_LABEL} ${shortId(options.user.name)}`;

        return jsonResponse(200, {
          challenge: base64url(options.challenge),
          rp: {
            id: options.rp.id,
            name: OPS_RP_NAME,
          },
          user: {
            id: base64url(options.user.id),
            name: label,
            displayName: label,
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
        return jsonResponse(200, {
          roles: session.roles,
          supportRequests: deps.supportRequestsEnabled === true,
        });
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
        // The billing fields are built only for an operator who holds `ops.billing.view`. For every
        // other role the key is not in the answer at all.
        const mayViewBilling = session.roles.some((role) =>
          permissions.get(role)?.includes("ops.billing.view"),
        );
        if (!mayViewBilling) {
          return jsonResponse(200, directory);
        }
        const summaries = await deps.checkout("platform", (sql) =>
          readBillingSummaries(
            sql as unknown as Parameters<typeof readBillingSummaries>[0],
            directory.organisations.map((organisation) => organisation.id),
            deps.now(),
          ),
        );
        return jsonResponse(200, {
          ...directory,
          organisations: directory.organisations.map((organisation) => ({
            ...organisation,
            billing: summaries.get(organisation.id) ?? null,
          })),
        });
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/second-factor/reset/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, resetRule, opsSecondFactorResetOptionsBody),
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
        const operator = await requireOperator(guard, request, resetRule);
        if (operator instanceof Response) {
          return operator;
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
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            resetRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          stage = "lookup";
          const person = await deps.checkout("identity", (sql) =>
            findUserByEmail(sql, deps.kms, deps.keyArn, { email: address.email }),
          );
          if (person === null) {
            return empty(404);
          }
          if (person.userId === operator.userId) {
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
              operatorUserId: operator.userId,
              targetUserId: person.userId,
              ticketReference: body.ticketReference,
              adminRpId,
              now: deps.now(),
              requestId,
            }),
          );
          if (recorded.outcome === "operator_target") {
            return jsonResponse(422, { error: "operator_target" });
          }
          if (recorded.outcome === "other_passkey_remains") {
            return jsonResponse(409, { error: "other_passkey_remains" });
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
            runSupportResetS3(sql, deps.kms, deps.keyArn, {
              operatorUserId: operator.userId,
              targetUserId: person.userId,
              eventId: recorded.eventId,
              adminRpId,
              now: deps.now(),
            }),
          );
          if (finished.outcome === "operator_target") {
            return jsonResponse(422, { error: "operator_target" });
          }
          // A factor appeared after S1 and S3 rolled back, so this is a failure of S3 like any
          // other: the next attempt stops at S1 with its own answer.
          if (finished.outcome === "factor_remains") {
            deps.log(`ops_second_factor_reset_failed:${stage}`);
            return empty(500);
          }

          // After the commit. A send failure never changes the answer and is logged by kind only.
          await sendNoticeAfterCommit("reset_by_support", (sql, sender, log) =>
            sendResetNotice(
              sql,
              deps.kms,
              deps.keyArn,
              { notice: sender, log },
              { userId: person.userId, kind: "reset_by_support" },
            ),
          );
          return jsonResponse(200, { code: formatSetupCode(finished.code) });
        } catch {
          deps.log(`ops_second_factor_reset_failed:${stage}`);
          return empty(500);
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/second-factor/setup-code/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, setupCodeRule, opsSecondFactorSetupCodeOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/second-factor/setup-code",
      surface: "ops",
      billing: "exempt",
      // Same check order as the support reset (R3, D16):
      //   1 Origin  2 session, role, permission  3 body, ticket format (L6), address format
      //   4 passkey  5 role read again  6 address lookup  7 issueSetupCodeBySupport  8 notice
      // No answer or log carries the code, address, ticket reference, SQL text, host or stack.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, setupCodeRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsSecondFactorSetupCodeBody);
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
            setupCodeRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          stage = "lookup";
          const person = await deps.checkout("identity", (sql) =>
            findUserByEmail(sql, deps.kms, deps.keyArn, { email: address.email }),
          );
          if (person === null) {
            return empty(404);
          }
          // As the support reset does: an operator never issues a code to themself.
          if (person.userId === operator.userId) {
            return jsonResponse(422, { error: "self_issue" });
          }

          // Fail closed before anything is written: without a sender the person gets no notice.
          if (deps.notice === undefined) {
            deps.log("ops_setup_code_not_configured");
            return empty(500);
          }

          stage = "issue";
          const requestId = getRequestContext().requestId;
          const issued = await deps.checkout("identity", (sql) =>
            issueSetupCodeBySupport(sql, deps.kms, deps.keyArn, {
              operatorUserId: operator.userId,
              targetUserId: person.userId,
              ticketReference: body.ticketReference,
              requestId,
              now: deps.now(),
            }),
          );
          if (issued.outcome === "operator_target") {
            return jsonResponse(422, { error: "operator_target" });
          }
          if (issued.outcome === "setup_code_not_required") {
            return jsonResponse(409, { error: "setup_code_not_required" });
          }

          // After the commit. A send failure never changes the answer and is logged by kind only.
          await sendNoticeAfterCommit("setup_code_issued", (sql, sender, log) =>
            sendSetupCodeNotice(
              sql,
              deps.kms,
              deps.keyArn,
              { notice: sender, log },
              { userId: person.userId },
            ),
          );
          return jsonResponse(200, { code: formatSetupCode(issued.code) });
        } catch {
          deps.log(`ops_setup_code_failed:${stage}`);
          return empty(500);
        }
      },
    },
    // Read on use, like the guard: the deps may resolve lazily.
    ...opsCommunityRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get appCheckout() {
          return deps.appCheckout;
        },
        get stripe() {
          return deps.stripe ?? rejectingStripeBilling;
        },
        get kms() {
          return deps.kms;
        },
        get keyArn() {
          return deps.keyArn;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsAppRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsWebsiteTemplateRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
        get provider() {
          return deps.websiteTemplates?.provider;
        },
        background: { run: (job) => deps.websiteTemplates?.background.run(job) },
      },
      guard,
    ),
    ...opsBillingRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get stripe() {
          return deps.stripe ?? rejectingStripeBilling;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsSpecialPricingRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get stripe() {
          return deps.stripe ?? rejectingStripeBilling;
        },
        get notices() {
          return deps.billingNotices;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsPriceMoveRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get stripe() {
          return deps.stripe ?? rejectingStripeBilling;
        },
        get notices() {
          return deps.billingNotices;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsEntitlementRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get appCheckout() {
          return deps.appCheckout;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsAdminSessionRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get appCheckout() {
          return deps.appCheckout;
        },
        get kms() {
          return deps.kms;
        },
        get keyArn() {
          return deps.keyArn;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsGivingRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
    ...opsSupportRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get appCheckout() {
          return deps.appCheckout;
        },
        get kms() {
          return deps.kms;
        },
        get keyArn() {
          return deps.keyArn;
        },
        get now() {
          return deps.now;
        },
        get log() {
          return deps.log;
        },
        get enabled() {
          return deps.supportRequestsEnabled === true;
        },
        get mail() {
          return deps.supportMail ?? rejectingSupportReceiptMail;
        },
      },
      guard,
    ),
    ...opsOperatorRoutes(
      {
        get checkout() {
          return deps.checkout;
        },
        get kms() {
          return deps.kms;
        },
        get keyArn() {
          return deps.keyArn;
        },
        get now() {
          return deps.now;
        },
        get opsHostname() {
          return deps.opsHostname;
        },
        get enrolmentLinkMail() {
          return deps.enrolmentLinkMail ?? rejectingOperatorEnrolmentMail;
        },
        get log() {
          return deps.log;
        },
      },
      guard,
    ),
  ];
}
