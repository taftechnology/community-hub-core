import {
  opsBillingOptionsBody,
  opsBillingOrganisationApplyTaxRateBody,
  opsBillingOrganisationGetBody,
  opsBillingOrganisationModeSetBody,
  opsBillingOrganisationSetupFeePaidBody,
  opsBillingPricesChangeBody,
  opsBillingPricesCreateBody,
  opsBillingPricesListBody,
  opsBillingPricesSyncBody,
  opsBillingPricesSyncRecordBody,
  opsBillingPricesTagBody,
  opsBillingSettingsChangeBody,
  opsBillingSettingsGetBody,
  OPS_PRICE_HISTORY_LIMIT,
  OPS_PRICE_KEYS,
  type OpsBillingErrorCode,
  type OpsBillingPricesListResponse,
  type OpsPlanPrice,
  type OpsPlanPriceHistoryEntry,
} from "@community-hub/contracts/ops";
import {
  type OpsBillingOrganisationDetailResponse,
  OPS_PRICE_MOVE_PLAN_KEYS,
  type OpsPriceMoveView,
  type OpsSpecialPriceView,
} from "@community-hub/contracts/ops-billing";
import {
  applyCurrentTaxRate,
  BillingUnavailable,
  changeMode,
  changePrice,
  changeTaxSettings,
  classifyStripeError,
  clearCheckoutSlot,
  createPrice,
  currentSettings,
  deriveState,
  isPendingClaim,
  latestPlanPrice,
  markSetupFeePaid,
  planPriceByStripeId,
  planPriceHistory,
  previewSync,
  readAccount,
  readAccountPriceInfo,
  readHeldSession,
  readPriceMove,
  readSetupFeeOverride,
  readSpecialPrice,
  specialMonthlyTotal,
  recordSync,
  subscriptionsOnOlderPrice,
  subscriptionsWithUnknownPrice,
  tagCurrentPrices,
  TaxSettingsError,
  type PlanPrice,
  type PlanPriceKey,
  type PriceOperationDeps,
  type PriceOperationErrorCode,
  type reconcileCollection,
  type StripeBilling,
} from "@community-hub/billing";
import { currentPlan, planBilling, planByLookupKey } from "@community-hub/entitlements";
import {
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { getOrganisation } from "@community-hub/tenancy";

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
type PlatformSql = Parameters<typeof reconcileCollection>[0]["sql"];

export type OpsBillingDeps = {
  checkout: Checkout<OpsSql>;
  // The Stripe port. Read on use, so it may resolve lazily.
  stripe: StripeBilling;
  now: () => Date;
  log: (message: string) => void;
};

export const BILLING_VIEW = "ops.billing.view";
export const BILLING_EDIT = "ops.billing.edit";

const viewRule: OpsRule = { permission: BILLING_VIEW };
const editRule: OpsRule = { permission: BILLING_EDIT };

// The note on a settings row made here (spec "GST settings"): printable ASCII, no ticket or name.
const SETTINGS_NOTE = "ops console";

function error(status: number, code: OpsBillingErrorCode): Response {
  return jsonResponse(status, { error: code });
}

// The words a price operation answers, and the status each one takes. `invalid_amount` cannot be
// reached through the contract (it refuses the amount first), so it is answered empty, as a bad body.
const OPERATION_STATUS: Record<Exclude<PriceOperationErrorCode, "invalid_amount">, number> = {
  price_busy: 409,
  price_changed: 409,
  stripe_ahead: 409,
  same_amount: 409,
  not_tagged: 409,
  no_lookup_key: 409,
  price_exists: 409,
  no_active_price: 409,
  settings_missing: 409,
  unsupported_price: 422,
  recorded_in_stripe_only: 500,
  stripe_failed: 502,
  stripe_unknown: 504,
};

function operationFailure(code: PriceOperationErrorCode): Response {
  if (code === "invalid_amount") {
    return empty(400);
  }
  return error(OPERATION_STATUS[code], code);
}

function stripeFailure(failure: "stripe_failed" | "stripe_unknown"): Response {
  return error(OPERATION_STATUS[failure], failure);
}

function planPriceAnswer(row: PlanPrice): OpsPlanPrice {
  return {
    stripePriceId: row.stripePriceId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
  };
}

function planPriceHistoryAnswer(row: PlanPrice): OpsPlanPriceHistoryEntry {
  return { ...planPriceAnswer(row), operatorUserId: row.operatorUserId };
}

// Routes for plan prices, the setup fee and GST (spec "ops-plan-prices").
//
// Every write follows the ops write order (ADR 0023 point 8): Origin, operator session and role,
// body, the operator's fresh passkey with the role read again, then the operator event, then the
// change. The event is written BEFORE the change, in its own identity transaction, so every attempt
// is on record even when Stripe or the database then fails. When the event cannot be written the
// answer is 503 and nothing else runs.
//
// No answer and no log line carries a ticket, a name, an address or a Stripe key: answers hold
// organisation IDs, Stripe Price IDs, amounts and dates. Failures are logged by action and stage.
export function opsBillingRoutes(deps: OpsBillingDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId?: string;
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
      deps.log(`ops_billing_event_failed:${input.action}`);
      return null;
    }
  }

  function operationDeps(sql: unknown, operator: OpsOperator): PriceOperationDeps {
    return {
      sql: sql as PlatformSql,
      stripe: deps.stripe,
      operatorUserId: operator.userId,
      now: deps.now(),
    };
  }

  /**
   * The shared shape of a write. `prepare` runs after the passkey and before the event, for the
   * checks that answer without writing anything (an unknown organisation, a fee already paid).
   */
  async function write<B extends { assertion: OpsAssertion; ticketReference: string }>(
    request: Request,
    schema: { safeParse(data: unknown): { success: true; data: B } | { success: false } },
    action: PlatformOperatorAction | ((body: B) => PlatformOperatorAction),
    options: {
      organisationOf?: (body: B) => string;
      prepare?: (body: B) => Promise<Response | null>;
    },
    run: (context: { operator: OpsOperator; body: B }) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, editRule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    let stage = "passkey";
    const name = typeof action === "function" ? action(body) : action;
    try {
      const denied = await verifyAssertionAndRecheck(
        guard,
        operator,
        body.assertion,
        editRule,
        (next) => {
          stage = next;
        },
      );
      if (denied !== null) {
        return denied;
      }

      if (options.prepare !== undefined) {
        stage = "read";
        const refused = await options.prepare(body);
        if (refused !== null) {
          return refused;
        }
      }

      stage = "event";
      const organisationId = options.organisationOf?.(body);
      const recorded = await recordEvent({
        operatorUserId: operator.userId,
        action: name,
        ...(organisationId === undefined ? {} : { targetOrganisationId: organisationId }),
        ticketReference: body.ticketReference,
      });
      if (recorded === null) {
        return error(503, "unavailable");
      }

      stage = "operation";
      return await run({ operator, body });
    } catch {
      deps.log(`ops_billing_failed:${name}:${stage}`);
      return error(503, "unavailable");
    }
  }

  async function read<B>(
    request: Request,
    schema: { safeParse(data: unknown): { success: true; data: B } | { success: false } },
    rule: OpsRule,
    name: string,
    run: (body: B) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, rule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    try {
      return await run(body);
    } catch {
      deps.log(`ops_billing_failed:${name}`);
      return error(503, "unavailable");
    }
  }

  async function lookupKeyFor(sql: PlatformSql, priceKey: PlanPriceKey): Promise<string | null> {
    if (priceKey === "setup_fee") {
      return "setup_fee";
    }
    return (await planBilling(sql, priceKey))?.stripeLookupKey ?? null;
  }

  // Before a change to invoice: the payment page the client holds, if any, is closed at Stripe so it
  // can't be paid afterwards. False when it can't be closed, because it was paid or is still open.
  // A claim still being turned into a page is left for the change itself, which reads its expiry.
  async function closeHeldPage(organisationId: string): Promise<boolean> {
    const held = await deps.checkout("platform", (sql) =>
      readHeldSession(sql as unknown as PlatformSql, organisationId),
    );
    if (held === null || isPendingClaim(held)) {
      return true;
    }
    const { expired } = await deps.stripe.expireCheckoutSession(held);
    if (!expired && (await deps.stripe.checkoutSessionStatus(held)) !== "expired") {
      return false;
    }
    await deps.checkout("platform", (sql) =>
      clearCheckoutSlot(sql as unknown as PlatformSql, organisationId, held),
    );
    return true;
  }

  // A price write answers `{ price }`, or the operation's refusal.
  function priceWriteAnswer(
    result: { ok: true; price: PlanPrice } | { ok: false; error: PriceOperationErrorCode },
  ): Response {
    if (!result.ok) {
      return operationFailure(result.error);
    }
    return jsonResponse(200, { price: planPriceAnswer(result.price) });
  }

  // A thrown Stripe failure from the GST functions: refused (nothing changed) or unanswered.
  function thrownFailure(thrown: unknown): Response | null {
    if (thrown instanceof BillingUnavailable) {
      return stripeFailure(classifyStripeError(thrown));
    }
    if (thrown instanceof TaxSettingsError) {
      switch (thrown.code) {
        case "BILLING_SETTINGS_MISSING":
          return error(409, "settings_missing");
        case "BILLING_NOT_LINKED":
          return error(409, "not_linked");
        default:
          return empty(400);
      }
    }
    return null;
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/billing/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) => handlePasskeyOptions(guard, request, editRule, opsBillingOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/list",
      surface: "ops",
      billing: "exempt",
      // The database only, so the page loads when Stripe is down.
      handle: (request) =>
        read(request, opsBillingPricesListBody, viewRule, "prices_list", async () => {
          const prices = await deps.checkout("platform", async (handle) => {
            const sql = handle as unknown as PlatformSql;
            const rows: OpsBillingPricesListResponse["prices"] = [];
            for (const priceKey of OPS_PRICE_KEYS) {
              // One read: the newest row is `latest`, the rest of the page is the history under it.
              const history = await planPriceHistory(sql, priceKey, OPS_PRICE_HISTORY_LIMIT);
              const latest = history[0];
              rows.push({
                priceKey,
                lookupKey: await lookupKeyFor(sql, priceKey),
                latest: latest === undefined ? null : planPriceAnswer(latest),
                history: history.map(planPriceHistoryAnswer),
                olderPriceCount: await subscriptionsOnOlderPrice(sql, priceKey),
                unknownPriceCount: await subscriptionsWithUnknownPrice(sql, priceKey),
              });
            }
            return rows;
          });
          return jsonResponse(200, { prices });
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/tag",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsBillingPricesTagBody, "price_tag", {}, async ({ operator }) => {
          const { results } = await deps.checkout("platform", (sql) =>
            tagCurrentPrices(operationDeps(sql, operator)),
          );
          return jsonResponse(200, {
            results: results.map((result) => ({
              priceKey: result.priceKey,
              status: result.status,
            })),
          });
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/create",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsBillingPricesCreateBody, "price_create", {}, async ({ operator, body }) =>
          priceWriteAnswer(
            await deps.checkout("platform", (sql) =>
              createPrice(operationDeps(sql, operator), {
                priceKey: body.priceKey,
                amountMinor: body.amountMinor,
              }),
            ),
          ),
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/change",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsBillingPricesChangeBody, "price_change", {}, async ({ operator, body }) =>
          priceWriteAnswer(
            await deps.checkout("platform", (sql) =>
              changePrice(operationDeps(sql, operator), {
                priceKey: body.priceKey,
                amountMinor: body.amountMinor,
                expectedCurrentPriceId: body.expectedCurrentPriceId,
              }),
            ),
          ),
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/sync",
      surface: "ops",
      billing: "exempt",
      // The preview reads only: it needs the edit permission but no passkey, ticket or event.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, editRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsBillingPricesSyncBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const rows = await deps.checkout("platform", (sql) =>
            previewSync({ sql: sql as PlatformSql, stripe: deps.stripe }),
          );
          return jsonResponse(200, {
            rows: rows.map((row) => ({
              priceKey: row.priceKey,
              lookupKey: row.lookupKey,
              stripe: row.stripe,
              latest: row.latest === null ? null : planPriceAnswer(row.latest),
              differs: row.differs,
            })),
          });
        } catch (thrown) {
          if (thrown instanceof BillingUnavailable) {
            return stripeFailure(classifyStripeError(thrown));
          }
          deps.log("ops_billing_failed:prices_sync");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/prices/sync/record",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsBillingPricesSyncRecordBody,
          "price_sync",
          {},
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              recordSync(operationDeps(sql, operator), {
                priceKey: body.priceKey,
                stripePriceId: body.stripePriceId,
              }),
            );
            if (!result.ok) {
              return operationFailure(result.error);
            }
            return jsonResponse(200, {
              price: result.price === null ? null : planPriceAnswer(result.price),
            });
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/settings/get",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        read(request, opsBillingSettingsGetBody, viewRule, "settings_get", async () => {
          const current = await deps.checkout("platform", (sql) =>
            currentSettings(sql as unknown as PlatformSql),
          );
          return jsonResponse(200, {
            settings:
              current === null
                ? null
                : {
                    gstRateBps: current.gstRateBps,
                    pricesIncludeGst: current.pricesIncludeGst,
                    trialDays: current.trialDays,
                    graceDays: current.graceDays,
                    createdAt: current.createdAt.toISOString(),
                  },
          });
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/settings/change",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsBillingSettingsChangeBody,
          "tax_settings_change",
          {},
          async ({ body }) => {
            try {
              const changed = await deps.checkout("platform", (sql) =>
                changeTaxSettings(
                  { platform: sql as unknown as PlatformSql, stripe: deps.stripe },
                  {
                    gstRateBps: body.gstRateBps,
                    pricesIncludeGst: body.pricesIncludeGst,
                    note: SETTINGS_NOTE,
                  },
                ),
              );
              return jsonResponse(200, { settingsId: changed.id });
            } catch (thrown) {
              const answer = thrownFailure(thrown);
              if (answer === null) {
                throw thrown;
              }
              return answer;
            }
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/get",
      surface: "ops",
      billing: "exempt",
      // The database only: no Stripe call on a view.
      handle: (request) =>
        read(
          request,
          opsBillingOrganisationGetBody,
          viewRule,
          "organisations_get",
          async (body) => {
            const detail = await deps.checkout("platform", async (handle) => {
              const sql = handle as unknown as PlatformSql;
              const account = await readAccount(sql, body.organisationId);
              const info = await readAccountPriceInfo(sql, body.organisationId);
              // A client with no record pays by invoice. Only an unknown organisation is a 404.
              if (account === null && (await getOrganisation(sql, body.organisationId)) === null) {
                return null;
              }
              const settings = await currentSettings(sql);
              const lookupKey = account?.planLookupKey ?? null;
              const byLookup = lookupKey === null ? null : await planByLookupKey(sql, lookupKey);
              const planKey =
                byLookup?.key ?? (await currentPlan(sql, body.organisationId))?.key ?? null;
              const stripePriceId = info?.stripePriceId ?? null;
              const recorded =
                stripePriceId === null ? null : await planPriceByStripeId(sql, stripePriceId);
              const special = await readSpecialPrice(sql, body.organisationId);
              const move = await readPriceMove(sql, body.organisationId);
              const override = await readSetupFeeOverride(sql, body.organisationId);
              const listPrice =
                planKey === "starter" || planKey === "growth"
                  ? await latestPlanPrice(sql, planKey)
                  : null;
              const setupFeePrice = await latestPlanPrice(sql, "setup_fee");
              const quantity = account?.quantity ?? 1;
              // A client with no plan is asked which plan a special price is for.
              const planChoices: OpsBillingOrganisationDetailResponse["planChoices"] = [];
              if (planKey !== "starter" && planKey !== "growth") {
                for (const choice of OPS_PRICE_MOVE_PLAN_KEYS) {
                  const price = await latestPlanPrice(sql, choice);
                  planChoices.push({ planKey: choice, listPriceMinor: price?.amountMinor ?? null });
                }
              }
              // What the client pays each month excluding GST: with the special price, and without it.
              // A special price waiting for a client with no plan is worked out on its own plan.
              const waitingFor = planChoices.find((choice) => choice.planKey === special?.planKey);
              const baseMinor =
                recorded?.amountMinor ??
                waitingFor?.listPriceMinor ??
                listPrice?.amountMinor ??
                null;
              const specialView: OpsSpecialPriceView | null =
                special === null
                  ? null
                  : {
                      id: special.id,
                      kind: special.kind,
                      percentOff: special.percentOff,
                      amountMinor: special.amountMinor,
                      planKey: special.planKey,
                      duration: special.duration,
                      durationMonths: special.durationMonths,
                      starts: special.starts,
                      startsOn: special.startsOn,
                      reason: special.reason,
                      invoiceLabel: special.invoiceLabel,
                      state: special.state,
                      failureCode: special.failureCode,
                      endsOn: special.endsOn,
                      setNoticeSentAt: special.setNoticeSentAt?.toISOString() ?? null,
                      setNoticeRecipients: special.setNoticeRecipients,
                      endNoticeSentAt: special.endNoticeSentAt?.toISOString() ?? null,
                      endNoticeRecipients: special.endNoticeRecipients,
                      createdAt: special.createdAt.toISOString(),
                      monthlyTotalMinor:
                        baseMinor === null
                          ? null
                          : specialMonthlyTotal(special, baseMinor, quantity),
                      listMonthlyTotalMinor: baseMinor === null ? null : baseMinor * quantity,
                    };
              const moveView: OpsPriceMoveView | null =
                move === null
                  ? null
                  : {
                      id: move.id,
                      runId: move.runId,
                      planKey: move.planKey,
                      fromAmountMinor: move.fromAmountMinor,
                      toAmountMinor: move.toAmountMinor,
                      quantity: move.quantity,
                      state: move.state,
                      failureCode: move.failureCode,
                      noticeSentAt: move.noticeSentAt?.toISOString() ?? null,
                      noticeRecipients: move.noticeRecipients,
                      startsOn: move.startsOn,
                      createdAt: move.createdAt.toISOString(),
                    };
              const answer: OpsBillingOrganisationDetailResponse = {
                organisationId: body.organisationId,
                state: deriveState(account, deps.now()),
                mode: account?.mode ?? "invoiced",
                hasBillingRecord: account !== null,
                planChoices,
                planKey,
                quantity: account?.quantity ?? null,
                stripePriceId,
                priceAmountMinor: recorded === null ? null : recorded.amountMinor,
                taxRateCurrent:
                  settings?.stripeTaxRateId != null &&
                  account?.taxRateId === settings.stripeTaxRateId,
                setupFeePaidAt: info?.setupFeePaidAt?.toISOString() ?? null,
                currentPeriodEnd: account?.currentPeriodEnd?.toISOString() ?? null,
                specialPricing: specialView,
                setupFeeOverride: override,
                priceMove: moveView,
                listPriceMinor: listPrice?.amountMinor ?? null,
                onCurrentPrice:
                  stripePriceId === null ||
                  listPrice === null ||
                  stripePriceId === listPrice.stripePriceId,
                setupFeePriceMinor: setupFeePrice?.amountMinor ?? null,
              };
              return answer;
            });
            if (detail === null) {
              return error(404, "not_found");
            }
            return jsonResponse(200, detail);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/apply-tax-rate",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsBillingOrganisationApplyTaxRateBody,
          "tax_rate_apply",
          {
            organisationOf: (body) => body.organisationId,
            prepare: async (body) => {
              const info = await deps.checkout("platform", (sql) =>
                readAccountPriceInfo(sql as unknown as PlatformSql, body.organisationId),
              );
              return info === null ? error(404, "not_found") : null;
            },
          },
          async ({ body }) => {
            try {
              await deps.checkout("platform", (sql) =>
                applyCurrentTaxRate(
                  { platform: sql as unknown as PlatformSql, stripe: deps.stripe },
                  { organisationId: body.organisationId },
                ),
              );
              return jsonResponse(200, { applied: true });
            } catch (thrown) {
              const answer = thrownFailure(thrown);
              if (answer === null) {
                throw thrown;
              }
              return answer;
            }
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/setup-fee-paid",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsBillingOrganisationSetupFeePaidBody,
          "setup_fee_mark_paid",
          {
            organisationOf: (body) => body.organisationId,
            prepare: async (body) => {
              const info = await deps.checkout("platform", (sql) =>
                readAccountPriceInfo(sql as unknown as PlatformSql, body.organisationId),
              );
              if (info === null) {
                return error(404, "not_found");
              }
              return info.setupFeePaidAt === null ? null : error(409, "already_paid");
            },
          },
          async ({ body }) => {
            // Only the first payment counts: false means it was set after the read above.
            const set = await deps.checkout("platform", (sql) =>
              markSetupFeePaid(sql as unknown as PlatformSql, body.organisationId, deps.now()),
            );
            return set ? jsonResponse(200, { setupFeePaid: true }) : error(409, "already_paid");
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/mode/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsBillingOrganisationModeSetBody,
          // The event says which way the operator asked to change.
          (body) => (body.mode === "self_serve" ? "billing_to_card" : "billing_to_invoice"),
          {
            organisationOf: (body) => body.organisationId,
            prepare: async (body) => {
              const organisation = await deps.checkout("platform", (sql) =>
                getOrganisation(sql as unknown as PlatformSql, body.organisationId),
              );
              return organisation === null ? error(404, "not_found") : null;
            },
          },
          async ({ body }) => {
            if (body.mode === "invoiced" && !(await closeHeldPage(body.organisationId))) {
              return error(409, "checkout_open");
            }
            const changed = await deps.checkout("platform", (sql) =>
              changeMode(sql as unknown as PlatformSql, body.organisationId, body.mode),
            );
            if (changed !== "changed") {
              return error(409, changed);
            }
            const account = await deps.checkout("platform", (sql) =>
              readAccount(sql as unknown as PlatformSql, body.organisationId),
            );
            return jsonResponse(200, { mode: body.mode, state: deriveState(account, deps.now()) });
          },
        ),
    },
  ];
}
