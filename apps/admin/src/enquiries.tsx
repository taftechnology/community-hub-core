import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DateRangeFilter,
  DropdownMenu,
  type DropdownMenuEntry,
  EmptyState,
  Field,
  FilterBar,
  Pagination,
  Panel,
  Select,
  Skeleton,
  StatCard,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import {
  deleteEnquiry,
  type EnquiriesList,
  type EnquiriesSummary,
  type EnquiryFilters,
  ENQUIRY_EXPORT_LIMIT,
  ENQUIRY_MESSAGES,
  type EnquiryRow,
  exportEnquiries,
  failureText,
  type IsCurrent,
  listEnquiries,
  NO_FILTERS,
  summariseEnquiries,
} from "./enquiries-api";
import { EnquiryView } from "./enquiry-view";
import { downloadCsv, formatInstant } from "./events-api";
import { listForms } from "./forms-api";
import { type OpenRequest, useOpenRequest } from "./open-request";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { ZoneNote } from "./zone-note";
import { useWritesOff } from "./writes-off";

// Enquiries: the inbox. The search text, the form, the date range and the page live in state and
// nowhere else: nothing the person types, and no enquiry id, is ever written to the address, the
// page title or a message. Filters, counts and pages are the service's, over every row.
//
// Every request this screen starts takes a generation number (one counter each for the list, the
// counts, the form choices, the export and the deletes). The API calls ask whether their generation
// is still the current one after the request and again after the body is read, and a response from
// an older one is dropped whole. Changing community drops them all at once.

const TEXT = {
  title: "Enquiries",
  loadFailed: "Enquiries could not be loaded",
  exportFailed: "The file could not be exported. Try again.",
  deleteFailed: "The enquiry could not be deleted. Try again.",
  empty: "No enquiries yet.",
  emptyHelp: "Enquiries sent through your forms appear here.",
  noMatch: "No enquiries match these filters",
  childNote: "Child submissions are never exported.",
  deletedAfter:
    "Enquiries are deleted 24 months after they arrive. Export them if you need to keep them longer.",
} as const;

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: EnquiriesList };

type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly id: string; readonly print: boolean };

// What the filters are, the text typed into the search box, and the page. It belongs to one
// community: another community starts again, with nothing typed.
interface QueryState {
  readonly key: string;
  readonly draft: string;
  readonly filters: EnquiryFilters;
  /** The cursor of each page before this one, and the cursor of this page. */
  readonly previous: readonly (string | null)[];
  readonly cursor: string | null;
}

function number(value: number): string {
  return value.toLocaleString("en-AU");
}

function exportMessage(leftOut: number, truncated: boolean): string {
  const parts = ["The file was downloaded."];
  if (leftOut > 0) {
    parts.push(
      `${number(leftOut)} child ${leftOut === 1 ? "submission was" : "submissions were"} left out.`,
    );
  }
  if (truncated) {
    parts.push(`It holds only the first ${number(ENQUIRY_EXPORT_LIMIT)} enquiries.`);
  }
  return parts.join(" ");
}

/** The Actions button of a row, when the row is on the screen. */
function actionsButton(id: string): HTMLButtonElement | null | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-enquiry-actions]"))
    .find((element) => element.dataset.enquiryActions === id)
    ?.querySelector("button");
}

export function EnquiriesPage() {
  const { access, loaded: accessLoaded } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const entitled = access.entitlements["module.forms"] === true;
  const permitted = access.permissions["enquiries.view"] === true;
  const canExport = access.permissions["enquiries.export"] === true;
  // Only a person who manages forms may list them; anyone else chooses among the forms seen.
  const canListForms = access.permissions["forms.manage"] === true;
  const canUse = permitted && entitled && slug !== "";

  const communityKey = `${slug}|${String(version)}`;
  const fresh: QueryState = {
    key: communityKey,
    draft: "",
    filters: NO_FILTERS,
    previous: [],
    cursor: null,
  };
  const [queryState, setQueryState] = useState<QueryState>(fresh);
  const query = queryState.key === communityKey ? queryState : fresh;

  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [reloadKey, setReloadKey] = useState(0);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [summary, setSummary] = useState<EnquiriesSummary | null>(null);
  const [formChoices, setFormChoices] = useState<readonly { id: string; title: string }[]>([]);
  const [seenForms, setSeenForms] = useState<ReadonlyMap<string, string>>(new Map());
  const [asked, setAsked] = useState<EnquiryRow | null>(null);
  const [cancelledId, setCancelledId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { writesOff, refused } = useWritesOff();
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const gens = useRef({ load: 0, summary: 0, forms: 0, export: 0, write: 0 });
  const mounted = useRef(false);
  const startedKey = useRef<string | null>(null);
  const lastCommunity = useRef(communityKey);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A different community (or the same one chosen again) drops every request still open and starts
  // the screen again. It runs before the loads below, so the new community's request is the newest.
  useEffect(() => {
    if (lastCommunity.current === communityKey) {
      return;
    }
    lastCommunity.current = communityKey;
    const generations = gens.current;
    generations.load += 1;
    generations.summary += 1;
    generations.forms += 1;
    generations.export += 1;
    generations.write += 1;
    setMode({ kind: "list" });
    setLoad({ kind: "loading" });
    setSummary(null);
    setFormChoices([]);
    setSeenForms(new Map());
    setAsked(null);
    setCancelledId(null);
    setBusy(false);
    setExporting(false);
    setMessage(null);
    setProblem(null);
    setDialogError(undefined);
    setReloadKey(0);
  }, [communityKey]);

  // A request from the Dashboard (navigation state) opens one enquiry, once the community and its
  // permissions are in and after the reset above. EnquiryView reads the detail, as a click on the
  // row does. A create request is not for this screen and is only cleared.
  useOpenRequest({
    ready: slug !== "" && accessLoaded !== false,
    communityKey: slug === "" ? "" : communityKey,
    act: (request: OpenRequest) => {
      if (!canUse || request.kind !== "open") {
        return;
      }
      setMessage(null);
      setProblem(null);
      setMode({ kind: "detail", id: request.id, print: false });
    },
  });

  function guard(kind: keyof typeof gens.current): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  const listing = canUse && mode.kind === "list";
  const loadKey = JSON.stringify([communityKey, query.filters, query.cursor, reloadKey]);

  useEffect(() => {
    if (!listing) {
      startedKey.current = null;
      return;
    }
    // One request for one set of filters, also when React runs this effect twice in development.
    if (startedKey.current === loadKey) {
      return;
    }
    startedKey.current = loadKey;
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await listEnquiries(slug, query.filters, query.cursor, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "unavailable") {
        setLoad({ kind: "offline" });
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({ kind: "error" });
        return;
      }
      setSeenForms((seen) => {
        const next = new Map(seen);
        for (const row of outcome.data.rows) {
          next.set(row.formId, row.formTitle);
        }
        return next;
      });
      setLoad({ kind: "ready", data: outcome.data });
    })();
    // `loadKey` holds everything the request is made of.
  }, [listing, slug, loadKey]);

  const summaryKey = JSON.stringify([communityKey, reloadKey]);
  useEffect(() => {
    if (!listing) {
      return;
    }
    const isCurrent = guard("summary");
    void (async () => {
      const outcome = await summariseEnquiries(slug, isCurrent);
      if (outcome.kind === "ok") {
        setSummary(outcome.data);
      }
    })();
  }, [listing, slug, summaryKey]);

  useEffect(() => {
    if (!canUse || !canListForms) {
      return;
    }
    const isCurrent = guard("forms");
    void (async () => {
      const outcome = await listForms(slug, { search: "", status: "" }, isCurrent, {
        includeSystem: true,
      });
      if (outcome.kind === "ok") {
        setFormChoices(outcome.data.forms.map((form) => ({ id: form.id, title: form.title })));
      }
    })();
  }, [canUse, canListForms, slug, communityKey]);

  const reload = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);

  useEffect(() => {
    if (cancelledId === null || asked !== null) {
      return;
    }
    actionsButton(cancelledId)?.focus();
    setCancelledId(null);
  }, [cancelledId, asked]);

  function changeQuery(patch: Partial<Omit<QueryState, "key">>) {
    setQueryState({ ...query, ...patch, key: communityKey });
  }

  function changeFilters(patch: Partial<EnquiryFilters>) {
    // A new filter starts again at the first page.
    changeQuery({ filters: { ...query.filters, ...patch }, previous: [], cursor: null });
  }

  if (!permitted) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>You do not have access to this page.</p>
      </div>
    );
  }
  if (!entitled) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <Alert variant="warning">
          Enquiries are not included in your plan. Upgrade your plan to read enquiries.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its enquiries.</p>
      </div>
    );
  }
  const communitySlug = slug;

  if (mode.kind === "detail") {
    return (
      <EnquiryView
        key={mode.id}
        submissionId={mode.id}
        printOnOpen={mode.print}
        onBack={() => {
          setMode({ kind: "list" });
          reload();
        }}
        onDeleted={() => {
          setMode({ kind: "list" });
          setMessage("Enquiry deleted.");
          reload();
        }}
      />
    );
  }

  async function confirmDelete(row: EnquiryRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteEnquiry(communitySlug, row.id, isCurrent);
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
      setDialogError(failureText(outcome, TEXT.deleteFailed));
      return;
    }
    setAsked(null);
    setProblem(null);
    setMessage("Enquiry deleted.");
    reload();
  }

  async function exportFile() {
    const isCurrent = guard("export");
    setExporting(true);
    setProblem(null);
    setMessage(null);
    const outcome = await exportEnquiries(communitySlug, query.filters, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setExporting(false);
    if (outcome.kind !== "ok") {
      setProblem(failureText(outcome, TEXT.exportFailed));
      return;
    }
    downloadCsv(outcome.data.csv, "enquiries.csv");
    setMessage(exportMessage(outcome.data.leftOut, outcome.data.truncated));
  }

  function ask(row: EnquiryRow) {
    setDialogError(undefined);
    setAsked(row);
  }

  function open(row: EnquiryRow, print: boolean) {
    setMessage(null);
    setProblem(null);
    setMode({ kind: "detail", id: row.id, print });
  }

  const data = load.kind === "ready" ? load.data : null;
  const rows: readonly EnquiryRow[] = data === null ? [] : data.rows;
  const filters = query.filters;
  const filtered =
    filters.formId !== "" || filters.from !== "" || filters.to !== "" || filters.search !== "";
  const noEnquiries = data !== null && data.total === 0 && !filtered;

  const choices =
    canListForms && formChoices.length > 0
      ? formChoices
      : Array.from(seenForms, ([id, title]) => ({ id, title }));

  function onSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = query.draft.trim();
    changeQuery({
      draft: text,
      filters: { ...query.filters, search: text },
      previous: [],
      cursor: null,
    });
  }

  function clearFilters() {
    changeQuery({ draft: "", filters: NO_FILTERS, previous: [], cursor: null });
  }

  function menuFor(row: EnquiryRow): DropdownMenuEntry[] {
    const entries: DropdownMenuEntry[] = [{ label: "View", onSelect: () => open(row, false) }];
    if (!row.isMinor) {
      entries.push({ label: "Print", onSelect: () => open(row, true) });
    }
    if (!writesOff) {
      entries.push({
        label: "Delete",
        destructive: true,
        disabled: busy,
        onSelect: () => ask(row),
      });
    }
    return entries;
  }

  const columns: DataTableColumn<EnquiryRow>[] = [
    {
      key: "reference",
      header: "Reference",
      primary: true,
      render: (row) => (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-primary-ink underline"
          onClick={() => {
            open(row, false);
          }}
        >
          {row.reference}
        </button>
      ),
    },
    { key: "form", header: "Form", render: (row) => row.formTitle },
    { key: "submitted", header: "Submitted", render: (row) => formatInstant(row.submittedAt) },
    {
      key: "name",
      header: "Name",
      render: (row) => (row.isMinor ? "Child's submission" : (row.name ?? "Not given")),
    },
    {
      key: "email",
      header: "Email",
      render: (row) => (row.isMinor ? "Withheld" : (row.email ?? "Not given")),
    },
    {
      key: "phone",
      header: "Phone",
      render: (row) => (row.isMinor ? "Withheld" : (row.phone ?? "Not given")),
    },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <span data-enquiry-actions={row.id} className="inline-flex">
          <DropdownMenu
            triggerLabel={`Actions for ${row.reference}`}
            trigger={<span aria-hidden="true">&#8943;</span>}
            items={menuFor(row)}
          />
        </span>
      ),
    },
  ];

  const statsLoading = summary === null;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TEXT.title}</ScreenTitle>
      <ZoneNote zone={data?.timeZone ?? null} />
      <p className="m-0 text-sm text-muted-foreground">{TEXT.deletedAfter}</p>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      <div className="grid grid-cols-3 gap-4">
        <StatCard label="Total" value={summary?.total ?? 0} loading={statsLoading} />
        <StatCard label="This week" value={summary?.thisWeek ?? 0} loading={statsLoading} />
        <StatCard label="Today" value={summary?.today ?? 0} loading={statsLoading} />
      </div>

      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          <FilterBar
            label="Search enquiries"
            value={query.draft}
            onValueChange={(value) => {
              changeQuery({ draft: value });
            }}
            onSubmit={onSearchSubmit}
            className="min-w-[200px] flex-1"
          />
          <Field label="Form">
            <Select
              value={filters.formId}
              onChange={(event) => {
                changeFilters({ formId: event.target.value });
              }}
            >
              <option value="">All forms</option>
              {choices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.title}
                </option>
              ))}
            </Select>
          </Field>
          <DateRangeFilter
            label="Submitted"
            value={{ from: filters.from, to: filters.to }}
            onApply={(range) => {
              changeFilters({ from: range.from, to: range.to });
            }}
          />
          {canExport ? (
            <div className="grid gap-1">
              <Button
                type="button"
                variant="outline"
                disabled={exporting || data === null || data.total === 0}
                onClick={() => void exportFile()}
              >
                Export
              </Button>
              <span className="text-xs text-muted-foreground">{TEXT.childNote}</span>
            </div>
          ) : null}
        </div>

        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading enquiries</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" || load.kind === "offline" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">
              {load.kind === "offline" ? ENQUIRY_MESSAGES.offline : TEXT.loadFailed}
            </Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {noEnquiries ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message={TEXT.empty} />
            <p className="m-0 text-sm text-muted-foreground">{TEXT.emptyHelp}</p>
          </div>
        ) : null}
        {data !== null && !noEnquiries && rows.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message={TEXT.noMatch} />
            {filtered ? (
              <Button type="button" variant="outline" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}
        {rows.length > 0 && data !== null ? (
          <>
            <p role="status" className="m-0 text-sm text-muted-foreground">
              {`Showing ${number(rows.length)} of ${number(data.total)} enquiries`}
            </p>
            <DataTable
              aria-label="Enquiries"
              rows={[...rows]}
              rowKey={(row) => row.id}
              columns={columns}
            />
            <div className="flex flex-wrap items-center gap-2">
              {query.previous.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    const earlier = query.previous[query.previous.length - 1] ?? null;
                    changeQuery({ previous: query.previous.slice(0, -1), cursor: earlier });
                  }}
                >
                  Previous page
                </Button>
              ) : null}
              <Pagination
                cursor={data.nextCursor}
                onNext={(next) => {
                  changeQuery({ previous: [...query.previous, query.cursor], cursor: next });
                }}
              />
            </div>
          </>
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
        title="Delete enquiry?"
        description="Delete this enquiry? This cannot be undone."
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
    </div>
  );
}
