import {
  opsGivingOptionsBody,
  opsGivingReceiptDefaultGetBody,
  opsGivingReceiptDefaultSetBody,
  opsGivingStripeEmailsOffBody,
  type OpsGivingErrorCode,
  type OpsGivingReceiptDefaultResponse,
} from "@community-hub/contracts/ops";
import {
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  findGivingAccountByCommunity,
  getGivingReceiptDefault,
  isReceiptWording,
  recordStripeEmailsOff,
  setGivingReceiptDefault,
} from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  handlePasskeyOptions,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsAssertion,
  type OpsGuardDeps,
  type OpsOperator,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];

export type OpsGivingDeps = {
  checkout: Checkout<OpsSql>;
  now: () => Date;
  log: (message: string) => void;
};

export const RECEIPT_DEFAULT_VIEW = "ops.giving.receipt_default.view";
export const RECEIPT_DEFAULT_EDIT = "ops.giving.receipt_default.edit";
export const STRIPE_EMAILS_OFF = "ops.giving.stripe_emails_off";

const viewRule: OpsRule = { permission: RECEIPT_DEFAULT_VIEW };
const editRule: OpsRule = { permission: RECEIPT_DEFAULT_EDIT };
const emailsOffRule: OpsRule = { permission: STRIPE_EMAILS_OFF };

function error(status: number, code: OpsGivingErrorCode): Response {
  return jsonResponse(status, { error: code });
}

// The default receipt wording and the Stripe-emails step (Giving spec, "Ops console" and "Payments
// set-up"). Every write follows the ops write order (ADR 0023 point 8): Origin, operator session
// and role, body, the operator's fresh passkey with the role read again, then the operator event,
// then the change. The event is written BEFORE the change, so every attempt is on record; when it
// cannot be written the answer is 503 and nothing else runs. The event holds ids and the ticket
// only: never the wording.
export function opsGivingRoutes(deps: OpsGivingDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId?: string;
    targetCommunityId?: string;
    ticketReference: string;
  }): Promise<string | null> {
    try {
      return await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
    } catch {
      deps.log(`ops_giving_event_failed:${input.action}`);
      return null;
    }
  }

  async function write<B extends { assertion: OpsAssertion; ticketReference: string }>(
    request: Request,
    schema: { safeParse(data: unknown): { success: true; data: B } | { success: false } },
    rule: OpsRule,
    action: PlatformOperatorAction,
    options: {
      /** Checks that answer without writing anything. Returns the event's targets. */
      prepare?: (
        body: B,
      ) => Promise<Response | { targetOrganisationId?: string; targetCommunityId?: string } | null>;
    },
    run: (context: { operator: OpsOperator; body: B }) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, rule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    let stage = "passkey";
    try {
      const denied = await verifyAssertionAndRecheck(
        guard,
        operator,
        body.assertion,
        rule,
        (next) => {
          stage = next;
        },
      );
      if (denied !== null) {
        return denied;
      }

      stage = "read";
      const prepared = options.prepare === undefined ? null : await options.prepare(body);
      if (prepared instanceof Response) {
        return prepared;
      }

      stage = "event";
      const recorded = await recordEvent({
        operatorUserId: operator.userId,
        action,
        ...(prepared?.targetOrganisationId === undefined
          ? {}
          : { targetOrganisationId: prepared.targetOrganisationId }),
        ...(prepared?.targetCommunityId === undefined
          ? {}
          : { targetCommunityId: prepared.targetCommunityId }),
        ticketReference: body.ticketReference,
      });
      if (recorded === null) {
        return error(503, "unavailable");
      }

      stage = "operation";
      return await run({ operator, body });
    } catch {
      deps.log(`ops_giving_failed:${action}:${stage}`);
      return error(503, "unavailable");
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/giving/receipt-default/get",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsGivingReceiptDefaultGetBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const current = await deps.checkout("platform", (sql) =>
            getGivingReceiptDefault(sql as never),
          );
          const answer: OpsGivingReceiptDefaultResponse = {
            wording: current?.wording ?? null,
            updatedAt: current === null ? null : current.updatedAt.toISOString(),
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log("ops_giving_failed:receipt_default_get");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/giving/receipt-default/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) => handlePasskeyOptions(guard, request, editRule, opsGivingOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/giving/receipt-default/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsGivingReceiptDefaultSetBody,
          editRule,
          "giving_receipt_default_update",
          {
            // Refused before the event: a wording the table would refuse is not an attempt.
            prepare: async (body) =>
              isReceiptWording(body.wording) ? null : error(400, "wording_invalid"),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              setGivingReceiptDefault(sql as never, {
                wording: body.wording,
                operatorUserId: operator.userId,
                now: deps.now(),
              }),
            );
            return result.ok ? jsonResponse(200, { saved: true }) : error(400, "wording_invalid");
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/giving/stripe-emails-off/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, emailsOffRule, opsGivingOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/giving/stripe-emails-off/confirm",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsGivingStripeEmailsOffBody,
          emailsOffRule,
          "giving_stripe_emails_off",
          {
            prepare: async (body) => {
              const account = await deps.checkout("platform", (sql) =>
                findGivingAccountByCommunity(sql as never, body.communityId),
              );
              if (account === null) {
                return error(404, "no_account");
              }
              return {
                targetOrganisationId: account.organisationId,
                targetCommunityId: account.communityId,
              };
            },
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              recordStripeEmailsOff(sql as never, {
                communityId: body.communityId,
                operatorUserId: operator.userId,
                now: deps.now(),
              }),
            );
            if (!result.ok) {
              return error(404, "no_account");
            }
            return jsonResponse(200, { recorded: true, alreadyRecorded: result.alreadyRecorded });
          },
        ),
    },
  ];
}
