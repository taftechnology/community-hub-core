import {
  cancelPriceMove,
  cancelPriceMoveRun,
  continuePriceMoveRun,
  listPriceMoveRuns,
  previewPriceMoves,
  readPriceMoveRun,
  readAccount,
  resumePriceMoveRun,
  startPriceMove,
  startPriceMoveRun,
  type PriceMoveDeps,
  type PriceMoveError,
  type PriceMoveRunProgress,
  type BillingNotices,
  type StripeBilling,
} from "@community-hub/billing";
import {
  opsPriceMoveCancelBody,
  opsPriceMoveCancelRunBody,
  opsPriceMoveRunContinueBody,
  opsPriceMoveRunResumeBody,
  opsPriceMoveRunStartBody,
  opsPriceMoveRunsListBody,
  opsPriceMoveStartBody,
  opsPriceMovesPreviewBody,
  type OpsSpecialPricingErrorCode,
} from "@community-hub/contracts/ops-billing";
import type { startOperatorEnrolment } from "@community-hub/identity";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { createOpsWriter } from "./ops-billing-writer.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  jsonResponse,
  requireOperator,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";
import { rejectingNotices } from "./ops-special-pricing-routes.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type PlatformSql = PriceMoveDeps["sql"];

export type OpsPriceMoveDeps = {
  checkout: Checkout<OpsSql>;
  // Read on use, so it may resolve lazily.
  stripe: StripeBilling;
  notices: BillingNotices | undefined;
  now: () => Date;
  log: (message: string) => void;
};

const viewRule: OpsRule = { permission: "ops.billing.view" };
const editRule: OpsRule = { permission: "ops.billing.edit" };

const STATUS: Record<PriceMoveError, number> = {
  not_found: 404,
  run_not_found: 404,
  no_plan: 409,
  no_plan_price: 409,
  not_open: 409,
  already_started: 409,
  nothing_to_move: 409,
  mail_claimed: 409,
  notice_in_progress: 409,
  invoiced: 409,
  open_change: 409,
  no_subscription: 409,
  already_current: 409,
  not_run_operator: 403,
  unavailable: 503,
  no_billing_contact: 409,
  mail_unavailable: 502,
  stripe_unavailable: 502,
  stripe_schedule_foreign: 409,
  stripe_discount_foreign: 409,
};

function failure(error: PriceMoveError): Response {
  const code: OpsSpecialPricingErrorCode = error;
  return jsonResponse(STATUS[error], { error: code });
}

function runAnswer(
  runId: string,
  processed: number,
  stopped: boolean,
  progress: PriceMoveRunProgress,
): Response {
  return jsonResponse(200, { runId, processed, stopped, progress });
}

// Routes for price moves (spec "ops-special-pricing", "Price moves"). Every write follows the ops
// write order through `createOpsWriter`, except `continue`, which needs the operator who started
// the run and a live session but no passkey. A move's operator event is written once the move is
// claimed and before its notice or Stripe write. No answer and no log line carries a ticket, a
// name, an address or a Stripe key.
export function opsPriceMoveRoutes(deps: OpsPriceMoveDeps, guard: OpsGuardDeps): GateRoute[] {
  const writer = createOpsWriter(
    deps,
    guard,
    { view: viewRule, edit: editRule },
    "ops_price_moves",
  );

  function moveDeps(
    sql: unknown,
    operatorUserId: string,
    onMove?: PriceMoveDeps["onMove"],
  ): PriceMoveDeps {
    return {
      sql: sql as PlatformSql,
      stripe: deps.stripe,
      notices: deps.notices ?? rejectingNotices,
      now: deps.now(),
      operatorUserId,
      ...(onMove === undefined ? {} : { onMove }),
    };
  }

  // One `price_move` event for each move, with the run's ticket. A false answer stops the batch.
  function eventPerMove(operatorUserId: string, ticketReference: string): PriceMoveDeps["onMove"] {
    return async (move) =>
      (await writer.recordEvent({
        operatorUserId,
        action: "price_move",
        targetOrganisationId: move.organisationId,
        ticketReference,
      })) !== null;
  }

  const organisationExists = async (organisationId: string): Promise<Response | null> => {
    const account = await deps.checkout("platform", (sql) =>
      readAccount(sql as unknown as Parameters<typeof readAccount>[0], organisationId),
    );
    return account === null ? failure("not_found") : null;
  };

  const runExists = async (runId: string): Promise<Response | null> => {
    const run = await deps.checkout("platform", (sql) =>
      readPriceMoveRun(sql as unknown as PlatformSql, runId),
    );
    return run === null ? failure("run_not_found") : null;
  };

  // `continue` is the one run call with no passkey: the same operator, a live session.
  async function continueRun(request: Request): Promise<Response> {
    const operator = await requireOperator(guard, request, editRule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, opsPriceMoveRunContinueBody);
    if (body === undefined) {
      return empty(400);
    }
    try {
      const answered = await deps.checkout("platform", async (sql) => {
        const run = await readPriceMoveRun(sql as unknown as PlatformSql, body.runId);
        if (run === null) {
          return failure("run_not_found");
        }
        const result = await continuePriceMoveRun(
          moveDeps(sql, operator.userId, eventPerMove(operator.userId, run.ticketReference)),
          { runId: body.runId },
        );
        return result.ok
          ? runAnswer(body.runId, result.processed, result.stopped, result.progress)
          : failure(result.error);
      });
      return answered;
    } catch {
      deps.log("ops_price_moves_failed:price_move_run:continue");
      return writer.unavailable();
    }
  }

  async function peekAction(request: Request): Promise<string | undefined> {
    try {
      const raw = (await request.clone().json()) as { action?: unknown };
      return typeof raw.action === "string" ? raw.action : undefined;
    } catch {
      return undefined;
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/price-move/start",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsPriceMoveStartBody,
          "price_move",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              startPriceMove(moveDeps(sql, operator.userId), {
                organisationId: body.organisationId,
              }),
            );
            return result.ok
              ? jsonResponse(200, { priceMoveId: result.priceMoveId, startsOn: result.startsOn })
              : failure(result.error);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/organisations/price-move/cancel",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsPriceMoveCancelBody,
          "price_move_cancel",
          {
            organisationOf: (body) => body.organisationId,
            prepare: (body) => organisationExists(body.organisationId),
          },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              cancelPriceMove(moveDeps(sql, operator.userId), {
                organisationId: body.organisationId,
              }),
            );
            return result.ok
              ? jsonResponse(200, { cancelled: true, noticeSent: result.noticeSent })
              : failure(result.error);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/price-moves/preview",
      surface: "ops",
      billing: "exempt",
      // The preview reads only: it needs the edit permission but no passkey, ticket or event.
      handle: (request) =>
        writer.read(request, opsPriceMovesPreviewBody, editRule, "preview", async (body) => {
          const result = await deps.checkout("platform", (sql) =>
            previewPriceMoves(sql as unknown as PlatformSql, body.planKey),
          );
          return result.ok
            ? jsonResponse(200, {
                planKey: body.planKey,
                targetAmountMinor: result.targetAmountMinor,
                toMove: result.toMove,
                skipped: result.skipped,
              })
            : failure(result.error);
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/price-moves/run",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const action = await peekAction(request);
        if (action === "continue") {
          return continueRun(request);
        }
        if (action === "resume") {
          return writer.write(
            request,
            opsPriceMoveRunResumeBody,
            "price_move_run",
            { prepare: (body) => runExists(body.runId) },
            async ({ operator, body }) => {
              const result = await deps.checkout("platform", (sql) =>
                resumePriceMoveRun(
                  moveDeps(
                    sql,
                    operator.userId,
                    eventPerMove(operator.userId, body.ticketReference),
                  ),
                  { runId: body.runId, ticketReference: body.ticketReference },
                ),
              );
              return result.ok
                ? runAnswer(body.runId, result.processed, result.stopped, result.progress)
                : failure(result.error);
            },
          );
        }
        return writer.write(
          request,
          opsPriceMoveRunStartBody,
          "price_move_run",
          {},
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              startPriceMoveRun(moveDeps(sql, operator.userId), {
                planKey: body.planKey,
                ticketReference: body.ticketReference,
              }),
            );
            return result.ok
              ? runAnswer(result.runId, 0, false, result.progress)
              : failure(result.error);
          },
        );
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/price-moves/cancel-run",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.write(
          request,
          opsPriceMoveCancelRunBody,
          "price_move_run",
          { prepare: (body) => runExists(body.runId) },
          async ({ operator, body }) => {
            const result = await deps.checkout("platform", (sql) =>
              cancelPriceMoveRun(moveDeps(sql, operator.userId), { runId: body.runId }),
            );
            return result.ok
              ? jsonResponse(200, {
                  runId: body.runId,
                  cancelled: result.cancelled,
                  remaining: result.remaining,
                  progress: result.progress,
                })
              : failure(result.error);
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/billing/price-moves/runs/list",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        writer.read(request, opsPriceMoveRunsListBody, viewRule, "runs_list", async () => {
          const rows = await deps.checkout("platform", (sql) =>
            listPriceMoveRuns(sql as unknown as PlatformSql),
          );
          return jsonResponse(200, {
            runs: rows.map(({ run, toAmountMinor, progress }) => ({
              id: run.id,
              planKey: run.planKey,
              toAmountMinor,
              createdAt: run.createdAt.toISOString(),
              finishedAt: run.finishedAt === null ? null : run.finishedAt.toISOString(),
              progress,
            })),
          });
        }),
    },
  ];
}
