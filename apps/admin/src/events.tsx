import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DropdownMenu,
  type DropdownMenuEntry,
  EmptyState,
  Field,
  Input,
  Pagination,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  Tabs,
} from "@community-hub/ui";
import { isSupportSession } from "./support-session.js";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { useDeletedChoice } from "./deleted-choice";
import { DeletedList } from "./deleted-list";
import { EventForm } from "./event-form";
import { RsvpReport } from "./event-rsvps";
import { deleteWording, EventPage } from "./event-view";
import {
  deleteEvent,
  downloadCsv,
  duplicateEvent,
  EVENT_MESSAGES,
  EVENT_STATUSES,
  type EventDetail,
  eventBadge,
  eventPlace,
  type EventRow,
  type EventsList,
  exportEvents,
  type Failure,
  failureText,
  formatEventDays,
  formatEventTimes,
  type IsCurrent,
  listEvents,
  type Outcome,
  STATUS_LABELS,
  unpublishEvent,
  viewEvent,
  browserTimeZone,
} from "./events-api";
import { type OpenRequest, useOpenRequest } from "./open-request";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { ZoneNote } from "./zone-note";
import { useWritesOff } from "./writes-off";

// Engagement -> Events: the list. Which screen is showing, and which event it is about, lives in
// state and nowhere else: no event id is ever written to the address.
//
// Every request this screen starts takes a generation number (one counter for each kind of
// request: the list, a write, the export, opening an event). The API calls ask whether their
// generation is still the current one after the request and again after the body is read, and a
// response from an older one is dropped whole. Changing community drops every kind at once.

const TEXT = {
  title: "Events",
  ...EVENT_MESSAGES,
  tooMany: "Too many events to export at once. Narrow the filters.",
  loadFailed: "Events could not be loaded",
  exportFailed: "The events could not be exported. Try again.",
  openFailed: "The event could not be opened. Try again.",
  duplicateFailed: "The event could not be duplicated. Try again.",
  deleteFailed: "The event could not be deleted. Try again.",
  draftFailed: "The event could not be moved to drafts. Try again.",
} as const;

const TABS = [
  { value: "", label: "All events" },
  { value: "upcoming", label: "Upcoming" },
  { value: "ongoing", label: "Ongoing" },
  { value: "completed", label: "Completed" },
];
// The tab list needs a value for every tab; "All events" sends no lifecycle.
const ALL = "all";

type Mode =
  | { readonly kind: "list" }
  // `event` is what is already in hand; null is read with `get` (after a save), counting no view.
  | {
      readonly kind: "event";
      readonly id: string;
      readonly event: EventDetail | null;
      readonly message?: string;
    }
  | { readonly kind: "report"; readonly event: EventRow }
  // `fromPage`: saving returns to the event's page rather than the list.
  | { readonly kind: "form"; readonly editingId: string | null; readonly fromPage?: boolean };

// Which screen is showing belongs to one community: a mode held for another community is the list.
interface ModeState {
  readonly key: string;
  readonly mode: Mode;
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: EventsList };

// Where focus goes once the list is back: the Actions button of the row that was acted on (found
// again by its id), or the screen title when that row is gone.
type FocusAfter = { readonly kind: "row"; readonly id: string } | { readonly kind: "heading" };

type Asked = { readonly kind: "duplicate" | "delete"; readonly row: EventRow };

/** The Actions button of an event's row, when the row is on the screen. */
function actionsButton(id: string): HTMLButtonElement | null | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-event-actions]"))
    .find((element) => element.dataset.eventActions === id)
    ?.querySelector("button");
}

// The filters the server applies, the page, and the text typed into the search box. It belongs to
// one community: another community starts from the top again, with nothing typed.
interface QueryState {
  readonly key: string;
  readonly draft: string;
  readonly search: string;
  readonly category: string;
  readonly status: string;
  readonly lifecycle: string;
  readonly page: number;
}

// The event changed, or went, or is no longer the caller's to change: what the screen shows is
// out of date, so it asks again.
function outOfDate(outcome: Failure): boolean {
  return (
    outcome.kind === "failed" &&
    (outcome.status === 409 || outcome.status === 403 || outcome.status === 404)
  );
}

function number(value: number): string {
  return value.toLocaleString("en-AU");
}

function plural(count: number): string {
  return count === 1 ? "1 event" : `${number(count)} events`;
}

export function EventsPage() {
  const { access, loaded: accessLoaded } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const { writesOff, refused } = useWritesOff();
  const entitled = access.entitlements["module.engagement"];
  const permitted = access.permissions["events.manage"] === true;
  // The RSVP report shows contact details: it needs people.view and the people directory as well.
  // A control that would only be refused is not shown.
  const canSeeRsvps =
    permitted && access.permissions["people.view"] && access.entitlements["people.directory"];
  const canUse = permitted && entitled && slug !== "";

  const communityKey = `${slug}|${String(version)}`;
  const fresh: QueryState = {
    key: communityKey,
    draft: "",
    search: "",
    category: "",
    status: "",
    lifecycle: "",
    page: 1,
  };
  const [queryState, setQueryState] = useState<QueryState>(fresh);
  const query = queryState.key === communityKey ? queryState : fresh;
  const [deletedChosen, setDeletedChosen] = useDeletedChoice(communityKey);
  const mayDelete = permitted && !isSupportSession();
  const showDeleted = deletedChosen && mayDelete;

  const [reloadKey, setReloadKey] = useState(0);
  const [modeState, setModeState] = useState<ModeState>({
    key: communityKey,
    mode: { kind: "list" },
  });
  // A screen held for another community is the list, in the very render that sees the change, so
  // a form or a page for an event of the old community is never mounted in the new one.
  const mode: Mode = modeState.key === communityKey ? modeState.mode : { kind: "list" };
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [focusAfter, setFocusAfter] = useState<FocusAfter | null>(null);
  // The list that was on screen when a write finished is not the list that comes back: focus waits
  // until the new request has started (loading) and then finished.
  const focusSawLoading = useRef(false);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [asked, setAsked] = useState<Asked | null>(null);
  // The dialog keeps its words while it closes.
  const lastAsked = useRef<Asked | null>(null);
  // The row whose confirmation was cancelled: the menu item that opened it is gone, so focus is
  // sent back to the row's Actions button.
  const [cancelledId, setCancelledId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const gens = useRef({ load: 0, write: 0, export: 0, view: 0 });
  const mounted = useRef(false);
  const startedKey = useRef<string | null>(null);
  const lastCommunity = useRef(communityKey);

  function setMode(next: Mode) {
    // Another screen was chosen: an event still being opened must not replace it.
    gens.current.view += 1;
    setModeState({ key: communityKey, mode: next });
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A different community (or the same one chosen again) drops every request still open and starts
  // the screen again. It runs before the load below, so the new community's request is the newest.
  useEffect(() => {
    if (lastCommunity.current === communityKey) {
      return;
    }
    lastCommunity.current = communityKey;
    const generations = gens.current;
    generations.load += 1;
    generations.write += 1;
    generations.export += 1;
    generations.view += 1;
    setModeState({ key: communityKey, mode: { kind: "list" } });
    setLoad({ kind: "loading" });
    setAsked(null);
    setCancelledId(null);
    setBusy(false);
    setExporting(false);
    setMessage(null);
    setProblem(null);
    setDialogError(undefined);
    setReloadKey(0);
    setFocusAfter(null);
    focusSawLoading.current = false;
  }, [communityKey]);

  function guard(kind: "load" | "write" | "export" | "view"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  const loadKey = JSON.stringify([
    communityKey,
    query.search,
    query.category,
    query.status,
    query.lifecycle,
    query.page,
    reloadKey,
  ]);
  const filters = {
    search: query.search,
    category: query.category,
    status: query.status,
    lifecycle: query.lifecycle,
  };

  useEffect(() => {
    if (!canUse) {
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
      const outcome = await listEvents(slug, filters, query.page, isCurrent);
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
      const data = outcome.data;
      const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
      if (data.events.length === 0 && data.total > 0 && query.page > lastPage) {
        // The page asked for is past the end (events were deleted): go to the last page.
        setQueryState((current) =>
          current.key === communityKey && current.page === query.page
            ? { ...current, page: lastPage }
            : current,
        );
        return;
      }
      setLoad({ kind: "ready", data });
    })();
    // `loadKey` holds everything the request is made of.
  }, [canUse, slug, loadKey]);

  const reload = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);

  // After a row action the list reloads and the control that was used is gone. Focus returns to
  // the Actions button of the same event if it is still listed, and to the title if it is not
  // (deleted, or no longer in this filter or page).
  useEffect(() => {
    if (focusAfter === null) {
      return;
    }
    if (load.kind === "loading") {
      focusSawLoading.current = true;
      return;
    }
    if (!focusSawLoading.current) {
      return;
    }
    if (load.kind !== "ready") {
      focusSawLoading.current = false;
      setFocusAfter(null);
      return;
    }
    if (asked !== null || mode.kind !== "list") {
      return;
    }
    const trigger = focusAfter.kind === "row" ? actionsButton(focusAfter.id) : null;
    if (trigger?.isConnected) {
      trigger.focus();
    } else {
      titleRef.current?.focus();
    }
    focusSawLoading.current = false;
    setFocusAfter(null);
  }, [focusAfter, load.kind, asked, mode.kind]);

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

  function focusWhenBack(target: FocusAfter) {
    focusSawLoading.current = false;
    setFocusAfter(target);
  }

  /** Back to the list, which is read again. */
  function leaveMode(focus: FocusAfter) {
    setMode({ kind: "list" });
    focusWhenBack(focus);
    reload();
  }

  // A request from the Dashboard (navigation state) opens an event or starts a new one, once the
  // community and its permissions are in and after the resets above.
  useOpenRequest({
    ready: slug !== "" && accessLoaded !== false,
    communityKey: slug === "" ? "" : communityKey,
    act: (request: OpenRequest) => {
      if (!canUse) {
        return;
      }
      if (request.kind === "open") {
        void openView(request.id);
        return;
      }
      create();
    },
  });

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
          Events is not included in your plan. Upgrade your plan to manage events.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its events.</p>
      </div>
    );
  }
  const communitySlug = slug;

  // A write from the row menu: one request, then the list again. Anything that comes back after a
  // newer write or a community change is dropped by the generation inside the API call.
  async function mutate<T>(
    rowId: string,
    action: (isCurrent: IsCurrent) => Promise<Outcome<T>>,
    success: string,
    fallback: string,
  ): Promise<void> {
    const isCurrent = guard("write");
    setBusy(true);
    setProblem(null);
    setMessage(null);
    const outcome = await action(isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setMessage(success);
      focusWhenBack({ kind: "row", id: rowId });
      reload();
      return;
    }
    setProblem(refused(outcome) ?? failureText(outcome, fallback));
    if (outOfDate(outcome)) {
      // The reload takes the row away for a moment: focus comes back to it.
      focusWhenBack({ kind: "row", id: rowId });
      reload();
    }
  }

  function moveToDrafts(row: EventRow) {
    void mutate(
      row.id,
      (isCurrent) => unpublishEvent(communitySlug, row.id, row.updatedAt, isCurrent),
      "Event moved to drafts.",
      TEXT.draftFailed,
    );
  }

  function ask(next: Asked) {
    lastAsked.current = next;
    setDialogError(undefined);
    setAsked(next);
  }

  async function confirmDuplicate(row: EventRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await duplicateEvent(communitySlug, row.id, isCurrent);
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
      setDialogError(failureText(outcome, TEXT.duplicateFailed));
      return;
    }
    setAsked(null);
    setMessage(null);
    setProblem(null);
    setMode({
      kind: "event",
      id: outcome.data.id,
      event: outcome.data,
      message: "Event duplicated.",
    });
  }

  async function confirmDelete(row: EventRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteEvent(communitySlug, row.id, isCurrent);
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
    setMessage("Event deleted.");
    focusWhenBack({ kind: "heading" });
    reload();
  }

  async function openView(id: string) {
    const isCurrent = guard("view");
    setProblem(null);
    setMessage(null);
    const outcome = await viewEvent(slug, id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind !== "ok") {
      setProblem(failureText(outcome, TEXT.openFailed));
      return;
    }
    setMode({ kind: "event", id: outcome.data.id, event: outcome.data });
  }

  async function exportCsv() {
    const isCurrent = guard("export");
    setExporting(true);
    setProblem(null);
    setMessage(null);
    const outcome = await exportEvents(communitySlug, filters, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setExporting(false);
    if (outcome.kind === "ok") {
      downloadCsv(outcome.data, "events.csv");
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 422 && outcome.error === "too_many_rows") {
      setProblem(TEXT.tooMany);
      return;
    }
    setProblem(failureText(outcome, TEXT.exportFailed));
  }

  function create() {
    setMessage(null);
    setProblem(null);
    setMode({ kind: "form", editingId: null });
  }

  if (mode.kind === "event") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <EventPage
          key={mode.id}
          communitySlug={communitySlug}
          eventId={mode.id}
          initial={mode.event}
          message={mode.message}
          canSeeRsvps={canSeeRsvps}
          timeZone={load.kind === "ready" ? (load.data.timeZone ?? null) : null}
          onBack={() => {
            leaveMode({ kind: "row", id: mode.id });
          }}
          onEdit={() => {
            setMode({ kind: "form", editingId: mode.id, fromPage: true });
          }}
          onReport={(event) => {
            setMode({ kind: "report", event });
          }}
          onDuplicated={(copy) => {
            setMode({ kind: "event", id: copy.id, event: copy, message: "Event duplicated." });
          }}
          onDeleted={() => {
            setProblem(null);
            setMessage("Event deleted.");
            leaveMode({ kind: "heading" });
          }}
        />
      </div>
    );
  }

  if (mode.kind === "report") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>RSVP Report</ScreenTitle>
        <RsvpReport
          key={mode.event.id}
          communitySlug={communitySlug}
          event={mode.event}
          onBack={() => {
            leaveMode({ kind: "row", id: mode.event.id });
          }}
        />
      </div>
    );
  }

  if (mode.kind === "form") {
    const { editingId, fromPage } = mode;
    const returnTo: FocusAfter =
      editingId === null ? { kind: "heading" } : { kind: "row", id: editingId };
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <EventForm
          key={editingId ?? "new"}
          communitySlug={communitySlug}
          editingId={editingId}
          onSaved={(_saved, said) => {
            setProblem(null);
            if (fromPage === true && editingId !== null) {
              setMode({ kind: "event", id: editingId, event: null, message: said });
              return;
            }
            setMessage(said);
            leaveMode(returnTo);
          }}
          onCancel={() => {
            leaveMode(returnTo);
          }}
        />
      </div>
    );
  }

  const data = load.kind === "ready" ? load.data : null;
  const rows: readonly EventRow[] = data === null ? [] : data.events;
  const noEvents = data !== null && data.stats.total === 0;
  const hasNext = data !== null && data.page * data.pageSize < data.total;
  const categories = data?.categories ?? [];
  // A chosen category stays in the list while the next answer is on its way.
  const categoryOptions =
    query.category !== "" && !categories.includes(query.category)
      ? [...categories, query.category]
      : categories;

  // "Deleted" is a choice of the status filter that the event list itself never sees. Leaving it
  // reads the list again, which a restore may have changed.
  function changeStatus(status: string) {
    if (status === "deleted") {
      setDeletedChosen(true);
      setMessage(null);
      setProblem(null);
      return;
    }
    if (showDeleted) {
      setDeletedChosen(false);
      reload();
    }
    changeQuery({ status, page: 1 });
  }

  function onSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    changeQuery({ draft: query.draft.trim(), search: query.draft.trim(), page: 1 });
  }

  function clearFilters() {
    changeQuery({ draft: "", search: "", category: "", status: "", lifecycle: "", page: 1 });
  }

  function menuFor(row: EventRow): DropdownMenuEntry[] {
    const view = { label: "View", onSelect: () => void openView(row.id) };
    if (writesOff) {
      return [view];
    }
    const entries: DropdownMenuEntry[] = [
      view,
      {
        label: "Edit",
        onSelect: () => {
          setMessage(null);
          setProblem(null);
          setMode({ kind: "form", editingId: row.id });
        },
      },
      {
        label: "Duplicate",
        disabled: busy,
        onSelect: () => ask({ kind: "duplicate", row }),
      },
    ];
    if (row.status !== "draft") {
      entries.push({ label: "Move to drafts", disabled: busy, onSelect: () => moveToDrafts(row) });
    }
    entries.push(
      { separator: true },
      {
        label: "Delete",
        destructive: true,
        disabled: busy,
        onSelect: () => ask({ kind: "delete", row }),
      },
    );
    return entries;
  }

  const columns: DataTableColumn<EventRow>[] = [
    {
      key: "title",
      header: "Event title",
      primary: true,
      render: (row) => (
        <div className="grid justify-items-start gap-1">
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline-offset-4 outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring touch:min-h-(--ch-size-touch)"
            onClick={() => void openView(row.id)}
          >
            {row.title}
          </button>
          {row.categories.length > 0 ? (
            <span className="inline-flex flex-wrap gap-1">
              {row.categories.map((category) => (
                <StatusBadge key={category} tone="neutral">
                  {category}
                </StatusBadge>
              ))}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "when",
      header: "Date & time",
      render: (row) => {
        const days = formatEventDays(row);
        const times = formatEventTimes(row);
        return days === null ? (
          "None"
        ) : (
          <div className="grid gap-0.5">
            <span>{days}</span>
            {times === null ? null : <span className="text-muted-foreground">{times}</span>}
          </div>
        );
      },
    },
    { key: "location", header: "Location", render: (row) => eventPlace(row) ?? "None" },
    {
      key: "status",
      header: "Status",
      render: (row) => {
        const badge = eventBadge(row);
        return <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>;
      },
    },
    {
      key: "rsvps",
      header: "RSVPs",
      render: (row) =>
        row.capacity === null
          ? number(row.seatsTaken)
          : `${number(row.seatsTaken)} of ${number(row.capacity)}`,
    },
    { key: "organiser", header: "Organiser", render: (row) => row.organiser },
    ...(canSeeRsvps
      ? [
          {
            key: "report",
            header: "RSVP report",
            render: (row: EventRow) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`RSVP report for ${row.title}`}
                onClick={() => {
                  setMessage(null);
                  setProblem(null);
                  setMode({ kind: "report", event: row });
                }}
              >
                Report
              </Button>
            ),
          },
        ]
      : []),
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <span data-event-actions={row.id} className="inline-flex">
          <DropdownMenu
            triggerLabel={`Actions for ${row.title}`}
            trigger={<span aria-hidden="true">&#8943;</span>}
            items={menuFor(row)}
          />
        </span>
      ),
    },
  ];

  const stats = data?.stats;
  const statsLoading = load.kind === "loading";
  const zone = data?.timeZone ?? browserTimeZone();
  const showStats = !showDeleted && (load.kind === "loading" || load.kind === "ready");
  const shownAsk = asked ?? lastAsked.current;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={titleRef}>{TEXT.title}</ScreenTitle>
      <ZoneNote zone={data?.timeZone ?? null} />

      <div className="flex flex-wrap gap-2">
        {noEvents || writesOff || showDeleted ? null : (
          <Button type="button" onClick={create}>
            Create event
          </Button>
        )}
        {isSupportSession() || showDeleted ? null : (
          <Button
            type="button"
            variant="outline"
            disabled={exporting || data === null || data.total === 0}
            focusableWhenDisabled
            onClick={() => void exportCsv()}
          >
            Export CSV
          </Button>
        )}
      </div>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {showStats ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatCard label="Total" value={stats?.total ?? 0} loading={statsLoading} />
          <StatCard label="Upcoming" value={stats?.upcoming ?? 0} loading={statsLoading} />
          <StatCard label="Draft" value={stats?.draft ?? 0} loading={statsLoading} />
          <StatCard label="Completed" value={stats?.completed ?? 0} loading={statsLoading} />
        </div>
      ) : null}

      <Panel
        footer={
          !showDeleted && data !== null && data.total > 0 ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <p className="m-0 text-sm text-muted-foreground">
                {`Showing ${number((data.page - 1) * data.pageSize + 1)} to ${number(
                  Math.min(data.page * data.pageSize, data.total),
                )} of ${plural(data.total)}`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {data.page > 1 ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      changeQuery({ page: data.page - 1 });
                    }}
                  >
                    Previous page
                  </Button>
                ) : null}
                <Pagination
                  cursor={hasNext ? String(data.page + 1) : null}
                  onNext={(next) => {
                    changeQuery({ page: Number(next) });
                  }}
                />
              </div>
            </div>
          ) : undefined
        }
      >
        {showDeleted ? null : (
          <Tabs
            label="Events by timing"
            items={TABS.map((tab) => ({ value: tab.value || ALL, label: tab.label }))}
            value={query.lifecycle || ALL}
            onValueChange={(value) => {
              changeQuery({ lifecycle: value === ALL ? "" : value, page: 1 });
            }}
          />
        )}
        <div className="flex flex-wrap items-end gap-4">
          {showDeleted ? null : (
            <form
              role="search"
              onSubmit={onSearchSubmit}
              className="flex min-w-[200px] flex-1 flex-wrap items-end gap-2"
            >
              <Field label="Search events" className="min-w-0 flex-1">
                <Input
                  placeholder="Search by title"
                  value={query.draft}
                  onChange={(event) => {
                    changeQuery({ draft: event.target.value });
                  }}
                />
              </Field>
              <Button type="submit">Search</Button>
            </form>
          )}
          <div className="flex flex-wrap items-end gap-2">
            {showDeleted ? null : (
              <Field label="Category">
                <Select
                  value={query.category}
                  onChange={(event) => {
                    changeQuery({ category: event.target.value, page: 1 });
                  }}
                >
                  <option value="">All categories</option>
                  {categoryOptions.map((category) => (
                    <option key={category} value={category}>
                      {category}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label="Status">
              <Select
                value={showDeleted ? "deleted" : query.status}
                onChange={(event) => {
                  changeStatus(event.target.value);
                }}
              >
                <option value="">All status</option>
                {EVENT_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {STATUS_LABELS[status]}
                  </option>
                ))}
                {mayDelete ? <option value="deleted">Deleted</option> : null}
              </Select>
            </Field>
          </div>
        </div>

        {showDeleted ? <DeletedList kind="events" slug={communitySlug} timeZone={zone} /> : null}
        {!showDeleted && load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading events</span>
            <Skeleton />
          </div>
        ) : null}
        {!showDeleted && load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{TEXT.loadFailed}</Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {!showDeleted && load.kind === "offline" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{TEXT.offline}</Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {!showDeleted && noEvents ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No events yet" />
            {writesOff ? null : (
              <Button type="button" onClick={create}>
                Create event
              </Button>
            )}
          </div>
        ) : null}
        {!showDeleted && data !== null && !noEvents && rows.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No events match these filters" />
            <Button type="button" variant="outline" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}
        {!showDeleted && rows.length > 0 ? (
          <DataTable
            aria-label="Events"
            rows={[...rows]}
            rowKey={(row) => row.id}
            columns={columns}
          />
        ) : null}
      </Panel>

      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCancelledId(asked?.row.id ?? null);
            setAsked(null);
          }
        }}
        title={shownAsk?.kind === "delete" ? "Delete event?" : "Duplicate event?"}
        description={
          shownAsk?.kind === "delete"
            ? deleteWording(shownAsk.row.rsvpTotal, zone)
            : "Are you sure you want to duplicate this event?"
        }
        confirmLabel={shownAsk?.kind === "delete" ? "Delete" : "Duplicate"}
        cancelLabel="Cancel"
        tone={shownAsk?.kind === "delete" ? "danger" : "default"}
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked === null) {
            return;
          }
          void (asked.kind === "delete" ? confirmDelete(asked.row) : confirmDuplicate(asked.row));
        }}
      />
    </div>
  );
}
