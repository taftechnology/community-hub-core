import { useCallback, useEffect, useRef, useState } from "react";
import {
  opsBillingOrganisationGetResponse,
  opsBillingSettingsGetResponse,
  type OpsBillingOrganisationGetResponse,
} from "@community-hub/contracts/ops";
import { Alert, Button } from "@community-hub/ui";

import { planAmountText, type GstBasis } from "./amount-words.js";
import { useAuthState } from "./auth-state.js";
import { BillingDialog, restoreFocus, useBillingWriter } from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import {
  APPLY_GST_DIALOG_DESCRIPTION,
  APPLY_GST_DIALOG_TITLE,
  APPLY_GST_DONE_MESSAGE,
  APPLY_GST_LABEL,
  NO_BILLING_RECORD_MESSAGE,
  ORG_BILLING_GST_CURRENT,
  ORG_BILLING_GST_LABEL,
  ORG_BILLING_GST_OLD,
  ORG_BILLING_HEADING,
  ORG_BILLING_LOAD_ERROR_MESSAGE,
  ORG_BILLING_LOADING_MESSAGE,
  ORG_BILLING_MODE_LABEL,
  ORG_BILLING_MODE_WORDS,
  ORG_BILLING_NONE,
  ORG_BILLING_NOT_RECORDED,
  ORG_BILLING_PLAN_LABEL,
  ORG_BILLING_PRICE_LABEL,
  ORG_BILLING_QUANTITY_LABEL,
  ORG_BILLING_SETUP_LABEL,
  ORG_BILLING_SETUP_NOT_PAID,
  ORG_BILLING_STATE_LABEL,
  ORG_BILLING_STATE_WORDS,
  PRICE_PLAN_NAMES,
  SETUP_PAID_DIALOG_DESCRIPTION,
  SETUP_PAID_DIALOG_TITLE,
  SETUP_PAID_DONE_MESSAGE,
  SETUP_PAID_LABEL,
  setupPaidText,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { errorCode } from "./operator-form.js";
import type { useNotice } from "./notice.js";

const GET_PATH = "/v1/ops/billing/organisations/get";
const SETTINGS_PATH = "/v1/ops/billing/settings/get";
const APPLY_PATH = "/v1/ops/billing/organisations/apply-tax-rate";
const SETUP_PAID_PATH = "/v1/ops/billing/organisations/setup-fee-paid";

type Billing = OpsBillingOrganisationGetResponse;

type State =
  | { status: "loading" }
  | { status: "loaded"; billing: Billing }
  | { status: "none" }
  | { status: "failed" };

type Action = "apply" | "setup_paid";

export type OrganisationBillingProps = {
  organisationId: string;
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
};

// The billing panel on an organisation's page (spec "An organisation's billing page"). The fields
// are read from the database only; the two writes are for the operator who may edit billing.
export function OrganisationBilling({
  organisationId,
  deps,
  say,
  endSession,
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
        if (res.status === 404 && errorCode(res.body) === "not_found") {
          // An organisation with no billing account is not an error.
          setState({ status: "none" });
          return;
        }
        const parsed =
          res.status === 200 ? opsBillingOrganisationGetResponse.safeParse(res.body) : undefined;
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

  const confirm = async (ticketReference: string) => {
    if (action === undefined) {
      return;
    }
    const result = await write(action === "apply" ? APPLY_PATH : SETUP_PAID_PATH, {
      organisationId,
      ticketReference,
    });
    if (result === undefined) {
      return;
    }
    setAction(undefined);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      say(result.message, "error");
    } else {
      say(action === "apply" ? APPLY_GST_DONE_MESSAGE : SETUP_PAID_DONE_MESSAGE, "success");
      await load(true);
    }
  };

  const start = (next: Action, from: Element) => {
    trigger.current = from;
    setAction(next);
  };

  return (
    <section aria-labelledby="org-billing-heading" className="flex max-w-xl flex-col gap-3">
      <h2 id="org-billing-heading" className="m-0 text-lg font-semibold text-foreground">
        {ORG_BILLING_HEADING}
      </h2>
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
      {state.status === "none" && (
        <p className="m-0 text-sm text-foreground">{NO_BILLING_RECORD_MESSAGE}</p>
      )}
      {state.status === "loaded" && (
        <Details billing={state.billing} basis={basis} canEdit={canEdit} onStart={start} />
      )}
      {action !== undefined && (
        <BillingDialog
          title={action === "apply" ? APPLY_GST_DIALOG_TITLE : SETUP_PAID_DIALOG_TITLE}
          description={
            action === "apply" ? APPLY_GST_DIALOG_DESCRIPTION : SETUP_PAID_DIALOG_DESCRIPTION
          }
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        />
      )}
    </section>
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

function Details({
  billing,
  basis,
  canEdit,
  onStart,
}: {
  billing: Billing;
  basis: GstBasis | undefined;
  canEdit: boolean;
  onStart: (action: Action, from: Element) => void;
}) {
  const paid = billing.setupFeePaidAt !== null;
  return (
    <>
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{ORG_BILLING_STATE_LABEL}</dt>
        <dd className="m-0">{ORG_BILLING_STATE_WORDS[billing.state] ?? billing.state}</dd>
        <dt className="text-muted-foreground">{ORG_BILLING_MODE_LABEL}</dt>
        <dd className="m-0">{ORG_BILLING_MODE_WORDS[billing.mode] ?? billing.mode}</dd>
        <dt className="text-muted-foreground">{ORG_BILLING_PLAN_LABEL}</dt>
        <dd className="m-0">
          {billing.planKey === null
            ? ORG_BILLING_NONE
            : (PRICE_PLAN_NAMES[billing.planKey] ?? billing.planKey)}
        </dd>
        <dt className="text-muted-foreground">{ORG_BILLING_QUANTITY_LABEL}</dt>
        <dd className="m-0">{billing.quantity === null ? ORG_BILLING_NONE : billing.quantity}</dd>
        <dt className="text-muted-foreground">{ORG_BILLING_PRICE_LABEL}</dt>
        <dd className="m-0">{priceText(billing, basis)}</dd>
        <dt className="text-muted-foreground">{ORG_BILLING_GST_LABEL}</dt>
        <dd className="m-0">
          {billing.taxRateCurrent ? ORG_BILLING_GST_CURRENT : ORG_BILLING_GST_OLD}
        </dd>
        <dt className="text-muted-foreground">{ORG_BILLING_SETUP_LABEL}</dt>
        <dd className="m-0">
          {billing.setupFeePaidAt === null ? (
            ORG_BILLING_SETUP_NOT_PAID
          ) : (
            <time dateTime={billing.setupFeePaidAt}>
              {setupPaidText(formatDate(billing.setupFeePaidAt, billing.setupFeePaidAt))}
            </time>
          )}
        </dd>
      </dl>
      {canEdit && (
        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={(event) => onStart("apply", event.currentTarget)}
          >
            {APPLY_GST_LABEL}
          </Button>
          {!paid && (
            <Button
              type="button"
              variant="outline"
              onClick={(event) => onStart("setup_paid", event.currentTarget)}
            >
              {SETUP_PAID_LABEL}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
