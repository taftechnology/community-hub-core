import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DescriptionList,
  EmptyState,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import { usePeopleAccess } from "./people-access";
import { focusSoon, wrap } from "./record-documents";
import { dayIn, formatAdded, formatDueDate } from "./records-api";
import { CHECK_HELP, CheckFormDialog } from "./volunteer-check-form";
import { useVolunteerDocumentActions, VolunteerDocuments } from "./volunteer-documents";
import {
  AREA_LABELS,
  KIND_LABELS,
  MESSAGES,
  notCleared,
  readVolunteer,
  removeCheck,
  RESULT_LABELS,
  setIdentityChecked,
  setStatus,
  STANDING_LABELS,
  STANDING_TONES,
  STATUS_LABELS,
  STATUS_TONES,
  type VolunteerCheck,
  type VolunteerDetail,
  type VolunteerDocument,
  type VolunteerStatus,
  viewNumber,
} from "./volunteers-api";
import { useVolunteerWrites } from "./volunteers-writes";

// One volunteer: details, status, checks and documents. Which volunteer it is lives in state only. A
// check number is kept only while it is shown, and goes with this page.

const TEXT = {
  failed: "Couldn't load the volunteer. Try again.",
  deleted:
    "This volunteer's contact has been deleted, so nothing here can be changed. You can still read the record, or delete the volunteer.",
  blocked:
    "To approve, record a cleared, current check of a kind that covers children: Working With Children Check, Blue Card, Ochre Card or Working with Vulnerable People.",
  notCleared: "Not cleared to work with children",
  noChecks: "No checks yet",
  numberFailed: "The number could not be shown. Try again.",
  changeFailed: "That could not be saved. Try again.",
  removeFailed: "The check could not be removed. Try again.",
} as const;

const MOVES: Readonly<
  Record<VolunteerStatus, readonly { to: VolunteerStatus; label: string; done: string }[]>
> = {
  pending_review: [
    { to: "approved", label: "Approve", done: "Volunteer approved." },
    { to: "rejected", label: "Reject", done: "Volunteer rejected." },
  ],
  approved: [
    { to: "pending_review", label: "Back to review", done: "Volunteer is back in review." },
    { to: "archived", label: "Archive", done: "Volunteer archived." },
  ],
  rejected: [
    { to: "pending_review", label: "Back to review", done: "Volunteer is back in review." },
  ],
  archived: [
    { to: "pending_review", label: "Back to review", done: "Volunteer is back in review." },
  ],
};

const NONE = <span className="text-muted-foreground">None</span>;

/** Two checks may be of one kind, so a button's name also says when it was checked. */
const whichCheck = (check: VolunteerCheck) =>
  `${KIND_LABELS[check.kind]}, checked ${formatDueDate(check.checkedOn)}`;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string; readonly gone: boolean }
  | {
      readonly kind: "ready";
      readonly volunteer: VolunteerDetail;
      readonly documents: readonly VolunteerDocument[];
    };

interface VolunteerPageProps {
  readonly slug: string;
  readonly id: string;
  readonly timeZone: string;
  /** Changes when the volunteer was saved from the form. */
  readonly revision: number;
  readonly onBack: () => void;
  readonly onEdit: () => void;
  readonly onDelete: (volunteer: VolunteerDetail) => void;
}

export function VolunteerPage(props: VolunteerPageProps) {
  const { slug, id, timeZone, revision, onBack, onEdit, onDelete } = props;
  const writes = useVolunteerWrites();
  const userId = usePeopleAccess().access.userId;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [doomed, setDoomed] = useState<VolunteerCheck | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>(undefined);
  const [number, setNumber] = useState<{ id: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const viewing = useRef(0);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const checksHeading = useRef<HTMLHeadingElement>(null);
  const documentsHeading = useRef<HTMLHeadingElement>(null);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const isCurrent = () => alive.current;
  const actions = useVolunteerDocumentActions(slug, {
    onRemoved: () => {
      setMessage("Document removed.");
      reload();
      focusSoon(documentsHeading);
    },
    onGone: reload,
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      viewing.current += 1;
      generation.current += 1;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await readVolunteer(slug, id, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({ kind: "ready", ...outcome.data });
        return;
      }
      const gone = outcome.kind === "failed" && outcome.status === 404;
      setLoad({
        kind: "error",
        gone,
        message: gone
          ? MESSAGES.gone
          : outcome.kind === "unavailable"
            ? MESSAGES.offline
            : TEXT.failed,
      });
    })();
  }, [slug, id, reloadKey, revision]);

  // The list's button that opened the volunteer has gone: focus goes to the name, once.
  const focused = useRef(false);
  useEffect(() => {
    if (load.kind === "ready" && !focused.current) {
      focused.current = true;
      heading.current?.focus();
    }
  }, [load.kind]);

  function quiet() {
    setMessage("");
    setProblem(null);
  }

  /** One change at a time: a second click while one runs sends nothing. */
  async function act(
    work: () => ReturnType<typeof setStatus>,
    done: string,
    after: () => void,
  ): Promise<void> {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    quiet();
    const outcome = await work();
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(false);
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.changeFailed));
      if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
        reload();
      }
      return;
    }
    setMessage(done);
    reload();
    after();
  }

  async function view(check: VolunteerCheck) {
    const mine = ++viewing.current;
    setNumber(null);
    setProblem(null);
    const outcome = await viewNumber(slug, check.id, () => viewing.current === mine);
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.numberFailed, { gone: MESSAGES.checkGone }));
      return;
    }
    setNumber({ id: check.id, value: outcome.data.number });
  }

  function hide() {
    viewing.current += 1;
    setNumber(null);
  }

  async function confirmRemove(check: VolunteerCheck) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setRemoving(true);
    setRemoveError(undefined);
    const outcome = await removeCheck(slug, check.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setRemoving(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setRemoveError(writes.explain(outcome, TEXT.removeFailed));
      return;
    }
    setDoomed(null);
    hide();
    setMessage(gone ? "" : "Check removed.");
    setProblem(gone ? MESSAGES.checkGone : null);
    reload();
    focusSoon(checksHeading);
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button type="button" variant="outline" onClick={onBack}>
          Back to volunteers
        </Button>
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {/* A volunteer that has gone is said once, below. */}
      {problem !== null && !(load.kind === "error" && load.message === problem) ? (
        <Alert variant="destructive">{problem}</Alert>
      ) : null}
      {actions.problem !== null ? <Alert variant="destructive">{actions.problem}</Alert> : null}
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading the volunteer</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          {load.gone ? null : (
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
          )}
        </div>
      ) : null}
      {load.kind === "ready" ? (
        <>
          {details(load.volunteer)}
          {checks(load.volunteer)}
          <Panel title="Documents" headingRef={documentsHeading} headingTabIndex={-1}>
            <VolunteerDocuments
              slug={slug}
              volunteerId={id}
              documents={load.documents}
              timeZone={timeZone}
              writesOff={writes.writesOff}
              canAdd={!load.volunteer.contactDeleted}
              onOpen={actions.open}
              onRemove={actions.askRemove}
              onAdded={(added) => {
                quiet();
                setMessage(`${String(added)} ${added === 1 ? "document" : "documents"} added.`);
                reload();
                focusSoon(documentsHeading);
              }}
              onStale={reload}
            />
          </Panel>
        </>
      ) : null}
      {adding ? (
        <CheckFormDialog
          slug={slug}
          volunteerId={id}
          today={dayIn(new Date(), timeZone)}
          onClose={() => {
            setAdding(false);
          }}
          onSaved={() => {
            setAdding(false);
            setMessage("Check added.");
            reload();
          }}
          onStale={reload}
        />
      ) : null}
      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setDoomed(null);
          }
        }}
        title="Remove check?"
        description={
          doomed === null
            ? ""
            : `Remove this ${KIND_LABELS[doomed.kind]} dated ${formatDueDate(doomed.checkedOn)}? Use it only for a wrong entry.`
        }
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
        pending={removing}
        {...(removeError !== undefined ? { error: removeError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmRemove(doomed);
          }
        }}
      />
      {actions.dialog}
    </div>
  );

  function details(volunteer: VolunteerDetail) {
    const gone = volunteer.contactDeleted;
    const off = writes.writesOff || busy;
    const emergency = volunteer.emergencyContact;
    const blocked =
      volunteer.worksWithChildren &&
      volunteer.check?.status !== "current" &&
      volunteer.check?.status !== "expiring";
    const contact = [emergency?.name, emergency?.relationship, emergency?.phone]
      .filter(Boolean)
      .join(", ");
    return (
      <Panel
        title={volunteer.name}
        headingRef={heading}
        headingTabIndex={-1}
        actions={
          <>
            {gone ? null : (
              <Button
                type="button"
                variant="outline"
                disabled={off}
                focusableWhenDisabled
                onClick={() => {
                  quiet();
                  onEdit();
                }}
              >
                Edit
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={off}
              focusableWhenDisabled
              onClick={() => {
                quiet();
                onDelete(volunteer);
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        {gone ? <Alert variant="warning">{TEXT.deleted}</Alert> : null}
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={STATUS_TONES[volunteer.status]}>
            {STATUS_LABELS[volunteer.status]}
          </StatusBadge>
          {gone ? <StatusBadge tone="neutral">Contact deleted</StatusBadge> : null}
          {notCleared(volunteer) ? (
            <span className="text-sm font-semibold text-destructive-ink">{TEXT.notCleared}</span>
          ) : null}
        </div>
        {gone ? null : (
          <div className="flex flex-col items-start gap-2">
            <div className="flex flex-wrap gap-2">
              {MOVES[volunteer.status].map((move) => (
                <Button
                  key={move.to}
                  type="button"
                  variant={move.to === "approved" ? "default" : "outline"}
                  disabled={off || (move.to === "approved" && blocked)}
                  focusableWhenDisabled
                  onClick={() =>
                    void act(
                      () => setStatus({ communitySlug: slug, id, status: move.to }, isCurrent),
                      move.done,
                      () => {
                        focusSoon(heading);
                      },
                    )
                  }
                >
                  {move.label}
                </Button>
              ))}
            </div>
            {volunteer.status === "pending_review" && blocked ? (
              <p className="m-0 text-sm text-muted-foreground">{TEXT.blocked}</p>
            ) : null}
          </div>
        )}
        <DescriptionList
          items={[
            { term: "Email", value: volunteer.email || NONE },
            { term: "Phone", value: volunteer.phone || NONE },
            {
              term: "Birth date",
              value: volunteer.birthDate === null ? NONE : formatDueDate(volunteer.birthDate),
            },
            { term: "Previous names", value: volunteer.previousNames || NONE },
            {
              term: "Ministry areas",
              value: volunteer.ministryAreas.map((area) => AREA_LABELS[area]).join(", "),
            },
            { term: "Role", value: volunteer.roleTitle },
            { term: "Works with children", value: volunteer.worksWithChildren ? "Yes" : "No" },
            { term: "Emergency contact", value: contact || NONE },
            {
              term: "Notes",
              value: volunteer.notes ? (
                <span className="block whitespace-pre-line">{volunteer.notes}</span>
              ) : (
                NONE
              ),
            },
            { term: "Added", value: formatAdded(volunteer.createdAt, timeZone) },
          ]}
        />
        <div className="flex flex-col items-start gap-1">
          <Checkbox
            label="Identity checked"
            checked={volunteer.identityCheckedAt !== null}
            // Not off while saving: a disabled box drops focus. `act` stops a second call.
            disabled={writes.writesOff || gone}
            onChange={(event) => {
              const checked = event.target.checked;
              void act(
                () => setIdentityChecked(slug, id, checked, isCurrent),
                checked ? "Identity marked as checked." : "Identity no longer marked as checked.",
                () => {},
              );
            }}
          />
          {volunteer.identityCheckedAt !== null ? (
            <p className="m-0 text-sm text-muted-foreground">
              {/* The answer holds who only as an id, not a name. */}
              {`Ticked on ${formatAdded(volunteer.identityCheckedAt, timeZone)} by ${
                volunteer.identityCheckedBy === userId ? "you" : "another staff member"
              }.`}
            </p>
          ) : null}
        </div>
      </Panel>
    );
  }

  function checks(volunteer: VolunteerDetail) {
    const gone = volunteer.contactDeleted;
    const off = writes.writesOff || busy;
    const columns: DataTableColumn<VolunteerCheck>[] = [
      {
        key: "kind",
        header: "Kind",
        primary: true,
        render: (row) => <span className={wrap}>{KIND_LABELS[row.kind]}</span>,
      },
      { key: "state", header: "State", render: (row) => row.state ?? "None" },
      {
        key: "checkedAs",
        header: "Checked as",
        // What the check was made with: the record the states ask the parish to keep.
        render: (row) => (
          <span className="grid">
            <span className={wrap}>{row.checkedName}</span>
            <span className="whitespace-nowrap text-muted-foreground">
              {`Born ${formatDueDate(row.checkedBirthDate)}`}
            </span>
          </span>
        ),
      },
      {
        key: "number",
        header: "Number",
        render: (row) => {
          if (!row.hasNumber) {
            return "None";
          }
          const shown = number?.id === row.id ? number.value : null;
          const which = whichCheck(row);
          return (
            <div className="flex flex-wrap items-center gap-2">
              {shown === null ? (
                <span>
                  <span aria-hidden="true">••••••••</span>
                  <span className="sr-only">Hidden</span>
                </span>
              ) : (
                <span role="status" className="whitespace-nowrap">
                  {shown}
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                aria-label={`${shown === null ? "View" : "Hide"} number of ${which}`}
                onClick={() => {
                  if (shown === null) {
                    void view(row);
                  } else {
                    hide();
                  }
                }}
              >
                {shown === null ? "View" : "Hide"}
              </Button>
            </div>
          );
        },
      },
      {
        key: "result",
        header: "Result",
        render: (row) => <span className="whitespace-nowrap">{RESULT_LABELS[row.result]}</span>,
      },
      {
        key: "checkedOn",
        header: "Date checked",
        render: (row) => <span className="whitespace-nowrap">{formatDueDate(row.checkedOn)}</span>,
      },
      {
        key: "expiresOn",
        header: "Expiry date",
        render: (row) =>
          row.expiresOn === null ? (
            "None"
          ) : (
            <span className="whitespace-nowrap">{formatDueDate(row.expiresOn)}</span>
          ),
      },
    ];
    if (!gone) {
      columns.push({
        key: "remove",
        header: "Actions",
        srHeader: true,
        render: (row) => (
          <Button
            type="button"
            variant="outline"
            disabled={off}
            focusableWhenDisabled
            aria-label={`Remove ${whichCheck(row)}`}
            onClick={() => {
              quiet();
              setRemoveError(undefined);
              setDoomed(row);
            }}
          >
            Remove
          </Button>
        ),
      });
    }
    return (
      <Panel
        title="Checks"
        headingRef={checksHeading}
        headingTabIndex={-1}
        actions={
          gone ? undefined : (
            <Button
              type="button"
              variant="outline"
              disabled={off}
              focusableWhenDisabled
              onClick={() => {
                quiet();
                setAdding(true);
              }}
            >
              Add check
            </Button>
          )
        }
      >
        <p className="m-0 text-sm text-muted-foreground">{CHECK_HELP}</p>
        {volunteer.check !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={STANDING_TONES[volunteer.check.status]}>
              {STANDING_LABELS[volunteer.check.status]}
            </StatusBadge>
          </div>
        ) : null}
        {volunteer.checks.length === 0 ? (
          <EmptyState message={TEXT.noChecks} />
        ) : (
          <DataTable
            aria-label="Checks"
            columns={columns}
            rows={[...volunteer.checks]}
            rowKey={(row) => row.id}
          />
        )}
      </Panel>
    );
  }
}
