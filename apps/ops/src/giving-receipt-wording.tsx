import { useCallback, useEffect, useRef, useState } from "react";
import { OPS_RECEIPT_WORDING_MAX } from "@community-hub/contracts/ops";
import { Alert, Button, DescriptionList, Field, Panel, Textarea } from "@community-hub/ui";
import { useNavigate } from "react-router";

import { useAuthState } from "./auth-state.js";
import { BillingDialog, restoreFocus, useBillingWriter } from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import {
  GIVING_RECEIPT_CHANGE_LABEL,
  GIVING_RECEIPT_CHANGED_MESSAGE,
  GIVING_RECEIPT_DIALOG_DESCRIPTION,
  GIVING_RECEIPT_DIALOG_TITLE,
  GIVING_RECEIPT_FIELD_HINT,
  GIVING_RECEIPT_FIELD_LABEL,
  GIVING_RECEIPT_HEADING,
  GIVING_RECEIPT_INTRO,
  GIVING_RECEIPT_INVALID_MESSAGE,
  GIVING_RECEIPT_LOAD_ERROR_MESSAGE,
  GIVING_RECEIPT_LOADING_MESSAGE,
  GIVING_RECEIPT_NONE_MESSAGE,
  GIVING_RECEIPT_UPDATED_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { NoticeAlert, useNotice } from "./notice.js";
import { usePageTitle } from "./page-title.js";

const GET_PATH = "/v1/ops/giving/receipt-default/get";
const SET_PATH = "/v1/ops/giving/receipt-default/set";
const OPTIONS_PATH = "/v1/ops/giving/receipt-default/options";

type Current = { wording: string | null; updatedAt: string | null };

type State = { status: "loading" } | { status: "loaded"; current: Current } | { status: "failed" };

function isCurrent(body: unknown): body is Current {
  if (typeof body !== "object" || body === null) {
    return false;
  }
  const { wording, updatedAt } = body as Record<string, unknown>;
  return (
    (wording === null || typeof wording === "string") &&
    (updatedAt === null || typeof updatedAt === "string")
  );
}

export type GivingReceiptWordingProps = { deps: OpsDeps };

// The default receipt wording. platform_admin and platform_support read it; platform_admin alone
// changes it, with a ticket and a fresh passkey.
export function GivingReceiptWording({ deps }: GivingReceiptWordingProps) {
  const { sessionClient, ended, canEditGivingReceipt } = useAuthState();
  const canEdit = canEditGivingReceipt === true;
  const navigate = useNavigate();
  usePageTitle(GIVING_RECEIPT_HEADING);
  useFocusHeading();
  const { notice, say, noticeId, noticeRef } = useNotice();
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [state, setState] = useState<State>({ status: "loading" });
  const [open, setOpen] = useState(false);
  const [wording, setWording] = useState("");
  const trigger = useRef<Element | null>(null);

  const endSession = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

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
      setState(
        res.kind === "response" && res.status === 200 && isCurrent(res.body)
          ? { status: "loaded", current: res.body }
          : { status: "failed" },
      );
    },
    [sessionClient, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const openDialog = (from: Element) => {
    trigger.current = from;
    setWording(state.status === "loaded" ? (state.current.wording ?? "") : "");
    setOpen(true);
  };

  const cancel = () => {
    setOpen(false);
    restoreFocus(trigger.current);
  };

  const confirm = async (ticketReference: string) => {
    const result = await write(
      SET_PATH,
      { wording: wording.trim(), ticketReference },
      OPTIONS_PATH,
    );
    if (result === undefined) {
      return;
    }
    setOpen(false);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      say(result.message, "error");
    } else {
      say(GIVING_RECEIPT_CHANGED_MESSAGE, "success");
      await load(true);
    }
  };

  const valid = wording.trim().length > 0 && wording.trim().length <= OPS_RECEIPT_WORDING_MAX;

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{GIVING_RECEIPT_INTRO}</p>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      <Panel
        title={GIVING_RECEIPT_HEADING}
        actions={
          canEdit && state.status === "loaded" ? (
            <Button
              type="button"
              variant="outline"
              onClick={(event) => openDialog(event.currentTarget)}
            >
              {GIVING_RECEIPT_CHANGE_LABEL}
            </Button>
          ) : undefined
        }
      >
        {state.status === "loading" && (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            {GIVING_RECEIPT_LOADING_MESSAGE}
          </p>
        )}
        {state.status === "failed" && (
          <div className="flex flex-col gap-4">
            <Alert role="alert" variant="destructive">
              {GIVING_RECEIPT_LOAD_ERROR_MESSAGE}
            </Alert>
            <div>
              <Button type="button" onClick={() => void load(false)}>
                {TRY_AGAIN_BUTTON_LABEL}
              </Button>
            </div>
          </div>
        )}
        {state.status === "loaded" &&
          (state.current.wording === null ? (
            <p className="m-0 text-sm text-foreground">{GIVING_RECEIPT_NONE_MESSAGE}</p>
          ) : (
            <div className="flex flex-col gap-4">
              <p className="m-0 max-w-3xl whitespace-pre-wrap text-sm text-foreground">
                {state.current.wording}
              </p>
              {state.current.updatedAt !== null && (
                <DescriptionList
                  items={[
                    {
                      term: GIVING_RECEIPT_UPDATED_LABEL,
                      value: (
                        <time dateTime={state.current.updatedAt}>
                          {formatDate(state.current.updatedAt, state.current.updatedAt)}
                        </time>
                      ),
                    },
                  ]}
                />
              )}
            </div>
          ))}
      </Panel>
      {open && (
        <BillingDialog
          title={GIVING_RECEIPT_DIALOG_TITLE}
          description={GIVING_RECEIPT_DIALOG_DESCRIPTION}
          pending={pending}
          validate={() => (valid ? undefined : GIVING_RECEIPT_INVALID_MESSAGE)}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        >
          <Field label={GIVING_RECEIPT_FIELD_LABEL} help={GIVING_RECEIPT_FIELD_HINT}>
            <Textarea
              rows={8}
              value={wording}
              disabled={pending}
              onChange={(e) => setWording(e.target.value)}
            />
          </Field>
        </BillingDialog>
      )}
    </div>
  );
}
