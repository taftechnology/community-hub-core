import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  Dialog,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { usePeopleAccess } from "../people-access";
import { ScreenTitle } from "../screen-title";
import { useWritesOff } from "../writes-off";
import {
  call,
  callCsv,
  centsToInput,
  type DonationDetail,
  type DonationRow,
  type DonationStatus,
  failureText,
  financialYearName,
  formatDay,
  formatMoney,
  isCancelled,
  isDeletedDonations,
  isDonationDetail,
  isDonationList,
  isPrintedReceipt,
  isRefunded,
  isResend,
  METHOD_LABELS,
  type Outcome,
  STATUS_LABELS,
  parseMoney,
  type ReceiptStatus,
  saveCsv,
} from "./api";
import { AddGift } from "./add-gift";
import { GivingGate, holds } from "./gate";
import { GiftContact } from "./gift-contact";
import { LegalNameNotice } from "./legal-name";
import { GiftSheet } from "./printing";
import { StatementView } from "./statement";
import { Statements } from "./statements";
import { FreshPrompt, LoadingBlock, LoadProblem } from "./states";
import { useCall } from "./use-call";
import { useFreshAction } from "./use-fresh-action";

const BASE = "/v1/giving/donations";
const TITLE = "Donations";

export const STATUS_TONES: Readonly<Record<DonationStatus, StatusBadgeTone>> = {
  pending: "warning",
  paid: "success",
  failed: "danger",
  refunded: "neutral",
  partly_refunded: "neutral",
  disputed: "danger",
  review: "warning",
  expired: "neutral",
};
const RECEIPT_LABELS: Readonly<Record<ReceiptStatus, string>> = {
  sent: "Sent",
  not_sent: "Not sent",
  failed: "Failed",
  none: "No receipt",
};
const FREQUENCY_LABELS = {
  once: "One-off",
  week: "Weekly",
  month: "Monthly",
  year: "Yearly",
} as const;

const CODE_TEXT: Readonly<Record<string, string>> = {
  amount_too_large: "That is more than can still be refunded.",
  already_refunded: "This gift has already been refunded in full.",
  refund_pending:
    "A refund of a different amount is still waiting to finish. Retry that refund first.",
  not_refundable: "This gift cannot be refunded.",
  not_cancellable: "This recurring gift cannot be cancelled yet.",
  export_too_large: "Too many donations to export at once. Narrow the filters.",
  provider_unavailable: "The payment provider did not answer. Try again in a moment.",
  recovery_session: "Sign in again with your authenticator before you do this.",
  fresh_required: "Confirm it's you again, then try once more.",
  no_receipt: "There is no receipt for this gift.",
};

function problemText(outcome: Exclude<Outcome<unknown>, { kind: "ok" }>, fallback: string): string {
  const code = outcome.kind === "failed" ? outcome.error : null;
  return (code !== null ? CODE_TEXT[code] : undefined) ?? failureText(outcome, fallback);
}

interface Filters {
  status: string;
  frequency: string;
  method: string;
  from: string;
  to: string;
  email: string;
}
const NO_FILTERS: Filters = {
  status: "",
  frequency: "",
  method: "",
  from: "",
  to: "",
  email: "",
};

function filterBody(filters: Filters): Record<string, unknown> {
  return {
    ...(filters.status !== "" ? { status: filters.status } : {}),
    ...(filters.frequency !== "" ? { frequency: filters.frequency } : {}),
    ...(filters.method !== "" ? { method: filters.method } : {}),
    ...(filters.from !== "" ? { from: filters.from } : {}),
    ...(filters.to !== "" ? { to: filters.to } : {}),
    ...(filters.email !== "" ? { email: filters.email } : {}),
  };
}

export function DonationsPage() {
  return (
    <GivingGate title={TITLE} permission="giving.view">
      {(slug) => <Donations key={slug} slug={slug} />}
    </GivingGate>
  );
}

/** Whether contacts may be shown and chosen here. */
function useMaySeeContacts(): boolean {
  const { access } = usePeopleAccess();
  return (
    access.supportSession === undefined &&
    access.permissions["people.view"] === true &&
    access.entitlements["people.directory"] === true
  );
}

function Donations({ slug }: { slug: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // Back from the form, focus returns to its button.
  const [added, setAdded] = useState(false);
  // Yearly statements, when open, and the year to start them on.
  const [yearly, setYearly] = useState<{ year?: number } | null>(null);
  // The list then shows only this year's gifts that belong to nobody.
  const [nobodyInYear, setNobodyInYear] = useState<number | null>(null);
  // Just arrived from Yearly statements: the focus goes to the way back.
  const [fromYearly, setFromYearly] = useState(false);
  const [wasYearly, setWasYearly] = useState(false);
  const { access } = usePeopleAccess();
  const mayChooseContact = useMaySeeContacts();
  // Yearly statements name contacts, and can be listed and printed in a read-only community.
  const mayYearly = holds(access, "giving.manage") && mayChooseContact;
  if (yearly !== null && mayYearly) {
    return (
      <Statements
        slug={slug}
        initialYear={yearly.year}
        onBack={() => {
          setYearly(null);
          setNobodyInYear(null);
          setWasYearly(true);
        }}
        onOpenNobody={(year) => {
          setYearly(null);
          setNobodyInYear(year);
          setWasYearly(false);
          setFromYearly(true);
        }}
      />
    );
  }
  if (adding) {
    return (
      <>
        <ScreenTitle>{TITLE}</ScreenTitle>
        <AddGift
          slug={slug}
          mayChooseContact={mayChooseContact}
          onBack={() => {
            setAdding(false);
            setAdded(true);
          }}
        />
      </>
    );
  }
  if (openId !== null) {
    return (
      <DonationView
        slug={slug}
        id={openId}
        onBack={() => {
          setOpenId(null);
        }}
      />
    );
  }
  return (
    <DonationList
      slug={slug}
      focusAdd={added}
      focusYearly={wasYearly}
      focusBack={fromYearly}
      nobodyInYear={nobodyInYear}
      onShowAll={() => {
        setNobodyInYear(null);
        setFromYearly(false);
      }}
      onYearly={
        mayYearly
          ? () => {
              setAdded(false);
              setFromYearly(false);
              setYearly(nobodyInYear === null ? {} : { year: nobodyInYear });
            }
          : undefined
      }
      onOpen={(id) => {
        setAdded(false);
        setWasYearly(false);
        setFromYearly(false);
        setOpenId(id);
      }}
      onAdd={() => {
        setWasYearly(false);
        setFromYearly(false);
        setAdding(true);
      }}
    />
  );
}

/** What deleting adds to its question when a gift added by hand has a receipt. */
function cancelledReceipts(gifts: readonly DonationRow[]): string {
  const numbers = gifts
    .filter((gift) => gift.method !== "card" && gift.receiptNumber !== null)
    .map((gift) => gift.receiptNumber as string);
  if (numbers.length === 0) {
    return "";
  }
  if (numbers.length === 1) {
    return ` Receipt ${String(numbers[0])} was made for this gift. Tell the donor it is cancelled.`;
  }
  const last = numbers.at(-1) as string;
  return ` Receipts ${numbers.slice(0, -1).join(", ")} and ${last} were made for these gifts. Tell the donors they are cancelled.`;
}

function DonationList({
  slug,
  focusAdd,
  focusYearly,
  focusBack,
  nobodyInYear,
  onShowAll,
  onYearly,
  onOpen,
  onAdd,
}: {
  slug: string;
  focusAdd: boolean;
  focusYearly: boolean;
  focusBack: boolean;
  nobodyInYear: number | null;
  onShowAll: () => void;
  onYearly: (() => void) | undefined;
  onOpen: (id: string) => void;
  onAdd: () => void;
}) {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const canManage = holds(access, "giving.manage") && !writesOff;
  const canExport = holds(access, "giving.export");
  // No support route adds a gift.
  const canAdd = canManage && access.supportSession === undefined;
  const addButton = useRef<HTMLButtonElement>(null);
  const yearlyButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusAdd) {
      addButton.current?.focus();
    }
    if (focusYearly || focusBack) {
      yearlyButton.current?.focus();
    }
  }, []);
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  // The rows as they were ticked: a ticked gift can be on an earlier page.
  const [selected, setSelected] = useState<ReadonlyMap<string, DonationRow>>(new Map());
  const [deleting, setDeleting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const fresh = useFreshAction();
  const { state, reload } = useCall(
    `${BASE}/list`,
    {
      communitySlug: slug,
      ...filterBody(filters),
      ...(nobodyInYear === null ? {} : { nobodyInYear }),
      page,
    },
    isDonationList,
  );
  const data = state.kind === "ok" ? state.data : null;
  const hasFilters = Object.values(filters).some((value) => value !== "");
  const nobodyYear = nobodyInYear === null ? null : financialYearName(nobodyInYear);

  function showAll(): void {
    setDraft(NO_FILTERS);
    setFilters(NO_FILTERS);
    setPage(1);
    setSelected(new Map());
    // Its button goes with the words it is under.
    yearlyButton.current?.focus();
    onShowAll();
  }

  function startExport(): void {
    setMessage(null);
    setProblem(null);
    void fresh.start({
      reason: "Do this before you export your donors.",
      send: () => callCsv(`${BASE}/export`, { communitySlug: slug, ...filterBody(filters) }),
      done: (outcome) => {
        if (outcome.kind === "ok") {
          saveCsv(String(outcome.data), "donations.csv");
          setMessage("Your export has been downloaded.");
        } else {
          setProblem(problemText(outcome, "The donations could not be exported. Try again."));
        }
      },
    });
  }

  function remove(): void {
    setDeleting(false);
    if (writesOff) {
      return;
    }
    setMessage(null);
    setProblem(null);
    void fresh.start({
      // A paid gift needs the second factor; a failed one does not, and the service decides.
      reason: "Do this before you delete a paid gift.",
      send: () =>
        call(
          `${BASE}/delete`,
          { communitySlug: slug, ids: [...selected.keys()] },
          isDeletedDonations,
        ),
      done: (outcome) => {
        if (outcome.kind === "ok") {
          const deleted = isDeletedDonations(outcome.data) ? outcome.data.deleted : 0;
          setSelected(new Map());
          setMessage(`${String(deleted)} donation(s) deleted.`);
          reload();
        } else {
          setProblem(
            (outcome.kind === "failed" ? refused(outcome) : null) ??
              problemText(outcome, "The donations could not be deleted. Try again."),
          );
        }
      },
    });
  }

  const rows = data?.donations ?? [];
  const columns: DataTableColumn<DonationRow>[] = [
    ...(canManage
      ? [
          {
            key: "select",
            header: "Select",
            srHeader: true,
            render: (row: DonationRow) => (
              <Checkbox
                label={`Select donation from ${row.donor ?? "an unnamed donor"}`}
                hideLabel
                checked={selected.has(row.id)}
                onChange={(event) => {
                  const next = new Map(selected);
                  if (event.target.checked) {
                    next.set(row.id, row);
                  } else {
                    next.delete(row.id);
                  }
                  setSelected(next);
                }}
              />
            ),
          },
        ]
      : []),
    {
      key: "donor",
      header: "Donor",
      primary: true,
      render: (row) => (
        <Button
          type="button"
          variant="link"
          onClick={() => {
            onOpen(row.id);
          }}
        >
          {row.donor ?? "Not given"}
        </Button>
      ),
    },
    { key: "campaign", header: "Campaign", render: (row) => row.campaignTitle },
    { key: "type", header: "Type", render: (row) => FREQUENCY_LABELS[row.frequency] },
    { key: "method", header: "Method", render: (row) => METHOD_LABELS[row.method] },
    {
      key: "amount",
      header: "Amount",
      render: (row) =>
        row.refundedCents > 0
          ? `${formatMoney(row.amountCents)} (${formatMoney(row.refundedCents)} refunded)`
          : formatMoney(row.amountCents),
    },
    { key: "date", header: "Date", render: (row) => formatDay(row.createdAt) },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    { key: "receipt", header: "Receipt", render: (row) => RECEIPT_LABELS[row.receiptStatus] },
  ];

  if (fresh.pending !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <FreshPrompt
          reason={fresh.pending.reason}
          onPassed={fresh.passed}
          onCancel={fresh.cancel}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">Every gift your community has received</p>
      <div className="flex flex-wrap gap-2">
        {canAdd ? (
          <Button ref={addButton} type="button" onClick={onAdd}>
            Add gift
          </Button>
        ) : null}
        {onYearly !== undefined ? (
          <Button ref={yearlyButton} type="button" variant="outline" onClick={onYearly}>
            {nobodyYear === null ? "Yearly statements" : "Back to yearly statements"}
          </Button>
        ) : null}
        {/* An export doesn't take this list, so it isn't offered on it. */}
        {canExport && nobodyYear === null ? (
          <Button
            type="button"
            variant="outline"
            disabled={fresh.busy || data === null || data.total === 0}
            onClick={startExport}
          >
            Export CSV
          </Button>
        ) : null}
        {canManage && selected.size > 0 ? (
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              setDeleting(true);
            }}
          >
            Delete selected
          </Button>
        ) : null}
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {nobodyYear !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0 text-sm font-medium text-foreground">
            {`Gifts of ${nobodyYear} that belong to nobody`}
          </p>
          <Button type="button" variant="outline" onClick={showAll}>
            Show all donations
          </Button>
        </div>
      ) : null}
      <Panel>
        <form
          role="search"
          className="flex flex-wrap items-end gap-4"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            setFilters({ ...draft, email: draft.email.trim() });
            setPage(1);
            setSelected(new Map());
          }}
        >
          <Field label="Status">
            <Select
              value={draft.status}
              onChange={(event) => {
                setDraft({ ...draft, status: event.target.value });
              }}
            >
              <option value="">All</option>
              {(Object.keys(STATUS_LABELS) as DonationStatus[]).map((key) => (
                <option key={key} value={key}>
                  {STATUS_LABELS[key]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Type">
            <Select
              value={draft.frequency}
              onChange={(event) => {
                setDraft({ ...draft, frequency: event.target.value });
              }}
            >
              <option value="">All</option>
              <option value="once">One-off</option>
              <option value="recurring">Recurring</option>
            </Select>
          </Field>
          <Field label="Method">
            <Select
              value={draft.method}
              onChange={(event) => {
                setDraft({ ...draft, method: event.target.value });
              }}
            >
              <option value="">All</option>
              {Object.entries(METHOD_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="From">
            <Input
              type="date"
              value={draft.from}
              onChange={(event) => {
                setDraft({ ...draft, from: event.target.value });
              }}
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              value={draft.to}
              onChange={(event) => {
                setDraft({ ...draft, to: event.target.value });
              }}
            />
          </Field>
          <Field label="Donor email" help="The whole address.">
            <Input
              type="email"
              value={draft.email}
              onChange={(event) => {
                setDraft({ ...draft, email: event.target.value });
              }}
            />
          </Field>
          <Button type="submit">Apply filters</Button>
        </form>
        {state.kind === "loading" ? <LoadingBlock label="Loading donations" /> : null}
        <LoadProblem state={state} failedText="Donations could not be loaded" onRetry={reload} />
        {data !== null && rows.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState
              message={
                hasFilters
                  ? "No donations match these filters"
                  : nobodyYear === null
                    ? "No donations yet"
                    : `No gifts of ${nobodyYear} belong to nobody`
              }
            />
            {hasFilters ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDraft(NO_FILTERS);
                  setFilters(NO_FILTERS);
                  setPage(1);
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}
        {data !== null && rows.length > 0 ? (
          <>
            <DataTable
              aria-label="Donations"
              rows={rows}
              rowKey={(row) => row.id}
              columns={columns}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="m-0 text-sm text-muted-foreground">{`${String(data.total)} donations`}</p>
              <div className="flex gap-2">
                {data.page > 1 ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setPage(data.page - 1);
                    }}
                  >
                    Previous page
                  </Button>
                ) : null}
                {data.page * data.pageSize < data.total ? (
                  <Button
                    type="button"
                    onClick={() => {
                      setPage(data.page + 1);
                    }}
                  >
                    Next page
                  </Button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </Panel>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${String(selected.size)} donation(s)?`}
        description={`They leave your lists, totals and exports. The payment record is kept.${cancelledReceipts([...selected.values()])}`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={remove}
      />
    </div>
  );
}

function DonationView({ slug, id, onBack }: { slug: string; id: string; onBack: () => void }) {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const canManage = holds(access, "giving.manage") && !writesOff;
  const canRefund = holds(access, "giving.refund") && !writesOff;
  const { state, reload } = useCall(`${BASE}/get`, { communitySlug: slug, id }, isDonationDetail);
  const [refunding, setRefunding] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [amount, setAmount] = useState("");
  const [amountError, setAmountError] = useState<string | undefined>(undefined);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const fresh = useFreshAction();
  const detail: DonationDetail | null = state.kind === "ok" ? state.data : null;
  const mayReadContacts = useMaySeeContacts();
  // No support route prints, links or makes a statement.
  const ownStaff = access.supportSession === undefined;
  const [sheet, setSheet] = useState<string | null>(null);
  const [statement, setStatement] = useState(false);
  const [needsName, setNeedsName] = useState(false);
  const [printing, setPrinting] = useState(false);
  const statusLine = useRef<HTMLDivElement>(null);
  const printButton = useRef<HTMLButtonElement>(null);
  const statementButton = useRef<HTMLButtonElement>(null);
  // Back from a printed page, focus returns to the button that opened it.
  const returnTo = useRef<typeof printButton | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (sheet === null && !statement && returnTo.current !== null) {
      returnTo.current.current?.focus();
      returnTo.current = null;
    }
  }, [sheet, statement]);
  // The receipt is on the page before the browser's print window opens.
  useEffect(() => {
    if (sheet !== null) {
      window.print();
    }
  }, [sheet]);

  function openRefund(of: DonationDetail): void {
    setAmount(centsToInput(of.pendingRefund?.amountCents ?? of.refundableCents));
    setAmountError(undefined);
    setDialogError(undefined);
    setRefunding(true);
  }

  function sendRefund(of: DonationDetail): void {
    if (writesOff) {
      return;
    }
    const cents = parseMoney(amount);
    if (cents === null || cents < 1) {
      setAmountError("Enter an amount like 25 or 25.50.");
      return;
    }
    if (cents > of.refundableCents) {
      setAmountError(`You can refund up to ${formatMoney(of.refundableCents)}.`);
      return;
    }
    setAmountError(undefined);
    setRefunding(false);
    void fresh.start({
      reason: "Do this before you refund a gift.",
      send: () =>
        call(`${BASE}/refund`, { communitySlug: slug, id, amountCents: cents }, isRefunded),
      done: (outcome) => {
        if (outcome.kind === "ok") {
          setMessage("The refund has been made.");
          setProblem(null);
          reload();
        } else {
          setProblem(
            (outcome.kind === "failed" ? refused(outcome) : null) ??
              problemText(outcome, "The refund did not go through. Try again."),
          );
          // A refund that timed out is still waiting: show it so it can be retried.
          reload();
        }
      },
    });
  }

  function sendCancel(of: DonationDetail): void {
    if (of.recurring === null || writesOff) {
      return;
    }
    const recurringId = of.recurring.id;
    setCancelling(false);
    void fresh.start({
      reason: "Do this before you cancel a recurring gift.",
      send: () =>
        call("/v1/giving/recurring/cancel", { communitySlug: slug, recurringId }, isCancelled),
      done: (outcome) => {
        if (outcome.kind === "ok") {
          setMessage("The recurring gift has been cancelled.");
          setProblem(null);
          reload();
        } else {
          setProblem(
            (outcome.kind === "failed" ? refused(outcome) : null) ??
              problemText(outcome, "The recurring gift could not be cancelled. Try again."),
          );
        }
      },
    });
  }

  async function printReceipt(): Promise<void> {
    setMessage(null);
    setProblem(null);
    setNeedsName(false);
    setPrinting(true);
    const outcome = await call(
      `${BASE}/receipt-print`,
      { communitySlug: slug, id },
      isPrintedReceipt,
      { noStore: true },
    );
    if (!alive.current) {
      return;
    }
    setPrinting(false);
    if (outcome.kind === "ok") {
      setSheet(outcome.data.text);
    } else if (outcome.kind === "failed" && outcome.error === "legal_name_required") {
      setNeedsName(true);
    } else {
      setProblem(problemText(outcome, "The receipt could not be opened. Try again."));
    }
  }

  async function resend(): Promise<void> {
    setMessage(null);
    setProblem(null);
    setNeedsName(false);
    const outcome = await call(`${BASE}/resend-receipt`, { communitySlug: slug, id }, isResend);
    if (outcome.kind === "ok") {
      setMessage(
        outcome.data.outcome === "sent"
          ? "The receipt has been sent."
          : "The receipt could not be sent yet. It will be tried again.",
      );
      reload();
    } else if (outcome.kind === "failed" && outcome.error === "legal_name_required") {
      setNeedsName(true);
    } else {
      setProblem(
        (outcome.kind === "failed" ? refused(outcome) : null) ??
          problemText(outcome, "The receipt could not be sent. Try again."),
      );
    }
  }

  if (fresh.pending !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <FreshPrompt
          reason={fresh.pending.reason}
          onPassed={fresh.passed}
          onCancel={fresh.cancel}
        />
      </div>
    );
  }

  if (sheet !== null) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              returnTo.current = printButton;
              setSheet(null);
            }}
          >
            Back to the gift
          </Button>
          <Button
            type="button"
            autoFocus
            onClick={() => {
              window.print();
            }}
          >
            Print
          </Button>
        </div>
        <GiftSheet text={sheet} />
      </div>
    );
  }
  if (statement) {
    return (
      <>
        <ScreenTitle>{TITLE}</ScreenTitle>
        <StatementView
          slug={slug}
          of={{ donationId: id }}
          canSend={canManage}
          backLabel="Back to the gift"
          onBack={() => {
            returnTo.current = statementButton;
            setStatement(false);
          }}
        />
      </>
    );
  }

  // Money of a gift added by hand is given back by deleting the gift.
  const canRefundNow =
    detail !== null && canRefund && detail.method === "card" && detail.refundableCents > 0;
  const mayEmail =
    detail !== null &&
    canManage &&
    detail.status !== "pending" &&
    detail.status !== "expired" &&
    detail.receiptStatus !== "none" &&
    (detail.receiptStatus === "sent" || detail.donorEmail !== null);
  // A gift with no name and no contact has no donor to make a statement for.
  const hasDonor =
    detail !== null &&
    (detail.donorName !== null || detail.donorEmail !== null || detail.contact != null);
  const canCancelNow =
    detail !== null &&
    canRefund &&
    detail.recurring !== null &&
    (detail.recurring.status === "active" || detail.recurring.status === "past_due");

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to donations
        </Button>
        {canRefundNow && detail !== null ? (
          <Button
            type="button"
            variant="destructive"
            disabled={fresh.busy}
            onClick={() => {
              openRefund(detail);
            }}
          >
            {detail.pendingRefund === null ? "Refund" : "Retry refund"}
          </Button>
        ) : null}
        {canCancelNow ? (
          <Button
            type="button"
            variant="outline"
            disabled={fresh.busy}
            onClick={() => {
              setCancelling(true);
            }}
          >
            Cancel recurring gift
          </Button>
        ) : null}
        {mayEmail && detail !== null ? (
          <Button type="button" variant="outline" onClick={() => void resend()}>
            {detail.receiptStatus === "sent" ? "Resend receipt" : "Email receipt"}
          </Button>
        ) : null}
        {detail !== null && ownStaff && detail.receiptNumber !== null ? (
          <Button
            ref={printButton}
            type="button"
            variant="outline"
            disabled={printing}
            focusableWhenDisabled
            onClick={() => void printReceipt()}
          >
            Print receipt
          </Button>
        ) : null}
        {hasDonor && ownStaff && holds(access, "giving.manage") ? (
          <Button
            ref={statementButton}
            type="button"
            variant="outline"
            onClick={() => {
              setStatement(true);
            }}
          >
            Yearly statement
          </Button>
        ) : null}
      </div>
      <div
        ref={statusLine}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className="text-sm font-medium text-primary-ink"
      >
        {message}
      </div>
      {needsName ? <LegalNameNotice /> : null}
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {state.kind === "loading" ? <LoadingBlock label="Loading donation" /> : null}
      <LoadProblem state={state} failedText="The donation could not be loaded" onRetry={reload} />
      {detail !== null ? (
        <>
          <Panel title={`${formatMoney(detail.amountCents)} gift`}>
            <dl className="m-0 grid gap-2 text-sm [overflow-wrap:anywhere] sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Donor</dt>
                <dd className="m-0">{detail.donorName ?? "Not given"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Email</dt>
                <dd className="m-0">{detail.donorEmail ?? "Not given"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Campaign</dt>
                <dd className="m-0">{detail.campaignTitle}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Type</dt>
                <dd className="m-0">{FREQUENCY_LABELS[detail.frequency]}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Method</dt>
                <dd className="m-0">{METHOD_LABELS[detail.method]}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Status</dt>
                <dd className="m-0">{STATUS_LABELS[detail.status]}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Date</dt>
                <dd className="m-0">{formatDay(detail.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Receipt</dt>
                <dd className="m-0">
                  {detail.receiptNumber === null
                    ? RECEIPT_LABELS[detail.receiptStatus]
                    : `${detail.receiptNumber} (${RECEIPT_LABELS[detail.receiptStatus]})`}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Reference</dt>
                <dd className="m-0">{detail.reference}</dd>
              </div>
              {detail.note !== null ? (
                <div>
                  <dt className="text-muted-foreground">Note</dt>
                  <dd className="m-0">{detail.note}</dd>
                </div>
              ) : null}
            </dl>
            {detail.splits.length > 0 ? (
              <ul className="m-0 grid gap-1 pl-4 text-sm">
                {detail.splits.map((split) => (
                  <li key={split.name}>{`${split.name}: ${formatMoney(split.cents)}`}</li>
                ))}
              </ul>
            ) : null}
          </Panel>
          {mayReadContacts && detail.contact !== undefined ? (
            <GiftContact
              slug={slug}
              detail={detail}
              canChange={canManage}
              focusTarget={statusLine}
              onChanged={(words) => {
                setProblem(null);
                setMessage(words);
                reload();
                statusLine.current?.focus();
              }}
            />
          ) : null}
          {detail.pendingRefund !== null ? (
            <Alert variant="warning">
              {`A refund of ${formatMoney(detail.pendingRefund.amountCents)} was started and has not finished. Retry it with the same amount.`}
            </Alert>
          ) : null}
          {detail.refunds.length > 0 ? (
            <Panel title="Refunds" level={2}>
              <ul className="m-0 grid gap-1 pl-4 text-sm">
                {detail.refunds.map((refund) => (
                  <li key={refund.id}>
                    {`${formatMoney(refund.amountCents)} on ${formatDay(refund.createdAt)} (${refund.status})`}
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}
          {detail.recurring !== null ? (
            <Panel title="Recurring gift" level={2}>
              <p className="m-0 text-sm text-foreground">
                {`${formatMoney(detail.recurring.amountCents)} every ${detail.recurring.interval}, ${detail.recurring.status.replace("_", " ")}`}
              </p>
              <ul className="m-0 grid gap-1 pl-4 text-sm">
                {detail.recurring.payments.map((payment) => (
                  <li key={payment.donationId}>
                    {`${formatDay(payment.createdAt)}: ${formatMoney(payment.amountCents)} (${STATUS_LABELS[payment.status]})`}
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}
        </>
      ) : null}
      <Dialog
        open={refunding}
        onOpenChange={setRefunding}
        title="Refund this gift"
        {...(detail !== null
          ? {
              description:
                detail.pendingRefund !== null
                  ? `A refund of ${formatMoney(detail.pendingRefund.amountCents)} is waiting for Stripe. Try it again.`
                  : `You can refund up to ${formatMoney(detail.refundableCents)}. The money goes back to the donor's card.`,
            }
          : {})}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setRefunding(false);
              }}
            >
              Cancel
            </Button>
            {writesOff ? null : (
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  if (detail !== null) {
                    sendRefund(detail);
                  }
                }}
              >
                {detail?.pendingRefund != null ? "Try again" : "Refund"}
              </Button>
            )}
          </>
        }
      >
        {dialogError !== undefined ? <Alert variant="destructive">{dialogError}</Alert> : null}
        <Field
          label="Amount to refund"
          {...(detail?.pendingRefund != null
            ? { help: "A refund of this amount is already waiting, so the amount cannot change." }
            : {})}
          {...(amountError !== undefined ? { error: amountError } : {})}
        >
          <Input
            inputMode="decimal"
            value={amount}
            readOnly={detail?.pendingRefund != null}
            onChange={(event) => {
              setAmount(event.target.value);
            }}
          />
        </Field>
      </Dialog>
      <ConfirmDialog
        open={cancelling}
        onOpenChange={setCancelling}
        title="Cancel this recurring gift?"
        description="No more payments will be taken. Past payments stay as they are."
        confirmLabel="Cancel recurring gift"
        cancelLabel="Keep it"
        tone="danger"
        onConfirm={() => {
          if (detail !== null) {
            sendCancel(detail);
          }
        }}
      />
    </div>
  );
}
