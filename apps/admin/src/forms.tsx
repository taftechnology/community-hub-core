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
  FilterBar,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  type StatusBadgeTone,
  Switch,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { useDeletedChoice } from "./deleted-choice";
import { keptUntil } from "./deleted-items-api";
import { DeletedList } from "./deleted-list";
import { browserTimeZone, formatInstant } from "./events-api";
import {
  deleteForm,
  duplicateForm,
  FORM_MESSAGES,
  FORM_STATUS_LABELS,
  FORM_STATUSES,
  type Failure,
  failureText,
  type FormRow,
  type FormsList,
  type FormStatus,
  installReadyMade,
  type IsCurrent,
  listForms,
  setFormStatus,
  type StatusAction,
} from "./forms-api";
import { FormOrigins } from "./form-origins";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

// Forms: the list. The search text, the status filter and everything else on this screen live in
// state and nowhere else: nothing the person types, and no form id, is ever written to the address,
// the page title or a message.
//
// Every request this screen starts takes a generation number (one counter for the list, one for
// writes). The API calls ask whether their generation is still the current one after the request
// and again after the body is read, and a response from an older one is dropped whole. Changing
// community drops both at once.

const TEXT = {
  title: "Forms",
  ...FORM_MESSAGES,
  loadFailed: "Forms could not be loaded",
  switchFailed: "The form could not be switched. Try again.",
  archiveFailed: "The form could not be archived. Try again.",
  restoreFailed: "The form could not be restored. Try again.",
  duplicateFailed: "The form could not be duplicated. Try again.",
  deleteFailed: "The form could not be deleted. Try again.",
  installedAlready: "The ready-made forms are already installed.",
  installFailed: "The ready-made forms could not be installed. Try again.",
  copyFailed: "The form key could not be copied.",
} as const;

const TONES: Readonly<Record<FormStatus, StatusBadgeTone>> = {
  draft: "warning",
  active: "success",
  inactive: "neutral",
  archived: "neutral",
};

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: FormsList };

type Asked = { readonly kind: "duplicate" | "delete"; readonly row: FormRow };

// The filters the server applies and the text typed into the search box. It belongs to one
// community: another community starts again, with nothing typed.
interface QueryState {
  readonly key: string;
  readonly draft: string;
  readonly search: string;
  readonly status: string;
}

function number(value: number): string {
  return value.toLocaleString("en-AU");
}

function submissionsWording(count: number): string {
  if (count === 0) {
    return "It has no submissions.";
  }
  const goes =
    count === 1 ? "Its 1 submission goes with it." : `Its ${number(count)} submissions go with it.`;
  return `${goes} Attachments of a child are deleted at once and can't be restored.`;
}

/** The Actions button of a form's row, when the row is on the screen. */
function actionsButton(id: string): HTMLButtonElement | null | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-form-actions]"))
    .find((element) => element.dataset.formActions === id)
    ?.querySelector("button");
}

// The form changed, or went, or is no longer the caller's to change: what the screen shows is out
// of date, so it asks again.
function outOfDate(outcome: Failure): boolean {
  return (
    outcome.kind === "failed" &&
    (outcome.status === 409 || outcome.status === 403 || outcome.status === 404)
  );
}

export interface FormsPageProps {
  /** Opens the builder for a new form. Without it, the screen shows no Create form button. */
  readonly onCreate?: () => void;
  /** Opens the builder on a form. Without it, the row menu has no Edit. */
  readonly onEdit?: (id: string) => void;
}

export function FormsPage({ onCreate, onEdit }: FormsPageProps = {}) {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const entitled = access.entitlements["module.forms"] === true;
  const permitted = access.permissions["forms.manage"] === true;
  // Deleting a form deletes its submissions, which the service allows only to a person who can
  // read enquiries: a control that would only be refused is not shown.
  const canDeleteSubmissions = access.permissions["enquiries.view"] === true;
  const canUse = permitted && entitled && slug !== "";

  const communityKey = `${slug}|${String(version)}`;
  const fresh: QueryState = { key: communityKey, draft: "", search: "", status: "" };
  const [queryState, setQueryState] = useState<QueryState>(fresh);
  const query = queryState.key === communityKey ? queryState : fresh;
  const [deletedChosen, setDeletedChosen] = useDeletedChoice(communityKey);
  const showDeleted = deletedChosen && permitted;

  const [reloadKey, setReloadKey] = useState(0);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [asked, setAsked] = useState<Asked | null>(null);
  // The dialog keeps its words while it closes.
  const lastAsked = useRef<Asked | null>(null);
  // The row whose confirmation was cancelled: the menu item that opened it is gone, so focus is
  // sent back to the row's Actions button.
  const [cancelledId, setCancelledId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { writesOff, refused } = useWritesOff();
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [focusTitle, setFocusTitle] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

  const gens = useRef({ load: 0, write: 0 });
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
    setLoad({ kind: "loading" });
    setAsked(null);
    setCancelledId(null);
    setBusy(false);
    setSwitchingId(null);
    setInstalling(false);
    setMessage(null);
    setProblem(null);
    setDialogError(undefined);
    setReloadKey(0);
  }, [communityKey]);

  function guard(kind: "load" | "write"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  const loadKey = JSON.stringify([communityKey, query.search, query.status, reloadKey]);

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
      const outcome = await listForms(
        slug,
        { search: query.search, status: query.status },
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
      setLoad({ kind: "ready", data: outcome.data });
    })();
    // `loadKey` holds everything the request is made of.
  }, [canUse, slug, loadKey]);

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

  // After a delete the row is gone: focus waits for the new list, then goes to the title.
  useEffect(() => {
    if (focusTitle && load.kind !== "loading") {
      titleRef.current?.focus();
      setFocusTitle(false);
    }
  }, [focusTitle, load.kind]);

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
          Forms is not included in your plan. Upgrade your plan to manage forms.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its forms.</p>
      </div>
    );
  }
  const communitySlug = slug;

  async function changeStatus(
    row: FormRow,
    action: StatusAction,
    success: string,
    fallback: string,
  ): Promise<void> {
    const isCurrent = guard("write");
    setBusy(true);
    setSwitchingId(row.id);
    setProblem(null);
    setMessage(null);
    const outcome = await setFormStatus(communitySlug, row, action, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    setSwitchingId(null);
    if (outcome.kind === "ok") {
      setMessage(success);
      reload();
      return;
    }
    setProblem(refused(outcome) ?? failureText(outcome, fallback));
    if (outOfDate(outcome)) {
      reload();
    }
  }

  function ask(next: Asked) {
    lastAsked.current = next;
    setDialogError(undefined);
    setAsked(next);
  }

  async function confirmDuplicate(row: FormRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await duplicateForm(communitySlug, row.id, isCurrent);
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
    setProblem(null);
    setMessage("Form duplicated.");
    reload();
  }

  async function confirmDelete(row: FormRow) {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteForm(communitySlug, row.id, isCurrent);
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
    setMessage("Form deleted.");
    setFocusTitle(true);
    reload();
  }

  async function install() {
    const isCurrent = guard("write");
    setInstalling(true);
    setProblem(null);
    setMessage(null);
    const outcome = await installReadyMade(communitySlug, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setInstalling(false);
    if (outcome.kind !== "ok") {
      setProblem(refused(outcome) ?? failureText(outcome, TEXT.installFailed));
      return;
    }
    setMessage(
      outcome.data.created.length === 0
        ? TEXT.installedAlready
        : "Ready-made forms installed. They are inactive until you switch them on.",
    );
    reload();
  }

  async function copyKey(row: FormRow) {
    setProblem(null);
    setMessage(null);
    try {
      await navigator.clipboard.writeText(row.slug);
      setMessage("Form key copied.");
    } catch {
      setProblem(TEXT.copyFailed);
    }
  }

  const data = load.kind === "ready" ? load.data : null;
  const rows: readonly FormRow[] = data === null ? [] : data.forms;
  const noForms =
    data !== null && data.stats.total === 0 && query.search === "" && query.status === "";
  const filtered = query.search !== "" || query.status !== "";

  // "Deleted" is a choice of the status filter that the form list itself never sees. Leaving it
  // reads the list again, which a restore may have changed.
  function chooseStatus(status: string) {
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
    changeQuery({ status });
  }

  function onSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    changeQuery({ draft: query.draft.trim(), search: query.draft.trim() });
  }

  function clearFilters() {
    changeQuery({ draft: "", search: "", status: "" });
  }

  function menuFor(row: FormRow): DropdownMenuEntry[] {
    const copy = { label: "Copy form key", onSelect: () => void copyKey(row) };
    if (writesOff) {
      return [copy];
    }
    const entries: DropdownMenuEntry[] = [];
    if (onEdit !== undefined) {
      entries.push({
        label: "Edit",
        onSelect: () => {
          setMessage(null);
          setProblem(null);
          onEdit(row.id);
        },
      });
    }
    entries.push(
      copy,
      {
        label: "Install ready-made forms",
        disabled: busy || installing,
        onSelect: () => void install(),
      },
      { label: "Duplicate", disabled: busy, onSelect: () => ask({ kind: "duplicate", row }) },
      row.status === "archived"
        ? {
            label: "Restore",
            disabled: busy,
            onSelect: () => void changeStatus(row, "restore", "Form restored.", TEXT.restoreFailed),
          }
        : {
            label: "Archive",
            disabled: busy,
            onSelect: () => void changeStatus(row, "archive", "Form archived.", TEXT.archiveFailed),
          },
    );
    if (row.submissionCount === 0 || canDeleteSubmissions) {
      entries.push(
        { separator: true },
        {
          label: "Delete",
          destructive: true,
          disabled: busy,
          onSelect: () => ask({ kind: "delete", row }),
        },
      );
    }
    return entries;
  }

  const columns: DataTableColumn<FormRow>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (row) => (
        <div className="grid gap-0.5">
          <span className="font-semibold">{row.title}</span>
          <span className="text-sm text-muted-foreground">{row.slug}</span>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={TONES[row.status]}>{FORM_STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    { key: "submissions", header: "Submissions", render: (row) => number(row.submissionCount) },
    { key: "updated", header: "Updated", render: (row) => formatInstant(row.updatedAt) },
    // The Status column still says whether a form is on when nothing can be switched.
    ...(writesOff
      ? []
      : [
          {
            key: "active",
            header: "Active",
            render: (row: FormRow) =>
              row.status === "active" || row.status === "inactive" ? (
                <Switch
                  label={<span className="sr-only">{`Active: ${row.title}`}</span>}
                  checked={row.status === "active"}
                  disabled={busy || switchingId === row.id}
                  onChange={() => {
                    void changeStatus(
                      row,
                      row.status === "active" ? "deactivate" : "activate",
                      "Saved",
                      TEXT.switchFailed,
                    );
                  }}
                />
              ) : (
                <span className="text-muted-foreground">Not available</span>
              ),
          },
        ]),
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <span data-form-actions={row.id} className="inline-flex">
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
  const showStats = !showDeleted && (load.kind === "loading" || load.kind === "ready");
  const shownAsk = asked ?? lastAsked.current;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={titleRef}>{TEXT.title}</ScreenTitle>

      {onCreate !== undefined && !noForms && !writesOff && !showDeleted ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={onCreate}>
            Create form
          </Button>
        </div>
      ) : null}

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {showStats ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatCard label="Total forms" value={stats?.total ?? 0} loading={statsLoading} />
          <StatCard label="Active" value={stats?.active ?? 0} loading={statsLoading} />
          <StatCard
            label="Inactive and draft"
            value={stats?.inactiveAndDraft ?? 0}
            loading={statsLoading}
          />
          <StatCard
            label="Total submissions"
            value={stats?.totalSubmissions ?? 0}
            loading={statsLoading}
          />
        </div>
      ) : null}

      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          {showDeleted ? null : (
            <FilterBar
              label="Search forms"
              value={query.draft}
              onValueChange={(value) => {
                changeQuery({ draft: value });
              }}
              onSubmit={onSearchSubmit}
              className="min-w-[200px] flex-1"
            />
          )}
          <Field label="Status">
            <Select
              value={showDeleted ? "deleted" : query.status}
              onChange={(event) => {
                chooseStatus(event.target.value);
              }}
            >
              <option value="">All status</option>
              {FORM_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {FORM_STATUS_LABELS[status]}
                </option>
              ))}
              <option value="deleted">Deleted</option>
            </Select>
          </Field>
        </div>

        {showDeleted ? (
          <DeletedList kind="forms" slug={communitySlug} timeZone={browserTimeZone()} />
        ) : null}
        {!showDeleted && load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading forms</span>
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
        {!showDeleted && noForms ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No forms yet" />
            {writesOff ? null : (
              <Button type="button" disabled={installing} onClick={() => void install()}>
                Install ready-made forms
              </Button>
            )}
          </div>
        ) : null}
        {!showDeleted && data !== null && !noForms && rows.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No forms match these filters" />
            {filtered ? (
              <Button type="button" variant="outline" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}
        {!showDeleted && rows.length > 0 ? (
          <DataTable
            aria-label="Forms"
            rows={[...rows]}
            rowKey={(row) => row.id}
            columns={columns}
          />
        ) : null}
      </Panel>

      {canUse ? <FormOrigins /> : null}

      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCancelledId(asked?.row.id ?? null);
            setAsked(null);
          }
        }}
        title={shownAsk?.kind === "delete" ? "Delete form?" : "Duplicate form?"}
        description={
          shownAsk?.kind === "delete"
            ? `Are you sure you want to delete this form? ${keptUntil(browserTimeZone())} ${submissionsWording(shownAsk.row.submissionCount)}`
            : "Are you sure you want to duplicate this form? The copy is a draft."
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
