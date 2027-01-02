import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
  Switch,
} from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { BulletinForm } from "./bulletin-form";
import { BulletinView, statusTone } from "./bulletin-view";
import {
  type BulletinDetail,
  type BulletinRow,
  type BulletinsList,
  browserTimeZone,
  deleteBulletins,
  downloadBulletinPdf,
  duplicateBulletin,
  listBulletins,
  setBulletinStatus,
  viewBulletin,
} from "./bulletins-api";
import { announcementRefusal, useSendConfirm } from "./announcement-confirm";
import { isSupportSession } from "./support-session";
import { bulletinsCsv, STATUS_LABELS } from "./bulletins-csv";
import { useCommunity } from "./community";
import { useDeletedChoice } from "./deleted-choice";
import { keptUntil } from "./deleted-items-api";
import { DeletedList } from "./deleted-list";
import { type OpenRequest, useOpenRequest } from "./open-request";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

// Which screen is showing, and which bulletin it is about, lives here and nowhere else. It is never
// written to the address, so no bulletin id appears in a path, a query or a title.
type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "view"; readonly bulletin: BulletinDetail }
  | { readonly kind: "form"; readonly editingId: string | null };

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: BulletinsList };

type Pending = { readonly kind: "one"; readonly row: BulletinRow } | { readonly kind: "selected" };

export function filterBulletins(
  rows: readonly BulletinRow[],
  filters: { search: string; status: string; from: string; to: string },
): BulletinRow[] {
  const needle = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (needle !== "" && !row.title.toLowerCase().includes(needle)) {
      return false;
    }
    if (filters.status !== "all" && row.status !== filters.status) {
      return false;
    }
    if (filters.from !== "" && row.publishDate < filters.from) {
      return false;
    }
    if (filters.to !== "" && row.publishDate > filters.to) {
      return false;
    }
    return true;
  });
}

function downloadCsv(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "bulletins.csv";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function BulletinsPage() {
  const { access, loaded: accessLoaded } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const { writesOff, refused } = useWritesOff();
  const entitled = access.entitlements["module.engagement"];
  const permitted = access.permissions["bulletins.manage"];
  const communityKey = slug === "" ? "" : `${slug}|${String(version)}`;

  const [deletedChosen, setDeletedChosen] = useDeletedChoice(communityKey);
  const mayDelete = permitted && !isSupportSession();
  const showDeleted = deletedChosen && mayDelete;
  const generation = useRef(0);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const { sendAsking, dialog: emailDialog } = useSendConfirm();

  const reload = useCallback(async () => {
    if (slug === null || slug === "") {
      return;
    }
    const mine = ++generation.current;
    setLoad({ kind: "loading" });
    const outcome = await listBulletins(slug);
    if (generation.current !== mine) {
      return;
    }
    if (outcome.kind !== "ok") {
      setLoad({ kind: "error" });
      return;
    }
    setLoad({ kind: "ready", data: outcome.data });
    setSelected(new Set());
  }, [slug]);

  // The list mode is set when the community, its version or its access changes, and not on every
  // run: React runs a mount effect twice in StrictMode, and that would undo a create just started.
  const resetKey = useRef<string | null>(null);
  useEffect(() => {
    const key = [slug, String(version), String(entitled), String(permitted)].join("|");
    if (resetKey.current !== key) {
      resetKey.current = key;
      setMode({ kind: "list" });
    }
    if (entitled && permitted) {
      void reload();
    }
  }, [entitled, permitted, reload, slug, version]);

  // A request from the Dashboard (navigation state) opens a bulletin, or starts a new one, once the
  // community and its permissions are in and after the reset above.
  useOpenRequest({
    ready: slug !== "" && accessLoaded !== false,
    communityKey,
    act: (request: OpenRequest) => {
      if (!entitled || !permitted || slug === "") {
        return;
      }
      if (request.kind === "open") {
        void openView(request.id);
        return;
      }
      setMode({ kind: "form", editingId: null });
    },
  });

  if (!permitted) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Bulletins</ScreenTitle>
        <p>You do not have access to this page.</p>
      </div>
    );
  }
  if (!entitled) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Bulletins</ScreenTitle>
        <Alert variant="warning">
          Bulletins are not included in your plan. Upgrade your plan to publish bulletins.
        </Alert>
      </div>
    );
  }
  if (slug === null || slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Bulletins</ScreenTitle>
        <p>Choose a community to see its bulletins.</p>
      </div>
    );
  }
  const communitySlug = slug;

  async function mutate(action: () => Promise<boolean | string | null>, failure: string) {
    setBusy(true);
    setProblem(null);
    setMessage(null);
    const result = await action();
    setBusy(false);
    // Null: the person was asked and said no, so nothing was sent.
    if (result === null) {
      return;
    }
    if (result !== true) {
      setProblem(result === false ? failure : result);
    }
    await reload();
  }

  function togglePublished(row: BulletinRow) {
    const publishing = row.status !== "published";
    const staff = publishing && !isSupportSession();
    const emails = staff && row.emailSwitch?.on === true && !row.emailSwitch.settled;
    const pushes = staff && row.pushSwitch?.on === true && !row.pushSwitch.settled;
    const item = { communitySlug, itemType: "bulletin", itemId: row.id } as const;
    void mutate(async () => {
      const sent = await sendAsking({
        title: row.title,
        email: { ask: emails, possible: emails, count: publishing ? item : null },
        push: {
          ask: pushes,
          possible: pushes,
          // Without the plan no phone would be reached, and a count would be refused.
          count:
            publishing && access.entitlements["communications.push"] === true
              ? { ...item, channel: "push" }
              : null,
        },
        send: (confirmed) =>
          setBulletinStatus(communitySlug, row.id, publishing ? "published" : "draft", confirmed),
      });
      if (sent.kind !== "sent") {
        return sent.kind === "uncounted" ? sent.message : null;
      }
      if (sent.outcome.kind === "ok") {
        return true;
      }
      return sent.outcome.kind === "failed"
        ? (refused(sent.outcome) ?? announcementRefusal(sent.outcome.error) ?? false)
        : false;
    }, "The status could not be changed. Try again.");
  }

  function duplicate(row: BulletinRow) {
    void mutate(async () => {
      const outcome = await duplicateBulletin(communitySlug, row.id);
      return outcome.kind === "ok" ? true : (refused(outcome) ?? false);
    }, "The bulletin could not be duplicated. Try again.");
  }

  async function download(row: BulletinRow) {
    setProblem(null);
    const outcome = await downloadBulletinPdf(communitySlug, row.id);
    if (outcome.kind !== "ok") {
      setProblem("The PDF could not be downloaded. Try again.");
      return;
    }
    window.open(outcome.data.url, "_blank", "noopener,noreferrer");
    await reload();
  }

  async function openView(id: string) {
    setProblem(null);
    const outcome = await viewBulletin(slug, id);
    if (outcome.kind !== "ok") {
      setProblem("The bulletin could not be opened. Try again.");
      return;
    }
    setMode({ kind: "view", bulletin: outcome.data });
  }

  async function confirmDelete() {
    if (pending === null || load.kind !== "ready") {
      return;
    }
    const ids = pending.kind === "one" ? [pending.row.id] : [...selected];
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteBulletins(communitySlug, ids);
    setBusy(false);
    if (outcome.kind !== "ok") {
      const refusal = refused(outcome);
      if (refusal !== null) {
        setPending(null);
        setProblem(refusal);
        return;
      }
      setDialogError("The bulletins could not be deleted. Try again.");
      return;
    }
    setPending(null);
    setMessage(ids.length === 1 ? "Bulletin deleted" : `${String(ids.length)} bulletins deleted`);
    await reload();
  }

  if (mode.kind === "view") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Bulletins</ScreenTitle>
        <BulletinView
          communitySlug={communitySlug}
          bulletin={mode.bulletin}
          onBack={() => {
            setMode({ kind: "list" });
            void reload();
          }}
        />
      </div>
    );
  }

  if (mode.kind === "form") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Bulletins</ScreenTitle>
        <h2 className="m-0 text-lg font-semibold text-foreground">
          {mode.editingId === null ? "New bulletin" : "Edit bulletin"}
        </h2>
        <BulletinForm
          communitySlug={communitySlug}
          editingId={mode.editingId}
          onSaved={() => {
            setMode({ kind: "list" });
            setMessage("Bulletin saved");
            void reload();
          }}
          onCancel={() => {
            setMode({ kind: "list" });
          }}
        />
      </div>
    );
  }

  const rows = load.kind === "ready" ? load.data.bulletins : [];
  const shown = filterBulletins(rows, { search, status: statusFilter, from, to });
  const allShownSelected = shown.length > 0 && shown.every((row) => selected.has(row.id));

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

  const stats = load.kind === "ready" && !showDeleted ? load.data.stats : null;
  const zone = browserTimeZone();
  const deleting =
    pending?.kind === "selected" && selected.size !== 1
      ? keptUntil(zone, selected.size)
      : keptUntil(zone);

  // "Deleted" is a choice of the status filter that the bulletin list itself never sees. Leaving
  // it reads the list again, which a restore may have changed.
  function changeStatus(status: string) {
    if (status === "deleted") {
      setDeletedChosen(true);
      setSelected(new Set());
      setMessage(null);
      setProblem(null);
      return;
    }
    if (showDeleted) {
      setDeletedChosen(false);
      void reload();
    }
    setStatusFilter(status);
  }

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>Bulletins</ScreenTitle>

      <div className="flex flex-wrap gap-2">
        {writesOff || showDeleted ? null : (
          <Button
            type="button"
            onClick={() => {
              setMode({ kind: "form", editingId: null });
            }}
          >
            Create bulletin
          </Button>
        )}
        {showDeleted ? null : (
          <Button
            type="button"
            variant="outline"
            disabled={load.kind !== "ready" || shown.length === 0}
            onClick={() => {
              downloadCsv(bulletinsCsv(shown));
            }}
          >
            Export CSV
          </Button>
        )}
        {selected.size > 0 && !writesOff && !showDeleted ? (
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setDialogError(undefined);
              setPending({ kind: "selected" });
            }}
          >
            {`Delete selected (${String(selected.size)})`}
          </Button>
        ) : null}
      </div>

      {message ? (
        <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
          {message}
        </div>
      ) : null}
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {stats ? (
        <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-5">
          {(
            [
              ["Total", stats.total],
              ["Published", stats.published],
              ["Draft", stats.draft],
              ["Views", stats.views],
              ["Downloads", stats.downloads],
            ] as const
          ).map(([name, value]) => (
            <div key={name} className="rounded-lg border border-border bg-card p-3">
              <dt className="text-[13px] text-muted-foreground">{name}</dt>
              <dd className="m-0 text-xl font-semibold text-foreground">{String(value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <Panel>
        <div className="flex flex-wrap items-end gap-3">
          {showDeleted ? null : (
            <Field label="Search by title" className="min-w-[200px] flex-1">
              <Input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                }}
              />
            </Field>
          )}
          <Field label="Status">
            <Select
              value={showDeleted ? "deleted" : statusFilter}
              onChange={(event) => {
                changeStatus(event.target.value);
              }}
            >
              <option value="all">All statuses</option>
              <option value="draft">Draft</option>
              <option value="scheduled">Scheduled</option>
              <option value="published">Published</option>
              <option value="archived">Archived</option>
              {mayDelete ? <option value="deleted">Deleted</option> : null}
            </Select>
          </Field>
          {showDeleted ? null : (
            <>
              <Field label="Publish date from">
                <Input
                  type="date"
                  value={from}
                  onChange={(event) => {
                    setFrom(event.target.value);
                  }}
                />
              </Field>
              <Field label="Publish date to">
                <Input
                  type="date"
                  value={to}
                  onChange={(event) => {
                    setTo(event.target.value);
                  }}
                />
              </Field>
            </>
          )}
        </div>

        {showDeleted ? <DeletedList kind="bulletins" slug={communitySlug} timeZone={zone} /> : null}
        {!showDeleted && load.kind === "loading" ? (
          <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
            Loading...
          </div>
        ) : null}
        {!showDeleted && load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">Bulletins could not be loaded</Alert>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void reload();
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {!showDeleted && load.kind === "ready" && rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3">
            <EmptyState message="No bulletins yet" />
            {writesOff ? null : (
              <Button
                type="button"
                onClick={() => {
                  setMode({ kind: "form", editingId: null });
                }}
              >
                Create bulletin
              </Button>
            )}
          </div>
        ) : null}
        {!showDeleted && load.kind === "ready" && rows.length > 0 && shown.length === 0 ? (
          <EmptyState message="No bulletins match these filters" />
        ) : null}
        {!showDeleted && load.kind === "ready" && shown.length > 0 ? (
          <>
            {writesOff ? null : (
              <Checkbox
                label="Select all shown bulletins"
                checked={allShownSelected}
                onChange={(event) => {
                  setSelected(
                    event.target.checked ? new Set(shown.map((row) => row.id)) : new Set(),
                  );
                }}
              />
            )}
            <DataTable
              aria-label="Bulletins"
              rows={shown}
              rowKey={(row) => row.id}
              columns={[
                ...(writesOff
                  ? []
                  : [
                      {
                        key: "select",
                        header: "Select",
                        srHeader: true,
                        render: (row: BulletinRow) => (
                          <Checkbox
                            label={<span className="sr-only">{`Select ${row.title}`}</span>}
                            checked={selected.has(row.id)}
                            onChange={(event) => {
                              toggleSelected(row.id, event.target.checked);
                            }}
                          />
                        ),
                      },
                    ]),
                { key: "title", header: "Title", primary: true, render: (row) => row.title },
                {
                  key: "status",
                  header: "Status",
                  render: (row) => (
                    <StatusBadge tone={statusTone(row.status)}>
                      {STATUS_LABELS[row.status]}
                    </StatusBadge>
                  ),
                },
                { key: "date", header: "Publish date", render: (row) => row.publishDate },
                { key: "views", header: "Views", render: (row) => String(row.views) },
                { key: "downloads", header: "Downloads", render: (row) => String(row.downloads) },
                { key: "author", header: "Author", render: (row) => row.author },
                {
                  key: "actions",
                  header: "Actions",
                  render: (row) => (
                    <div className="flex flex-wrap items-center gap-2">
                      {writesOff ? null : (
                        <Switch
                          label={<span className="sr-only">{`Published ${row.title}`}</span>}
                          checked={row.status === "published"}
                          disabled={busy}
                          onChange={() => {
                            togglePublished(row);
                          }}
                        />
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={`View ${row.title}`}
                        onClick={() => void openView(row.id)}
                      >
                        View
                      </Button>
                      {writesOff ? null : (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`Edit ${row.title}`}
                            onClick={() => {
                              setMode({ kind: "form", editingId: row.id });
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={`Duplicate ${row.title}`}
                            onClick={() => {
                              duplicate(row);
                            }}
                          >
                            Duplicate
                          </Button>
                        </>
                      )}
                      {row.kind === "pdf" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          aria-label={`Download ${row.title}`}
                          onClick={() => void download(row)}
                        >
                          Download
                        </Button>
                      ) : null}
                      {writesOff ? null : (
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          aria-label={`Delete ${row.title}`}
                          onClick={() => {
                            setDialogError(undefined);
                            setPending({ kind: "one", row });
                          }}
                        >
                          Delete
                        </Button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </>
        ) : null}
      </Panel>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null);
          }
        }}
        title={
          pending?.kind === "selected" && selected.size !== 1
            ? `Delete ${String(selected.size)} bulletins?`
            : "Delete bulletin?"
        }
        description={`${deleting} A PDF bulletin's file is removed from the public site.`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => void confirmDelete()}
      />
      {emailDialog}
    </div>
  );
}
