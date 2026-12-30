import {
  Alert,
  Button,
  buttonVariants,
  cn,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DonutChart,
  DropdownMenu,
  EmptyState,
  Field,
  Input,
  Pagination,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { AddRsvpDialog } from "./event-rsvp-add";
import {
  deleteRsvp,
  downloadCsv,
  EVENT_MESSAGES,
  EVENT_SEARCH_MAX,
  type EventWhen,
  exportRsvps,
  failureText,
  formatEventDate,
  formatEventDays,
  type IsCurrent,
  listRsvps,
  RSVP_STATUS_LABELS,
  RSVP_STATUSES,
  type RsvpRow,
  type RsvpsList,
  type RsvpStatus,
} from "./events-api";
import { usePeopleAccess } from "./people-access";
import { useWritesOff } from "./writes-off";

// The RSVP report of one event. It shows contact details, so it is only reachable by someone who
// may read them. The status filter, the search and the pages are applied by the service; the
// numbers on the cards and the chart are the service's counts of every RSVP of the event.
//
// Every request takes a generation number, and an answer that was overtaken, or that arrives after
// the report is gone (another screen or another community), is dropped whole.

const TEXT = {
  loading: "Loading RSVPs",
  loadFailed: "RSVPs could not be loaded",
  exportFailed: "The RSVPs could not be exported. Try again.",
  deleteFailed: "The RSVP could not be deleted. Try again.",
  gone: "This RSVP no longer exists.",
  removed: "Removed contact",
} as const;

/** How long typing must stop before the search is sent: one search, one request. */
const SEARCH_PAUSE_MS = 300;

const BADGES: Readonly<Record<RsvpStatus, StatusBadgeTone>> = {
  attending: "success",
  pending: "warning",
  maybe: "info",
  declined: "neutral",
};

const CHART_TONES = {
  attending: "green",
  pending: "amber",
  maybe: "blue",
  declined: "rose",
} as const;

interface Query {
  readonly status: string;
  readonly search: string;
  readonly page: number;
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean }
  | { readonly kind: "ready"; readonly data: RsvpsList };

function number(value: number): string {
  return value.toLocaleString("en-AU");
}

function nameOf(row: RsvpRow): string {
  return row.kind === "removed" ? TEXT.removed : (row.name ?? "None");
}

/** The Actions button of an RSVP's row, when the row is on the screen. */
function actionsButton(id: string): HTMLButtonElement | null | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-rsvp-actions]"))
    .find((element) => element.dataset.rsvpActions === id)
    ?.querySelector("button");
}

export interface RsvpReportProps {
  readonly communitySlug: string;
  /** What is known of the event before the report is read. */
  readonly event: EventWhen & { readonly id: string; readonly title: string };
  readonly onBack: () => void;
}

export function RsvpReport({ communitySlug, event, onBack }: RsvpReportProps) {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const maySend =
    access.permissions["broadcasts.send"] === true &&
    access.entitlements["communications.email"] === true;
  const [query, setQuery] = useState<Query>({ status: "", search: "", page: 1 });
  const [draft, setDraft] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [asked, setAsked] = useState<RsvpRow | null>(null);
  const [cancelledId, setCancelledId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  // Each opening of the Add RSVP dialog is a new one; 0 means it was never opened.
  const [addSession, setAddSession] = useState(0);
  const [adding, setAdding] = useState(false);
  // The row whose Actions button gets focus once the report is back, if it is still listed.
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const focusSawLoading = useRef(false);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const gens = useRef({ load: 0, write: 0, export: 0 });
  const mounted = useRef(false);
  const startedKey = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    headingRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  function guard(kind: "load" | "write" | "export"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  const filters = { status: query.status, search: query.search };
  const loadKey = JSON.stringify([query.status, query.search, query.page, reloadKey]);

  useEffect(() => {
    // One request for one set of filters, also when React runs this effect twice in development.
    if (startedKey.current === loadKey) {
      return;
    }
    startedKey.current = loadKey;
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await listRsvps(communitySlug, event.id, filters, query.page, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({
          kind: "failed",
          message:
            outcome.kind === "failed" && outcome.status === 404
              ? EVENT_MESSAGES.gone
              : failureText(outcome, TEXT.loadFailed),
          canRetry:
            outcome.kind === "unavailable" || (outcome.status !== 403 && outcome.status !== 404),
        });
        return;
      }
      const data = outcome.data;
      const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
      if (data.rsvps.length === 0 && data.total > 0 && query.page > lastPage) {
        // The page asked for is past the end (RSVPs were deleted): go to the last page.
        setQuery((current) =>
          current.page === query.page ? { ...current, page: lastPage } : current,
        );
        return;
      }
      setLoad({ kind: "ready", data });
    })();
    // `loadKey` holds everything the request is made of.
  }, [loadKey]);

  // The search is sent once typing has stopped, and goes back to the first page.
  useEffect(() => {
    const term = draft.trim();
    if (term === query.search) {
      return;
    }
    const timer = setTimeout(() => {
      setQuery((current) => ({ ...current, search: term, page: 1 }));
    }, SEARCH_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [draft, query.search]);

  // After a delete the report is read again. Focus goes to the row's Actions button if the RSVP
  // is still listed, and to the report's heading if it is not.
  useEffect(() => {
    if (focusRow === null) {
      return;
    }
    if (load.kind === "loading") {
      focusSawLoading.current = true;
      return;
    }
    if (!focusSawLoading.current || asked !== null) {
      return;
    }
    const trigger = actionsButton(focusRow);
    if (trigger?.isConnected) {
      trigger.focus();
    } else {
      headingRef.current?.focus();
    }
    focusSawLoading.current = false;
    setFocusRow(null);
  }, [focusRow, load.kind, asked]);

  // The menu item that opened a cancelled confirmation is gone: focus goes to its row's button.
  useEffect(() => {
    if (cancelledId === null || asked !== null) {
      return;
    }
    (actionsButton(cancelledId) ?? headingRef.current)?.focus();
    setCancelledId(null);
  }, [cancelledId, asked]);

  function reload() {
    setReloadKey((value) => value + 1);
  }

  async function confirmDelete(row: RsvpRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteRsvp(communitySlug, event.id, row.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      const refusal = refused(outcome);
      if (refusal !== null) {
        setAsked(null);
        setProblem(refusal);
        return;
      }
      const missing = outcome.kind === "failed" && outcome.status === 404;
      setDialogError(missing ? TEXT.gone : failureText(outcome, TEXT.deleteFailed));
      if (missing) {
        reload();
      }
      return;
    }
    setAsked(null);
    setProblem(null);
    setMessage("RSVP deleted.");
    focusSawLoading.current = false;
    setFocusRow(row.id);
    reload();
  }

  async function exportCsv() {
    const isCurrent = guard("export");
    setExporting(true);
    setProblem(null);
    setMessage(null);
    const outcome = await exportRsvps(communitySlug, event.id, filters, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setExporting(false);
    if (outcome.kind === "ok") {
      downloadCsv(outcome.data, "rsvps.csv");
      return;
    }
    setProblem(failureText(outcome, TEXT.exportFailed));
  }

  const data = load.kind === "ready" ? load.data : null;
  const shown = data?.event ?? event;
  const stats = data?.stats;
  const filtered = query.status !== "" || query.search !== "";
  const hasNext = data !== null && data.page * data.pageSize < data.total;
  const statsLoading = load.kind === "loading";

  const columns: DataTableColumn<RsvpRow>[] = [
    { key: "name", header: "Name", primary: true, render: nameOf },
    { key: "applied", header: "Date applied", render: (row) => formatEventDate(row.appliedAt) },
    { key: "phone", header: "Phone", render: (row) => row.phone || "None" },
    { key: "email", header: "Email", render: (row) => row.email || "None" },
    {
      key: "status",
      header: "RSVP status",
      render: (row) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <StatusBadge tone={BADGES[row.status]}>{RSVP_STATUS_LABELS[row.status]}</StatusBadge>
          {row.source === "public" ? <StatusBadge tone="neutral">Website</StatusBadge> : null}
          {row.source === "member" ? <StatusBadge tone="neutral">App</StatusBadge> : null}
          {row.source === "app_guest" ? <StatusBadge tone="neutral">App guest</StatusBadge> : null}
        </span>
      ),
    },
    ...(writesOff
      ? []
      : [
          {
            key: "action",
            header: "Action",
            srHeader: true,
            render: (row: RsvpRow) => (
              <span data-rsvp-actions={row.id} className="inline-flex">
                <DropdownMenu
                  triggerLabel={`Actions for ${nameOf(row)}`}
                  trigger={<span aria-hidden="true">&#8943;</span>}
                  items={[
                    {
                      label: "Delete",
                      destructive: true,
                      disabled: busy,
                      onSelect: () => {
                        setDialogError(undefined);
                        setAsked(row);
                      },
                    },
                  ]}
                />
              </span>
            ),
          },
        ]),
  ];

  return (
    <>
      <div>
        <Button type="button" variant="outline" onClick={onBack}>
          Back to Events
        </Button>
      </div>
      <Panel title={shown.title} headingRef={headingRef} headingTabIndex={-1}>
        <p className="m-0 text-sm text-muted-foreground">{formatEventDays(shown) ?? "None"}</p>
      </Panel>
      <div className="flex flex-wrap gap-2">
        {writesOff ? null : (
          <Button
            ref={addRef}
            type="button"
            onClick={() => {
              setMessage(null);
              setProblem(null);
              setAddSession((value) => value + 1);
              setAdding(true);
            }}
          >
            Add RSVP
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          disabled={exporting || data === null || data.total === 0}
          focusableWhenDisabled
          onClick={() => void exportCsv()}
        >
          Export report
        </Button>
        {maySend && !writesOff ? (
          // The event goes in the navigation state, never in the address.
          <Link
            to="/communication/broadcasts"
            state={{ rsvpEvent: { id: event.id, title: shown.title } }}
            // Merged as Button does it, or the base transparent border wins.
            className={cn(buttonVariants({ variant: "outline" }))}
          >
            Send message
          </Link>
        ) : null}
      </div>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {load.kind !== "failed" ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <StatCard label="Total RSVPs" value={stats?.total ?? 0} loading={statsLoading} />
          <StatCard label="Attending" value={stats?.attending ?? 0} loading={statsLoading} />
          <StatCard label="Pending" value={stats?.pending ?? 0} loading={statsLoading} />
          <StatCard label="Maybe" value={stats?.maybe ?? 0} loading={statsLoading} />
          <StatCard label="Declined" value={stats?.declined ?? 0} loading={statsLoading} />
          <StatCard
            label="Seats left"
            value={
              stats === undefined || stats.seatsLeft === null
                ? "Unlimited"
                : Math.max(0, stats.seatsLeft)
            }
            loading={statsLoading}
          />
        </div>
      ) : null}

      {stats !== undefined ? (
        <Panel>
          <DonutChart
            title="RSVP status distribution"
            emptyLabel="No RSVP data"
            items={RSVP_STATUSES.map((status) => ({
              label: RSVP_STATUS_LABELS[status],
              value: stats[status],
              tone: CHART_TONES[status],
            }))}
          />
        </Panel>
      ) : null}

      <Panel
        footer={
          data !== null && data.total > 0 ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <p className="m-0 text-sm text-muted-foreground">
                {`Showing ${number((data.page - 1) * data.pageSize + 1)} to ${number(
                  Math.min(data.page * data.pageSize, data.total),
                )} of ${data.total === 1 ? "1 RSVP" : `${number(data.total)} RSVPs`}`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {data.page > 1 ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setQuery((current) => ({ ...current, page: data.page - 1 }));
                    }}
                  >
                    Previous page
                  </Button>
                ) : null}
                <Pagination
                  cursor={hasNext ? String(data.page + 1) : null}
                  onNext={(next) => {
                    setQuery((current) => ({ ...current, page: Number(next) }));
                  }}
                />
              </div>
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-end gap-4">
          <Field label="Search RSVPs" className="min-w-[200px] flex-1">
            <Input
              type="search"
              placeholder="Search by name, email or phone"
              maxLength={EVENT_SEARCH_MAX}
              value={draft}
              onChange={(change) => {
                setDraft(change.target.value);
              }}
            />
          </Field>
          <Field label="Status">
            <Select
              value={query.status}
              onChange={(change) => {
                setQuery((current) => ({ ...current, status: change.target.value, page: 1 }));
              }}
            >
              <option value="">All</option>
              {RSVP_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {RSVP_STATUS_LABELS[status]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">{TEXT.loading}</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "failed" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{load.message}</Alert>
            {load.canRetry ? (
              <Button type="button" variant="outline" onClick={reload}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : null}
        {data !== null && data.rsvps.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message={filtered ? "No RSVPs match these filters" : "No RSVPs yet"} />
            {filtered ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDraft("");
                  setQuery({ status: "", search: "", page: 1 });
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}
        {data !== null && data.rsvps.length > 0 ? (
          <DataTable
            aria-label="RSVPs"
            rows={[...data.rsvps]}
            rowKey={(row) => row.id}
            columns={columns}
          />
        ) : null}
      </Panel>

      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCancelledId(asked?.id ?? null);
            setAsked(null);
          }
        }}
        title="Delete RSVP?"
        description="Delete this RSVP? This action cannot be undone."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked !== null) {
            void confirmDelete(asked);
          }
        }}
      />

      {addSession > 0 ? (
        <AddRsvpDialog
          key={addSession}
          open={adding}
          communitySlug={communitySlug}
          eventId={event.id}
          returnFocusTo={addRef}
          onClose={() => {
            setAdding(false);
          }}
          onAdded={() => {
            setAdding(false);
            setMessage("RSVP added.");
            reload();
          }}
        />
      ) : null}
    </>
  );
}
