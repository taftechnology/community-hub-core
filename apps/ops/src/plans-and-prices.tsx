import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { RefreshCw, Tag } from "lucide-react";
import {
  opsBillingPricesListResponse,
  opsBillingPricesSyncResponse,
  type OpsBillingPricesListResponse,
} from "@community-hub/contracts/ops";
import {
  Alert,
  Button,
  DataTable,
  Field,
  Input,
  Panel,
  type DataTableColumn,
} from "@community-hub/ui";

import {
  amountInWords,
  formatAud,
  parseDollarsToCents,
  planAmountText,
  type GstBasis,
} from "./amount-words.js";
import { useAuthState } from "./auth-state.js";
import {
  BillingDialog,
  billingErrorMessage,
  restoreFocus,
  useBillingWriter,
  type BillingWriteResult,
} from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import { GstSettings } from "./gst-settings.js";
import { PriceMoveRuns } from "./price-move-runs.js";
import {
  AMOUNT_HINT,
  AMOUNT_INVALID_MESSAGE,
  AMOUNT_LABEL,
  AMOUNT_RANGE_MESSAGE,
  BILLING_ERROR_MESSAGES,
  CHANGE_DIALOG_DESCRIPTION,
  CHANGE_PRICE_LABEL,
  changeDialogTitle,
  CREATE_DIALOG_DESCRIPTION,
  CREATE_PRICE_LABEL,
  createDialogTitle,
  historyViewText,
  olderPriceText,
  PRICE_CHANGED_MESSAGE,
  PRICE_CREATED_MESSAGE,
  PRICE_PLAN_NAMES,
  priceReasonText,
  PRICES_COLUMN_ACTIONS,
  PRICES_COLUMN_HISTORY,
  PRICES_COLUMN_AMOUNT,
  PRICES_COLUMN_LOOKUP,
  PRICES_COLUMN_OLDER,
  PRICES_COLUMN_PLAN,
  PRICES_COLUMN_SINCE,
  PRICES_HEADING,
  PRICES_INTRO_MESSAGE,
  PRICES_LOAD_ERROR_MESSAGE,
  PRICES_LOADING_MESSAGE,
  PRICES_NO_HISTORY_MESSAGE,
  PRICES_NO_LOOKUP_KEY,
  PRICES_NO_LOOKUP_KEY_AFTER,
  PRICES_NO_LOOKUP_KEY_BEFORE,
  PRICES_NO_LOOKUP_KEY_COMMAND,
  PRICES_NOT_APPLICABLE,
  PRICES_NOT_SET_MESSAGE,
  PRICES_NOT_TAGGED_BANNER,
  PRICES_TABLE_LABEL,
  RECORD_BUTTON_LABEL,
  RECORD_CURRENT_MESSAGE,
  RECORD_DIALOG_DESCRIPTION,
  RECORD_DIALOG_TITLE,
  RECORD_DONE_MESSAGE,
  reviewDialogTitle,
  reviewSentence,
  reviewWordsSentence,
  SYNC_BUTTON_LABEL,
  SYNC_HEADING,
  SYNC_LOADING_MESSAGE,
  SYNC_MATCH_MESSAGE,
  SYNC_NO_LOOKUP_KEY_MESSAGE,
  SYNC_NO_STRIPE_MESSAGE,
  SYNC_UNREADABLE_AMOUNT,
  SYNC_UNSUPPORTED_MESSAGE,
  syncDifferenceText,
  TAG_DIALOG_DESCRIPTION,
  TAG_DIALOG_TITLE,
  TAG_DONE_MESSAGE,
  TAG_PRICES_LABEL,
  tagResultLine,
  TRY_AGAIN_BUTTON_LABEL,
  unknownPriceText,
} from "./messages.js";
import { NoticeAlert, useNotice } from "./notice.js";

const LIST_PATH = "/v1/ops/billing/prices/list";
const TAG_PATH = "/v1/ops/billing/prices/tag";
const CREATE_PATH = "/v1/ops/billing/prices/create";
const CHANGE_PATH = "/v1/ops/billing/prices/change";
const SYNC_PATH = "/v1/ops/billing/prices/sync";
const RECORD_PATH = "/v1/ops/billing/prices/sync/record";

type PriceRow = OpsBillingPricesListResponse["prices"][number];
type SyncRow = ReturnType<typeof opsBillingPricesSyncResponse.parse>["rows"][number];

type ListState =
  { status: "loading" } | { status: "loaded"; rows: PriceRow[] } | { status: "failed" };

type SyncState = { status: "loading" } | { status: "loaded"; rows: SyncRow[] };

type DialogState =
  | { kind: "tag" }
  | { kind: "change"; row: PriceRow }
  | { kind: "create"; row: PriceRow }
  | { kind: "record"; row: SyncRow };

function planName(priceKey: string): string {
  return PRICE_PLAN_NAMES[priceKey] ?? priceKey;
}

export type PlansAndPricesProps = {
  deps: OpsDeps;
};

export function PlansAndPrices({ deps }: PlansAndPricesProps) {
  const { sessionClient, ended, canEditBilling } = useAuthState();
  const canEdit = canEditBilling === true;
  const navigate = useNavigate();
  usePageTitle(PRICES_HEADING);
  useFocusHeading();
  const { notice, say, noticeId, noticeRef } = useNotice();
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [list, setList] = useState<ListState>({ status: "loading" });
  const [sync, setSync] = useState<SyncState | undefined>(undefined);
  const [dialog, setDialog] = useState<DialogState | undefined>(undefined);
  const [amount, setAmount] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [basis, setBasis] = useState<GstBasis | undefined>(undefined);
  const trigger = useRef<Element | null>(null);

  const endSession = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  const load = useCallback(
    async (silent: boolean) => {
      if (!sessionClient) {
        setList({ status: "failed" });
        return;
      }
      if (!silent) {
        setList({ status: "loading" });
      }
      const res = await sessionClient.authedPost(LIST_PATH, {});
      if (res.kind === "ended") {
        endSession();
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsBillingPricesListResponse.safeParse(res.body)
          : undefined;
      setList(
        parsed?.success ? { status: "loaded", rows: parsed.data.prices } : { status: "failed" },
      );
    },
    [sessionClient, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const readSync = useCallback(async () => {
    if (!sessionClient) {
      return;
    }
    setSyncing(true);
    setSync({ status: "loading" });
    try {
      const res = await sessionClient.authedPost(SYNC_PATH, {});
      if (res.kind === "ended") {
        setSync(undefined);
        endSession();
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsBillingPricesSyncResponse.safeParse(res.body)
          : undefined;
      if (parsed?.success) {
        setSync({ status: "loaded", rows: parsed.data.rows });
        return;
      }
      setSync(undefined);
      say(
        res.kind === "response"
          ? billingErrorMessage(res.status, res.body)
          : BILLING_ERROR_MESSAGES.unavailable!,
        "error",
      );
    } finally {
      setSyncing(false);
    }
  }, [sessionClient, endSession, say]);

  const open = (next: DialogState, from: Element | null) => {
    trigger.current = from;
    setAmount("");
    setDialog(next);
  };

  const cancel = () => {
    setDialog(undefined);
    restoreFocus(trigger.current);
  };

  // Every write ends the same way: the dialog closes, then the answer is said and the page read again.
  const finish = async (
    result: BillingWriteResult | undefined,
    onOk: (body: unknown) => Promise<void> | void,
  ) => {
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
    await onOk(result.body);
    await load(true);
    if (sync !== undefined) {
      await readSync();
    }
  };

  const confirm = async (ticketReference: string) => {
    if (!dialog) {
      return;
    }
    switch (dialog.kind) {
      case "tag": {
        const result = await write(TAG_PATH, { ticketReference });
        await finish(result, (body) => {
          const results =
            (body as { results?: { priceKey: string; status: string }[] })?.results ?? [];
          say(TAG_DONE_MESSAGE, "success", {
            detail: results.map((entry) => tagResultLine(planName(entry.priceKey), entry.status)),
          });
        });
        return;
      }
      case "change":
      case "create": {
        const parsed = parseDollarsToCents(amount);
        if (!parsed.ok) {
          return;
        }
        const fields: Record<string, unknown> = {
          priceKey: dialog.row.priceKey,
          amountMinor: parsed.cents,
          ticketReference,
        };
        if (dialog.kind === "change") {
          fields.expectedCurrentPriceId = dialog.row.latest?.stripePriceId;
        }
        const result = await write(dialog.kind === "change" ? CHANGE_PATH : CREATE_PATH, fields);
        await finish(result, () =>
          say(dialog.kind === "change" ? PRICE_CHANGED_MESSAGE : PRICE_CREATED_MESSAGE, "success"),
        );
        return;
      }
      case "record": {
        const stripe = dialog.row.stripe;
        if (stripe === null) {
          return;
        }
        const result = await write(RECORD_PATH, {
          priceKey: dialog.row.priceKey,
          stripePriceId: stripe.priceId,
          ticketReference,
        });
        await finish(result, (body) => {
          const price = (body as { price?: unknown } | undefined)?.price;
          say(price === null ? RECORD_CURRENT_MESSAGE : RECORD_DONE_MESSAGE, "success");
        });
        return;
      }
    }
  };

  const noneTagged =
    list.status === "loaded" &&
    list.rows.length > 0 &&
    list.rows.every((row) => row.latest === null);

  const columns: DataTableColumn<PriceRow>[] = [
    {
      key: "plan",
      header: PRICES_COLUMN_PLAN,
      primary: true,
      render: (row) => planName(row.priceKey),
    },
    {
      key: "amount",
      header: PRICES_COLUMN_AMOUNT,
      render: (row) =>
        row.latest === null
          ? PRICES_NOT_SET_MESSAGE
          : planAmountText(row.priceKey, row.latest.amountMinor, basis),
    },
    {
      key: "lookup",
      header: PRICES_COLUMN_LOOKUP,
      render: (row) => <span className="font-mono">{row.lookupKey ?? PRICES_NO_LOOKUP_KEY}</span>,
    },
    {
      key: "since",
      header: PRICES_COLUMN_SINCE,
      render: (row) =>
        row.latest === null ? null : (
          <time dateTime={row.latest.createdAt}>
            {formatDate(row.latest.createdAt, row.latest.createdAt)}
          </time>
        ),
    },
    {
      key: "older",
      header: PRICES_COLUMN_OLDER,
      render: (row) => {
        if (row.priceKey === "setup_fee") {
          return PRICES_NOT_APPLICABLE;
        }
        if (row.latest === null) {
          return null;
        }
        return (
          <span className="flex flex-col">
            <span>{olderPriceText(row.olderPriceCount)}</span>
            {row.unknownPriceCount > 0 && <span>{unknownPriceText(row.unknownPriceCount)}</span>}
          </span>
        );
      },
    },
    {
      key: "history",
      header: PRICES_COLUMN_HISTORY,
      render: (row) => <PriceHistory row={row} basis={basis} />,
    },
  ];
  if (canEdit) {
    columns.push({
      key: "actions",
      header: PRICES_COLUMN_ACTIONS,
      render: (row) =>
        row.lookupKey === null ? (
          <span className="text-sm text-foreground">
            {PRICES_NO_LOOKUP_KEY_BEFORE}
            <code className="font-mono">{PRICES_NO_LOOKUP_KEY_COMMAND}</code>
            {PRICES_NO_LOOKUP_KEY_AFTER}
          </span>
        ) : (
          <span className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={row.latest === null}
              aria-label={`${CHANGE_PRICE_LABEL}: ${planName(row.priceKey)}`}
              onClick={(event) => open({ kind: "change", row }, event.currentTarget)}
            >
              {CHANGE_PRICE_LABEL}
            </Button>
            {row.latest === null && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`${CREATE_PRICE_LABEL}: ${planName(row.priceKey)}`}
                onClick={(event) => open({ kind: "create", row }, event.currentTarget)}
              >
                {CREATE_PRICE_LABEL}
              </Button>
            )}
          </span>
        ),
    });
  }

  // The amount fields and their second step, for Change price and Create a price.
  const amountDialog = (current: Extract<DialogState, { kind: "change" | "create" }>) => {
    const plan = planName(current.row.priceKey);
    const parsed = parseDollarsToCents(amount);
    return (
      <BillingDialog
        title={current.kind === "change" ? changeDialogTitle(plan) : createDialogTitle(plan)}
        description={
          current.kind === "change" ? CHANGE_DIALOG_DESCRIPTION : CREATE_DIALOG_DESCRIPTION
        }
        reviewTitle={reviewDialogTitle(plan)}
        pending={pending}
        validate={() => {
          const result = parseDollarsToCents(amount);
          if (result.ok) {
            return undefined;
          }
          return result.reason === "range" ? AMOUNT_RANGE_MESSAGE : AMOUNT_INVALID_MESSAGE;
        }}
        review={() =>
          parsed.ok ? (
            <div className="grid gap-2">
              <p className="m-0 text-sm font-semibold text-foreground">
                {reviewSentence(planAmountText(current.row.priceKey, parsed.cents, basis))}
              </p>
              <p className="m-0 text-sm text-foreground">
                {reviewWordsSentence(amountInWords(parsed.cents))}
              </p>
            </div>
          ) : null
        }
        onConfirm={(ticket) => void confirm(ticket)}
        onCancel={cancel}
      >
        <Field label={AMOUNT_LABEL} help={AMOUNT_HINT}>
          <Input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={amount}
            disabled={pending}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
      </BillingDialog>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{PRICES_INTRO_MESSAGE}</p>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />

      {noneTagged && (
        <Alert role="alert" variant="warning">
          {PRICES_NOT_TAGGED_BANNER}
        </Alert>
      )}
      {list.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {PRICES_LOADING_MESSAGE}
        </p>
      )}
      {list.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {PRICES_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void load(false)}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {list.status === "loaded" && (
        <Panel
          flush
          title={PRICES_TABLE_LABEL}
          actions={
            canEdit ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={(event) => open({ kind: "tag" }, event.currentTarget)}
                >
                  <Tag aria-hidden="true" />
                  {TAG_PRICES_LABEL}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={syncing}
                  onClick={() => void readSync()}
                >
                  <RefreshCw aria-hidden="true" />
                  {SYNC_BUTTON_LABEL}
                </Button>
              </>
            ) : undefined
          }
        >
          <DataTable
            aria-label={PRICES_TABLE_LABEL}
            columns={columns}
            rows={list.rows}
            rowKey={(row) => row.priceKey}
          />
        </Panel>
      )}

      {sync !== undefined && (
        <Panel title={SYNC_HEADING}>
          {sync.status === "loading" ? (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              {SYNC_LOADING_MESSAGE}
            </p>
          ) : (
            <ul className="m-0 grid list-none gap-3 p-0 md:grid-cols-2 xl:grid-cols-3">
              {sync.rows.map((row) => (
                <SyncItem
                  key={row.priceKey}
                  row={row}
                  canEdit={canEdit}
                  onRecord={(from) => open({ kind: "record", row }, from)}
                />
              ))}
            </ul>
          )}
        </Panel>
      )}

      <GstSettings deps={deps} say={say} endSession={endSession} onBasis={setBasis} />

      <PriceMoveRuns deps={deps} say={say} endSession={endSession} basis={basis} />

      {dialog?.kind === "tag" && (
        <BillingDialog
          title={TAG_DIALOG_TITLE}
          description={TAG_DIALOG_DESCRIPTION}
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        />
      )}
      {(dialog?.kind === "change" || dialog?.kind === "create") && amountDialog(dialog)}
      {dialog?.kind === "record" && (
        <BillingDialog
          title={RECORD_DIALOG_TITLE}
          description={RECORD_DIALOG_DESCRIPTION}
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        />
      )}
    </div>
  );
}

// The last rows of a key's history, newest first, behind a disclosure so the table stays short.
// The operator who made each change is in the answer for the record and is not shown.
function PriceHistory({ row, basis }: { row: PriceRow; basis: GstBasis | undefined }) {
  if (row.history.length === 0) {
    return <span>{PRICES_NO_HISTORY_MESSAGE}</span>;
  }
  const view = historyViewText(planName(row.priceKey));
  return (
    <details className="min-w-0 max-w-full">
      <summary className="cursor-pointer text-sm font-medium text-foreground">
        {view.visible}
        <span className="sr-only">{view.hidden}</span>
      </summary>
      <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0 text-sm text-foreground">
        {row.history.map((entry) => (
          <li key={`${entry.stripePriceId}:${entry.createdAt}`}>
            {planAmountText(row.priceKey, entry.amountMinor, basis)}.{" "}
            {priceReasonText(entry.reason)}.{" "}
            <time dateTime={entry.createdAt}>{formatDate(entry.createdAt, entry.createdAt)}</time>.
          </li>
        ))}
      </ul>
    </details>
  );
}

function SyncItem({
  row,
  canEdit,
  onRecord,
}: {
  row: SyncRow;
  canEdit: boolean;
  onRecord: (from: Element) => void;
}) {
  const plan = planName(row.priceKey);
  let text: string;
  let recordable = false;
  if (row.lookupKey === null) {
    text = SYNC_NO_LOOKUP_KEY_MESSAGE;
  } else if (row.stripe === null) {
    text = SYNC_NO_STRIPE_MESSAGE;
  } else if (!row.stripe.supported || row.stripe.currency.toUpperCase() !== "AUD") {
    text = SYNC_UNSUPPORTED_MESSAGE;
  } else if (row.differs) {
    const stripeAmount =
      row.stripe.amountMinor === null ? SYNC_UNREADABLE_AMOUNT : formatAud(row.stripe.amountMinor);
    text = syncDifferenceText(
      stripeAmount,
      row.latest === null ? null : formatAud(row.latest.amountMinor),
    );
    recordable = true;
  } else {
    text = SYNC_MATCH_MESSAGE;
  }
  return (
    <li className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
      <span className="text-sm font-semibold text-foreground">{plan}</span>
      <span className="text-sm text-foreground">{text}</span>
      {recordable && canEdit && (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`${RECORD_BUTTON_LABEL}: ${plan}`}
            onClick={(event) => onRecord(event.currentTarget)}
          >
            {RECORD_BUTTON_LABEL}
          </Button>
        </div>
      )}
    </li>
  );
}
