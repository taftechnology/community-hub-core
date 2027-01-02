import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DropdownMenu,
  EmptyState,
  Field,
  FilterBar,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  Tabs,
} from "@community-hub/ui";
import { RECORD_STATUSES } from "@community-hub/contracts/records";
import { useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { useDeletedChoice } from "./deleted-choice";
import { keptUntil } from "./deleted-items-api";
import { DeletedList } from "./deleted-list";
import { usePeopleAccess } from "./people-access";
import { DocumentsTab, focusSoon, wrap } from "./record-documents";
import { RecordFormDialog } from "./record-form";
import { RecordPage } from "./record-page";
import {
  DATE_FILTERS,
  type DateFilter,
  dayIn,
  daysText,
  deleteRecord,
  formatDueDate,
  listRecords,
  matchesDateFilter,
  MESSAGES,
  type ParishRecord,
  type RecordsList,
  type RecordStatusValue,
  STATUS_LABELS,
  STATUS_TONES,
} from "./records-api";
import { useRecordWrites } from "./records-writes";
import { ScreenTitle } from "./screen-title";
import { ZoneNote } from "./zone-note";

// Records: the parish's papers that run out. The tab, the search, the filters and the open record
// live in state and nowhere else: nothing about a record is written to the address.

const TEXT = {
  title: "Records",
  subtitle: "Parish papers with a due date, such as insurance and licences",
  loadFailed: "Couldn't load records. Try again.",
  empty: "No records yet",
  noMatch: "No records found",
  deleteFailed: "The record could not be deleted. Try again.",
} as const;

export function RecordsPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const permitted = access.permissions["records.manage"] === true;
  const entitled = access.entitlements["module.records"] === true;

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
          Records is not included in your plan. Upgrade your plan to keep your community&apos;s
          records.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its records.</p>
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <Records key={`${slug}|${String(version)}`} slug={slug} />;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: RecordsList };

function Records({ slug }: { slug: string }) {
  const writes = useRecordWrites();
  const [tab, setTab] = useState("records");
  const [openId, setOpenId] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<RecordStatusValue | "">("");
  const [showDeleted, setShowDeleted] = useDeletedChoice(slug);
  const [date, setDate] = useState<DateFilter>("");
  const [form, setForm] = useState<{ record: ParishRecord | null } | null>(null);
  const [doomed, setDoomed] = useState<ParishRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);

  const reload = () => {
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // What is shown stays while it is read again, so a row's menu keeps its place.
  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listRecords(slug, () => alive.current && generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", data: outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.loadFailed,
            },
      );
    })();
  }, [slug, reloadKey]);

  function backToList() {
    setOpenId(null);
    reload();
    focusSoon(titleRef);
  }

  function openRecord(id: string) {
    setMessage("");
    setProblem(null);
    setOpenId(id);
  }

  function askDelete(record: ParishRecord) {
    setMessage("");
    setDialogError(undefined);
    setDoomed(record);
  }

  async function confirmDelete(record: ParishRecord) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDialogError(undefined);
    const outcome = await deleteRecord(slug, record.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setDialogError(writes.explain(outcome, TEXT.deleteFailed));
      return;
    }
    setDoomed(null);
    setMessage(gone ? "" : "Record deleted.");
    setProblem(gone ? MESSAGES.gone : null);
    backToList();
  }

  const data = load.kind === "ready" ? load.data : null;
  const zone = data?.timeZone ?? "Australia/Sydney";

  // "Deleted" is a choice of the status filter. Leaving it reads the records again, which a
  // restore may have changed.
  function changeStatus(next: string) {
    if (next === "deleted") {
      setShowDeleted(true);
      setMessage("");
      setProblem(null);
      return;
    }
    if (showDeleted) {
      setShowDeleted(false);
      reload();
    }
    setStatus(next as RecordStatusValue | "");
  }
  const all = data?.records ?? [];
  const today = data === null ? "" : dayIn(new Date(), data.timeZone);
  const needle = search.trim().toLowerCase();
  const rows = all.filter(
    (record) =>
      record.title.toLowerCase().includes(needle) &&
      (status === "" || record.status === status) &&
      matchesDateFilter(record.dueDate, date, today),
  );
  const count = (value: RecordStatusValue) =>
    all.filter((record) => record.status === value).length;

  const columns: DataTableColumn<ParishRecord>[] = [
    {
      key: "title",
      header: "Title",
      primary: true,
      render: (row) => (
        <button
          type="button"
          className={`cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline ${wrap}`}
          onClick={() => {
            openRecord(row.id);
          }}
        >
          {row.title}
        </button>
      ),
    },
    {
      key: "due",
      header: "Due date",
      render: (row) => <span className="whitespace-nowrap">{formatDueDate(row.dueDate)}</span>,
    },
    {
      key: "notify",
      header: "Notify before",
      render: (row) => <span className="whitespace-nowrap">{daysText(row.notifyBeforeDays)}</span>,
    },
    { key: "renewal", header: "Auto renewal", render: (row) => (row.autoRenewal ? "Yes" : "No") },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.title}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={[
            {
              label: "View",
              onSelect: () => {
                openRecord(row.id);
              },
            },
            {
              label: "Edit",
              disabled: writes.writesOff,
              onSelect: () => {
                setMessage("");
                setForm({ record: row });
              },
            },
            {
              label: "Delete",
              destructive: true,
              disabled: writes.writesOff,
              onSelect: () => {
                askDelete(row);
              },
            },
          ]}
        />
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={titleRef}>{TEXT.title}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">{TEXT.subtitle}</p>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}

      {openId !== null ? (
        <RecordPage
          key={openId}
          slug={slug}
          id={openId}
          timeZone={data?.timeZone ?? "Australia/Sydney"}
          revision={revision}
          onBack={backToList}
          onEdit={(record) => {
            setMessage("");
            setForm({ record });
          }}
          onDelete={askDelete}
        />
      ) : (
        <>
          <Tabs
            label="Records sections"
            items={[
              { value: "records", label: "Records" },
              { value: "documents", label: "Documents" },
            ]}
            value={tab}
            onValueChange={(next) => {
              setTab(next);
              setMessage("");
              setProblem(null);
              if (next === "records") {
                reload();
              }
            }}
          />
          {tab === "documents" ? (
            <DocumentsTab slug={slug} />
          ) : (
            <>
              <ZoneNote zone={data?.timeZone ?? null} />
              {showDeleted ? null : (
                <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                  {(["upcoming", "due", "completed", "overdue"] as const).map((value) => (
                    <StatCard
                      key={value}
                      label={STATUS_LABELS[value]}
                      value={count(value)}
                      loading={data === null}
                    />
                  ))}
                </div>
              )}
              {showDeleted ? null : (
                <div>
                  <Button
                    type="button"
                    disabled={writes.writesOff}
                    onClick={() => {
                      setMessage("");
                      setForm({ record: null });
                    }}
                  >
                    Add record
                  </Button>
                </div>
              )}
              <Panel>
                <div className="flex flex-wrap items-end gap-4">
                  {showDeleted ? null : (
                    <FilterBar
                      label="Search by title"
                      className="min-w-[200px] flex-1"
                      value={search}
                      onValueChange={setSearch}
                      onSubmit={(event) => {
                        event.preventDefault();
                      }}
                    />
                  )}
                  <Field label="Status">
                    <Select
                      value={showDeleted ? "deleted" : status}
                      onChange={(event) => {
                        changeStatus(event.target.value);
                      }}
                    >
                      <option value="">All statuses</option>
                      {RECORD_STATUSES.map((value) => (
                        <option key={value} value={value}>
                          {STATUS_LABELS[value]}
                        </option>
                      ))}
                      <option value="deleted">Deleted</option>
                    </Select>
                  </Field>
                  {showDeleted ? null : (
                    <Field label="Due date range">
                      <Select
                        value={date}
                        onChange={(event) => {
                          setDate(event.target.value as DateFilter);
                        }}
                      >
                        <option value="">All dates</option>
                        {DATE_FILTERS.map((entry) => (
                          <option key={entry.value} value={entry.value}>
                            {entry.label}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  )}
                </div>
                {showDeleted ? <DeletedList kind="records" slug={slug} timeZone={zone} /> : null}
                {!showDeleted && load.kind === "loading" ? (
                  <div role="status" aria-live="polite">
                    <span className="sr-only">Loading records</span>
                    <Skeleton />
                  </div>
                ) : null}
                {!showDeleted && load.kind === "error" ? (
                  <div className="flex flex-col items-start gap-3">
                    <Alert variant="warning">{load.message}</Alert>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setLoad({ kind: "loading" });
                        reload();
                      }}
                    >
                      Retry
                    </Button>
                  </div>
                ) : null}
                {!showDeleted && data !== null && rows.length === 0 ? (
                  <EmptyState message={all.length === 0 ? TEXT.empty : TEXT.noMatch} />
                ) : null}
                {!showDeleted && rows.length > 0 ? (
                  <DataTable
                    aria-label="Records"
                    rows={rows}
                    rowKey={(row) => row.id}
                    columns={columns}
                  />
                ) : null}
              </Panel>
            </>
          )}
        </>
      )}

      {form !== null ? (
        <RecordFormDialog
          slug={slug}
          record={form.record}
          onClose={() => {
            setForm(null);
          }}
          onSaved={() => {
            setMessage(form.record === null ? "Record added." : "Record saved.");
            setForm(null);
            setProblem(null);
            setRevision((value) => value + 1);
            reload();
          }}
          onStale={() => {
            setRevision((value) => value + 1);
            reload();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDoomed(null);
          }
        }}
        title="Delete record?"
        description={
          doomed === null
            ? ""
            : `Delete "${doomed.title}"? ${keptUntil(zone)} Its documents go with it.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={deleting}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmDelete(doomed);
          }
        }}
      />
    </div>
  );
}
