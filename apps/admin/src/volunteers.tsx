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
import { useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { useDeletedChoice } from "./deleted-choice";
import { keptUntil } from "./deleted-items-api";
import { DeletedList } from "./deleted-list";
import { usePeopleAccess } from "./people-access";
import { focusSoon, wrap } from "./record-documents";
import { dayIn, formatDueDate } from "./records-api";
import { ScreenTitle } from "./screen-title";
import { VolunteerDocumentsTab } from "./volunteer-documents";
import { VolunteerFormDialog } from "./volunteer-form";
import { VolunteerPage } from "./volunteer-page";
import {
  ADDED_FILTERS,
  type AddedFilter,
  type CheckStanding,
  deleteVolunteer,
  listVolunteers,
  matchesAddedFilter,
  MESSAGES,
  notCleared,
  STANDING_LABELS,
  STANDING_TONES,
  STATUS_LABELS,
  STATUS_TONES,
  VOLUNTEER_LIMIT,
  type VolunteerRow,
  type VolunteersList,
  type VolunteerStatus,
} from "./volunteers-api";
import { useVolunteerWrites } from "./volunteers-writes";
import { ZoneNote } from "./zone-note";

// Volunteers: cards, the list and the Documents tab. One volunteer opens without changing the
// address, so no name or id is in the URL.

const TEXT = {
  permission: "You do not have access to this page.",
  plan: "Volunteers is not included in your plan. Upgrade your plan to use Volunteers.",
  listFailed: "Couldn't load volunteers. Try again.",
  empty: "No volunteers yet",
  noMatch: "No volunteers match",
  notCleared: "Not cleared to work with children",
  deleteFailed: "The volunteer could not be deleted. Try again.",
} as const;

export function VolunteersPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const refusal =
    access.permissions["volunteers.manage"] !== true ? (
      <p>{TEXT.permission}</p>
    ) : access.entitlements["module.volunteers"] !== true ? (
      <Alert variant="warning">{TEXT.plan}</Alert>
    ) : slug === "" ? (
      <p>Choose a community to see its volunteers.</p>
    ) : null;

  if (refusal !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Volunteers</ScreenTitle>
        {refusal}
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <Volunteers key={`${slug}|${String(version)}`} slug={slug} />;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | ({ readonly kind: "ready" } & VolunteersList);

interface Doomed {
  readonly id: string;
  readonly name: string;
}

const spoken = (zone: string | null) => zone ?? "Australia/Sydney";

function Volunteers({ slug }: { slug: string }) {
  const writes = useVolunteerWrites();
  const [tab, setTab] = useState("volunteers");
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<VolunteerStatus | "">("");
  const [showDeleted, setShowDeleted] = useDeletedChoice(slug);
  const [standing, setStanding] = useState<CheckStanding | "">("");
  const [added, setAdded] = useState<AddedFilter>("");
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<{ id: string | null } | null>(null);
  const [doomed, setDoomed] = useState<Doomed | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current += 1;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listVolunteers(slug, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", ...outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
  }, [slug, reloadKey]);

  function quiet() {
    setMessage("");
    setProblem(null);
  }

  function askDelete(row: Doomed) {
    quiet();
    setDeleteError(undefined);
    setDoomed({ id: row.id, name: row.name });
  }

  async function confirmDelete(row: Doomed) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(undefined);
    const outcome = await deleteVolunteer(slug, row.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setDeleteError(writes.explain(outcome, TEXT.deleteFailed));
      return;
    }
    setDoomed(null);
    setOpen(null);
    setMessage(gone ? "" : "Volunteer deleted.");
    setProblem(gone ? MESSAGES.gone : null);
    reload();
    focusSoon(title);
  }

  // "Deleted" is a choice of the status filter. Leaving it reads the volunteers again, which a
  // restore may have changed.
  function changeStatus(next: string) {
    if (next === "deleted") {
      setShowDeleted(true);
      quiet();
      return;
    }
    if (showDeleted) {
      setShowDeleted(false);
      reload();
    }
    setStatus(next as VolunteerStatus | "");
  }

  const rows = load.kind === "ready" ? load.volunteers : [];
  const zone = load.kind === "ready" ? load.timeZone : null;
  // "Today" and "this month" are the community's, never the browser's.
  const today = dayIn(new Date(), spoken(zone));
  const addedDay = (row: VolunteerRow) => dayIn(new Date(row.createdAt), spoken(zone));
  const thisMonth = rows.filter((row) => addedDay(row).slice(0, 7) === today.slice(0, 7)).length;
  const approved = rows.filter((row) => row.status === "approved");
  const words = search.trim().toLowerCase();
  const shown = rows.filter(
    (row) =>
      (words === "" ||
        row.name.toLowerCase().includes(words) ||
        (row.email ?? "").toLowerCase().includes(words)) &&
      (status === "" || row.status === status) &&
      (standing === "" || row.check?.status === standing) &&
      matchesAddedFilter(addedDay(row), added, today),
  );

  const columns: DataTableColumn<VolunteerRow>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (row) => (
        <span className="grid justify-items-start gap-1">
          <button
            type="button"
            className={`cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline ${wrap}`}
            onClick={() => {
              quiet();
              setOpen(row.id);
            }}
          >
            {row.name}
          </button>
          {row.contactDeleted ? <StatusBadge tone="neutral">Contact deleted</StatusBadge> : null}
          {notCleared(row) ? (
            <span className="text-sm font-semibold text-destructive-ink">{TEXT.notCleared}</span>
          ) : null}
        </span>
      ),
    },
    {
      key: "email",
      header: "Email",
      render: (row) => <span className={wrap}>{row.email ?? ""}</span>,
    },
    {
      key: "phone",
      header: "Phone",
      render: (row) => <span className="whitespace-nowrap">{row.phone ?? ""}</span>,
    },
    { key: "role", header: "Role", render: (row) => <span className={wrap}>{row.roleTitle}</span> },
    {
      key: "check",
      header: "Check",
      render: (row) =>
        row.check === null ? (
          <span className="whitespace-nowrap">Not needed</span>
        ) : (
          <StatusBadge tone={STANDING_TONES[row.check.status]}>
            {STANDING_LABELS[row.check.status]}
          </StatusBadge>
        ),
    },
    {
      key: "expiry",
      header: "Expiry date",
      render: (row) =>
        row.check?.expiresOn ? (
          <span className="whitespace-nowrap">{formatDueDate(row.check.expiresOn)}</span>
        ) : (
          ""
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
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.name}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={[
            {
              label: "View",
              onSelect: () => {
                quiet();
                setOpen(row.id);
              },
            },
            {
              label: "Edit",
              disabled: writes.writesOff || row.contactDeleted,
              onSelect: () => {
                quiet();
                setForm({ id: row.id });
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

  const loading = load.kind === "loading";
  const share = rows.length === 0 ? 0 : Math.round((approved.length / rows.length) * 100);

  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle ref={title}>Volunteers</ScreenTitle>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {open !== null ? (
        <VolunteerPage
          key={open}
          slug={slug}
          id={open}
          timeZone={spoken(zone)}
          revision={revision}
          onBack={() => {
            setOpen(null);
            quiet();
            // Checks and statuses may have changed while it was open.
            reload();
            focusSoon(title);
          }}
          onEdit={() => {
            setForm({ id: open });
          }}
          onDelete={(volunteer) => {
            askDelete(volunteer);
          }}
        />
      ) : (
        <>
          <Tabs
            label="Volunteers sections"
            items={[
              { value: "volunteers", label: "Volunteers" },
              { value: "documents", label: "Documents" },
            ]}
            value={tab}
            onValueChange={(next) => {
              setTab(next);
              quiet();
              if (next === "volunteers") {
                reload();
              }
            }}
          />
          {tab === "documents" ? (
            <VolunteerDocumentsTab slug={slug} />
          ) : (
            <div className="flex flex-col gap-4">
              <ZoneNote zone={zone} />
              {showDeleted ? null : (
                <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                  <StatCard
                    label="Total volunteers"
                    value={rows.length}
                    hint={`${String(thisMonth)} added this month`}
                    loading={loading}
                  />
                  <StatCard
                    label="Approved"
                    value={approved.length}
                    hint={`${String(share)}% of volunteers`}
                    loading={loading}
                  />
                  <StatCard
                    label="Pending review"
                    value={rows.filter((row) => row.status === "pending_review").length}
                    loading={loading}
                  />
                  <StatCard
                    label="Expiring soon"
                    value={
                      approved.filter(
                        (row) => row.worksWithChildren && row.check?.status === "expiring",
                      ).length
                    }
                    loading={loading}
                  />
                </div>
              )}
              {showDeleted ? null : (
                <div>
                  <Button
                    type="button"
                    disabled={writes.writesOff}
                    focusableWhenDisabled
                    onClick={() => {
                      quiet();
                      if (rows.length >= VOLUNTEER_LIMIT) {
                        setProblem(MESSAGES.volunteerLimit);
                        return;
                      }
                      setForm({ id: null });
                    }}
                  >
                    Add volunteer
                  </Button>
                </div>
              )}
              <Panel>
                {showDeleted ? null : (
                  <FilterBar
                    label="Search by name or email"
                    value={search}
                    onValueChange={setSearch}
                    onSubmit={(event) => {
                      event.preventDefault();
                    }}
                  />
                )}
                <div className="flex flex-wrap gap-4">
                  <Field label="Status">
                    <Select
                      value={showDeleted ? "deleted" : status}
                      onChange={(event) => {
                        changeStatus(event.target.value);
                      }}
                    >
                      <option value="">All statuses</option>
                      {Object.entries(STATUS_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                      <option value="deleted">Deleted</option>
                    </Select>
                  </Field>
                  {showDeleted ? null : (
                    <>
                      <Field label="Check">
                        <Select
                          value={standing}
                          onChange={(event) => {
                            setStanding(event.target.value as CheckStanding | "");
                          }}
                        >
                          <option value="">All checks</option>
                          {Object.entries(STANDING_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="Added">
                        <Select
                          value={added}
                          onChange={(event) => {
                            setAdded(event.target.value as AddedFilter);
                          }}
                        >
                          <option value="">Any time</option>
                          {ADDED_FILTERS.map((filter) => (
                            <option key={filter.value} value={filter.value}>
                              {filter.label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </>
                  )}
                </div>
                {showDeleted ? (
                  <DeletedList kind="volunteers" slug={slug} timeZone={spoken(zone)} />
                ) : null}
                {!showDeleted && load.kind === "loading" ? (
                  <div role="status" aria-live="polite">
                    <span className="sr-only">Loading volunteers</span>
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
                {!showDeleted && load.kind === "ready" && shown.length === 0 ? (
                  <EmptyState message={rows.length === 0 ? TEXT.empty : TEXT.noMatch} />
                ) : null}
                {!showDeleted && load.kind === "ready" && shown.length > 0 ? (
                  <DataTable
                    aria-label="Volunteers"
                    columns={columns}
                    rows={shown}
                    rowKey={(row) => row.id}
                  />
                ) : null}
              </Panel>
            </div>
          )}
        </>
      )}
      {form !== null ? (
        <VolunteerFormDialog
          slug={slug}
          id={form.id}
          onClose={() => {
            setForm(null);
          }}
          onSaved={() => {
            setMessage(form.id === null ? "Volunteer added." : "Volunteer saved.");
            setForm(null);
            setRevision((value) => value + 1);
            reload();
            // After an add the button that opened the form stays; an edit's menu item has gone.
            if (form.id !== null) {
              focusSoon(title);
            }
          }}
          onStale={() => {
            setRevision((value) => value + 1);
            reload();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(next) => {
          if (!next && !deleting) {
            setDoomed(null);
          }
        }}
        title="Delete volunteer?"
        description={
          doomed === null
            ? ""
            : `Delete ${doomed.name}? ${keptUntil(spoken(zone), true)} Their checks and documents go with them. The contact stays in All Contacts.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={deleting}
        {...(deleteError !== undefined ? { error: deleteError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmDelete(doomed);
          }
        }}
      />
    </div>
  );
}
