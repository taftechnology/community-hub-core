import { useCallback, useEffect, useRef, useState } from "react";
import {
  opsPriceMoveCancelRunResponse,
  opsPriceMoveRunResponse,
  opsPriceMoveRunsListResponse,
  opsPriceMovesPreviewResponse,
  type OpsPriceMoveRunProgress,
  type OpsPriceMoveRunSummary,
} from "@community-hub/contracts/ops-billing";
import { Alert, Button, Field, Panel, Select } from "@community-hub/ui";

import { amountInWords, planAmountText, type GstBasis } from "./amount-words.js";
import { useAuthState } from "./auth-state.js";
import {
  BillingDialog,
  billingErrorMessage,
  restoreFocus,
  useBillingWriter,
} from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import {
  GENERIC_ERROR_MESSAGE,
  PRICE_PLAN_NAMES,
  reviewWordsSentence,
  RUNS_CANCEL_DIALOG_DESCRIPTION,
  RUNS_CANCEL_DIALOG_TITLE,
  RUNS_CANCEL_LABEL,
  RUNS_CANCEL_MORE_MESSAGE,
  RUNS_CANCELLED_MESSAGE,
  RUNS_CONTINUE_LABEL,
  RUNS_DONE_MESSAGE,
  RUNS_HEADING,
  RUNS_INTRO,
  RUNS_LIST_EMPTY,
  RUNS_LIST_HEADING,
  RUNS_LOAD_ERROR,
  RUNS_NOTHING_TO_MOVE,
  RUNS_PLAN_LABEL,
  RUNS_PREVIEW_LABEL,
  RUNS_PREVIEW_SKIPPED_HEADING,
  RUNS_SKIPPED_WORDS,
  RUNS_RESUME_DIALOG_DESCRIPTION,
  RUNS_RESUME_DIALOG_TITLE,
  RUNS_RESUME_LABEL,
  RUNS_REVIEW_TITLE,
  RUNS_START_DIALOG_TITLE,
  RUNS_START_LABEL,
  RUNS_STARTED_MESSAGE,
  RUNS_STOPPED_MESSAGE,
  runCountsText,
  runProgressText,
  runsPreviewText,
  runsReviewSentence,
  runsStartDialogDescription,
  runSummaryTitle,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import type { useNotice } from "./notice.js";

const PREVIEW_PATH = "/v1/ops/billing/price-moves/preview";
const RUN_PATH = "/v1/ops/billing/price-moves/run";
const CANCEL_RUN_PATH = "/v1/ops/billing/price-moves/cancel-run";
const LIST_PATH = "/v1/ops/billing/price-moves/runs/list";

const PLANS = ["starter", "growth"] as const;
type PlanKey = (typeof PLANS)[number];

type Preview = {
  planKey: PlanKey;
  targetAmountMinor: number;
  toMove: number;
  skipped: Record<string, number>;
};

type Dialog =
  | { kind: "start"; preview: Preview }
  | { kind: "resume"; run: OpsPriceMoveRunSummary }
  | { kind: "cancel"; run: OpsPriceMoveRunSummary };

type ListState =
  | { status: "loading" }
  | { status: "loaded"; runs: OpsPriceMoveRunSummary[] }
  | { status: "failed" };

export type PriceMoveRunsProps = {
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
  basis: GstBasis | undefined;
};

const handled = (p: OpsPriceMoveRunProgress) => p.moved + p.skipped + p.failed + p.cancelled;

function Progress({ progress, label }: { progress: OpsPriceMoveRunProgress; label: string }) {
  const done = handled(progress);
  return (
    <div className="grid gap-1">
      <progress
        className="h-2 w-full accent-primary"
        aria-label={label}
        value={done}
        max={Math.max(progress.total, 1)}
      />
      <p className="m-0 text-sm text-foreground">
        {runProgressText(done, progress.total)}. {runCountsText(progress)}.
      </p>
    </div>
  );
}

// Moving a whole plan to its current list price (spec "Price moves"): a preview with counts, a run
// that freezes its clients, a progress bar while `continue` works through them, and a resume.
export function PriceMoveRuns({ deps, say, endSession, basis }: PriceMoveRunsProps) {
  const { sessionClient, canEditBilling } = useAuthState();
  const canEdit = canEditBilling === true;
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [plan, setPlan] = useState<PlanKey>("starter");
  const [preview, setPreview] = useState<Preview | undefined>(undefined);
  const [previewing, setPreviewing] = useState(false);
  const [nothing, setNothing] = useState(false);
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [dialog, setDialog] = useState<Dialog | undefined>(undefined);
  // The run this page is working through right now, and where it has got to.
  const [working, setWorking] = useState<
    { runId: string; progress: OpsPriceMoveRunProgress } | undefined
  >(undefined);
  const trigger = useRef<Element | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!sessionClient) {
      setList({ status: "failed" });
      return;
    }
    const res = await sessionClient.authedPost(LIST_PATH, {});
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsPriceMoveRunsListResponse.safeParse(res.body)
        : undefined;
    if (alive.current) {
      setList(
        parsed?.success ? { status: "loaded", runs: parsed.data.runs } : { status: "failed" },
      );
    }
  }, [sessionClient, endSession]);

  useEffect(() => {
    void load();
  }, [load]);

  // Calls `continue` until the run is done, stops, or refuses. It needs no passkey.
  const drive = useCallback(
    async (runId: string) => {
      if (!sessionClient) {
        return;
      }
      for (;;) {
        const res = await sessionClient.authedPost(RUN_PATH, { action: "continue", runId });
        if (res.kind === "ended") {
          endSession();
          return;
        }
        if (res.kind !== "response") {
          say(GENERIC_ERROR_MESSAGE, "error");
          break;
        }
        const parsed = res.status === 200 ? opsPriceMoveRunResponse.safeParse(res.body) : undefined;
        if (!parsed?.success) {
          say(billingErrorMessage(res.status, res.body), "error");
          break;
        }
        if (!alive.current) {
          return;
        }
        setWorking({ runId, progress: parsed.data.progress });
        if (parsed.data.progress.done) {
          say(RUNS_DONE_MESSAGE, "success");
          break;
        }
        if (parsed.data.stopped || parsed.data.processed === 0) {
          say(RUNS_STOPPED_MESSAGE, "error");
          break;
        }
      }
      if (alive.current) {
        setWorking(undefined);
        await load();
      }
    },
    [sessionClient, endSession, say, load],
  );

  const runPreview = async () => {
    if (!sessionClient) {
      return;
    }
    setPreviewing(true);
    setNothing(false);
    try {
      const res = await sessionClient.authedPost(PREVIEW_PATH, { planKey: plan });
      if (res.kind === "ended") {
        endSession();
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsPriceMovesPreviewResponse.safeParse(res.body)
          : undefined;
      if (parsed?.success) {
        setPreview(parsed.data);
        setNothing(parsed.data.toMove === 0);
      } else {
        setPreview(undefined);
        say(
          res.kind === "response"
            ? billingErrorMessage(res.status, res.body)
            : GENERIC_ERROR_MESSAGE,
          "error",
        );
      }
    } finally {
      setPreviewing(false);
    }
  };

  const open = (next: Dialog, from: Element | null) => {
    trigger.current = from;
    setDialog(next);
  };
  const close = () => {
    setDialog(undefined);
    restoreFocus(trigger.current);
  };

  const confirm = async (ticketReference: string) => {
    if (!dialog) {
      return;
    }
    if (dialog.kind === "cancel") {
      const result = await write(CANCEL_RUN_PATH, { runId: dialog.run.id, ticketReference });
      if (result === undefined) {
        return;
      }
      setDialog(undefined);
      if (result.kind === "ended") {
        endSession();
      } else if (result.kind === "error") {
        say(result.message, "error");
      } else {
        const parsed = opsPriceMoveCancelRunResponse.safeParse(result.body);
        say(
          parsed.success && parsed.data.remaining > 0
            ? RUNS_CANCEL_MORE_MESSAGE
            : RUNS_CANCELLED_MESSAGE,
          "success",
        );
        await load();
      }
      return;
    }
    const body =
      dialog.kind === "start"
        ? { action: "start", planKey: dialog.preview.planKey, ticketReference }
        : { action: "resume", runId: dialog.run.id, ticketReference };
    const result = await write(RUN_PATH, body);
    if (result === undefined) {
      return;
    }
    setDialog(undefined);
    if (result.kind === "ended") {
      endSession();
      return;
    }
    if (result.kind === "error") {
      say(result.message, "error");
      return;
    }
    const parsed = opsPriceMoveRunResponse.safeParse(result.body);
    if (!parsed.success) {
      say(GENERIC_ERROR_MESSAGE, "error");
      return;
    }
    say(RUNS_STARTED_MESSAGE, "success");
    setPreview(undefined);
    setWorking({ runId: parsed.data.runId, progress: parsed.data.progress });
    await drive(parsed.data.runId);
  };

  const planName = PRICE_PLAN_NAMES[plan] ?? plan;
  const busy = working !== undefined;

  return (
    <Panel title={RUNS_HEADING}>
      <div className="grid gap-4">
        <p className="m-0 max-w-3xl text-sm text-muted-foreground">{RUNS_INTRO}</p>

        {canEdit && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-48">
              <Field label={RUNS_PLAN_LABEL}>
                <Select
                  value={plan}
                  disabled={previewing || busy}
                  onChange={(e) => {
                    setPlan(e.target.value as PlanKey);
                    setPreview(undefined);
                    setNothing(false);
                  }}
                >
                  {PLANS.map((key) => (
                    <option key={key} value={key}>
                      {PRICE_PLAN_NAMES[key] ?? key}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={previewing || busy}
              onClick={() => void runPreview()}
            >
              {RUNS_PREVIEW_LABEL}
            </Button>
          </div>
        )}

        {preview !== undefined && (
          <div className="grid gap-2" role="status">
            {nothing ? (
              <p className="m-0 text-sm text-foreground">{RUNS_NOTHING_TO_MOVE}</p>
            ) : (
              <p className="m-0 text-sm font-semibold text-foreground">
                {runsPreviewText(
                  preview.toMove,
                  planName,
                  planAmountText(preview.planKey, preview.targetAmountMinor, basis),
                )}
              </p>
            )}
            {Object.entries(preview.skipped).some(([, n]) => n > 0) && (
              <div className="text-sm text-foreground">
                <p className="m-0">{RUNS_PREVIEW_SKIPPED_HEADING}</p>
                <ul className="m-0 list-disc pl-5">
                  {Object.entries(preview.skipped)
                    .filter(([, n]) => n > 0)
                    .map(([key, n]) => (
                      <li key={key}>
                        {n} {RUNS_SKIPPED_WORDS[key] ?? key}
                      </li>
                    ))}
                </ul>
              </div>
            )}
            {canEdit && preview.toMove > 0 && (
              <div>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={(event) => open({ kind: "start", preview }, event.currentTarget)}
                >
                  {RUNS_START_LABEL}
                </Button>
              </div>
            )}
          </div>
        )}

        {working !== undefined && <Progress progress={working.progress} label={RUNS_HEADING} />}

        <div className="grid gap-2">
          <h3 className="m-0 text-base font-semibold text-foreground">{RUNS_LIST_HEADING}</h3>
          {list.status === "loading" && (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              Loading runs.
            </p>
          )}
          {list.status === "failed" && (
            <div className="flex flex-col gap-3">
              <Alert role="alert" variant="destructive">
                {RUNS_LOAD_ERROR}
              </Alert>
              <div>
                <Button type="button" onClick={() => void load()}>
                  {TRY_AGAIN_BUTTON_LABEL}
                </Button>
              </div>
            </div>
          )}
          {list.status === "loaded" && list.runs.length === 0 && (
            <p className="m-0 text-sm text-foreground">{RUNS_LIST_EMPTY}</p>
          )}
          {list.status === "loaded" && list.runs.length > 0 && (
            <ul className="m-0 grid list-none gap-3 p-0">
              {list.runs.map((run) => {
                const title = runSummaryTitle(
                  PRICE_PLAN_NAMES[run.planKey] ?? run.planKey,
                  run.toAmountMinor === null
                    ? null
                    : planAmountText(run.planKey, run.toAmountMinor, basis),
                  formatDate(run.createdAt, run.createdAt),
                );
                const open_ = !run.progress.done;
                return (
                  <li
                    key={run.id}
                    className="grid gap-2 rounded-lg border border-border bg-card p-3"
                  >
                    <span className="text-sm font-semibold text-foreground">{title}</span>
                    <Progress progress={run.progress} label={title} />
                    {canEdit && (
                      <div className="flex flex-wrap gap-2">
                        {open_ && (
                          <>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              aria-label={`${RUNS_CONTINUE_LABEL}: ${title}`}
                              onClick={() => {
                                setWorking({ runId: run.id, progress: run.progress });
                                void drive(run.id);
                              }}
                            >
                              {RUNS_CONTINUE_LABEL}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              aria-label={`${RUNS_RESUME_LABEL}: ${title}`}
                              onClick={(event) =>
                                open({ kind: "resume", run }, event.currentTarget)
                              }
                            >
                              {RUNS_RESUME_LABEL}
                            </Button>
                          </>
                        )}
                        {(open_ || run.progress.moved + run.progress.failed > 0) && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            aria-label={`${RUNS_CANCEL_LABEL}: ${title}`}
                            onClick={(event) => open({ kind: "cancel", run }, event.currentTarget)}
                          >
                            {RUNS_CANCEL_LABEL}
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {dialog?.kind === "start" && (
        <BillingDialog
          title={RUNS_START_DIALOG_TITLE}
          description={runsStartDialogDescription(
            dialog.preview.toMove,
            planName,
            planAmountText(dialog.preview.planKey, dialog.preview.targetAmountMinor, basis),
          )}
          reviewTitle={RUNS_REVIEW_TITLE}
          pending={pending}
          review={() => (
            <div className="grid gap-2">
              <p className="m-0 text-sm font-semibold text-foreground">
                {runsReviewSentence(
                  dialog.preview.toMove,
                  planName,
                  planAmountText(dialog.preview.planKey, dialog.preview.targetAmountMinor, basis),
                )}
              </p>
              <p className="m-0 text-sm text-foreground">
                {reviewWordsSentence(amountInWords(dialog.preview.targetAmountMinor))}
              </p>
            </div>
          )}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={close}
        />
      )}
      {dialog?.kind === "resume" && (
        <BillingDialog
          title={RUNS_RESUME_DIALOG_TITLE}
          description={RUNS_RESUME_DIALOG_DESCRIPTION}
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={close}
        />
      )}
      {dialog?.kind === "cancel" && (
        <BillingDialog
          title={RUNS_CANCEL_DIALOG_TITLE}
          description={RUNS_CANCEL_DIALOG_DESCRIPTION}
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={close}
        />
      )}
    </Panel>
  );
}
