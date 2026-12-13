import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  Dialog,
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
  type StatusBadgeTone,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import {
  approveNotice,
  deleteNotices,
  duplicateNotice,
  exportNotices,
  type IsCurrent,
  listNotices,
  NOTICE_CATEGORIES,
  NOTICE_REASON_MAX,
  NOTICE_STATUSES,
  type NoticeApproval,
  type NoticeCategory,
  type NoticeDetail,
  type NoticePriority,
  type NoticeRow,
  type NoticesList,
  type NoticeStatus,
  type Outcome,
  pinNotice,
  rejectNotice,
  unpinNotice,
  viewNotice,
} from "./notices-api";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";

// Engagement -> Notice Board: the list. Which screen is showing, and which notice it is about,
// lives in state and nowhere else: no notice id is ever written to the address.
//
// Every request this screen starts takes a generation number (one counter for each kind of
// request: the list, a write, the export, opening a notice). The API calls ask whether their
// generation is still the current one after the request and again after the body is read, and a
// response from an older one is dropped whole. Changing community drops every kind at once.

const TEXT = {
  title: "Notice Board",
  subtitle: "Manage community notices and announcements",
  offline: "You seem to be offline. Check your connection and try again.",
  stale: "This notice was changed by someone else. Reload to see the latest.",
  forbidden: "You do not have permission to do that.",
  gone: "This notice no longer exists.",
  tooMany: "Too many notices to export at once. Narrow the filters.",
  loadFailed: "Notices could not be loaded",
  exportFailed: "The notices could not be exported. Try again.",
  openFailed: "The notice could not be opened. Try again.",
  deleteFailed: "The notices could not be deleted. Try again.",
} as const;

const CATEGORY_LABELS: Readonly<Record<NoticeCategory, string>> = {
  announcement: "Announcement",
  ministry: "Ministry",
  facility: "Facility",
  event: "Event",
  general: "General",
  emergency: "Emergency",
};

const PRIORITY_LABELS: Readonly<Record<NoticePriority, string>> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

const STATUS_LABELS: Readonly<Record<NoticeStatus, string>> = {
  pending: "Pending",
  rejected: "Rejected",
  scheduled: "Scheduled",
  live: "Live",
  expired: "Expired",
  inactive: "Inactive",
};

const APPROVAL_LABELS: Readonly<Record<NoticeApproval, string>> = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
};

const STATUS_TONES: Readonly<Record<NoticeStatus, StatusBadgeTone>> = {
  pending: "warning",
  rejected: "danger",
  scheduled: "neutral",
  live: "success",
  expired: "neutral",
  inactive: "neutral",
};

const APPROVAL_TONES: Readonly<Record<NoticeApproval, StatusBadgeTone>> = {
  pending: "warning",
  approved: "success",
  rejected: "danger",
};

const PRIORITY_TONES: Readonly<Record<NoticePriority, StatusBadgeTone>> = {
  high: "danger",
  medium: "warning",
  low: "neutral",
};

const DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "2026-01-05" reads "5 Jan 2026". The date has no time zone, so it is read as UTC and shown as UTC. */
export function formatNoticeDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return value;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

function codePoints(value: string): number {
  let length = 0;
  for (const _ of value) {
    void _;
    length += 1;
  }
  return length;
}

type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "view"; readonly notice: NoticeDetail }
  | { readonly kind: "form"; readonly editingId: string | null };

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: NoticesList };

type PendingDelete =
  { readonly kind: "one"; readonly row: NoticeRow } | { readonly kind: "selected" };

// The filters the server applies, the page, and the text typed into the search box. It belongs to
// one community: another community starts from the top again, with nothing typed.
interface QueryState {
  readonly key: string;
  readonly draft: string;
  readonly search: string;
  readonly category: string;
  readonly status: string;
  readonly page: number;
}

type Failure = Extract<Outcome<unknown>, { kind: "failed" | "unavailable" }>;

function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return TEXT.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return TEXT.stale;
  }
  if (outcome.status === 403) {
    return TEXT.forbidden;
  }
  if (outcome.status === 404) {
    return TEXT.gone;
  }
  return fallback;
}

// The notice changed, or went, or is no longer the caller's to change: what the screen shows is
// out of date, so it asks again.
function outOfDate(outcome: Failure): boolean {
  return (
    outcome.kind === "failed" &&
    (outcome.status === 409 || outcome.status === 403 || outcome.status === 404)
  );
}

function downloadCsv(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "notices.csv";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function plural(count: number): string {
  return count === 1 ? "1 notice" : `${String(count)} notices`;
}

export function NoticesPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const entitled = access.entitlements["module.engagement"];
  const canManage = access.permissions["notices.manage"] === true;
  const canApprove = access.permissions["notices.approve"] === true;
  const permitted = canManage || canApprove;
  const canUse = permitted && entitled && slug !== "";

  const communityKey = `${slug}|${String(version)}`;
  const fresh: QueryState = {
    key: communityKey,
    draft: "",
    search: "",
    category: "",
    status: "",
    page: 1,
  };
  const [queryState, setQueryState] = useState<QueryState>(fresh);
  const query = queryState.key === communityKey ? queryState : fresh;

  const [reloadKey, setReloadKey] = useState(0);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [rejecting, setRejecting] = useState<NoticeRow | null>(null);
  const lastRejecting = useRef<NoticeRow | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const gens = useRef({ load: 0, write: 0, export: 0, view: 0 });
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
    setMode({ kind: "list" });
    setLoad({ kind: "loading" });
    setSelected(new Set());
    setPendingDelete(null);
    setRejecting(null);
    setReason("");
    setBusy(false);
    setExporting(false);
    setMessage(null);
    setProblem(null);
    setDialogError(undefined);
    setReloadKey(0);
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
    query.page,
    reloadKey,
  ]);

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
      const outcome = await listNotices(
        slug,
        { search: query.search, category: query.category, status: query.status },
        query.page,
        isCurrent,
      );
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
      if (data.notices.length === 0 && data.total > 0 && query.page > lastPage) {
        // The page asked for is past the end (rows were deleted): go to the last page.
        setQueryState((current) =>
          current.key === communityKey && current.page === query.page
            ? { ...current, page: lastPage }
            : current,
        );
        return;
      }
      setLoad({ kind: "ready", data });
      setSelected(new Set());
    })();
  }, [canUse, slug, communityKey, loadKey, query.search, query.category, query.status, query.page]);

  const reload = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);

  function changeQuery(patch: Partial<Omit<QueryState, "key">>) {
    setQueryState({ ...query, ...patch, key: communityKey });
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
          Notice Board is not included in your plan. Upgrade your plan to publish notices.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its notices.</p>
      </div>
    );
  }
  const communitySlug = slug;

  // A write: one request, then the list again. Anything that comes back after a newer write or a
  // community change is dropped by the generation inside the API call.
  async function mutate<T>(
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
      reload();
      return;
    }
    setProblem(failureText(outcome, fallback));
    if (outOfDate(outcome)) {
      reload();
    }
  }

  function approve(row: NoticeRow) {
    void mutate(
      (isCurrent) => approveNotice(communitySlug, row.id, row.updatedAt, isCurrent),
      "Notice approved",
      "The notice could not be approved. Try again.",
    );
  }

  function pin(row: NoticeRow) {
    void mutate(
      (isCurrent) =>
        row.pinned
          ? unpinNotice(communitySlug, row.id, isCurrent)
          : pinNotice(communitySlug, row.id, isCurrent),
      row.pinned ? "Notice unpinned" : "Notice pinned",
      row.pinned
        ? "The notice could not be unpinned. Try again."
        : "The notice could not be pinned. Try again.",
    );
  }

  function duplicate(row: NoticeRow) {
    void mutate(
      (isCurrent) => duplicateNotice(communitySlug, row.id, isCurrent),
      "Notice duplicated",
      "The notice could not be duplicated. Try again.",
    );
  }

  async function confirmReject() {
    if (rejecting === null) {
      return;
    }
    const row = rejecting;
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await rejectNotice(communitySlug, row.id, row.updatedAt, reason, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setRejecting(null);
      setMessage("Notice rejected");
      reload();
      return;
    }
    if (outOfDate(outcome)) {
      setRejecting(null);
      setProblem(failureText(outcome, TEXT.stale));
      reload();
      return;
    }
    setDialogError(failureText(outcome, "The notice could not be rejected. Try again."));
  }

  async function confirmDelete() {
    if (pendingDelete === null) {
      return;
    }
    const ids =
      pendingDelete.kind === "one"
        ? [pendingDelete.row.id]
        : rows.filter((row) => selected.has(row.id)).map((row) => row.id);
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteNotices(communitySlug, ids, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      setDialogError(failureText(outcome, TEXT.deleteFailed));
      return;
    }
    setPendingDelete(null);
    setMessage(
      outcome.data.deleted === 1 ? "Notice deleted" : `${plural(outcome.data.deleted)} deleted`,
    );
    reload();
  }

  async function openView(row: NoticeRow) {
    const isCurrent = guard("view");
    setProblem(null);
    setMessage(null);
    const outcome = await viewNotice(communitySlug, row.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind !== "ok") {
      setProblem(failureText(outcome, TEXT.openFailed));
      return;
    }
    setMode({ kind: "view", notice: outcome.data });
  }

  async function exportCsv() {
    const isCurrent = guard("export");
    setExporting(true);
    setProblem(null);
    setMessage(null);
    const outcome = await exportNotices(
      communitySlug,
      { search: query.search, category: query.category, status: query.status },
      isCurrent,
    );
    if (outcome.kind === "stale") {
      return;
    }
    setExporting(false);
    if (outcome.kind === "ok") {
      downloadCsv(outcome.data);
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 422 && outcome.error === "too_many_rows") {
      setProblem(TEXT.tooMany);
      return;
    }
    setProblem(failureText(outcome, TEXT.exportFailed));
  }

  function leaveMode() {
    setMode({ kind: "list" });
    reload();
  }

  if (mode.kind === "view") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <Panel title={mode.notice.title}>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={STATUS_TONES[mode.notice.status]}>
              {STATUS_LABELS[mode.notice.status]}
            </StatusBadge>
          </div>
          <dl className="m-0 grid gap-1">
            <dt className="text-sm text-muted-foreground">Views</dt>
            <dd className="m-0 text-base font-semibold text-foreground">
              {String(mode.notice.views)}
            </dd>
          </dl>
          <div>
            <Button type="button" variant="outline" onClick={leaveMode}>
              Back to notices
            </Button>
          </div>
        </Panel>
      </div>
    );
  }

  if (mode.kind === "form") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>The notice form is not available yet.</p>
        <div>
          <Button type="button" variant="outline" onClick={leaveMode}>
            Back to notices
          </Button>
        </div>
      </div>
    );
  }

  const data = load.kind === "ready" ? load.data : null;
  const rows: readonly NoticeRow[] = data === null ? [] : data.notices;
  const hasFilters = query.search !== "" || query.category !== "" || query.status !== "";
  const pristineEmpty = data !== null && rows.length === 0 && !hasFilters;
  const allShownSelected = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const hasNext = data !== null && data.page * data.pageSize < data.total;

  function onSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    changeQuery({ draft: query.draft.trim(), search: query.draft.trim(), page: 1 });
  }

  function clearFilters() {
    changeQuery({ draft: "", search: "", category: "", status: "", page: 1 });
  }

  function toggleSelected(id: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }

  function menuFor(row: NoticeRow): DropdownMenuEntry[] {
    const entries: DropdownMenuEntry[] = [{ label: "View", onSelect: () => void openView(row) }];
    if (canManage) {
      entries.push(
        { label: "Edit", onSelect: () => setMode({ kind: "form", editingId: row.id }) },
        { label: "Duplicate", disabled: busy, onSelect: () => duplicate(row) },
      );
    }
    if (canApprove) {
      if (row.approvalStatus !== "approved") {
        entries.push({ label: "Approve", disabled: busy, onSelect: () => approve(row) });
      }
      if (row.approvalStatus !== "rejected") {
        entries.push({
          label: "Reject",
          onSelect: () => {
            lastRejecting.current = row;
            setReason("");
            setDialogError(undefined);
            setRejecting(row);
          },
        });
      }
      entries.push({
        label: row.pinned ? "Unpin" : "Pin",
        disabled: busy,
        onSelect: () => pin(row),
      });
    }
    if (canManage) {
      entries.push(
        { separator: true },
        {
          label: "Delete",
          destructive: true,
          onSelect: () => {
            setDialogError(undefined);
            setPendingDelete({ kind: "one", row });
          },
        },
      );
    }
    return entries;
  }

  const columns: DataTableColumn<NoticeRow>[] = [
    ...(canManage
      ? [
          {
            key: "select",
            header: "Select",
            srHeader: true,
            render: (row: NoticeRow) => (
              <Checkbox
                label={<span className="sr-only">{`Select ${row.title}`}</span>}
                checked={selected.has(row.id)}
                onChange={(event) => {
                  toggleSelected(row.id, event.target.checked);
                }}
              />
            ),
          },
        ]
      : []),
    {
      key: "title",
      header: "Title",
      primary: true,
      render: (row) => (
        <div className="grid gap-1">
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{row.title}</span>
            {row.pinned ? <StatusBadge tone="neutral">Pinned</StatusBadge> : null}
          </span>
          <span className="text-sm font-normal text-muted-foreground">{row.excerpt}</span>
        </div>
      ),
    },
    { key: "category", header: "Category", render: (row) => CATEGORY_LABELS[row.category] },
    {
      key: "priority",
      header: "Priority",
      render: (row) => (
        <StatusBadge tone={PRIORITY_TONES[row.priority]}>
          {PRIORITY_LABELS[row.priority]}
        </StatusBadge>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    {
      key: "approval",
      header: "Approval",
      render: (row) => (
        <StatusBadge tone={APPROVAL_TONES[row.approvalStatus]}>
          {APPROVAL_LABELS[row.approvalStatus]}
        </StatusBadge>
      ),
    },
    { key: "author", header: "Author", render: (row) => row.author },
    { key: "publish", header: "Publish date", render: (row) => formatNoticeDate(row.publishDate) },
    {
      key: "expiry",
      header: "Expiry date",
      render: (row) => (row.expiryDate === null ? "No expiry" : formatNoticeDate(row.expiryDate)),
    },
    { key: "views", header: "Views", render: (row) => String(row.views) },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.title}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={menuFor(row)}
        />
      ),
    },
  ];

  const stats = data?.stats;
  const statsLoading = load.kind === "loading";
  const showStats = load.kind === "loading" || load.kind === "ready";
  const rejectShown = rejecting ?? lastRejecting.current;
  const selectedCount = rows.filter((row) => selected.has(row.id)).length;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TEXT.title}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">{TEXT.subtitle}</p>

      <div className="flex flex-wrap gap-2">
        {canManage && !pristineEmpty ? (
          <Button
            type="button"
            onClick={() => {
              setMode({ kind: "form", editingId: null });
            }}
          >
            Create notice
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          disabled={exporting || data === null || data.total === 0}
          onClick={() => void exportCsv()}
        >
          Export CSV
        </Button>
        {canManage && selected.size > 0 ? (
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              setDialogError(undefined);
              setPendingDelete({ kind: "selected" });
            }}
          >
            Delete selected
          </Button>
        ) : null}
      </div>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {showStats ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatCard label="Total" value={stats?.total ?? 0} loading={statsLoading} />
          <StatCard label="Active" value={stats?.active ?? 0} loading={statsLoading} />
          <StatCard label="Pending" value={stats?.pending ?? 0} loading={statsLoading} />
          <StatCard label="Pinned" value={stats?.pinned ?? 0} loading={statsLoading} />
        </div>
      ) : null}

      <Panel
        footer={
          data !== null && data.total > 0 ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <p className="m-0 text-sm text-muted-foreground">
                {`Showing ${String((data.page - 1) * data.pageSize + 1)} to ${String(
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
        <div className="flex flex-wrap items-end gap-4">
          <form
            role="search"
            onSubmit={onSearchSubmit}
            className="flex min-w-[200px] flex-1 flex-wrap items-end gap-2"
          >
            <Field label="Search notices" className="min-w-0 flex-1">
              <Input
                placeholder="Search notices"
                value={query.draft}
                onChange={(event) => {
                  changeQuery({ draft: event.target.value });
                }}
              />
            </Field>
            <Button type="submit">Search</Button>
          </form>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Category">
              <Select
                value={query.category}
                onChange={(event) => {
                  changeQuery({ category: event.target.value, page: 1 });
                }}
              >
                <option value="">All</option>
                {NOTICE_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {CATEGORY_LABELS[category]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Status">
              <Select
                value={query.status}
                onChange={(event) => {
                  changeQuery({ status: event.target.value, page: 1 });
                }}
              >
                <option value="">All</option>
                {NOTICE_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {STATUS_LABELS[status]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </div>

        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading notices</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{TEXT.loadFailed}</Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {load.kind === "offline" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{TEXT.offline}</Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {pristineEmpty ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No notices yet" />
            {canManage ? (
              <Button
                type="button"
                onClick={() => {
                  setMode({ kind: "form", editingId: null });
                }}
              >
                Create notice
              </Button>
            ) : null}
          </div>
        ) : null}
        {data !== null && rows.length === 0 && hasFilters ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No notices match these filters" />
            <Button type="button" variant="outline" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}
        {data !== null && rows.length > 0 ? (
          <>
            {canManage ? (
              <Checkbox
                label="Select all notices on this page"
                checked={allShownSelected}
                onChange={(event) => {
                  setSelected(
                    event.target.checked ? new Set(rows.map((row) => row.id)) : new Set(),
                  );
                }}
              />
            ) : null}
            <DataTable
              aria-label="Notices"
              rows={[...rows]}
              rowKey={(row) => row.id}
              columns={columns}
            />
          </>
        ) : null}
      </Panel>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        title={
          pendingDelete?.kind === "selected" ? `Delete ${plural(selectedCount)}?` : "Delete notice?"
        }
        description={
          pendingDelete?.kind === "selected"
            ? "This action cannot be undone."
            : "Are you sure you want to delete this notice? This action cannot be undone."
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => void confirmDelete()}
      />

      <Dialog
        open={rejecting !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRejecting(null);
          }
        }}
        title="Reject notice"
        {...(rejectShown !== null
          ? {
              description: `Rejecting "${rejectShown.title}" keeps it off your website and app.`,
            }
          : {})}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setRejecting(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => void confirmReject()}
            >
              Reject notice
            </Button>
          </>
        }
      >
        {dialogError !== undefined && rejecting !== null ? (
          <Alert variant="destructive">{dialogError}</Alert>
        ) : null}
        <Field label="Reason (shown to staff)">
          <Textarea
            maxLength={NOTICE_REASON_MAX}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </Field>
        <p className="m-0 text-sm text-muted-foreground">
          {`${String(codePoints(reason))} of ${String(NOTICE_REASON_MAX)}`}
        </p>
      </Dialog>
    </div>
  );
}
