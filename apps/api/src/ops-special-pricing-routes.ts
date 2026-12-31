import {
  cancelSpecialPrice,
  endSpecialPrice,
  overrideSetupFee,
  readAccount,
  setSpecialPrice,
  BillingNoticeError,
  type BillingNotices,
  type SpecialPricingDeps,
  type SpecialPricingError,
  type StripeBilling,
} from "@community-hub/billing";
import {
  opsSetupFeeOverrideBody,
  opsSpecialPriceCancelBody,
  opsSpecialPriceEndBody,
  opsSpecialPriceSetBody,
  type OpsSpecialPricingErrorCode,
} from "@community-hub/contracts/ops-billing";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { jsonResponse, type OpsGuardDeps, type OpsRule } from "./ops-guard.js";
import { createOpsWriter } from "./ops-billing-writer.js";
import type { startOperatorEnrolment } from "@community-hub/identity";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type PlatformSql = SpecialPricingDeps["sql"];

export type OpsSpecialPricingDeps = {
  checkout: Checkout<OpsSql>;
  // Read on use, so it may resolve lazily.
  stripe: StripeBilling;
  notices: BillingNotices | undefined;
  now: () => Date;
  log: (message: string) => void;
};

const BILLING_VIEW = "ops.billing.view";
const BILLING_EDIT = "ops.billing.edit";
const viewRule: OpsRule = { permission: BILLING_VIEW };
const editRule: OpsRule = { permission: BILLING_EDIT };

// Fail closed: with no notice service every send is refused, so a time-limited special price is
// refused before anything reaches Stripe.
export const rejectingNotices: BillingNotices = {
  specialPricingSet: () => Promise.reject(new BillingNoticeError("mail_unavailable")),
  priceMoveNotice: () => Promise.reject(new BillingNoticeError("mail_unavailable")),
  priceMoveCancelled: () => Promise.reject(new BillingNoticeError("mail_unavailable")),
  specialPricingEnding: () => Promise.reject(new BillingNoticeError("mail_unavailable")),
};

const STATUS: Record<SpecialPricingError, number> = {
  not_found: 404,
  invoiced: 409,
  invalid: 422,
  open_change: 409,
  no_plan: 409,
  no_plan_price: 409,
  no_plan_product: 409,
  no_subscription: 409,
  not_open: 409,
  not_active: 409,
  already_started: 409,
  fee_paid: 409,
  has_subscription: 409,
  no_billing_contact: 409,
  mail_claimed: 409,
  mail_unavailable: 502,
  stripe_unavailable: 502,
  stripe_schedule_foreign: 409,
  stripe_discount_foreign: 409,
};

export function specialPricingFailure(result: {
  error: SpecialPricingError;
  refusal?: string | undefined;
}): Response {
  const code: OpsSpecialPricingErrorCode = result.error;
  return jsonResponse(STATUS[result.error], {
    error: code,
    ...(result.refusal === undefined ? {} : { refusal: result.refusal }),
  });
}

// Routes for special pricing and the setup fee override (spec "ops-special-pricing"). Every write
// follows the ops write order through `createOpsWriter`: Origin, operator session and role, body,
// the fresh passkey with the role read again, the operator event with its ticket, then the change.
// No answer and no log line carries a ticket, a name, an address or a Stripe key.
export function opsSpecialPricingRoutes(
  deps: OpsSpecialPricingDeps,
  guard: OpsGuardDeps,
): GateRoute[] {
  const writer = createOpsWriter(
    deps,
    guard,
    { view: viewRule, edit: editRule },
    "ops_special_pricing",
  );

  function pricingDeps(sql: unknown, operatorUserId: string): SpecialPricingDeps {
    return {
      sql: sql as PlatformSql,
      stripe: deps.stripe,
      notices: deps.notices ?? rejectingNotices,
      now: deps.now(),
      operatorUserId,
    };
  }

  const organisationExists = async (organisationId: string): Promise<Response | null> => {
    const account = await deps.checkout("platform", (sql) =>
      readAccount(sql as unknown as Parameters<typeof readAccount>[0], organisationId),
    );
    return account === null ? specialPricingFailure({ error: "not_found" }) : null;
  };

  return [
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/special-price/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsSpecialPriceSetBody,
          "special_price_set",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              setSpecialPrice(pricingDeps(sql, operator.userId), {
                organisationId: body.organisationId,
                kind: body.kind,
                percentOff: body.percentOff,
                amountMinor: body.amountMinor,
                duration: body.duration,
                durationMonths: body.durationMonths,
                starts: body.starts,
                startsOn: body.startsOn,
                reason: body.reason,
                invoiceLabel: body.invoiceLabel,
                planKey: body.planKey ?? null,
              }),
            );
            if (!result.ok) {
              return specialPricingFailure(result);
            }
            return jsonResponse(200, {
              specialPriceId: result.specialPriceId,
              state: result.state,
              noticeSent: result.noticeSent,
            });
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/special-price/cancel",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsSpecialPriceCancelBody,
          "special_price_cancel",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              cancelSpecialPrice(pricingDeps(sql, operator.userId), {
                organisationId: body.organisationId,
              }),
            );
            return result.ok
              ? jsonResponse(200, { cancelled: true })
              : specialPricingFailure(result);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/special-price/end",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsSpecialPriceEndBody,
          "special_price_end",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              endSpecialPrice(pricingDeps(sql, operator.userId), {
                organisationId: body.organisationId,
              }),
            );
            return result.ok
              ? jsonResponse(200, { endsOn: result.endsOn })
              : specialPricingFailure(result);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/setup-fee/override",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsSetupFeeOverrideBody,
          "setup_fee_override",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ body }) => {
            const result = await deps.checkout("platform", (sql) =>
              overrideSetupFee(
                { sql: sql as unknown as PlatformSql },
                body.mode === "clear"
                  ? { organisationId: body.organisationId, mode: "clear" }
                  : {
                      organisationId: body.organisationId,
                      mode: body.mode,
                      amountMinor: body.amountMinor,
                      reason: body.reason ?? "",
                    },
              ),
            );
            if (!result.ok) {
              return specialPricingFailure(result);
            }
            return jsonResponse(200, {
              setupFeeOverride: { amountMinor: result.amountMinor, reason: result.reason },
            });
          },
        ),
    },
  ];
}
