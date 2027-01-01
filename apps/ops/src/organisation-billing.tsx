import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { opsBillingSettingsGetResponse } from "@community-hub/contracts/ops";
import {
  opsBillingOrganisationDetailResponse,
  type OpsBillingOrganisationDetailResponse,
} from "@community-hub/contracts/ops-billing";
import { ArrowUpRight, CircleCheck, CreditCard, Percent, RefreshCw, Undo2, X } from "lucide-react";
import { Link } from "react-router";
import { Alert, Button, DescriptionList, Panel } from "@community-hub/ui";

import { formatAud, planAmountText, type GstBasis } from "./amount-words.js";
import { useAuthState } from "./auth-state.js";
import { BillingDialog, restoreFocus, useBillingWriter } from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import {
  APPLY_GST_DIALOG_DESCRIPTION,
  APPLY_GST_DIALOG_TITLE,
  APPLY_GST_DONE_MESSAGE,
  APPLY_GST_LABEL,
  MODE_CHANGE_LABEL,
  MODE_DIALOG_DESCRIPTIONS,
  MODE_DIALOG_TITLES,
  MODE_DONE_MESSAGES,
  ORG_BILLING_GST_CURRENT,
  ORG_BILLING_GST_LABEL,
  ORG_BILLING_GST_OLD,
  ORG_BILLING_HEADING,
  ORG_BILLING_LOAD_ERROR_MESSAGE,
  ORG_BILLING_LOADING_MESSAGE,
  ORG_BILLING_MODE_LABEL,
  ORG_BILLING_MODE_NOT_SET,
  ORG_BILLING_MODE_WORDS,
  ORG_BILLING_NONE,
  ORG_BILLING_NOT_RECORDED,
  ORG_BILLING_PLAN_LABEL,
  ORG_BILLING_NO_PERIOD,
  ORG_BILLING_PERIOD_LABEL,
  ORG_BILLING_PRICE_LABEL,
  ORG_BILLING_QUANTITY_LABEL,
  ORG_BILLING_SETUP_LABEL,
  ORG_BILLING_SETUP_NOT_PAID,
  ORG_BILLING_STATE_LABEL,
  ORG_BILLING_STATE_WORDS,
  CANCEL_MOVE_DONE_MESSAGE,
  CANCEL_MOVE_DONE_NO_EMAIL_MESSAGE,
  CANCEL_SPECIAL_DONE_MESSAGE,
  CANCEL_SPECIAL_DIALOG_DESCRIPTION,
  CANCEL_SPECIAL_DIALOG_TITLE,
  END_SPECIAL_DIALOG_DESCRIPTION,
  END_SPECIAL_DIALOG_TITLE,
  endSpecialDoneMessage,
  MOVE_CANCEL_LABEL,
  MOVE_DONE_MESSAGE,
  moveDoneWithDate,
  MOVE_START_LABEL,
  PRICE_PLAN_NAMES,
  PRICES_HEADING,
  SETUP_FEE_DONE_MESSAGE,
  SETUP_FEE_OVERRIDE_LABEL,
  setupFeeOverrideText,
  SPECIAL_CANCEL_LABEL,
  SPECIAL_CLIENT_NOT_EMAILED,
  SPECIAL_DONE_MESSAGE,
  SPECIAL_DONE_NOT_EMAILED_MESSAGE,
  SPECIAL_END_LABEL,
  SPECIAL_LABEL,
  SPECIAL_NEEDS_PRICE_AFTER,
  SPECIAL_NEEDS_PRICE_BEFORE,
  SPECIAL_ON_CURRENT_PRICE,
  SPECIAL_PRICE_MOVE_LABEL,
  SPECIAL_SET_LABEL,
  SETUP_PAID_DIALOG_DESCRIPTION,
  SETUP_PAID_DIALOG_TITLE,
  SETUP_PAID_DONE_MESSAGE,
  SETUP_PAID_LABEL,
  setupPaidText,
  specialPlanWaiting,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import type { useNotice } from "./notice.js";
import { CancelPriceMoveDialog, PriceMoveDialog } from "./price-move-dialog.js";
import { SetupFeeDialog, SpecialPricingDialog } from "./special-pricing-dialog.js";
import type { SpecialBodyFields } from "./special-pricing-form.js";
import {
  moveLines,
  OPEN_MOVE_STATES,
  OPEN_SPECIAL_STATES,
  specialLines,
} from "./special-pricing-summary.js";

const GET_PATH = "/v1/ops/billing/organisations/get";
const SETTINGS_PATH = "/v1/ops/billing/settings/get";
const APPLY_PATH = "/v1/ops/billing/organisations/apply-tax-rate";
const SETUP_PAID_PATH = "/v1/ops/billing/organisations/setup-fee-paid";
const SPECIAL_SET_PATH = "/v1/ops/billing/organisations/special-price/set";
const SPECIAL_CANCEL_PATH = "/v1/ops/billing/organisations/special-price/cancel";
const SPECIAL_END_PATH = "/v1/ops/billing/organisations/special-price/end";
const SETUP_FEE_PATH = "/v1/ops/billing/organisations/setup-fee/override";
const MOVE_START_PATH = "/v1/ops/billing/organisations/price-move/start";
const MOVE_CANCEL_PATH = "/v1/ops/billing/organisations/price-move/cancel";
const MODE_SET_PATH = "/v1/ops/billing/organisations/mode/set";

type Billing = OpsBillingOrganisationDetailResponse;

type State = { status: "loading" } | { status: "loaded"; billing: Billing } | { status: "failed" };

type Action =
  | "mode"
  | "apply"
  | "setup_paid"
  | "special_set"
  | "special_cancel"
  | "special_end"
  | "setup_fee"
  | "move_start"
  | "move_cancel";

export type OrganisationBillingProps = {
  organisationId: string;
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
  // How the client pays decides what else on the page can be changed.
  onModeChanged: () => void;
};

// The billing panel on an organisation's page (spec "An organisation's billing page"). The fields
// are read from the database only; the two writes are for the operator who may edit billing.
export function OrganisationBilling({
  organisationId,
  deps,
  say,
  endSession,
  onModeChanged,
}: OrganisationBillingProps) {
  const { sessionClient, canEditBilling } = useAuthState();
  const canEdit = canEditBilling === true;
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [state, setState] = useState<State>({ status: "loading" });
  const [action, setAction] = useState<Action | undefined>(undefined);
  // Not known (undefined) until the GST settings load, and again if they cannot be read.
  const [basis, setBasis] = useState<GstBasis | undefined>(undefined);
  const trigger = useRef<Element | null>(null);

  const load = useCallback(
    async (silent: boolean) => {
      if (!sessionClient) {
        setState({ status: "failed" });
        return;
      }
      if (!silent) {
        setState({ status: "loading" });
      }
      const [res, settings] = await Promise.all([
        sessionClient.authedPost(GET_PATH, { organisationId }),
        sessionClient.authedPost(SETTINGS_PATH, {}),
      ]);
      if (res.kind === "ended" || settings.kind === "ended") {
        endSession();
        return;
      }
      // A missing or unreadable settings answer leaves the amount without GST words.
      const parsedSettings =
        settings.kind === "response" && settings.status === 200
          ? opsBillingSettingsGetResponse.safeParse(settings.body)
          : undefined;
      setBasis(
        parsedSettings?.success && parsedSettings.data.settings !== null
          ? parsedSettings.data.settings.pricesIncludeGst
            ? "inclusive"
            : "exclusive"
          : undefined,
      );
      if (res.kind === "response") {
        const parsed =
          res.status === 200 ? opsBillingOrganisationDetailResponse.safeParse(res.body) : undefined;
        if (parsed?.success) {
          setState({ status: "loaded", billing: parsed.data });
          return;
        }
      }
      setState({ status: "failed" });
    },
    [sessionClient, organisationId, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const cancel = () => {
    setAction(undefined);
    restoreFocus(trigger.current);
  };

  // Every write ends the same way: the dialog closes, the answer is said, the panel is read again.
  const run = async (
    path: string,
    fields: Record<string, unknown>,
    done: (body: unknown) => string,
    changed?: () => void,
  ) => {
    const result = await write(path, fields);
    if (result === undefined) {
      return;
    }
    setAction(undefined);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      say(result.message, "error");
    } else {
      say(done(result.body), "success");
      changed?.();
      await load(true);
    }
  };

  const confirm = async (ticketReference: string, extra: Record<string, unknown> = {}) => {
    if (action === undefined) {
      return;
    }
    const base = { organisationId, ticketReference, ...extra };
    switch (action) {
      case "mode": {
        const mode = billing?.mode === "self_serve" ? "invoiced" : "self_serve";
        return run(MODE_SET_PATH, { ...base, mode }, () => MODE_DONE_MESSAGES[mode], onModeChanged);
      }
      case "apply":
        return run(APPLY_PATH, base, () => APPLY_GST_DONE_MESSAGE);
      case "setup_paid":
        return run(SETUP_PAID_PATH, base, () => SETUP_PAID_DONE_MESSAGE);
      case "special_set":
        return run(SPECIAL_SET_PATH, base, (body) =>
          (body as { noticeSent?: boolean }).noticeSent === false
            ? SPECIAL_DONE_NOT_EMAILED_MESSAGE
            : SPECIAL_DONE_MESSAGE,
        );
      case "special_cancel":
        return run(SPECIAL_CANCEL_PATH, base, () => CANCEL_SPECIAL_DONE_MESSAGE);
      case "special_end":
        return run(SPECIAL_END_PATH, base, (body) =>
          endSpecialDoneMessage(
            formatDate(
              (body as { endsOn?: string }).endsOn ?? "",
              (body as { endsOn?: string }).endsOn ?? "",
            ),
          ),
        );
      case "setup_fee":
        return run(SETUP_FEE_PATH, base, () => SETUP_FEE_DONE_MESSAGE);
      case "move_start":
        return run(MOVE_START_PATH, base, (body) => {
          const date = (body as { startsOn?: string }).startsOn;
          return date === undefined ? MOVE_DONE_MESSAGE : moveDoneWithDate(formatDate(date, date));
        });
      case "move_cancel":
        return run(MOVE_CANCEL_PATH, base, (body) =>
          (body as { noticeSent?: boolean }).noticeSent === false
            ? CANCEL_MOVE_DONE_NO_EMAIL_MESSAGE
            : CANCEL_MOVE_DONE_MESSAGE,
        );
    }
  };

  const start = (next: Action, from: Element) => {
    trigger.current = from;
    setAction(next);
  };

  const billing = state.status === "loaded" ? state.billing : undefined;
  const openSpecial =
    billing?.specialPricing != null && OPEN_SPECIAL_STATES.includes(billing.specialPricing.state);
  const openMove = billing?.priceMove != null && OPEN_MOVE_STATES.includes(billing.priceMove.state);
  const selfServe = billing?.mode === "self_serve";
  const special = billing?.specialPricing ?? null;
  const move = billing?.priceMove ?? null;
  // A client with no record has nothing to act on except how they pay.
  const hasRecord = billing?.hasBillingRecord === true;
  const nextMode = selfServe ? "invoiced" : "self_serve";

  // A client with no plan yet is asked which plan the price is for, so one must have a price.
  const hasPrice =
    billing !== undefined &&
    (billing.planKey === null
      ? billing.state === "none" &&
        billing.planChoices.some((choice) => choice.listPriceMinor !== null)
      : billing.listPriceMinor !== null);
  const canSetSpecial = selfServe && !openSpecial && !openMove && hasPrice;
  // Said only when a missing price is the one thing that hides the button. A client with no plan
  // who has already started paying is not waiting for a price.
  const needsPrice =
    canEdit &&
    billing !== undefined &&
    selfServe &&
    !openSpecial &&
    !openMove &&
    !hasPrice &&
    (billing.planKey !== null || billing.state === "none");
  const canCancelSpecial =
    special !== null && (special.state === "waiting" || special.state === "scheduled");
  const canEndSpecial = special !== null && special.state === "active";
  const canChangeSetupFee =
    billing !== undefined &&
    selfServe &&
    billing.state === "none" &&
    billing.setupFeePaidAt === null &&
    billing.setupFeePriceMinor !== null;
  const canMove =
    billing !== undefined &&
    selfServe &&
    !openSpecial &&
    !openMove &&
    billing.state !== "none" &&
    !billing.onCurrentPrice &&
    billing.listPriceMinor !== null &&
    billing.priceAmountMinor !== null &&
    billing.planKey !== null;
  const canCancelMove = move !== null && ["noticing", "noticed", "scheduled"].includes(move.state);

  const actionButton = (label: string, next: Action, icon: ReactNode) => (
    <Button type="button" variant="outline" onClick={(event) => start(next, event.currentTarget)}>
      {icon}
      {label}
    </Button>
  );

  const submitFields = (fields: Record<string, unknown>) => (ticket: string) =>
    void confirm(ticket, fields);

  return (
    <Panel
      title={ORG_BILLING_HEADING}
      actions={
        billing !== undefined && canEdit ? (
          <>
            {actionButton(MODE_CHANGE_LABEL, "mode", <CreditCard aria-hidden="true" />)}
            {hasRecord && actionButton(APPLY_GST_LABEL, "apply", <RefreshCw aria-hidden="true" />)}
            {hasRecord &&
              billing.setupFeePaidAt === null &&
              actionButton(SETUP_PAID_LABEL, "setup_paid", <CircleCheck aria-hidden="true" />)}
            {canSetSpecial &&
              actionButton(SPECIAL_SET_LABEL, "special_set", <Percent aria-hidden="true" />)}
            {canCancelSpecial &&
              actionButton(SPECIAL_CANCEL_LABEL, "special_cancel", <X aria-hidden="true" />)}
            {canEndSpecial &&
              actionButton(SPECIAL_END_LABEL, "special_end", <Undo2 aria-hidden="true" />)}
            {canChangeSetupFee &&
              actionButton(SETUP_FEE_OVERRIDE_LABEL, "setup_fee", <Percent aria-hidden="true" />)}
            {canMove &&
              actionButton(MOVE_START_LABEL, "move_start", <ArrowUpRight aria-hidden="true" />)}
            {canCancelMove &&
              actionButton(MOVE_CANCEL_LABEL, "move_cancel", <X aria-hidden="true" />)}
          </>
        ) : undefined
      }
    >
      {state.status === "loading" && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {ORG_BILLING_LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {ORG_BILLING_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void load(false)}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status === "loaded" && <Details billing={state.billing} basis={basis} />}
      {needsPrice && (
        <p className="m-0 text-sm text-muted-foreground">
          {SPECIAL_NEEDS_PRICE_BEFORE}
          <Link to="/billing/prices" className="text-primary-ink underline underline-offset-4">
            {PRICES_HEADING}
          </Link>
          {SPECIAL_NEEDS_PRICE_AFTER}
        </p>
      )}
      {billing !== undefined && action === "mode" && (
        <BillingDialog
          title={MODE_DIALOG_TITLES[nextMode]}
          description={MODE_DIALOG_DESCRIPTIONS[nextMode]}
          pending={pending}
          onConfirm={submitFields({})}
          onCancel={cancel}
        />
      )}
      {billing !== undefined && action === "special_set" && (
        <SpecialPricingDialog
          listPriceMinor={billing.planKey === null ? null : billing.listPriceMinor}
          planChoices={billing.planKey === null ? billing.planChoices : []}
          basis={basis}
          pending={pending}
          onConfirm={(fields: SpecialBodyFields, ticket) => void confirm(ticket, fields)}
          onCancel={cancel}
        />
      )}
      {billing !== undefined && action === "setup_fee" && billing.setupFeePriceMinor !== null && (
        <SetupFeeDialog
          listFeeMinor={billing.setupFeePriceMinor}
          pending={pending}
          onConfirm={(fields, ticket) => void confirm(ticket, fields)}
          onCancel={cancel}
        />
      )}
      {billing !== undefined &&
        action === "move_start" &&
        billing.listPriceMinor !== null &&
        billing.priceAmountMinor !== null &&
        billing.planKey !== null && (
          <PriceMoveDialog
            planKey={billing.planKey}
            fromAmountMinor={billing.priceAmountMinor}
            toAmountMinor={billing.listPriceMinor}
            basis={basis}
            pending={pending}
            onConfirm={submitFields({})}
            onCancel={cancel}
          />
        )}
      {action === "move_cancel" && (
        <CancelPriceMoveDialog pending={pending} onConfirm={submitFields({})} onCancel={cancel} />
      )}
      {(action === "apply" ||
        action === "setup_paid" ||
        action === "special_cancel" ||
        action === "special_end") && (
        <BillingDialog
          title={
            action === "apply"
              ? APPLY_GST_DIALOG_TITLE
              : action === "setup_paid"
                ? SETUP_PAID_DIALOG_TITLE
                : action === "special_cancel"
                  ? CANCEL_SPECIAL_DIALOG_TITLE
                  : END_SPECIAL_DIALOG_TITLE
          }
          description={
            action === "apply"
              ? APPLY_GST_DIALOG_DESCRIPTION
              : action === "setup_paid"
                ? SETUP_PAID_DIALOG_DESCRIPTION
                : action === "special_cancel"
                  ? CANCEL_SPECIAL_DIALOG_DESCRIPTION
                  : END_SPECIAL_DIALOG_DESCRIPTION
          }
          pending={pending}
          onConfirm={submitFields({})}
          onCancel={cancel}
        />
      )}
    </Panel>
  );
}

function priceText(billing: Billing, basis: GstBasis | undefined): string {
  if (billing.stripePriceId === null) {
    return ORG_BILLING_NONE;
  }
  if (billing.priceAmountMinor === null) {
    return ORG_BILLING_NOT_RECORDED;
  }
  return planAmountText(billing.planKey ?? "", billing.priceAmountMinor, basis);
}

function Lines({ lines }: { lines: string[] }) {
  return (
    <span className="flex flex-col gap-1">
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
    </span>
  );
}

function Details({ billing, basis }: { billing: Billing; basis: GstBasis | undefined }) {
  if (!billing.hasBillingRecord) {
    return (
      <DescriptionList
        items={[{ term: ORG_BILLING_MODE_LABEL, value: ORG_BILLING_MODE_NOT_SET }]}
      />
    );
  }
  const special = billing.specialPricing;
  const notEmailed =
    special !== null &&
    special.duration === "forever" &&
    special.setNoticeSentAt === null &&
    special.state !== "cancelled" &&
    special.state !== "failed";
  return (
    <DescriptionList
      items={[
        {
          term: ORG_BILLING_STATE_LABEL,
          value: ORG_BILLING_STATE_WORDS[billing.state] ?? billing.state,
        },
        {
          term: ORG_BILLING_MODE_LABEL,
          value: ORG_BILLING_MODE_WORDS[billing.mode] ?? billing.mode,
        },
        {
          term: ORG_BILLING_PLAN_LABEL,
          value:
            billing.planKey === null
              ? ORG_BILLING_NONE
              : (PRICE_PLAN_NAMES[billing.planKey] ?? billing.planKey),
        },
        {
          term: ORG_BILLING_QUANTITY_LABEL,
          value: billing.quantity === null ? ORG_BILLING_NONE : billing.quantity,
        },
        {
          term: ORG_BILLING_PERIOD_LABEL,
          value:
            billing.currentPeriodEnd === null ? (
              ORG_BILLING_NO_PERIOD
            ) : (
              <time dateTime={billing.currentPeriodEnd}>
                {formatDate(billing.currentPeriodEnd, billing.currentPeriodEnd)}
              </time>
            ),
        },
        { term: ORG_BILLING_PRICE_LABEL, value: priceText(billing, basis) },
        {
          term: ORG_BILLING_GST_LABEL,
          value: billing.taxRateCurrent ? ORG_BILLING_GST_CURRENT : ORG_BILLING_GST_OLD,
        },
        {
          term: ORG_BILLING_SETUP_LABEL,
          value:
            billing.setupFeePaidAt === null ? (
              ORG_BILLING_SETUP_NOT_PAID
            ) : (
              <time dateTime={billing.setupFeePaidAt}>
                {setupPaidText(formatDate(billing.setupFeePaidAt, billing.setupFeePaidAt))}
              </time>
            ),
        },
        ...(billing.setupFeeOverride.amountMinor === null
          ? []
          : [
              {
                term: SETUP_FEE_OVERRIDE_LABEL,
                value: setupFeeOverrideText(
                  billing.setupFeeOverride.amountMinor,
                  billing.setupFeeOverride.reason,
                ),
              },
            ]),
        {
          term: SPECIAL_LABEL,
          value:
            special === null ? (
              ORG_BILLING_NONE
            ) : (
              <span className="flex flex-col gap-1">
                <Lines
                  lines={[
                    ...specialLines(special, basis),
                    // With no plan yet, the Plan row can't say which plan the price waits for.
                    ...(billing.planKey === null && special.state === "waiting"
                      ? [specialPlanWaiting(PRICE_PLAN_NAMES[special.planKey] ?? special.planKey)]
                      : []),
                  ]}
                />
                {notEmailed && <strong>{SPECIAL_CLIENT_NOT_EMAILED}</strong>}
              </span>
            ),
        },
        {
          term: SPECIAL_PRICE_MOVE_LABEL,
          value:
            billing.priceMove === null ? (
              billing.onCurrentPrice ? (
                SPECIAL_ON_CURRENT_PRICE
              ) : billing.listPriceMinor === null ? (
                ORG_BILLING_NONE
              ) : (
                `Not on the current price of ${formatAud(billing.listPriceMinor)} a month`
              )
            ) : (
              <Lines lines={moveLines(billing.priceMove, basis)} />
            ),
        },
      ]}
    />
  );
}
