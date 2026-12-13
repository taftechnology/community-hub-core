import { useCallback, useEffect, useRef, useState } from "react";
import { opsBillingSettingsGetResponse } from "@community-hub/contracts/ops";
import { Alert, Button, Field, Input, Select } from "@community-hub/ui";

import { bpsToPercent, parsePercentToBps, type GstBasis } from "./amount-words.js";
import { useAuthState } from "./auth-state.js";
import { BillingDialog, restoreFocus, useBillingWriter } from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import {
  GST_BASIS_EXCLUSIVE_OPTION,
  GST_BASIS_FIELD_LABEL,
  GST_BASIS_INCLUSIVE_OPTION,
  GST_CHANGE_LABEL,
  GST_CHANGED_MESSAGE,
  GST_DIALOG_DESCRIPTION,
  GST_DIALOG_TITLE,
  GST_EXCLUSIVE_WORDS,
  GST_HEADING,
  GST_INCLUSIVE_WORDS,
  GST_LOAD_ERROR_MESSAGE,
  GST_LOADING_MESSAGE,
  GST_NOT_SET_MESSAGE,
  GST_PRICES_LABEL,
  GST_RATE_FIELD_HINT,
  GST_RATE_FIELD_LABEL,
  GST_RATE_INVALID_MESSAGE,
  GST_RATE_LABEL,
  GST_SINCE_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import type { useNotice } from "./notice.js";

const GET_PATH = "/v1/ops/billing/settings/get";
const CHANGE_PATH = "/v1/ops/billing/settings/change";

type Settings = NonNullable<ReturnType<typeof opsBillingSettingsGetResponse.parse>["settings"]>;

type State =
  { status: "loading" } | { status: "loaded"; settings: Settings | null } | { status: "failed" };

export type GstSettingsProps = {
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
  /** Told the current basis whenever it is known or stops being known (undefined). */
  onBasis?: (basis: GstBasis | undefined) => void;
};

// The GST settings section of the plans-and-prices page. The rate is shown and typed in percent,
// and sent as basis points.
export function GstSettings({ deps, say, endSession, onBasis }: GstSettingsProps) {
  const { sessionClient, canEditBilling } = useAuthState();
  const canEdit = canEditBilling === true;
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [state, setState] = useState<State>({ status: "loading" });
  const [open, setOpen] = useState(false);
  const [rate, setRate] = useState("");
  const [inclusive, setInclusive] = useState(false);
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
      const res = await sessionClient.authedPost(GET_PATH, {});
      if (res.kind === "ended") {
        endSession();
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsBillingSettingsGetResponse.safeParse(res.body)
          : undefined;
      setState(
        parsed?.success
          ? { status: "loaded", settings: parsed.data.settings }
          : { status: "failed" },
      );
    },
    [sessionClient, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (state.status === "loaded" && state.settings !== null) {
      onBasis?.(state.settings.pricesIncludeGst ? "inclusive" : "exclusive");
    } else if (state.status === "failed" || state.status === "loaded") {
      onBasis?.(undefined);
    }
  }, [state, onBasis]);

  const openDialog = (from: Element) => {
    const current = state.status === "loaded" ? state.settings : null;
    trigger.current = from;
    setRate(current === null ? "" : bpsToPercent(current.gstRateBps));
    setInclusive(current?.pricesIncludeGst ?? false);
    setOpen(true);
  };

  const cancel = () => {
    setOpen(false);
    restoreFocus(trigger.current);
  };

  const confirm = async (ticketReference: string) => {
    const parsed = parsePercentToBps(rate);
    if (!parsed.ok) {
      return;
    }
    const result = await write(CHANGE_PATH, {
      gstRateBps: parsed.bps,
      pricesIncludeGst: inclusive,
      ticketReference,
    });
    if (result === undefined) {
      return;
    }
    setOpen(false);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      say(result.message, "error");
    } else {
      say(GST_CHANGED_MESSAGE, "success");
      await load(true);
    }
  };

  return (
    <section aria-labelledby="gst-heading" className="flex max-w-xl flex-col gap-3">
      <h2 id="gst-heading" className="m-0 text-lg font-semibold text-foreground">
        {GST_HEADING}
      </h2>
      {state.status === "loading" && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {GST_LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {GST_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void load(false)}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status === "loaded" &&
        (state.settings === null ? (
          <p className="m-0 text-sm text-foreground">{GST_NOT_SET_MESSAGE}</p>
        ) : (
          <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{GST_RATE_LABEL}</dt>
            <dd className="m-0">{`${bpsToPercent(state.settings.gstRateBps)}%`}</dd>
            <dt className="text-muted-foreground">{GST_PRICES_LABEL}</dt>
            <dd className="m-0">
              {state.settings.pricesIncludeGst ? GST_INCLUSIVE_WORDS : GST_EXCLUSIVE_WORDS}
            </dd>
            <dt className="text-muted-foreground">{GST_SINCE_LABEL}</dt>
            <dd className="m-0">
              <time dateTime={state.settings.createdAt}>
                {formatDate(state.settings.createdAt, state.settings.createdAt)}
              </time>
            </dd>
          </dl>
        ))}
      {canEdit && state.status === "loaded" && (
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={(event) => openDialog(event.currentTarget)}
          >
            {GST_CHANGE_LABEL}
          </Button>
        </div>
      )}
      {open && (
        <BillingDialog
          title={GST_DIALOG_TITLE}
          description={GST_DIALOG_DESCRIPTION}
          pending={pending}
          validate={() => (parsePercentToBps(rate).ok ? undefined : GST_RATE_INVALID_MESSAGE)}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        >
          <Field label={GST_RATE_FIELD_LABEL} help={GST_RATE_FIELD_HINT}>
            <Input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              value={rate}
              disabled={pending}
              onChange={(e) => setRate(e.target.value)}
            />
          </Field>
          <Field label={GST_BASIS_FIELD_LABEL}>
            <Select
              value={inclusive ? "inclusive" : "exclusive"}
              disabled={pending}
              onChange={(e) => setInclusive(e.target.value === "inclusive")}
            >
              <option value="exclusive">{GST_BASIS_EXCLUSIVE_OPTION}</option>
              <option value="inclusive">{GST_BASIS_INCLUSIVE_OPTION}</option>
            </Select>
          </Field>
        </BillingDialog>
      )}
    </section>
  );
}
